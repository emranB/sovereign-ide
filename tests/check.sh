#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
git diff --check HEAD
bash -n build.sh
bash -n release/check-ui.sh
bash -n release/deploy-ubuntu-agent.sh
node release/local-config.mjs >/dev/null
node release/local-config.mjs qwen >/dev/null
for file in tests/run.cjs tests/report.cjs tests/*/*.cjs tests/*/starter/*.mjs release/checks/*.cjs; do
  [[ -f "$file" ]] && node --check "$file"
done
python3 - <<'PY'
import ast
from pathlib import Path
for folder in ("tests", "release"):
    for path in Path(folder).rglob("*.py"):
        ast.parse(path.read_text(), str(path))
PY
cc -std=c11 -Wall -Wextra -Werror -fsyntax-only \
  -I tests/test2/starter tests/test2/starter/monitor.c tests/test2/checks.c
docker compose -f compose.yaml config --quiet
