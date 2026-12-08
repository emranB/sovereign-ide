"""Regression controls for production benchmark index receipts."""
import json
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch

runner = runpy.run_path(str(Path(__file__).resolve().parents[2] / "tools/benchmarks/run-ubuntu.py"))
finish = runner["finish_index"]


class IndexReceipt(unittest.TestCase):
    def test_terminal_log_waits_for_same_session_without_inventing_a_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "backend.log"
            other = 'message="sovereign verified" session.id=ses_other checkpoint=x\n'
            target = 'message="sovereign verified" session.id=ses_test checkpoint=y\n'
            log.write_text(other)
            with patch("time.sleep", side_effect=lambda _: log.write_text(other + target)) as poll:
                self.assertEqual(runner["wait_for_terminal_log"](log, "ses_test"), other + target)
                poll.assert_called_once()
            log.write_text(other)
            self.assertEqual(runner["wait_for_terminal_log"](log, "ses_test", 0), other)

    def test_production_session_requires_ready_vectors(self):
        for final, vectors, reason in [("Complete", True, None), ("Complete", False, "no-vector-data"),
                                       ("Error", True, "error"), ("Disabled", False, "disabled"),
                                       ("In Progress", True, "idle-timeout")]:
            with self.subTest(state=final, vectors=vectors), tempfile.TemporaryDirectory() as tmp:
                directory = Path(tmp)
                calls = []
                statuses = iter(["In Progress", final])
                if vectors:
                    file = directory / "state/kilo/indexing/lancedb/workspace-one/vector.lance/data/part.lance"
                    file.parent.mkdir(parents=True)
                    file.write_bytes(b"fixture")

                def request(path, body=None, method=None):
                    calls.append(path)
                    if path == "/indexing/status":
                        return {"state": next(statuses)}
                    if path == "/session":
                        self.assertTrue(json.loads((directory / "indexing-start.json").read_text())["passed"])
                        return {"id": "ready"}

                with patch("time.sleep"), patch("time.monotonic", side_effect=[0, 181]):
                    if reason:
                        with self.assertRaises(RuntimeError):
                            runner["start_session"](request, directory, True)
                    else:
                        self.assertEqual(runner["start_session"](request, directory, True), "ready")
                expected = ["/indexing/consent", "/indexing/status", "/indexing/status"]
                self.assertEqual(calls, expected if reason else expected + ["/session"])
                self.assertEqual(json.loads((directory / "indexing-start.json").read_text()).get("reason"), reason)

    def test_evidence_belongs_to_selected_store(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            def file(family, table):
                path = directory / "state/kilo/indexing" / family / f"lancedb/workspace-fixture/{table}.lance/data/part.lance"
                path.parent.mkdir(parents=True)
                path.write_bytes(b"fixture")

            def grade(state="Complete"):
                return finish(lambda _: {"state": state}, directory)

            file("", "vector")
            file("qwen", "vector")
            self.assertTrue(grade()["passed"])
            (directory / "routing.json").write_text(json.dumps({"suite": "gemma"}))
            file("gemma", "metadata")
            self.assertFalse(grade()["passed"])
            file("gemma", "vector")
            self.assertEqual(grade()["vectorFiles"], 1)
            self.assertTrue(grade()["passed"])
            self.assertFalse(grade("Error")["passed"])


if __name__ == "__main__":
    unittest.main()
