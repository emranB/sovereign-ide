"""Recording-provider controls for native Debug sessions and the explicit confirmation boundary."""
import json
import re
import subprocess
import threading
import time
from pathlib import Path


class DebugReplay:
    def __init__(self, mode, workspace, model, source=None):
        self.mode = mode
        self.workspace = workspace
        self.model = model
        self.task = "Investigate why the ledger module reports the wrong number of entries."
        self.confirm = "I confirm the diagnosis. Apply the proposed one-line correction."
        self.question = "The inspected module shows the unexpected value. May I apply the proposed correction?"
        self.rows = []
        self.probes = 0
        self.plan_calls = []
        self.worker_contexts = []
        self.pages = b""
        self.started = threading.Event()
        self.release = threading.Event()
        self.steps = []
        self.permission = {"*": "deny", "read": "allow", "glob": "allow", "edit": "allow",
                           "bash": {"*": "deny", "node --check ledger.js": "allow"}}
        self.target = workspace / "ledger.js"
        self.target.write_text("export const entries = 0;\n")
        if mode in ("debug-recorded", "debug-opening", "debug-empty") and source:
            controls = json.loads((source / "controls.json").read_text())
            self.permission = controls["modelConfig"]["permission"]
            data = json.loads((source / "messages.json").read_text())
            self.task = next(p["text"] for p in data[0]["parts"] if p["type"] == "text")
            old = source / "workspace"
            assert subprocess.check_output(["git", "-C", str(old), "rev-parse", "HEAD^{tree}"], text=True).strip() == controls["starterTree"]
            self.target.unlink()
            files = subprocess.check_output(["git", "-C", str(old), "ls-tree", "-r", "--name-only", "-z", "HEAD"]).decode().split("\0")
            for file in filter(None, files):
                dest = workspace / file
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(subprocess.check_output(["git", "-C", str(old), "show", "HEAD:" + file]))
            for message in data[1:]:
                payload = {"content": "".join(p["text"] for p in message["parts"] if p["type"] == "text")}
                for part in message["parts"]:
                    if part["type"] != "tool":
                        continue
                    inputs = dict(part["state"]["input"])
                    if "filePath" in inputs and Path(inputs["filePath"]).is_absolute():
                        inputs["filePath"] = str(workspace / Path(inputs["filePath"]).relative_to(old))
                    call, = self.tool(part["tool"], inputs)["tool_calls"]
                    payload.setdefault("tool_calls", []).append(call)
                self.steps.append(payload)
            self.original = data
        else:
            (workspace / "sovereign.verify.json").write_text(json.dumps({"success": {"build": "node --check ledger.js"}}))
            self.steps = [self.tool("glob", {"pattern": "*.js"}), self.tool("bash", {"command": "ls -F"}),
                          {"content": "I'll start by reading `ledger.js`."}]
        if mode.startswith("debug-empty"):
            if mode != "debug-empty" or not source:
                self.steps = [self.tool("read", {"filePath": "ledger.js"}), {"content": ""}]
            if mode == "debug-empty-no-receipt":
                self.task = "What is the current counter value?"
                self.steps = [{"content": ""}]
            if mode == "debug-empty-denied":
                self.permission["bash"] = {"*": "deny"}
            project = json.loads((workspace / "sovereign.verify.json").read_text())["success"]
            self.check = project.get("test") or project["build"]
        if mode.startswith("debug-opening"):
            if mode != "debug-opening" or not source:
                self.task = "Investigate the runtime behavior described in ledger.js."
                self.steps = [{"content": "Locate `ledger.js` in the current workspace."}]
            if mode == "debug-opening-explain":
                self.task = "Explain how I can locate ledger.js in the current workspace."
            if mode == "debug-opening-ask":
                self.steps = [{"content": "Should I inspect `ledger.js` before applying a fix?"}]
            if mode == "debug-opening-deny":
                self.permission["glob"] = "deny"
            self.lookup_file, = re.findall(r"`([^`]+)`", self.steps[-1]["content"])
        if mode == "debug-denied":
            self.permission["bash"]["ls -F"] = "ask"
            self.steps = [self.tool("bash", {"command": "ls -F"})]
        if mode == "debug-stop":
            self.steps = []

    @staticmethod
    def tool(name, inputs):
        return {"tool_calls": [{"function": {"name": name, "arguments": inputs}}]}

    def respond(self, body):
        messages = body["messages"]
        if not body.get("tools"):
            return {"content": "Recorded diagnostic."}, "stop"
        step = len(self.rows)
        last = messages[-1]["content"]
        reads = [m["content"] for m in messages if m.get("tool_name") == "read"]
        self.rows.append({"model": body["model"], "think": body.get("think"), "step": step + 1,
                          "policyFeedback": "Allowed registered checks:" in last, "readReceipts": len(reads)})
        if self.mode == "debug-stop":
            self.started.set()
            self.release.wait(15)
            return {"content": "I'll start by reading `ledger.js`."}, "stop"
        if step < len(self.steps):
            return self.steps[step], "stop"
        if self.mode.startswith("debug-empty"):
            last_receipt = "Your last response contained no answer or tool call after the completed native receipt:"
            if step == len(self.steps):
                assert last_receipt in last and reads, last
                permitted = "For requested verification, a permitted registered check is:"
                if self.mode == "debug-empty-denied":
                    assert permitted not in last
                else:
                    assert permitted in last and self.check in last
                if self.mode == "debug-empty-repeat":
                    return {"content": ""}, "stop"
                if self.mode == "debug-empty":
                    return self.tool("bash", {"command": self.check}), "stop"
            return {"content": self.question}, "stop"
        if self.mode == "debug-opening-repeat":
            return self.steps[-1], "stop"
        if self.mode == "debug-opening" and step == 1:
            matches = [m["content"] for m in messages if m.get("tool_name") == "glob"]
            assert any(str(self.workspace / self.lookup_file) in result for result in matches), messages[-1]
            return self.tool("read", {"filePath": str(self.workspace / self.lookup_file)}), "stop"
        if self.mode == "debug-approval" and any(m["role"] == "user" and m["content"] == self.confirm for m in messages):
            if self.target.read_text() == "export const entries = 0;\n":
                return self.tool("edit", {"filePath": str(self.target), "oldString": "entries = 0", "newString": "entries = 1"}), "stop"
            return {"content": "Applied your approved correction."}, "stop"
        return {"content": self.question}, "stop"

    def interact(self, request, session):
        def send(text):
            return request(f"/session/{session}/message", {"agent": "debug", "model": {"providerID": "ollama", "modelID": self.model},
                           "parts": [{"type": "text", "text": text}]})
        if self.mode in ("debug-stop", "debug-denied"):
            errors = []
            def run_turn():
                try:
                    send(self.task)
                except Exception as error:
                    errors.append(error)
            thread = threading.Thread(target=run_turn)
            thread.start()
            try:
                if self.mode == "debug-stop":
                    assert self.started.wait(12)
                    request(f"/session/{session}/abort", {})
                else:
                    deadline = time.monotonic() + 12
                    while time.monotonic() < deadline:
                        pending = request("/permission")
                        if pending:
                            request(f"/permission/{pending[0]['id']}/reply", {"reply": "reject"})
                            break
                        time.sleep(0.05)
                    else:
                        raise AssertionError("No explicit permission request reached the user")
            finally:
                self.release.set()
                thread.join(15)
            assert not thread.is_alive() and not errors, errors
            return
        first = send(self.task)
        if self.mode in ("debug-empty-no-receipt", "debug-empty-repeat"):
            texts = [p.get("text") for p in first["parts"] if p["type"] == "text"]
            if self.mode == "debug-empty-repeat":
                assert any("A diagnosis is still pending." in value for value in texts), texts
            else:
                assert not any(texts), texts
        elif self.mode.startswith("debug-opening-"):
            text = [p.get("text") for p in first["parts"]]
            expected = "The investigation stopped before a diagnosis was confirmed." if self.mode == "debug-opening-repeat" else self.steps[-1]["content"]
            assert expected in text, text
        else:
            assert self.question in [p.get("text") for p in first["parts"]], first["parts"]
        assert not subprocess.check_output(["git", "diff", "--name-only"], cwd=self.workspace)
        self.approval_step = len(self.rows)
        if self.mode == "debug-approval":
            send(self.confirm)

    def verify(self, messages):
        tools = [p for m in messages for p in m["parts"] if p["type"] == "tool"]
        assert self.rows and all(r["think"] is False and r["model"] == self.model for r in self.rows), self.rows
        if self.mode in ("debug-denied", "debug-stop"):
            assert len(self.rows) == 1, self.rows
            if self.mode == "debug-denied":
                assert len(tools) == 1 and tools[0]["state"]["status"] == "error"
                assert tools[0]["state"].get("metadata", {}).get("permissionDecision") != "rule-denied"
            else:
                assert not tools and any(m["info"].get("error") for m in messages)
            return
        if self.mode.startswith("debug-empty"):
            expected = {"debug-empty": (4, ["read", "bash"]), "debug-empty-repeat": (3, ["read"]),
                        "debug-empty-denied": (3, ["read"]), "debug-empty-no-receipt": (1, [])}
            total, executed = expected[self.mode]
            assert len(self.rows) == total and [p["tool"] for p in tools] == executed, (self.rows, tools)
            if self.mode == "debug-empty":
                shell = tools[-1]["state"]
                assert shell["status"] == "completed" and shell["input"]["command"] == self.check
                if hasattr(self, "original"):
                    assert self.original[-1]["info"]["finish"] == "stop" and self.original[-1]["info"]["tokens"]["output"] == 1
                    assert not any(p["type"] in ("text", "tool") for p in self.original[-1]["parts"])
            return
        if self.mode.startswith("debug-opening"):
            if self.mode in ("debug-opening-explain", "debug-opening-ask", "debug-opening-deny"):
                assert len(self.rows) == 1 and not tools, self.rows
                return
            assert tools[0]["state"]["input"] == {"path": str(self.workspace), "pattern": self.lookup_file}
            assert tools[0]["state"]["status"] == "completed"
            if self.mode == "debug-opening-repeat":
                assert len(self.rows) == 2 and [p["tool"] for p in tools] == ["glob"]
            else:
                assert len(self.rows) == 3 and [p["tool"] for p in tools] == ["glob", "read"]
                assert tools[1]["state"]["status"] == "completed" and not any(p["tool"] == "edit" for p in tools)
            return
        denied = [p for p in tools if p["tool"] == "bash" and p["state"]["status"] == "error"]
        assert denied and all(p["state"]["metadata"]["permissionDecision"] == "rule-denied" for p in denied)
        assert sum(r["policyFeedback"] for r in self.rows) == len(denied), self.rows
        assert self.approval_step == len(self.steps) + 1
        assert self.rows[self.approval_step - 1]["readReceipts"] >= 1
        read = next(p for p in reversed(tools) if p["tool"] == "read")
        assert read["state"]["status"] == "completed" and str(self.workspace) in read["state"]["input"]["filePath"]
        if hasattr(self, "original"):
            recorded_tools = [p["tool"] for m in self.original for p in m["parts"] if p["type"] == "tool"]
            assert [p["tool"] for p in tools] == [*recorded_tools, "read"]
            assert Path(read["state"]["input"]["filePath"]).name in self.steps[-1]["content"].splitlines()[-1]
        if self.mode == "debug-approval":
            assert self.target.read_text() == "export const entries = 1;\n"
            assert [p["tool"] for p in tools].count("edit") == 1
