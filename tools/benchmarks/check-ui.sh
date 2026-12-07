#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo "Usage: bash tools/benchmarks/check-ui.sh <workbench checkout> <agent checkout> <new bundle directory>" >&2
  exit 2
fi

root=$(cd "$(dirname "$0")/../.." && pwd -P)
workbench=$(realpath "$1")
agent=$(realpath "$2")
output=$(realpath -m "$3")
if [[ -e "$output" ]]; then
  echo "Choose a new bundle directory. Existing builds are kept intact." >&2
  exit 2
fi

run_workbench() (
  cd "$workbench"
  git diff --check HEAD
  pnpm run typecheck-client
  relative=$(realpath --relative-to="$workbench" "$output")
  pnpm exec node build/next/index.ts bundle --target desktop --out "$relative"
)

run_agent() (
  cd "$agent"
  git diff --check HEAD
  cd packages/kilo-vscode
  bun run typecheck
  bun test tests/unit/tool-input-stream.test.ts tests/unit/session-queue.test.ts tests/unit/ollama-availability.test.ts tests/unit/sovereign-routing.test.ts
  bun run bundle
  install -m 0644 "$root/src/plugins/parallel.mjs" dist/sovereign-parallel.mjs
)

run_workbench &
workbench_pid=$!
run_agent &
agent_pid=$!
workbench_status=0
agent_status=0
wait "$workbench_pid" || workbench_status=$?
wait "$agent_pid" || agent_status=$?
if (( workbench_status != 0 || agent_status != 0 )); then
  echo "UI checks failed (workbench=$workbench_status, agent=$agent_status)" >&2
  exit 1
fi
printf 'Workbench bundle: %s\nAgent bundle: %s\n' "$output" "$agent/packages/kilo-vscode/dist"
