"""Benchmark-only Ollama relay. Preserve streaming and expose only the selected model inventory."""
from collections import Counter
from contextlib import contextmanager
from http.client import HTTPConnection, HTTPSConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import runpy
from threading import Lock, Thread
from urllib.parse import urlsplit


@contextmanager
def capped_ollama(origin, tiers, embedding, capture_file=None):
    upstream = urlsplit(origin)
    if upstream.scheme not in {"http", "https"} or not upstream.hostname or upstream.username or upstream.password:
        raise ValueError("Expected an Ollama HTTP(S) origin without URL credentials")
    counts, denied = Counter(), []
    lock = Lock()
    visible = {*tiers, embedding} if tiers is not None else None
    receipt = None

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            self.relay()

        def do_POST(self):
            self.relay()

        def relay(self):
            path = urlsplit(self.path).path
            payload = data = None
            if self.command == "POST":
                payload = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                try:
                    data = json.loads(payload)
                    model = data.get("model", data.get("name"))
                except (ValueError, AttributeError):
                    self.send_error(400)
                    return
                if path in {"/api/chat", "/api/generate", "/v1/chat/completions", "/v1/completions", "/v1/responses"}:
                    allowed = tiers
                elif path in {"/api/embed", "/api/embeddings", "/v1/embeddings"}:
                    allowed = {embedding}
                elif path == "/api/show":
                    allowed = visible
                else:
                    allowed = ()
                if tiers is not None and (not isinstance(model, str) or model not in allowed):
                    with lock:
                        denied.append({"path": path, "model": model if isinstance(model, str) else None})
                    self.send_error(403, "Outside the benchmark model cap")
                    return
                with lock:
                    counts[(path, model)] += 1
            elif tiers is not None and path not in {"/api/tags", "/api/version", "/api/ps", "/v1/models", "/"}:
                self.send_error(404)
                return
            connection = (HTTPSConnection if upstream.scheme == "https" else HTTPConnection)(
                upstream.hostname, upstream.port, timeout=3600)
            try:
                headers = {key: value for key, value in self.headers.items()
                           if key.lower() in {"content-type", "accept", "authorization"}}
                connection.request(self.command, upstream.path.rstrip("/") + self.path, body=payload, headers=headers)
                if receipt is not None:
                    receipt.sent(self.command, path, payload, data, self.headers.get("Authorization", ""))
                response = connection.getresponse()
                self.send_response(response.status)
                self.send_header("Content-Type", response.getheader("Content-Type", "application/json"))
                self.end_headers()
                if visible is not None and response.status == 200 and path in {"/api/tags", "/v1/models"}:
                    data = json.load(response)
                    key = "models" if path == "/api/tags" else "data"
                    data[key] = [row for row in data[key] if (row.get("name") or row.get("model") or row.get("id")) in visible]
                    self.wfile.write(json.dumps(data).encode())
                else:
                    while chunk := response.read1(65536):
                        self.wfile.write(chunk)
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
            finally:
                connection.close()

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        if capture_file is not None:
            receipt = runpy.run_path(str(Path(__file__).with_name("wire-receipt.py")))["WireReceipt"](capture_file)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", counts, denied
        finally:
            server.shutdown()
            thread.join()
            if receipt is not None:
                receipt.stream.close()
