"""Exercise unattended approvals through the fixture runner with a blocked turn."""
import json
import hashlib
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
from threading import Event
import unittest

runner = runpy.run_path(str(Path(__file__).resolve().parents[2] / "tools/benchmarks/run-ubuntu.py"))


class FixtureDecisions(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.workspace = self.directory / "workspace"
        self.workspace.mkdir()
        self.target = self.workspace / "implementation.py"
        self.target.touch()
        self.allowed = {self.target.name}
        self.checks = {"python -m unittest smoke"}
        self.link = {"messageID": "assistant", "callID": "call"}
        self.part = {"type": "tool", "tool": "write", "callID": "call",
                     "state": {"status": "running", "input": {"filePath": str(self.target)}}}
        self.history = [{"info": {"role": "assistant", "id": "assistant"}, "parts": [self.part]}]
        self.question = {"id": "q", "sessionID": "s", "tool": self.link, "blocking": True, "questions": [{
            "header": "Filesystem target", "custom": False,
            "question": f"Authorize write on {self.target} for this call?",
            "options": [{"label": "Authorize this target"}, {"label": "Deny"}]}]}
        command, = self.checks
        self.check = {"id": "p", "sessionID": "s", "tool": self.link, "permission": "bash",
                      "patterns": [command], "metadata": {"command": command, "workdir": str(self.workspace),
                                                          "confinement": "read-only workspace"}}

    def decide(self, kind, pending):
        return runner["fixture_decision"](pending, kind, self.history, self.workspace, self.allowed, self.checks)

    def test_sqlite_schema_approval_binds_the_exact_data_only_plan(self):
        command, = self.checks
        plan = {"version": 2, "constraints": [{"table": "items", "column": "amount", "kind": "nonnegative"}]}
        self.part["tool"] = "bash"
        self.part["state"]["input"] = {"command": command, "sqliteSchema": plan}
        self.check["metadata"].update(confinement="read-only source and disposable SQLite snapshots", sqliteSchema=plan)
        self.assertTrue(self.decide("permission", self.check))
        self.check["metadata"]["sqliteSchema"] = {"version": 1, "constraints": []}
        self.assertFalse(self.decide("permission", self.check))
        self.check["metadata"]["sqliteSchema"] = plan
        plan["unsupportedCli"] = {"file": self.target.name, "version": 3}
        self.assertTrue(self.decide("permission", self.check))
        plan["unsupportedCli"]["repeatNoop"] = True
        self.assertTrue(self.decide("permission", self.check))
        plan["unsupportedCli"]["repeatNoop"] = 1
        self.assertFalse(self.decide("permission", self.check))
        del plan["unsupportedCli"]["repeatNoop"]
        plan["unsupportedCli"]["file"] = "../implementation.py"
        self.assertFalse(self.decide("permission", self.check))
        plan["unsupportedCli"]["file"] = self.target.name
        plan["unsupportedCli"]["version"] = 4
        self.assertFalse(self.decide("permission", self.check))
        del plan["unsupportedCli"]
        plan["constraints"][0]["column"] = "amount; DROP TABLE items"
        self.assertFalse(self.decide("permission", self.check))

    def test_private_candidates_require_bound_source_and_prior_registered_check(self):
        command, = self.checks
        token = "e4a93886-d240-4139-9d0c-c61e91aa20a1"
        self.part["tool"] = "bash"
        self.part["state"]["input"] = {"command": command, "candidateCheck": token}
        self.check["metadata"].update(confinement="private source copies and registered public checks",candidateCheck=token,
                                      originalOnly=True,disableAlways=True,alternatives={"file":self.target.name,
                                      "baseHash":hashlib.sha256(b"").hexdigest(),"count":2})
        self.assertFalse(self.decide("permission",self.check))
        prior={"type":"tool","tool":"bash","state":{"status":"completed","input":{"command":command}}}
        self.history[0]["parts"].append(prior)
        self.assertTrue(self.decide("permission",self.check))
        self.check["metadata"]["traceMissingException"] = True
        self.assertFalse(self.decide("permission",self.check))
        prior["state"]["output"] = "AssertionError: ValueError not raised\n"
        self.assertTrue(self.decide("permission",self.check))
        self.check["metadata"].pop("traceMissingException")
        self.target.write_text("changed")
        self.assertFalse(self.decide("permission",self.check))
        self.target.write_text("")
        self.check["metadata"]["alternatives"]["file"] = "../implementation.py"
        self.assertFalse(self.decide("permission",self.check))

    def test_write_is_bound_to_native_call_and_exact_fixture_file(self):
        self.assertTrue(self.decide("question", self.question))
        self.assertFalse(self.decide("question", dict(self.question, tool=dict(self.link, callID="other"))))
        self.assertFalse(self.decide("question", dict(self.question, questions=self.question["questions"] * 2)))
        self.part["tool"] = "question"
        self.assertFalse(self.decide("question", self.question))
        self.part["tool"] = "write"
        self.part["state"]["status"] = "completed"
        self.assertFalse(self.decide("question", self.question))
        self.part["state"]["status"] = "running"
        self.part["state"]["input"]["filePath"] = "../outside"
        self.assertFalse(self.decide("question", self.question))
        self.part["state"]["input"]["filePath"] = str(self.target)
        self.target.unlink()
        outside = self.directory / "other"
        outside.touch()
        self.target.symlink_to(outside)
        self.assertFalse(self.decide("question", self.question))

    def test_native_edit_permission_matches_bound_target(self):
        edit = dict(self.check, permission="edit", patterns=[self.target.name],
                    metadata={"filepath": str(self.target), "operation": "write"})
        self.assertTrue(self.decide("permission", edit))
        self.assertFalse(self.decide("permission", dict(edit, patterns=["*"])))
        self.assertFalse(self.decide("permission", dict(edit, metadata={"filepath": str(self.target), "operation": "unlink"})))

    def test_confined_command_bound_to_original_manifest(self):
        self.part.update(tool="bash", state={"status": "running", "input": {"command": self.check["patterns"][0]}})
        self.assertTrue(self.decide("permission", self.check))
        for field, value in (("workdir", "/"), ("confinement", "unconfined"), ("command", "npm install")):
            changed = dict(self.check, metadata=dict(self.check["metadata"], **{field: value}))
            self.assertFalse(self.decide("permission", changed))
        self.assertFalse(self.decide("permission", dict(self.check, patterns=["*"])))

    def test_turn_services_only_own_session_and_releases_blocked_requests(self):
        route = "/session/s/message"
        finished = Event()
        calls = []

        def request(path, body=None, timeout=None):
            if path == route and body is not None:
                if not finished.wait(5):
                    raise TimeoutError("pending question or permission blocked the turn")
                return "done"
            if path == route:
                return self.history
            if path == "/question":
                return [dict(self.question, id="foreign", sessionID="other"), self.question]
            if path == "/permission":
                return [self.check]
            calls.append((path, body))
            if path == "/question/q/reply":
                self.part.update(tool="bash", state={"status": "running", "input": {"command": self.check["patterns"][0]}})
            if path == "/permission/p/reply":
                finished.set()
            return True
        self.assertEqual(runner["submit_fixture"](request, "s", {}, self.directory, self.allowed, self.checks), "done")
        self.assertEqual(calls, [("/question/q/reply", {"answers": [["Authorize this target"]]}),
                                 ("/permission/p/reply", {"reply": "once"})])
        decisions = list(map(json.loads, (self.directory / "decisions.jsonl").read_text().splitlines()))
        self.assertEqual([(d["kind"], d["allowed"]) for d in decisions], [("question", True), ("permission", True)])

    def test_compiled_workspace_backend_requires_adjacent_helper(self):
        binary = self.directory / "kilo"
        binary.touch()
        mode = {"SOVEREIGN_AGENT_MODE": "native"}
        with self.assertRaisesRegex(RuntimeError, "workspace.py"):
            runner["check_workspace_runtime"](binary, mode)
        runner["check_workspace_runtime"](binary, {})
        runner["check_workspace_runtime"](self.directory, mode)
        (self.directory / "workspace.py").touch()
        runner["check_workspace_runtime"](binary, mode)


if __name__ == "__main__":
    unittest.main()
