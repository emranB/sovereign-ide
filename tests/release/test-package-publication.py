"""Check the Linux development publisher against stale and hostile output."""

import os
import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

PUBLISHER = Path(__file__).resolve().parents[2] / "src/backend/packages/kilo-sandbox/src/package_publish.py"


class Publication(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.live, self.output, self.base, self.grant, self.cache = [
            self.root / d for d in ("app", "result", "base", "grant", "cache")
        ]
        for d in (self.live, self.output, self.base, self.grant, self.cache):
            d.mkdir()
        self.sibling = self.root / "outside"
        self.sibling.write_text("preserve")

    def phase(self, phase, action, expect=True):
        # bash assigns explicit inherited descriptors with no dependency on
        # the caller's open file numbering.
        raw = subprocess.run(
            [
                "bash",
                "-c",
                'exec "$1" -I "$2" "$3" "$4" "$5" 3<"$6" 4<"$5" 5<"$7" 6<"$8" 7<"$9"',
                "publish",
                sys.executable,
                PUBLISHER,
                phase,
                action,
                self.live,
                self.output,
                self.base,
                self.grant,
                self.cache,
            ],
            capture_output=True,
        )
        if expect is not None:
            self.assertEqual(raw.returncode == 0, expect, raw.stderr)
        self.assertEqual(self.sibling.read_text(), "preserve")
        return raw

    def publish(self, action="create", expect=True):
        self.grant.joinpath("grant.json").unlink(missing_ok=True)
        capture = self.phase("capture", action, None)
        if capture.returncode:
            self.assertFalse(expect, capture.stderr)
            return
        self.phase("publish", action, expect)

    def test_publish(self):
        (self.output / "ordinary").write_text("ok")
        self.publish()
        self.assertEqual((self.live / "ordinary").read_text(), "ok")

    def test_links_and_specials(self):
        for kind in ("symlink", "hardlink", "fifo"):
            with self.subTest(kind):
                entry = self.output / "generated"
                if kind == "symlink":
                    entry.symlink_to(self.sibling)
                elif kind == "hardlink":
                    os.link(self.sibling, entry)
                else:
                    os.mkfifo(entry)
                self.publish(expect=False)
                self.assertEqual(list(self.live.iterdir()), [])
                entry.unlink()

    def test_existing_target(self):
        (self.live / "generated").symlink_to(self.sibling)
        (self.output / "generated").write_text("new")
        self.publish(expect=False)
        self.assertTrue((self.live / "generated").is_symlink())

    def test_protected_config(self):
        (self.output / ".vscode").mkdir()
        self.publish(expect=False)
        self.assertEqual(list(self.live.iterdir()), [])
        (self.output / ".vscode").rmdir()
        (self.output / "AGENTS.md").write_text("instructions")
        self.publish(expect=False)
        self.assertEqual(list(self.live.iterdir()), [])

    def test_stale_input(self):
        (self.base / "package.json").write_text('{"name":"original"}')
        (self.live / "package.json").write_text('{"name":"changed"}')
        (self.output / "package-lock.json").write_text("{}")
        self.publish("install", expect=False)
        self.assertFalse((self.live / "package-lock.json").exists())

    def test_pending_approval_uses_original_identity_and_file_set(self):
        for name in (self.live, self.base):
            (name / "src").mkdir()
            (name / "src" / "main").write_text("original")
        self.phase("capture", "build")
        self.phase("check", "build")
        (self.live / "src" / "new").write_text("added while awaiting approval")
        self.phase("check", "build", False)
        (self.live / "src" / "new").unlink()
        original = self.live / "src" / "main"
        replacement = self.root / "replacement"
        replacement.write_text(original.read_text())
        replacement.replace(original)
        self.phase("publish", "build", False)
        self.assertFalse((self.live / "dist").exists())

    def test_cache_matches_published_tree_and_lock(self):
        self.phase("capture", "install")
        (self.output / "node_modules").mkdir()
        (self.output / "node_modules" / "example").write_text("installed")
        (self.output / "package-lock.json").write_text("{}")
        self.phase("publish", "install")
        modules = (self.live / "node_modules").stat()
        lock = hashlib.sha256(b"{}").hexdigest()
        key = f"{modules.st_dev}-{modules.st_ino}-{lock}"
        self.assertEqual((self.cache / key / "node_modules" / "example").read_text(), "installed")
        (self.live / "node_modules").rename(self.root / "previous")
        (self.live / "package-lock.json").unlink()
        self.grant.joinpath("grant.json").unlink()
        self.phase("capture", "install")
        (self.output / "node_modules" / "example").write_text("second install")
        (self.output / "package-lock.json").write_text('{"version":2}')
        self.phase("publish", "install")
        current = (self.live / "node_modules").stat()
        lock = hashlib.sha256((self.live / "package-lock.json").read_bytes()).hexdigest()
        active = self.cache / f"{current.st_dev}-{current.st_ino}-{lock}"
        self.assertEqual((active / "node_modules" / "example").read_text(), "second install")

    def test_cache_failure_precedes_publication(self):
        self.phase("capture", "install")
        (self.output / "node_modules").mkdir()
        (self.output / "package-lock.json").write_text("{}")
        self.cache.rmdir()
        self.cache.write_text("not a directory")
        self.phase("publish", "install", False)
        self.assertFalse((self.live / "node_modules").exists())
        self.assertFalse((self.live / "package-lock.json").exists())

    def test_rollback_preserves_concurrent_work(self):
        self.phase("capture", "create")
        (self.output / "first").mkdir()
        (self.output / "second").write_text("generated")
        hook = """
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location("publisher", sys.argv[1])
publisher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publisher)
move = publisher.exclusive_move
def interrupted(source, name, destination):
    if destination == 4 and name == "second":
        pathlib.Path(sys.argv[2], "first", "user-edit").write_text("keep")
        raise OSError("injected publication failure")
    move(source, name, destination)
publisher.exclusive_move = interrupted
publisher.publish("create", sys.argv[2])
"""
        result = subprocess.run(
            [
                "bash",
                "-c",
                'exec "$1" -I -c "$2" "$3" "$4" 3<"$5" 4<"$4" 5<"$6" 6<"$7"',
                "rollback",
                sys.executable,
                hook,
                PUBLISHER,
                self.live,
                self.output,
                self.base,
                self.grant,
            ],
            capture_output=True,
        )
        self.assertNotEqual(result.returncode, 0)
        (saved,) = self.live.glob(".sovereign-*/first/user-edit")
        self.assertEqual(saved.read_text(), "keep")
        self.assertIn(str(saved.parents[1]).encode(), result.stderr)


if __name__ == "__main__":
    unittest.main()
