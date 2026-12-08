#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
git diff --check HEAD
shopt -s nullglob
for file in build_and_run*.sh src/{frontend,backend}/scripts/Linux/ubuntu22.04/*.sh tools/benchmarks/*.sh tests/release/*.sh; do
  bash -n "$file"
done
node src/local-config.mjs >/dev/null
node src/local-config.mjs qwen >/dev/null
for file in tools/benchmarks/*.cjs tests/*/*.cjs tests/*/starter/*.mjs tests/*/starter/*.cjs tests/release/*.cjs; do
  [[ -f "$file" ]] && node --check "$file"
done
python3 - <<'PY'
import ast
import os
from pathlib import Path
import subprocess

paths = subprocess.check_output(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "tests", "tools/benchmarks"],
)
for name in paths.split(b"\x00"):
    if name.endswith(b".py"):
        path = Path(os.fsdecode(name))
        if path.is_file():
            ast.parse(path.read_text(), str(path))
shim = Path("tools/benchmarks/firmware-study/cc")
ast.parse(shim.read_text(), str(shim))
PY
python3 tests/release/test_windows_package.py
python3 tests/release/test_launch.py
python3 tests/release/test-package-publication.py
python3 tests/release/test-worker-merge.py
python3 tests/regression/test-benchmark-index.py
python3 tests/regression/test-benchmark-fixture-decisions.py
docker run --rm --network none --cap-drop ALL --security-opt no-new-privileges \
  --mount "type=bind,src=$PWD,dst=/source,readonly" --workdir /source \
  node:22-bookworm-slim bash tests/release/test-ubuntu-deploy.sh
cc -std=c11 -Wall -Wextra -Werror -fsyntax-only \
  -I tests/test_2/starter tests/test_2/starter/monitor.c tests/test_2/starter/smoke.c tests/test_2/checks.c
cc -std=c11 -Wall -Wextra -Werror -fsyntax-only \
  -I tests/test_2/starter tools/benchmarks/firmware-study/trace.c
docker compose -f src/backend/scripts/compose.yaml --profile ollama config --quiet
docker compose -f src/backend/scripts/compose.yaml -f src/backend/scripts/compose.cpu.yaml --profile ollama config --quiet
