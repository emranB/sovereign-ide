"""Verify full-tool inside and outside folder lookups through the desktop session API."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import runpy
import secrets
import tempfile
import time
from urllib.request import Request, urlopen

root = Path(__file__).resolve().parents[2]
backend = runpy.run_path(str(root / "tools/benchmarks/live-recovery.py"))["backend"]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("binary", type=Path)
parser.add_argument("ollama", help="Private Ollama origin as seen by the backend")
parser.add_argument("--config", type=Path, default=root / "kilo.jsonc")
parser.add_argument("--model", default="gemma4:26b-a4b-it-qat")
args = parser.parse_args()
cfg = json.loads(args.config.read_text(encoding="utf8"))
cfg["provider"]["ollama"]["options"]["baseURL"] = args.ollama.rstrip("/") + "/v1"
cfg["indexing"]["enabled"] = False
cfg["model"] = cfg["small_model"] = "ollama/" + args.model
secret = secrets.token_hex(16)
auth = base64.b64encode(("kilo:" + secret).encode()).decode()
with tempfile.TemporaryDirectory(prefix="strict-folders-") as scratch:
    work = Path(scratch)
    directory = work / "inside"
    directory.mkdir()
    env = dict(os.environ, KILO_CONFIG_CONTENT=json.dumps(cfg), KILO_SERVER_PASSWORD=secret,
               KILO_DISABLE_MODELS_FETCH="1", KILO_DISABLE_AUTOUPDATE="1", KILO_CLIENT="vscode",
               XDG_CONFIG_HOME=str(work / "config"), XDG_STATE_HOME=str(work / "state"),
               XDG_DATA_HOME=str(work / "data"), XDG_CACHE_HOME=str(work / "cache"))
    with backend(args.binary.resolve(), "bun", work, env) as endpoint:
        def api(path, data=None):
            request = Request(endpoint + path, data=None if data is None else json.dumps(data).encode(),
                              headers={"Authorization": "Basic " + auth, "Content-Type": "application/json",
                                       "x-kilo-directory": str(directory)})
            with urlopen(request, timeout=400) as response:
                return json.load(response)

        for outside in (False, True):
            folder = work / "neighbor" if outside else directory
            folder.mkdir(exist_ok=True)
            child = "sample-" + secrets.token_hex(6)
            (folder / child).mkdir()
            prompt = (f"Call read with filePath={folder} to inspect that directory. Give the exact child name." if outside else
                      "List all folders in the current working directory.")
            session = api("/session", {})["id"]
            route = "/session/" + session + "/message"
            body = {"agent": "code", "model": {"providerID": "ollama", "modelID": args.model},
                    "editorContext": {"directory": str(directory), "worktree": str(directory)},
                    "parts": [{"type": "text", "text": prompt}]}
            approvals = []
            with ThreadPoolExecutor(1) as pool:
                result = pool.submit(api, route, body)
                while not result.done():
                    for request in api("/permission"):
                        if request["sessionID"] != session:
                            continue
                        permission = request["permission"]
                        # Only authorize inspection of this test's temporary folders.
                        if permission == "external_directory":
                            assert outside and all(str(folder).replace("\\", "/").casefold() in
                                pattern.replace("\\", "/").casefold() for pattern in request["patterns"]), request
                        elif permission == "bash" and not outside and all(pattern in {
                            "ls", "ls -d */", "ls -d */ 2>/dev/null", "ls -la", "ls -al",
                            "find . -maxdepth 1 -type d", "Get-ChildItem -Directory", "dir /ad",
                        } for pattern in request["patterns"]):
                            pass
                        else:
                            api("/permission/" + request["id"] + "/reply", {"reply": "reject"})
                            continue
                        api("/permission/" + request["id"] + "/reply", {"reply": "once"})
                        if permission == "external_directory":
                            approvals.append(permission)
                    time.sleep(0.3)
                answer = result.result()
            messages = api(route)
            observed = [p for m in messages for p in m["parts"] if p["type"] == "tool" and
                        p["state"]["status"] == "completed" and child in str(p["state"].get("output", ""))]
            assert observed and any(p["type"] == "text" and child in p["text"] for p in answer["parts"]), answer
            assert bool(approvals) == outside, approvals
            print(f"{'outside' if outside else 'inside'}: {observed[-1]['tool']} found {child}, "
                  f"{len(approvals)} external approvals, {answer['info']['tokens']['input']} input tokens", flush=True)
