#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: bash release/deploy-ubuntu-agent.sh <compiled CLI bin directory>" >&2
  exit 2
fi

project=$(cd "$(dirname "$0")/.." && pwd -P)
source=$(realpath "$1")
version=$("$source/kilo" --version)
[[ "$version" =~ ^[a-zA-Z0-9.-]+$ ]] || { echo "Unexpected CLI version." >&2; exit 1; }

state="$HOME/.local/share/sovereign-backend"
target="$state/releases/$version/bin"
name=sovereign-ide-agent
previous="$name-before-$(date +%s)"
install -d -m 700 "$state" "$state/state" "$state/data" "$state/releases"
exec 9>"$state/deploy.lock"
flock -n 9 || { echo "Another Sovereign backend deployment is running." >&2; exit 1; }
if [[ ! -x "$target/kilo" ]]; then
  if [[ -e "$target" ]]; then
    echo "Incomplete release at $target. Move it aside before retrying." >&2
    exit 1
  fi
  install -d "$(dirname "$target")"
  staging=$(mktemp -d "$state/releases/.stage.XXXXXX")
  trap 'if [[ -n "${staging:-}" ]]; then rm -rf -- "$staging"; fi' EXIT
  cp -a "$source"/. "$staging"/
  [[ $("$staging/kilo" --version) == "$version" ]]
  mv -T -- "$staging" "$target"
  staging=
fi
if [[ ! -s "$state/agent.env" ]]; then
  umask 077
  printf 'KILO_SERVER_PASSWORD=%s\n' "$(openssl rand -hex 32)" > "$state/agent.env"
fi
if [[ ! -f "$state/state/auto-switch" ]]; then
  printf true > "$state/state/auto-switch"
fi

health() {
  docker exec "$name" sh -c 'curl -fsS --max-time 3 -u "kilo:$KILO_SERVER_PASSWORD" http://127.0.0.1:4096/global/health'
}

if docker container inspect "$name" >/dev/null 2>&1; then
  current=$(docker inspect --format '{{index .Config.Labels "sovereign.release"}}' "$name")
  if [[ "$current" == "$version" ]] && health; then exit 0; fi
  docker stop "$name" >/dev/null
  docker rename "$name" "$previous"
fi

if docker run -d --name "$name" --restart unless-stopped --init \
  --label "sovereign.release=$version" --network sovereign-ide_default \
  --cap-drop ALL --security-opt no-new-privileges --env-file "$state/agent.env" \
  -e KILO_CONFIG=/workspace/kilo.jsonc -e KILO_DISABLE_MODELS_FETCH=1 -e KILO_DISABLE_AUTOUPDATE=1 \
  -e KILO_TELEMETRY_LEVEL=off -e OTEL_EXPORTER_OTLP_ENDPOINT= \
  -e XDG_DATA_HOME=/agent-data -e XDG_STATE_HOME=/agent-state \
  -e SOVEREIGN_VERIFY=1 -e SOVEREIGN_AUTO_SWITCH_FILE=/agent-state/auto-switch \
  -e KILO_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true -p 127.0.0.1:14096:4096 \
  -v "$target:/agent:ro" -v "$project:/workspace" \
  -v "$state/data:/agent-data" -v "$state/state:/agent-state" \
  -w /workspace --entrypoint /agent/kilo sovereign-ide-workspace serve --hostname 0.0.0.0 --port 4096; then
  for _ in {1..25}; do
    if health 2>/dev/null; then exit 0; fi
    sleep 1
  done
fi

docker logs --tail 16 "$name" >&2 || true
if [[ "$(docker inspect --format '{{index .Config.Labels "sovereign.release"}}' "$name" 2>/dev/null || true)" == "$version" ]]; then
  docker rm -f "$name" >/dev/null
fi
if docker container inspect "$previous" >/dev/null 2>&1; then
  docker rename "$previous" "$name"
  docker start "$name" >/dev/null
fi

echo "Ubuntu backend deployment failed." >&2
exit 1
