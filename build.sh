#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd -P)
frontend=${SOVEREIGN_FRONTEND_SOURCE:-"$root/src/frontend"}
backend=${SOVEREIGN_BACKEND_SOURCE:-"$root/src/backend"}
output=$(realpath -m "${1:-$root/build/workbench}")
(cd "$backend" && bun install --frozen-lockfile --os='*' --cpu='*')
bash "$root/tools/benchmarks/check-backend.sh" "$backend"
(cd "$backend/packages/opencode" && bun run script/build.ts --target=linux-x64 --target=win32-x64 --skip-install)
python3 "$root/release/checks/indexing-smoke.py" "$backend/packages/opencode/dist/@kilocode/cli-linux-x64/bin/kilo" --output "$root/build/checks"
bash "$root/release/check-ui.sh" "$frontend" "$backend" "$output"
node "$root/release/local-config.mjs" > "$backend/packages/kilo-vscode/sovereign.local.jsonc"
