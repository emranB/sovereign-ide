"""Regression controls for merging scoped worker files on Linux."""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


HELPER = Path(__file__).resolve().parents[2] / "src/backend/packages/kilo-sandbox/src/worker_merge.py"
spec = importlib.util.spec_from_file_location("worker_merge", HELPER)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class Merge(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        for name in ("first", "second", "context"):
            (self.root / name).write_text(name)
        self.fd = os.open(self.root, os.O_DIRECTORY)
        self.addCleanup(os.close, self.fd)
        parent = os.fstat(self.fd)
        self.base = {
            name: dict(parent=[str(parent.st_dev), str(parent.st_ino)], file=worker.identity(self.fd, name))
            for name in ("first", "second", "context", "new")
        }

    def commit(self, outputs, ok=False):
        # The process inherits the pinned workspace descriptor, as in production.
        script = (
            "import os,runpy,sys; os.dup2(int(sys.argv.pop(1)),3); "
            "sys.argv.pop(0); runpy.run_path(sys.argv[0],run_name='__main__')"
        )
        result = subprocess.run(
            [sys.executable, "-I", "-c", script, str(self.fd), str(HELPER), str(self.root)],
            pass_fds=(self.fd,),
            input=json.dumps(dict(base=self.base, outputs=outputs)),
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode == 0, ok, result.stderr)

    def test_verified_batch(self):
        self.commit({"first": "one", "new": "added"}, ok=True)
        self.assertEqual((self.root / "first").read_text(), "one")
        self.assertEqual((self.root / "new").read_text(), "added")
        self.assertEqual((self.root / "second").read_text(), "second")

    def test_stale_context(self):
        (self.root / "context").write_text("user edit")
        self.commit({"first": "worker"})
        self.assertEqual((self.root / "first").read_text(), "first")
        self.assertEqual((self.root / "context").read_text(), "user edit")

    def test_concurrent_creation(self):
        (self.root / "new").write_text("user")
        self.commit({"first": "worker", "new": "worker"})
        self.assertEqual((self.root / "new").read_text(), "user")
        self.assertEqual((self.root / "first").read_text(), "first")

    def test_scope_and_entry_types(self):
        self.commit({"unscoped": "outside grant"})
        (self.root / "new").symlink_to(self.root / "context")
        self.commit({"new": "worker"})
        (self.root / "new").unlink()
        os.link(self.root / "context", self.root / "new")
        self.commit({"new": "worker"})
        self.assertEqual((self.root / "context").read_text(), "context")

    def fault(self, name, wrapper, outputs, cancel_fd=None):
        # Preserve the runner's fd 3 while exercising the helper's fixed ABI.
        try:
            saved = os.dup(3)
        except OSError:
            saved = None
        try:
            os.dup2(self.fd, 3)
            with patch.object(worker, name, wrapper), self.assertRaises(ValueError):
                worker.merge(str(self.root), dict(base=self.base, outputs=outputs), cancel_fd=cancel_fd)
        finally:
            if saved is None:
                os.close(3)
            else:
                os.dup2(saved, 3)
                os.close(saved)

    def test_staged_digest_is_bound_to_approved_content(self):
        identity = worker.identity

        def modified(fd, leaf):
            if leaf.startswith(".sovereign-worker-"):
                (self.root / leaf).write_text("changed after capture")
            return identity(fd, leaf)

        self.fault("identity", modified, {"first": "worker"})
        self.assertEqual((self.root / "first").read_text(), "first")

    def test_conflict_rolls_back_other_independent_entries(self):
        move = worker.move

        def changed(fd, old, new, flag):
            move(fd, old, new, flag)
            if new == "new":
                (self.root / new).write_text("concurrent edit")

        self.fault("move", changed, {"first": "worker", "second": "worker", "new": "added"})
        for name in ("first", "second"):
            self.assertEqual((self.root / name).read_text(), name)
        self.assertEqual((self.root / "new").read_text(), "concurrent edit")

    def test_stop_during_first_exchange_rolls_back_the_complete_batch(self):
        reader, writer = os.pipe()
        self.addCleanup(os.close, reader)
        self.addCleanup(os.close, writer)
        move = worker.move

        def stop_after_exchange(fd, old, new, flag):
            move(fd, old, new, flag)
            if new == "first":
                self.assertEqual((self.root / "first").read_text(), "worker")
                os.write(writer, b"stop")

        self.fault("move", stop_after_exchange, {"first": "worker", "second": "worker"}, cancel_fd=reader)
        self.assertEqual((self.root / "first").read_text(), "first")
        self.assertEqual((self.root / "second").read_text(), "second")
        self.assertFalse(list(self.root.glob(".sovereign-worker-*")))


if __name__ == "__main__":
    unittest.main()
