"""Exercise the public launchers with lightweight stand-ins for the component builds."""

from pathlib import Path
from shutil import copy2
from tempfile import TemporaryDirectory
import os
import subprocess
import unittest


class LauncherTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory(prefix="sovereign launcher ")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.windows = os.name == "nt"
        repo = Path(__file__).resolve().parents[2]
        (self.root / "src").mkdir()
        copy2(repo / "src/launch.mjs", self.root / "src/launch.mjs")
        for launcher in repo.glob("build_and_run*"):
            copy2(launcher, self.root / launcher.name)
        for component, names in [
            ("backend", ["build", "run", "build.docker", "run.docker"]),
            ("frontend", ["build", "run"]),
        ]:
            folder = self.root / "src" / component / "scripts" / ("Windows" if self.windows else "Linux/ubuntu22.04")
            folder.mkdir(parents=True)
            for name in names:
                entry = f"{component}/{name}"
                if self.windows:
                    (folder / (name + ".ps1")).write_text(f'"{entry} $args" | Add-Content -Encoding ascii calls\n')
                else:
                    (folder / (name + ".sh")).write_text(f'echo "{entry} $*" >> calls\n')

    def invoke(self, flags, shortcut=False):
        calls = self.root / "calls"
        calls.unlink(missing_ok=True)
        name = "build_and_run" + ("_docker" if shortcut else "")
        command = ["cmd.exe", "/d", "/c", name + ".bat"] if self.windows else ["bash", name + ".sh"]
        result = subprocess.run(command + flags, cwd=self.root, capture_output=True, text=True)
        return result.returncode, calls.read_text().splitlines() if calls.exists() else []

    def test_modes(self):
        for flags, shortcut, docker, ollama in [
            ([], False, False, False),
            (["--docker=false", "--ollama=true"], False, False, True),
            (["--ollama=true", "--docker=true"], False, True, True),
            (["--docker=", "true"], False, True, False),
            ([], True, True, False),
        ]:
            with self.subTest(flags=flags, shortcut=shortcut):
                suffix = ".docker" if docker else ""
                argument = "--ollama=" + str(ollama).lower()
                self.assertEqual(self.invoke(flags, shortcut), (0, [
                    f"backend/build{suffix} {argument}", "frontend/build ",
                    f"backend/run{suffix} {argument}", "frontend/run ",
                ]))

    def test_invalid_options(self):
        for flags in [["--docker=maybe"], ["--docker="], ["--docker=true", "--docker=false"], ["--other"]]:
            self.assertEqual(self.invoke(flags), (2, []))


if __name__ == "__main__":
    unittest.main()
