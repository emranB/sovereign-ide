"""Test portable package contents without needing a Windows build."""

import os
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[2]
package = run_path(str(ROOT / "src/frontend/scripts/Windows/package.py"))["package"]


class WindowsPackageTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.candidate = self.root / "candidate"
        self.metadata = self.root / "metadata"
        self.agent = self.candidate / "resources/app/extensions/sovereign-kilo/bin/kilo.exe"
        self.agent.parent.mkdir(parents=True)
        self.agent.write_bytes(b"agent")
        self.exe = self.candidate / "Sovereign IDE.exe"
        self.exe.write_bytes(b"editor")
        self.metadata.mkdir()
        for name in ("README.txt", "Open-Sovereign-Ubuntu.ps1", "sovereign.local.jsonc"):
            (self.metadata / name).write_text(name, encoding="utf8")
        self.extension = self.agent.parent.parent
        (self.extension / "dist").mkdir()
        for path in ["package.json", "dist/extension.js", "dist/webview.js", "dist/webview.css",
                     "dist/settings.js", "dist/settings.css", "dist/sovereign-parallel.mjs"]:
            (self.extension / path).write_text("{}", encoding="utf8")
        for folder in (self.extension, self.metadata):
            (folder / "sovereign.local.jsonc").write_text("{}", encoding="utf8")
        self.output = self.root / "release.zip"

    def test_package_contains_required_entries_and_omits_smoke_artifacts(self):
        smoke = self.candidate / "smoke"
        smoke.mkdir()
        (smoke / "private-note.txt").write_text("unpublished", encoding="utf8")
        package(self.candidate, self.metadata, self.output)
        with ZipFile(self.output) as archive:
            files = set(archive.namelist())
            self.assertIn("VSCode-win32-x64/Sovereign IDE.exe", files)
            self.assertIn(
                "VSCode-win32-x64/resources/app/extensions/sovereign-kilo/bin/kilo.exe", files
            )
            self.assertIn("Open-Sovereign-Ubuntu.ps1", files)
            self.assertFalse(any("/smoke/" in name for name in files))
            self.assertIsNone(archive.testzip())

    def test_rejects_stale_launcher_config(self):
        (self.metadata / "sovereign.local.jsonc").write_text('{"indexing":{"enabled":false}}')
        with self.assertRaisesRegex(ValueError, "configurations differ"):
            package(self.candidate, self.metadata, self.output)

    def test_archive_reproducible_across_input_timestamps(self):
        package(self.candidate, self.metadata, self.output)
        os.utime(self.exe, (1000000001, 1000000001))
        second = self.root / "another.zip"
        package(self.candidate, self.metadata, second)
        self.assertEqual(self.output.read_bytes(), second.read_bytes())

    def test_rejects_linked_required_files(self):
        reference = self.root / "reference"
        reference.write_bytes(b"not a staged binary")
        self.agent.unlink()
        self.agent.symlink_to(reference)
        with self.assertRaisesRegex(ValueError, "non-regular package files"):
            package(self.candidate, self.metadata, self.output)
        self.assertFalse(self.output.exists())

    def test_rejects_linked_metadata(self):
        reference = self.root / "unpublished"
        reference.write_text("not release metadata", encoding="utf8")
        readme = self.metadata / "README.txt"
        readme.unlink()
        readme.symlink_to(reference)
        with self.assertRaisesRegex(ValueError, "non-regular package files"):
            package(self.candidate, self.metadata, self.output)
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
