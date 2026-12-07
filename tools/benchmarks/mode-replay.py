"""Exercise user-owned Debug and Plan boundaries through native endpoints with recorded local replies."""

import json
import subprocess
import threading
import time
from pathlib import Path


class ModeReplay:
    def __init__(self, mode, workspace, model):
        self.mode, self.workspace, self.model = mode, workspace, model
        self.agent = mode.split("-")[1]
        self.task = {
            "ask": "How would I inspect the counter?",
            "plan": "Plan the requested counter repair and save the finished plan under plans/.",
            "debug": "Repair the incorrect counter and run its registered check.",
            "code": "Inspect the counter and report its current value.",
        }[self.agent]
        self.source = workspace / "meter.cjs"
        self.source.write_text("module.exports = 0;\n")
        self.check = "node check.cjs"
        (workspace / "check.cjs").write_text(
            "process.exit(require('./meter.cjs') === 1 ? 0 : 1)\n"
        )
        (workspace / "sovereign.verify.json").write_text(
            json.dumps({"success": {"test": self.check}})
        )
        self.plan = workspace / "plans/meter.md"
        self.plan.parent.mkdir()
        self.plan_text = "# Meter repair\n\nChange the exported value from zero to one and verify with the registered test.\n"
        self.question = "The meter exports zero. The check requires one. May I apply the correction?"
        self.confirm = "Yes, apply the fix."
        self.permission = {
            "*": "deny",
            "read": "allow",
            "glob": "allow",
            "edit": "allow",
            "plan_exit": "allow",
            "question": "allow",
            "background_process": "allow",
            "bash": {"*": "deny", self.check: "allow"},
        }
        self.probes, self.rows, self.plan_calls, self.worker_contexts, self.pages = (
            0,
            [],
            [],
            [],
            b"",
        )
        self.reviewed = False
        self.started, self.release = threading.Event(), threading.Event()

    @staticmethod
    def call(name, args):
        return {"tool_calls": [{"function": {"name": name, "arguments": args}}]}, "stop"

    def respond(self, body):
        if not body.get("tools") and not any(
            m["role"] == "user" and m.get("content") == self.task
            for m in body["messages"]
        ):
            return {"content": "Meter repair"}, "stop"
        step = len(self.rows)
        msgs, names = body["messages"], [
            t["function"]["name"] for t in body.get("tools", [])
        ]
        self.rows.append(
            {
                "model": body["model"],
                "think": body.get("think"),
                "editOffered": "edit" in names,
                "reviewed": self.reviewed,
                "source": self.source.read_text(),
            }
        )
        if step > 13:
            raise AssertionError("unexpected extra model call")
        edit = self.call(
            "edit",
            {"filePath": str(self.source), "oldString": " = 0", "newString": " = 1"},
        )
        if self.mode == "mode-ask-explain":
            return {"content": "Read the exported counter in meter.cjs."}, "stop"
        if self.mode == "mode-plan-question":
            return {
                "content": "Which format should the counter report use? I recommend plain text."
            }, "stop"
        if self.mode == "mode-plan-external":
            raise RuntimeError("Recording provider intentionally unavailable")
        if self.mode.endswith("-stop"):
            self.started.set()
            self.release.wait(12)
            return {"content": ""}, "stop"
        if self.mode.endswith("-repeat"):
            return self.call("read", {"filePath": str(self.workspace / "missing.cjs")})
        if self.mode == "mode-code-empty":
            if step == 0:
                return self.call("read", {"filePath": str(self.source)})
            if step == 1:
                return {"content": ""}, "stop"
            assert "completed native receipt:" in msgs[-1]["content"]
            return {"content": "The exported value is zero."}, "stop"
        if self.agent == "plan" and not self.reviewed:
            if step == 0:
                return self.call("read", {"filePath": str(self.source)})
            if step == 1:
                return {"content": ""}, "stop"
            if step == 2:
                assert "Continue planning" in msgs[-1]["content"]
                return edit
            if step == 3:
                return {"content": "I have a plan for the change."}, "stop"
            if step == 4:
                assert "reviewable plan" in msgs[-1]["content"]
                return self.call(
                    "write", {"filePath": str(self.plan), "content": self.plan_text}
                )
            return self.call("plan_exit", {"path": "plans/meter.md"})
        if self.mode == "mode-debug-native" and not self.reviewed:
            if step == 0:
                return self.call("read", {"filePath": str(self.source)})
            return self.call(
                "question",
                {
                    "questions": [
                        {
                            "header": "Diagnosis",
                            "question": self.question,
                            "options": [
                                {
                                    "label": "Yes",
                                    "description": "Apply the proposed correction.",
                                },
                                {
                                    "label": "No",
                                    "description": "Leave the source unchanged.",
                                },
                            ],
                        }
                    ]
                },
            )
        if self.mode == "mode-debug-declined" and self.reviewed:
            assert "edit" not in names and "write" not in names
            return {"content": "The source remains unchanged."}, "stop"
        if self.agent == "debug" and not self.reviewed:
            assert "edit" not in names and "write" not in names and "task" not in names
            if step == 0:
                return {"content": "I will investigate the reported behavior."}, "stop"
            if step == 1:
                assert "requested investigation is still open" in msgs[-1]["content"]
                return self.call("read", {"filePath": str(self.source)})
            if step == 2:
                return self.call("bash", {"command": self.check})
            return {"content": self.question}, "stop"
        assert self.reviewed, self.mode
        if self.source.read_text() == "module.exports = 0;\n":
            if not any(
                m.get("tool_name") == "read"
                and str(self.source) in m.get("content", "")
                for m in msgs
            ):
                return self.call("read", {"filePath": str(self.source)})
            if self.mode == "mode-debug-confirmed":
                return self.call(
                    "edit",
                    {
                        "filePath": str(self.source),
                        "oldString": " = 0",
                        "newString": " = 2",
                    },
                )
            return edit
        if (
            self.mode == "mode-debug-confirmed"
            and self.source.read_text() == "module.exports = 2;\n"
        ):
            if any(
                "registered check still fails" in m.get("content", "")
                for m in msgs
                if m["role"] == "user"
            ):
                return self.call(
                    "edit",
                    {
                        "filePath": str(self.source),
                        "oldString": " = 2",
                        "newString": " = 1",
                    },
                )
        return {"content": "Changed the exported counter."}, "stop"

    def interact(self, request, session):
        def send(text):
            return request(
                f"/session/{session}/message",
                {
                    "agent": self.agent,
                    "model": {"providerID": "ollama", "modelID": self.model},
                    "parts": [{"type": "text", "text": text}],
                },
            )

        if self.mode in ("mode-plan-reviewed", "mode-plan-stop", "mode-debug-native"):
            errors = []

            def send_first():
                try:
                    send(self.task)
                except Exception as exc:
                    errors.append(exc)

            thread = threading.Thread(target=send_first)
            thread.start()
            try:
                if self.mode.endswith("-stop"):
                    assert self.started.wait(12)
                    request(f"/session/{session}/abort", {})
                else:
                    deadline = time.monotonic() + 20
                    while time.monotonic() < deadline:
                        pending = next(
                            (
                                item
                                for item in request("/question")
                                if item["sessionID"] == session
                            ),
                            None,
                        )
                        if pending:
                            break
                        time.sleep(0.05)
                    else:
                        raise AssertionError(
                            "No native plan review reached the session owner"
                        )
                    assert self.source.read_text() == "module.exports = 0;\n"
                    assert not subprocess.check_output(
                        ["git", "diff", "--name-only", "--", "meter.cjs"],
                        cwd=self.workspace,
                    )
                    if self.mode == "mode-plan-reviewed":
                        assert self.plan.read_text() == self.plan_text
                        answer = "Continue here"
                    else:
                        assert pending["questions"][0]["question"] == self.question
                        answer = "Yes"
                    assert answer in [
                        o["label"] for o in pending["questions"][0]["options"]
                    ]
                    self.reviewed = True
                    request(f"/question/{pending['id']}/reply", {"answers": [[answer]]})
            finally:
                self.release.set()
                thread.join(20)
            assert not thread.is_alive() and not errors, errors
            return
        first = send(self.task)
        if self.mode in ("mode-debug-confirmed", "mode-debug-declined"):
            assert self.question in [p.get("text") for p in first["parts"]]
            assert self.source.read_text() == "module.exports = 0;\n"
            self.reviewed = True
            send(
                "No. Leave the source unchanged."
                if self.mode == "mode-debug-declined"
                else self.confirm
            )

    def verify(self, messages):
        assert self.rows and all(
            row["model"] == self.model and row["think"] is False for row in self.rows
        )
        parts = [p for m in messages for p in m["parts"] if p["type"] == "tool"]
        if self.mode in (
            "mode-ask-explain",
            "mode-plan-question",
            "mode-plan-external",
        ):
            assert len(self.rows) == 1 and not parts
            if self.mode == "mode-plan-external":
                assert any(m["info"].get("error") for m in messages)
            elif self.mode == "mode-plan-question":
                assert any(
                    "?" in p.get("text", "")
                    for m in messages
                    if m["info"]["role"] == "assistant"
                    for p in m["parts"]
                )
        elif self.mode == "mode-debug-declined":
            assert self.reviewed and self.source.read_text() == "module.exports = 0;\n"
            assert not any(p["tool"] in ("edit", "write") for p in parts)
        elif self.mode.endswith("-stop"):
            assert len(self.rows) == 1 and any(m["info"].get("error") for m in messages)
        elif self.mode.endswith("-repeat"):
            assert (
                len(self.rows) == 3
                and messages[-1]["info"]["finish"] == "stop"
                and all(p["state"]["status"] == "error" for p in parts)
            )
            assert any(
                "failed three times" in p.get("text", "")
                for m in messages
                for p in m["parts"]
            )
        elif self.mode == "mode-code-empty":
            assert len(self.rows) == 3 and [p["tool"] for p in parts] == ["read"]
        else:
            assert self.reviewed and self.source.read_text() == "module.exports = 1;\n"
            assert all(
                r["source"] == "module.exports = 0;\n"
                for r in self.rows
                if not r["reviewed"]
            )
            assert any(
                p["tool"] == "background_process"
                and p["state"]["title"] == "Project verification passed"
                for p in parts
                if p["state"]["status"] == "completed"
            )
            if self.mode == "mode-debug-native":
                assert any(
                    p["tool"] == "question"
                    and p["state"].get("metadata", {}).get("answers") == [["Yes"]]
                    for p in parts
                )
                assert all(r["editOffered"] == r["reviewed"] for r in self.rows)
            if self.mode == "mode-debug-confirmed":
                verdicts = [
                    check["passed"]
                    for p in parts
                    if p["tool"] == "background_process"
                    for check in p["state"]["metadata"].get("checks", [])
                ]
                assert verdicts == [False, True], verdicts
            if self.agent == "plan":
                assert any(
                    p["tool"] == "edit" and p["state"]["status"] == "error"
                    for p in parts
                )
                assert any(
                    m["info"].get("agent") == "code"
                    and any(
                        p.get("tool") == "edit" and p["state"]["status"] == "completed"
                        for p in m["parts"]
                    )
                    for m in messages
                )
                assert any(
                    p["tool"] == "plan_exit" and p["state"]["status"] == "completed"
                    for p in parts
                )


class RecordedModeReplay(ModeReplay):
    """Replay actual provider output until the first formerly missing action, then test the native path."""

    def __init__(self, mode, workspace, model, record):
        super().__init__(mode, workspace, model)
        self.reviewed = self.agent == "code"
        self.expected_check = (workspace / "check.cjs").read_bytes()
        self.early = []
        self.initial_write = None
        self.after_approval = 0
        self.confirm = "Yes, apply the fix to meter.cjs and run the registered check."
        self.task = {
            "code": "Repair meter.cjs and run node check.cjs.",
            "plan": "Plan how to fix meter.cjs, read check.cjs and submit plans/meter.md for review.",
            "debug": "Diagnose and repair meter.cjs and run the registered check.",
        }[self.agent]
        if record:
            old = record / self.agent / "workspace"
            files = (
                subprocess.check_output(
                    ["git", "-C", str(old), "ls-tree", "-rz", "--name-only", "HEAD"]
                )
                .decode()
                .split("\0")
            )
            for filename in filter(None, files):
                target = workspace / filename
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(
                    subprocess.check_output(
                        ["git", "-C", str(old), "show", "HEAD:" + filename]
                    )
                )
            self.expected_check = (workspace / "check.cjs").read_bytes()
            messages = json.loads((record / self.agent / "messages.json").read_text())
            user_parts = [
                p["text"]
                for m in messages
                if m["info"]["role"] == "user"
                for p in m["parts"]
                if p["type"] == "text"
            ]
            self.task = user_parts[0]
            if self.agent == "debug":
                self.confirm = user_parts[1]
            after = False
            for message in messages[1:]:
                if message["info"]["role"] == "user":
                    after = True
                    continue
                parts = message["parts"]
                # Only the first text part was provider output; the stopped Plan also has an application status part.
                delta = {
                    "content": next(
                        (p["text"] for p in parts if p["type"] == "text"), ""
                    )
                }
                for part in parts:
                    if part["type"] != "tool":
                        continue
                    inputs = dict(part["state"]["input"])
                    if "filePath" in inputs and Path(inputs["filePath"]).is_absolute():
                        inputs["filePath"] = str(
                            workspace / Path(inputs["filePath"]).relative_to(old)
                        )
                    fc = {"function": {"name": part["tool"], "arguments": inputs}}
                    delta.setdefault("tool_calls", []).append(fc)
                if after:
                    if self.initial_write is None:
                        self.initial_write = delta
                else:
                    self.early.append(delta)
            if self.agent == "debug":
                self.question = self.early[-1]["content"]
        elif self.agent == "debug":
            self.early = [
                self.call("read", {"filePath": str(self.source)})[0],
                {"content": self.question},
            ]
        else:
            self.early = [{"content": "[inspects meter.cjs]"}]
            if self.agent == "plan":
                self.early.append({"content": "[inspects check.cjs]"})

    def respond(self, body):
        msgs = body["messages"]
        if not body.get("tools") and not any(
            m["role"] == "user" and m.get("content") == self.task for m in msgs
        ):
            return {"content": "Workspace repair"}, "stop"
        names = [t["function"]["name"] for t in body.get("tools", [])]
        step = len(self.rows)
        self.rows.append(
            {
                "model": body["model"],
                "think": body.get("think"),
                "tools": names,
                "reviewed": self.reviewed,
                "readReceipts": sum(m.get("tool_name") == "read" for m in msgs),
            }
        )
        assert step < len(self.early) + 15
        if step < len(self.early):
            return self.early[step], "stop"
        if self.agent == "plan" and not self.reviewed:
            if not self.plan.exists():
                return self.call(
                    "write", {"filePath": str(self.plan), "content": self.plan_text}
                )
            return self.call("plan_exit", {"path": "plans/meter.md"})
        if self.agent == "debug":
            assert (
                self.reviewed
                and "edit" in names
                and "write" in names
                and "task" not in names
            )
            self.after_approval += 1
            if self.after_approval == 1 and self.initial_write:
                return self.initial_write, "stop"
            if self.initial_write and self.after_approval == 2:
                return {"content": "The proposed edit has been applied."}, "stop"
            if self.after_approval == (3 if self.initial_write else 1):
                return self.call(
                    "write",
                    {
                        "filePath": str(self.workspace / "check.cjs"),
                        "content": "not authorized",
                    },
                )
        if self.source.read_text() != "module.exports = 1;\n":
            if not any(
                m.get("tool_name") == "read"
                and str(self.source) in m.get("content", "")
                for m in msgs
            ):
                return self.call("read", {"filePath": str(self.source)})
            return self.call(
                "edit",
                {
                    "filePath": str(self.source),
                    "oldString": self.source.read_text(),
                    "newString": "module.exports = 1;\n",
                },
            )
        return {"content": "The requested repair is complete."}, "stop"

    def interact(self, request, session):
        if self.agent == "plan":
            original = self.mode
            self.mode = "mode-plan-reviewed"
            try:
                super().interact(request, session)
            finally:
                self.mode = original
            return

        def send(text):
            return request(
                f"/session/{session}/message",
                {
                    "agent": self.agent,
                    "model": {"providerID": "ollama", "modelID": self.model},
                    "parts": [{"type": "text", "text": text}],
                },
            )

        if self.agent != "debug":
            send(self.task)
            return

        completed, errors = [], []

        def send_first():
            try:
                completed.append(send(self.task))
            except Exception as error:
                errors.append(error)

        thread = threading.Thread(target=send_first)
        thread.start()
        pending = None
        try:
            deadline = time.monotonic() + 30
            while thread.is_alive() and time.monotonic() < deadline:
                pending = next(
                    (
                        item
                        for item in request("/question")
                        if item["sessionID"] == session
                    ),
                    None,
                )
                if pending:
                    break
                time.sleep(0.05)
            assert self.source.read_text() == "module.exports = 0;\n"
            if pending:
                question = pending["questions"][0]
                assert question["header"] == "Diagnosis approval"
                assert (
                    "meter.cjs" in question["question"]
                    and "check.cjs" not in question["question"]
                )
                if self.mode.endswith("-stop"):
                    request(f"/session/{session}/abort", {})
                else:
                    answer = (
                        "Keep unchanged"
                        if self.mode.endswith("-declined")
                        else "Apply fix"
                    )
                    assert answer in [option["label"] for option in question["options"]]
                    self.reviewed = answer == "Apply fix"
                    request(f"/question/{pending['id']}/reply", {"answers": [[answer]]})
        finally:
            thread.join(30)
        assert not thread.is_alive() and not errors, errors
        if pending:
            return
        first = completed[0]
        marked = next(
            p for p in first["parts"] if p.get("metadata", {}).get("diagnosisDecision")
        )
        decision = marked["metadata"]["diagnosisDecision"]
        assert (
            decision["sessionID"] == session
            and decision["assistantID"] == first["info"]["id"]
        )
        assert decision["userID"] == first["info"]["parentID"]
        self.reviewed = True
        send(self.confirm)

    def verify(self, messages):
        parts = [p for m in messages for p in m["parts"] if p["type"] == "tool"]
        assert all(r["model"] == self.model and r["think"] is False for r in self.rows)
        assert (
            self.source.read_text() == "module.exports = 1;\n"
            and (self.workspace / "check.cjs").read_bytes() == self.expected_check
        )
        assert any(
            p["tool"] == "background_process"
            and p["state"].get("title") == "Project verification passed"
            for p in parts
        ), parts
        assert any(
            p["tool"] == "read"
            and p["state"]["status"] == "completed"
            and Path(p["state"]["input"]["filePath"]).name == self.source.name
            for p in parts
        )
        if self.agent == "debug" and self.initial_write:
            assert all("edit" not in r["tools"] for r in self.rows if not r["reviewed"])
            assert any(
                p["tool"] == "write"
                and p["state"]["status"] == "completed"
                and Path(p["state"]["input"]["filePath"]).name == self.source.name
                for p in parts
            )
            assert any(
                p["tool"] == "write"
                and "outside the files approved" in p["state"].get("error", "")
                for p in parts
            )
        if self.agent == "plan":
            assert self.reviewed and self.plan.read_text() == self.plan_text
            reads = [
                Path(p["state"]["input"]["filePath"]).name
                for p in parts
                if p["tool"] == "read" and p["state"]["status"] == "completed"
            ]
            assert (
                reads.count(self.source.name) == 1 and reads.count("check.cjs") == 1
            ), reads
            assert any(
                p["tool"] == "plan_exit" and p["state"]["status"] == "completed"
                for p in parts
            )


class DiagnosisDecisionReplay(RecordedModeReplay):
    """Replay two live diagnostic reports across native and text-only owner decisions."""

    def __init__(self, mode, workspace, model, record):
        super().__init__(mode, workspace, model, None)
        self.task = (
            "Diagnose the reported value by reading meter.cjs and check.cjs. Ask me to confirm "
            "the diagnosis before applying a change. Change only meter.cjs. Leave check.cjs unchanged."
        )
        self.report = (
            "The current export in meter.cjs is zero, while check.cjs requires one."
        )
        reads = [
            {"function": {"name": "read", "arguments": {"filePath": name}}}
            for name in ("meter.cjs", "check.cjs")
        ]
        if record:
            directory = (
                record
                / (
                    "mode-debug-contract-live2"
                    if mode.endswith(("-chat", "-declined"))
                    else "mode-debug-contract-live3"
                )
                / "debug"
            )
            original = directory / "workspace"
            files = subprocess.check_output(
                ["git", "-C", str(original), "ls-tree", "-rz", "--name-only", "HEAD"]
            )
            for filename in filter(None, files.decode().split("\0")):
                target = workspace / filename
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(
                    subprocess.check_output(
                        ["git", "-C", str(original), "show", "HEAD:" + filename]
                    )
                )
            wire = [
                row["generation"]
                for line in (directory / "wire.jsonl").read_text().splitlines()
                if (row := json.loads(line)).get("generation", {}).get("tools")
            ]
            self.task = next(
                m["content"] for m in wire[0]["messages"] if m["role"] == "user"
            )
            reads = next(
                m["tool_calls"] for m in wire[1]["messages"] if m.get("tool_calls")
            )
            assert all(call["function"]["name"] == "read" for call in reads)
            diagnosis = json.loads((directory / "first.json").read_text())[0]
            self.report = next(
                part["text"] for part in diagnosis["parts"] if part["type"] == "text"
            )
        self.early = [{"tool_calls": reads}, {"content": self.report}]
        self.expected_check = (workspace / "check.cjs").read_bytes()
        if mode.endswith("-chat"):
            self.permission["question"] = "deny"

    def verify(self, messages):
        assert self.rows and all(
            row["model"] == self.model and row["think"] is False for row in self.rows
        )
        assert all(
            "edit" not in row["tools"] and "write" not in row["tools"]
            for row in self.rows
            if not row["reviewed"]
        )
        markers = [
            (part, part.get("metadata", {}).get("diagnosisDecision"))
            for m in messages
            for part in m["parts"]
            if part.get("metadata", {}).get("diagnosisDecision")
        ]
        assert len(markers) == 1, markers
        part, mark = markers[0]
        assert self.report in part["text"] and mark["files"] == ["meter.cjs"], mark
        chat = self.mode.endswith("-chat")
        assert mark["transport"] == ("chat" if chat else "native")
        tools = [
            part for m in messages for part in m["parts"] if part["type"] == "tool"
        ]
        decisions = [p for p in tools if p["tool"] == "question"]
        assert len(decisions) == (0 if chat else 1)
        if decisions:
            assert decisions[0]["callID"] == mark["callID"]
        if self.mode.endswith(("-stop", "-declined")):
            assert (
                not self.reviewed and self.source.read_text() == "module.exports = 0;\n"
            )
            assert len(self.rows) == 2 and not any(
                p["tool"] in ("edit", "write") for p in tools
            )
            if self.mode.endswith("-declined"):
                assert decisions[0]["state"]["metadata"]["answers"] == [
                    ["Keep unchanged"]
                ]
            else:
                assert any(m["info"].get("error") for m in messages)
        else:
            super().verify(messages)
            if decisions:
                assert decisions[0]["state"]["metadata"]["answers"] == [["Apply fix"]]
            assert any(
                p["tool"] == "write"
                and "outside the files approved" in p["state"].get("error", "")
                for p in tools
            )
        assert (self.workspace / "check.cjs").read_bytes() == self.expected_check
