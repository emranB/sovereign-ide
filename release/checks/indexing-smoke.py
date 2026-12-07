"""Verify that a packaged agent can build its local index."""
import argparse
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import runpy
import secrets
import subprocess
import tempfile
import threading
import time
from urllib.request import Request, urlopen

suite = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("binary", type=Path)
parser.add_argument("--output", type=Path, required=True)
parser.add_argument("--ollama", help="Use an installed EmbeddingGemma on this Ollama server.")
options = parser.parse_args()
options.output.mkdir(parents=True, exist_ok=True)
model = "embeddinggemma-2:270m"
mocks = []
finish = None


class Embeddings(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def answer(self, result):
        data = json.dumps(result).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.answer({"models": [{"name": model}]})

    def do_POST(self):
        args = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert args["model"] == model
        assert args["options"]["num_gpu"] == 0
        batch = args["input"] if isinstance(args["input"], list) else [args["input"]]
        mocks.extend(batch)
        self.answer({"model": model, "embeddings": [[1.0] + [0.0] * 511 for _ in batch]})


if options.ollama:
    upstream = options.ollama.rstrip("/")
else:
    fake = ThreadingHTTPServer(("127.0.0.1", 0), Embeddings)
    threading.Thread(target=fake.serve_forever, daemon=True).start()
    finish = fake.shutdown
    upstream = f"http://127.0.0.1:{fake.server_port}"

run = Path(tempfile.mkdtemp(prefix="index-", dir=options.output.resolve()))
workspace = run / "workspace"
workspace.mkdir()
for index, (name, expr) in enumerate((("catalog", "indexPrice"), ("cart", "sumPrice"), ("stock", "isAvailable"))):
    (workspace / (name + ".ts")).write_text(
        f"export function {expr}(values: number[]): number {{\n"
        + f"  return values.reduce((sum, value) => sum + value, {index});\n"
        + "}\n")
subprocess.run(["git", "init", "-q", str(workspace)], check=True)
subprocess.run(["git", "-C", str(workspace), "add", "."], check=True)

backend = runpy.run_path(str(suite / "tools/benchmarks/live-recovery.py"))["backend"]
config = json.loads(subprocess.check_output(["node", str(suite / "release/local-config.mjs")]))
assert config["indexing"]["enabled"] is True and config["indexing"]["model"] == model
config["indexing"]["ollama"]["baseUrl"] = upstream
config["provider"]["ollama"]["options"]["baseURL"] = upstream + "/v1"
secret = secrets.token_hex(16)
headers = {"Authorization": "Basic " + base64.b64encode(("kilo:" + secret).encode()).decode(),
           "x-kilo-directory": str(workspace), "Content-Type": "application/json"}
env = dict(os.environ, KILO_CONFIG_CONTENT=json.dumps(config), KILO_SERVER_PASSWORD=secret,
           KILO_TELEMETRY_LEVEL="off", KILO_DISABLE_MODELS_FETCH="1", KILO_DISABLE_AUTOUPDATE="1",
           XDG_CONFIG_HOME=str(run / "config"), XDG_DATA_HOME=str(run / "data"), XDG_STATE_HOME=str(run / "state"))

try:
    with backend(options.binary.resolve(), "bun", run, env) as endpoint:
        with urlopen(Request(endpoint + "/session", b"{}", headers), timeout=10) as response:
            json.load(response)
        started = time.monotonic()
        deadline = started + 90
        while time.monotonic() < deadline:
            with urlopen(Request(endpoint + "/indexing/status", headers=headers), timeout=10) as response:
                status = json.load(response)
            if status["state"] in {"Complete", "Error", "Disabled"}:
                break
            time.sleep(.25)
        result = {"state": status, "vectorFiles": sum(1 for p in run.rglob("*.lance") if p.is_file()),
                  "model": model, "mockRequests": len(mocks) if finish else None,
                  "seconds": round(time.monotonic() - started, 3)}
        print(json.dumps(result), flush=True)
        (run / "result.json").write_text(json.dumps(result) + "\n")
        assert status["state"] == "Complete" and result["vectorFiles"] > 0, result
        if finish:
            assert len(mocks) >= 3, result
finally:
    if finish:
        finish()
