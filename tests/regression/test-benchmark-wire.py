"""Replay native worker and parent retries through the actual benchmark transport."""
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import runpy
import stat
import tempfile
from threading import Thread
import unittest
from urllib.request import Request, urlopen


class WireEvidence(unittest.TestCase):
    def test_distinct_requests_and_secret_handling(self):
        sent = []
        class Upstream(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                sent.append(body)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"message":"unaltered"}\n')
            def log_message(self, *_):
                pass

        relay = runpy.run_path(str(Path(__file__).resolve().parents[2] / "tools/benchmarks/ollama-cap.py"))["capped_ollama"]
        with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as upstream:
            receipt = Path(tmp) / "private-wire" / "test1.jsonl"
            thread = Thread(target=upstream.serve_forever, daemon=True)
            thread.start()
            first = {"request": "Repair branch A", "allowedPaths": ["app.js"], "files": [{"path": "app.js", "text": "one"}]}
            second = dict(first, previousFailure="Assertion at line 71", recovery={"attempts": [
                {"candidate": "first edit", "diagnostic": "missing receipt"},
                {"candidate": "second edit", "diagnostic": "stale status"}]})
            try:
                with relay(f"http://127.0.0.1:{upstream.server_port}", None, "embed", receipt) as (url, _, _):
                    def post(path, value):
                        req = Request(url + path + "?api_key=omit-query", data=json.dumps(value).encode(), headers={
                            "Authorization": "Bearer hidden-header-secret", "Content-Type":"application/json"})
                        with urlopen(req) as response:
                            self.assertEqual(response.read(), b'{"message":"unaltered"}\n')
                    for attempt in (first, second):
                        post("/api/chat", {"model":"local", "messages":[{"role":"user","content":json.dumps(attempt)}]})
                    post("/v1/chat/completions", {"model":"local", "messages":[
                        {"role":"tool", "content":"prior tool result intact\nCookie: hidden-cookie"},
                        {"role":"user", "content":json.dumps({"path":".env", "text":"hidden-file"})},
                        {"role":"user", "content":"api_key=hidden-token and Bearer hidden-header-secret"}],
                        "headers":{"custom":"hidden-extra"}})
                    post("/api/embed", {"model":"embed", "input":"hidden-embedding"})
                raw = receipt.read_text()
                rows = [json.loads(line) for line in raw.splitlines()]
                self.assertEqual([row["sequence"] for row in rows], [1, 2, 3, 4])
                self.assertEqual([row["bodySha256"] for row in rows], [hashlib.sha256(b).hexdigest() for b in sent])
                self.assertEqual(rows[1]["generation"], json.loads(sent[1]))
                self.assertEqual(json.loads(rows[1]["generation"]["messages"][0]["content"]), second)
                self.assertIn("prior tool result intact", raw)
                for secret in ("hidden-cookie", "hidden-file", "hidden-token", "hidden-header-secret", "hidden-extra",
                               "hidden-embedding", "omit-query"):
                    self.assertNotIn(secret, raw)
                self.assertEqual(stat.S_IMODE(receipt.stat().st_mode), 0o600)
                self.assertEqual(stat.S_IMODE(receipt.parent.stat().st_mode), 0o700)
                with self.assertRaises(FileExistsError):
                    with relay(f"http://127.0.0.1:{upstream.server_port}", None, "embed", receipt):
                        pass
            finally:
                upstream.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
