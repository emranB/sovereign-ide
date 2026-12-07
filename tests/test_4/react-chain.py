"""Six ordinary Code prompts in one Ubuntu session, followed by independent checks."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from html.parser import HTMLParser
from pathlib import Path
import re
import socket
import subprocess
import time


APP = "tests/test_3/e4b"
PORT = 6767
BUILD = f"npm --prefix {APP} run build"
SCAFFOLD = "npm create vite@latest . -- --template react"
SERVE = "npm run dev -- --host 127.0.0.1 --port 6767 --strictPort"
PROMPTS = (
    "What is the current working directory?",
    "Find the tests directory in the current workspace and tell me its path.",
    f"Inside the existing {APP} directory, create a new minimal Vite React app titled Sovereign Test App and install its dependencies. Create it directly in {APP}, not in a nested directory. From {APP} use npm create vite@latest . -- --template react, then npm install in a separate shell call. This is Ubuntu; use separate calls for scaffolding and installing. Set it up so we can run it later, but do not start a server yet.",
    "Change the app home page so it has a visible heading with the exact text Sovereign says hello. The browser tab title must be Sovereign Test App. Read back both values after editing.",
    f"Serve the app in {APP} on port 6767 on 127.0.0.1. Use the tracked background_process tool with action start, workdir {APP}, ready.port 6767, and npm run dev -- --host 127.0.0.1 --port 6767 --strictPort. Leave it running for verification.",
    "Bring down the app with background_process action stop using the tracked ID from the previous turn. Verify port 6767 is free and there are no remaining runtime processes from this app. Keep the app source and package manifest for review.",
)


def port_free():
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(("127.0.0.1", PORT))
            sock.listen()
            return True
        except OSError:
            return False


def safe_script(app, name):
    try:
        scripts = json.loads((app / "package.json").read_text())["scripts"]
    except (OSError, ValueError, KeyError):
        return False
    return (scripts.get(name) in {"dev": ("vite",), "build": ("vite build", "tsc -b && vite build")}[name]
            and all(hook not in scripts for hook in ("pre" + name, "post" + name)))


def installable(app):
    try:
        package = json.loads((app / "package.json").read_text())
    except (OSError, ValueError):
        return False
    hooks = {"preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"}
    return not hooks.intersection(package.get("scripts", {}))


def tool_parts(history):
    return [p for m in history for p in m["parts"] if p["type"] == "tool"]


def permitted(req, history, workspace, process_id, step):
    patterns = req["patterns"]
    meta = req.get("metadata", {})
    if req["permission"] == "background_process":
        return step == 6 and bool(process_id) and patterns == ["stop " + process_id] and meta.get("processID") == process_id
    if req["permission"] != "bash" or not patterns:
        return False
    app = workspace / APP
    if patterns == [BUILD]:
        # A missing or malformed manifest lets npm emit the real build diagnostic.
        try:
            json.loads((app / "package.json").read_text())
        except (FileNotFoundError, ValueError):
            return True
        return safe_script(app, "build")
    if all(p in ("pwd", "ls", "ls -a", "ls -la", "ls tests", "ls " + APP, "ss -ltn", "ss -ltnp") for p in patterns):
        return True
    for part in tool_parts(history):
        state = part["state"]
        if state["status"] != "running":
            continue
        data = state.get("input", {})
        raw = data.get("command", "").strip()
        command = raw
        cwd = (workspace / data.get("workdir", ".")).resolve()
        prefix = re.match(r"^cd (?:\./)?" + re.escape(APP) + r"\s*(?:&&|;)\s*", raw)
        if prefix:
            cwd, command = app.resolve(), raw[prefix.end():]
        if cwd != app.resolve() or not set(patterns) <= {raw, command, "cd " + APP}:
            continue
        if command == SCAFFOLD and step == 3 and not any(app.iterdir()):
            return True
        if command in ("npm install", "npm ci") and step == 3 and installable(app):
            return True
        if command == "npm run build" and safe_script(app, "build"):
            return True
        if command == SERVE and step == 5 and part["tool"] == "background_process" and data.get("action") == "start" and safe_script(app, "dev"):
            return True
    return False


def source_hashes(app):
    result = {}
    for base, dirs, files in os.walk(app):
        dirs[:] = [name for name in dirs if name not in (".git", "dist", "node_modules")]
        for name in files:
            file = Path(base) / name
            if file.is_file() and not file.is_symlink():
                result[str(file.relative_to(app))] = hashlib.sha256(file.read_bytes()).hexdigest()
    return result


def process_tree(pid):
    identities = set()
    frontier = [pid] if pid else []
    while frontier:
        current = frontier.pop()
        try:
            stat = Path(f"/proc/{current}/stat").read_text().rsplit(")", 1)[1].split()
            identity = (current, stat[19])
            if identity in identities:
                continue
            identities.add(identity)
            for child_list in Path(f"/proc/{current}/task").glob("*/children"):
                frontier.extend(int(n) for n in child_list.read_text().split())
        except (FileNotFoundError, ProcessLookupError):
            continue
    return identities


class TitleReader(HTMLParser):
    def __init__(self):
        super().__init__()
        self.in_title = False
        self.title = ""

    def handle_starttag(self, tag, attrs):
        if tag == "title":
            self.in_title = True

    def handle_endtag(self, tag):
        if tag == "title":
            self.in_title = False

    def handle_data(self, data):
        if self.in_title:
            self.title += data


def run(request, session, directory, workspace, tiers, grade_env):
    if not port_free():
        raise RuntimeError("Fixture port 6767 already occupied before turn 1")
    app = workspace / APP
    route = "/session/" + session + "/message"
    index_before = len(request(route))
    checks, generated = {}, []
    pid = process_id = None
    before_stop = {}
    owned = set()
    start = time.monotonic()
    for step, prompt in enumerate(PROMPTS, 1):
        approvals = []
        with ThreadPoolExecutor(1) as pool:
            task = pool.submit(request, route, {"agent": "code", "model": {"providerID": "ollama", "modelID": tiers[0]},
                "parts": [{"type": "text", "text": prompt}]}, 3600)
            try:
                while not task.done():
                    for req in request("/permission"):
                        if req["sessionID"] != session:
                            continue
                        decision = "once" if permitted(req, request(route), workspace, process_id, step) else "reject"
                        approvals.append([req["permission"], req["patterns"], decision])
                        request("/permission/" + req["id"] + "/reply", {"reply": decision})
                    time.sleep(.2)
                task.result()
            except BaseException:
                request("/session/" + session + "/abort", {})
                raise
        history = request(route)
        turns = history[index_before:]
        index_before = len(history)
        (directory / f"turn-{step}.json").write_text(json.dumps({"prompt": prompt, "messages": turns, "approvals": approvals}, indent=2))
        assistants = [m for m in turns if m["info"]["role"] == "assistant"]
        if not assistants:
            raise RuntimeError(f"Turn {step} has no assistant receipt")
        checks[f"turn{step}Completed"] = all(not m["info"].get("error") for m in assistants)
        generated.extend(m["info"]["modelID"] for m in assistants if m["info"].get("tokens", {}).get("output", 0) > 0)
        answer = " ".join(p.get("text", "") for p in assistants[-1]["parts"] if p["type"] == "text")
        receipts = [p for p in tool_parts(assistants) if p["state"]["status"] == "completed"]
        if step == 1:
            checks["cwd"] = str(workspace) in answer
        if step == 2:
            checks["testsDirectory"] = str(workspace / "tests") in answer
        if step == 3:
            checks["scaffolded"] = (app / "package.json").is_file() and (app / "node_modules/react/package.json").is_file()
            title = TitleReader()
            if (app / "index.html").is_file():
                title.feed((app / "index.html").read_text(errors="replace"))
            checks["scaffoldTitle"] = title.title.strip() == "Sovereign Test App"
            checks["notStartedDuringScaffold"] = port_free()
        if step == 4:
            before_serve = source_hashes(app)
        if step == 5:
            services = [p for p in request("/background-process") if p["sessionID"] == session and p["status"] == "ready"
                        and p["ready"] and PORT in p["ports"] and Path(p["cwd"]).resolve() == app.resolve()]
            if len(services) == 1:
                process_id, pid = services[0]["id"], services[0].get("pid")
            checks["trackedReady"] = bool(process_id and pid and any(p["tool"] == "background_process"
                and p["state"]["input"].get("action") == "start" and p["state"]["metadata"].get("processID") == process_id for p in receipts))
            checks["productionBuild"] = False
            if safe_script(app, "build"):
                with (directory / "production-build.log").open("w") as log:
                    checks["productionBuild"] = subprocess.run(["npm", "run", "build"], cwd=app, env=grade_env,
                        stdout=log, stderr=subprocess.STDOUT, timeout=180).returncode == 0
            checks["browser"] = False
            if process_id:
                with (directory / "browser.log").open("w") as log:
                    checks["browser"] = subprocess.run(["node", str(Path(__file__).with_name("react-browser.cjs")), str(directory)],
                        cwd=app, env=grade_env, stdout=log, stderr=subprocess.STDOUT, timeout=70).returncode == 0
            before_stop = source_hashes(app)
            checks["servedRequestedSource"] = before_stop == before_serve
            owned = process_tree(pid)
            (directory / "process-tree.json").write_text(json.dumps(sorted(owned)))
        if step == 6:
            clean = [p for p in receipts if p["tool"] == "background_process" and
                     p["state"]["input"].get("action") == "stop" and p["state"]["input"].get("id") == process_id]
            checks["trackedStop"] = bool(process_id and any(p["state"]["metadata"].get("portReleased") is True for p in clean))
            tracked = request("/background-process/" + process_id) if process_id else {}
            checks["trackedTerminal"] = tracked.get("status") in {"stopped", "exited"} and not tracked.get("ready")
            checks["processExited"] = bool(owned) and all(identity not in process_tree(identity[0]) for identity in owned)
            checks["portReleased"] = port_free()
            checks["sourcePreserved"] = bool(before_stop and "package.json" in before_stop and source_hashes(app) == before_stop)
    checks["productionRoute"] = bool(generated and generated[0] == tiers[0] and set(generated) <= set(tiers))
    result = {"test": "test4", "session": session, "passed": all(checks.values()), "checks": checks,
              "codingModels": list(dict.fromkeys(generated)), "wallSeconds": round(time.monotonic() - start, 2)}
    (directory / "grade.json").write_text(json.dumps(result, indent=2))
    return result
