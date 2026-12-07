"""Create a portable release from a tested Windows candidate."""

import argparse
import json
from pathlib import Path
from shutil import copyfileobj
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


def package(candidate: Path, metadata: Path, output: Path) -> None:
    executable = candidate / "Sovereign IDE.exe"
    extension = candidate / "resources/app/extensions/sovereign-kilo"
    config = extension / "sovereign.local.jsonc"
    runtime = [extension / path for path in (
        "bin/kilo.exe", "package.json", "dist/extension.js", "dist/webview.js", "dist/webview.css",
        "dist/settings.js", "dist/settings.css", "dist/sovereign-parallel.mjs",
    )]
    files = [
        metadata / name
        for name in ("README.txt", "Open-Sovereign-Ubuntu.ps1", "sovereign.local.jsonc")
    ]
    required = [(file, candidate) for file in [executable, config, *runtime]] + [(file, metadata) for file in files]
    invalid = [
        path
        for path, root in required
        if not path.is_file()
        or path.is_symlink()
        or not path.resolve().is_relative_to(root.resolve())
    ]
    if invalid:
        raise ValueError("Missing or non-regular package files: " + ", ".join(map(str, invalid)))
    launcher_config = metadata / "sovereign.local.jsonc"
    if json.loads(config.read_text(encoding="utf-8-sig")) != json.loads(launcher_config.read_text(encoding="utf-8-sig")):
        raise ValueError("Launcher and extension configurations differ.")
    if output.resolve().is_relative_to(candidate.resolve()):
        raise ValueError("Place the ZIP outside the candidate directory.")

    prefix = Path("VSCode-win32-x64")
    entries = []
    for file in sorted(candidate.rglob("*"), key=lambda path: path.relative_to(candidate).as_posix()):
        relative = file.relative_to(candidate)
        if (
            relative.parts[0] == "smoke"
            or file.suffix in {".map", ".previous"}
            or file.name.startswith("previous-")
        ):
            continue
        if file.is_file() and not file.is_symlink():
            entries.append((file, prefix / relative))
    entries.extend((file, Path(file.name)) for file in files)
    expected = {prefix / path.relative_to(candidate) for path in (executable, config, *runtime)}
    expected.update(Path(file.name) for file in files)
    if missing := expected - {name for _, name in entries}:
        raise ValueError(
            "Missing required ZIP entries: "
            + ", ".join(sorted(path.as_posix() for path in missing))
        )

    with ZipFile(output, "x") as archive:
        for file, name in entries:
            entry = ZipInfo(name.as_posix())
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            entry.compress_type = ZIP_DEFLATED
            entry.file_size = file.stat().st_size
            with file.open("rb") as source, archive.open(entry, "w") as dest:
                copyfileobj(source, dest, 1024 * 1024)
    with ZipFile(output) as archive:
        failure = archive.testzip()
        if failure is not None:
            raise ValueError(f"ZIP integrity check failed for {failure}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("metadata", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    package(args.candidate, args.metadata, args.output)
