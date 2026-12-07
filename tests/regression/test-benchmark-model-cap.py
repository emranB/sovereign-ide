"""Exercise the production benchmark relay against an offline recording endpoint."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import runpy
from threading import Thread
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

tools = Path(__file__).resolve().parents[2] / "tools/benchmarks"
runner = runpy.run_path(str(tools / "run-ubuntu.py"))
relay = runpy.run_path(str(tools / "ollama-cap.py"))["capped_ollama"]


class GenerationCap(unittest.TestCase):
    def test_e4b_only(self):
        small, medium, large = runner["PRODUCTION_TIERS"]
        embedding = runner["EMBEDDING"]
        forwarded = []

        class Upstream(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({"models": [{"name": name} for name in (small, medium, large, embedding)]}).encode())

            def do_POST(self):
                forwarded.append(json.loads(self.rfile.read(int(self.headers["Content-Length"])))["model"])
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"{}")

            def log_message(self, *_):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as upstream:
            thread = Thread(target=upstream.serve_forever, daemon=True)
            thread.start()
            try:
                tiers = runner["CAPPED_TIERS"]["e4b"]
                self.assertEqual(tiers, (small,))
                self.assertEqual(runner["CAPPED_TIERS"]["26b"], (small, medium))
                with relay(f"http://127.0.0.1:{upstream.server_port}", tiers, embedding) as (url, counts, denied):
                    with urlopen(url + "/api/tags") as response:
                        self.assertEqual([x["name"] for x in json.load(response)["models"]], [small, embedding])
                    def send(path, model):
                        with urlopen(Request(url + path, data=json.dumps({"model": model}).encode())) as response:
                            return response.read()
                    for path in ("/v1/chat/completions", "/api/chat"):
                        self.assertEqual(send(path, small), b"{}")
                        for model in (medium, large):
                            with self.assertRaises(HTTPError) as error:
                                send(path, model)
                            self.assertEqual(error.exception.code, 403)
                    self.assertEqual(send("/api/embed", embedding), b"{}")
                    self.assertEqual(len(denied), 4)
                    self.assertEqual(sum(counts.values()), 3)
                    self.assertEqual(forwarded, [small, small, embedding])
            finally:
                upstream.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
