"""Create a portable release from a tested Windows candidate."""
import argparse
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile


def package(candidate: Path, metadata: Path, output: Path) -> None:
    executable = candidate / "Sovereign IDE.exe"
    agent = candidate / "resources/app/extensions/sovereign-kilo/bin/kilo.exe"
    files = [metadata / name for name in ("README.txt", "Open-Sovereign-Ubuntu.ps1", "sovereign.local.jsonc")]
    missing = [path for path in (executable, agent, *files) if not path.is_file()]
    if missing:
        raise ValueError("Missing package files: " + ", ".join(map(str, missing)))
    if output.resolve().is_relative_to(candidate.resolve()):
        raise ValueError("Place the ZIP outside the candidate directory.")

    with ZipFile(output, "x", compression=ZIP_DEFLATED, compresslevel=3) as archive:
        for file in candidate.rglob("*"):
            relative = file.relative_to(candidate)
            if relative.parts[0] == "smoke" or file.suffix == ".map" or file.name.startswith("previous-"):
                continue
            if file.is_file() and not file.is_symlink():
                archive.write(file, Path("VSCode-win32-x64") / relative)
        for file in files:
            archive.write(file, file.name)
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
