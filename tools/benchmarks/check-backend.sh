#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd -P)
backend=$(realpath "${1:-$root/src/backend}")

(
  cd "$backend/packages/opencode"
  bun run typecheck
  bun test \
    test/kilocode/sovereign-failure-evidence.test.ts \
    test/kilocode/sovereign-focused-prompt.test.ts \
    test/kilocode/immutable-inputs.test.ts \
    test/kilocode/sovereign-recovery.test.ts \
    test/kilocode/sovereign-operation-selection.test.ts \
    test/kilocode/sovereign-public-record.test.ts \
    test/kilocode/sovereign-observed-lines.test.ts \
    test/kilocode/sovereign-worker-scope.test.ts \
    test/kilocode/mode-continuity.test.ts \
    test/kilocode/plan-mode-ruleset-stacking.test.ts \
    test/tool/truncation.test.ts \
    test/kilocode/edit-recovery.test.ts \
    test/kilocode/unchanged-mutations.test.ts \
    test/kilocode/compaction-payload-recovery.test.ts \
    test/kilocode/background-process-shutdown.test.ts
)
python3 "$root/tools/benchmarks/live-recovery.py" "$backend"
