#!/usr/bin/env bash
set -euo pipefail

if [[ ! -f /.dockerenv || -e "$HOME/.local/share/sovereign-backend" ]]; then
  echo "Run the deploy test in a fresh container through tools/benchmarks/check.sh." >&2
  exit 2
fi

tools=$(mktemp -d)
mkdir -p "$tools/cli"
cat >"$tools/cli/kilo" <<'CLI'
#!/usr/bin/env bash
printf '%s\n' 0.0.0-deploy-test
CLI
cat >"$tools/openssl" <<'OPENSSL'
#!/usr/bin/env bash
printf '%064d\n' 0
OPENSSL
cat >"$tools/docker" <<'DOCKER'
#!/usr/bin/env bash
set -euo pipefail
case "$1 $2" in
  "image inspect") printf '%s\n' sha256:test-image ;;
  "container inspect") [[ ${MOCK_MODE:-missing} != missing ]] ;;
  inspect*)
    case "$3" in
      *sovereign.release*) printf '%s\n' 0.0.0-deploy-test ;;
      *sovereign.repair-mode*) printf '%s\n' "${MOCK_MODE:-default}" ;;
      *.Image*) printf '%s\n' sha256:test-image ;;
      *) exit 2 ;;
    esac ;;
  run*)
    printf '%s\n' "$@" >"$SOVEREIGN_DEPLOY_TEST_DIR/args"
    [[ ${MOCK_RUN_FAIL:-0} == 0 ]] ;;
  exec*) printf '%s\n' healthy ;;
  stop*|rename*|start*|rm*|logs*)
    printf '%s\n' "$*" >>"$SOVEREIGN_DEPLOY_TEST_DIR/operations" ;;
  *) exit 2 ;;
esac
DOCKER
chmod +x "$tools/cli/kilo" "$tools/docker" "$tools/openssl"
export PATH="$tools:$PATH"
export SOVEREIGN_DEPLOY_TEST_DIR="$tools"
deploy=src/backend/scripts/Linux/ubuntu22.04/deploy-agent.sh
args="$tools/args"
operations="$tools/operations"

bash "$deploy" "$tools/cli" >/dev/null
grep -Fxq 'sovereign.repair-mode=default' "$args"
if grep -Fq SOVEREIGN_REPAIR_ "$args"; then exit 1; fi
bash "$deploy" --repair-mode focused "$tools/cli" >/dev/null
grep -Fxq 'sovereign.repair-mode=focused' "$args"
grep -Fxq 'SOVEREIGN_REPAIR_EXPERIMENT=focused' "$args"
grep -Fxq 'SOVEREIGN_REPAIR_STRUCTURED=' "$args"

MOCK_MODE=focused bash "$deploy" --repair-mode structured "$tools/cli" >/dev/null
grep -Fxq 'sovereign.repair-mode=structured' "$args"
grep -Fxq 'SOVEREIGN_REPAIR_STRUCTURED=1' "$args"
grep -Fxq 'stop sovereign-ide-agent' "$operations"
snapshot=$(sha256sum "$args" "$operations")
MOCK_MODE=structured bash "$deploy" --repair-mode structured "$tools/cli" >/dev/null
[[ $snapshot == "$(sha256sum "$args" "$operations")" ]]

status=0
MOCK_MODE=structured MOCK_RUN_FAIL=1 bash "$deploy" --repair-mode default "$tools/cli" >/dev/null 2>&1 || status=$?
[[ $status == 1 ]]
grep -Fxq 'sovereign.repair-mode=default' "$args"
grep -Eq '^rename sovereign-ide-agent-before-[0-9]+ sovereign-ide-agent$' "$operations"
grep -Fxq 'start sovereign-ide-agent' "$operations"

status=0
bash "$deploy" --repair-mode invalid "$tools/cli" >/dev/null 2>&1 || status=$?
[[ $status == 2 ]]
echo "Ubuntu deployment mode selection and rollback passed."
