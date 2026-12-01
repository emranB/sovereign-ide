param(
    [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._-]*$')][string]$SshHost,
    [Parameter(Mandatory)][ValidatePattern('^/[^\r\n]+$')][string]$Project
)
$ErrorActionPreference = 'Stop'

$version = @(code --version)
if ($LASTEXITCODE -ne 0 -or $version.Count -lt 2 -or $version[1] -notmatch '^[a-f0-9]{40}$') {
    throw 'Install VS Code and make its code command available on PATH.'
}
$commit = $version[1]
$containerConfig = [ordered]@{
    hostPath = $project
    localDocker = $false
    configFile = [ordered]@{ '$mid' = 1; path = "$project/.devcontainer/devcontainer.json"; scheme = 'vscode-fileHost' }
} | ConvertTo-Json -Compress
$authority = [BitConverter]::ToString([Text.Encoding]::UTF8.GetBytes($containerConfig)).Replace('-', '').ToLowerInvariant()
$folder = "vscode-remote://dev-container+$authority@ssh-remote+$sshHost/workspace"
$running = @(ssh -o BatchMode=yes $sshHost 'docker ps --filter label=com.docker.compose.project=sovereign-ide --filter label=com.docker.compose.service=workspace -q')
if ($LASTEXITCODE -ne 0) { throw "Could not list Sovereign containers on $sshHost." }
if ($running.Count -gt 1) {
    # Benchmark workers can inherit Compose service labels from the workspace image.
    $workspace = ssh -o BatchMode=yes $sshHost 'docker inspect --format="{{.Id}}" sovereign-ide-workspace-1'
    if ($LASTEXITCODE -ne 0 -or $workspace -notmatch '^[a-f0-9]{64}$') {
        throw 'Could not identify the Sovereign workspace container.'
    }
    $id = [BitConverter]::ToString([Text.Encoding]::UTF8.GetBytes($workspace)).Replace('-', '').ToLowerInvariant()
    $folder = "vscode-remote://attached-container+$id@ssh-remote+$sshHost/workspace"
}

$installer = @'
set -eu
commit=$1
mode=$2
cd "$HOME/Desktop/code/sovereign-ide"
artifact="$HOME/.local/share/sovereign-dev/kilo-sovereign.vsix"
test -s "$artifact" || { echo "Sovereign Kilo VSIX missing on Ubuntu: $artifact" >&2; exit 1; }
container=$(docker compose -f .devcontainer/compose.yaml ps -q workspace)
if test -z "$container"; then
    test "$mode" = wait && { echo "Ubuntu workspace is not running." >&2; exit 1; }
    exit 12
fi
server="/home/node/.vscode-server/bin/$commit/bin/code-server"
if ! docker exec -u node "$container" test -x "$server"; then
    # An existing server can provision the extension before an updated client connects.
    server=$(docker exec -u node "$container" sh -c '
        for file in /home/node/.vscode-server/bin/*/bin/code-server; do
            if test -x "$file"; then printf "%s\n" "$file"; exit 0; fi
        done
    ')
    server=${server:-"/home/node/.vscode-server/bin/$commit/bin/code-server"}
fi
if test "$mode" = wait; then
    for i in $(seq 1 60); do
        docker exec -u node "$container" test -x "$server" && break
        sleep 2
    done
fi
if ! docker exec -u node "$container" test -x "$server"; then
    test "$mode" = wait && echo "VS Code Server did not start inside the workspace container." >&2
    exit 12
fi
digest=$(sha256sum "$artifact" | cut -d ' ' -f 1)
extensions=/home/node/.vscode-server/extensions
extension_path() {
    docker exec -u node "$container" node -e '
        const fs = require("node:fs");
        const file = process.argv[1] + "/extensions.json";
        if (!fs.existsSync(file)) process.exit(0);
        const extension = JSON.parse(fs.readFileSync(file, "utf8"))
            .find(entry => entry.identifier.id === "kilocode.kilo-code");
        if (extension) console.log(extension.location.path);
    ' "$extensions"
}
extension=$(extension_path)
installed() {
    test -n "$extension" && docker exec -u node "$container" sh -c '
        test -x "$1/bin/kilo" && test -f "$1/.sovereign-vsix" &&
            test "$(cat "$1/.sovereign-vsix")" = "$2"
    ' sh "$extension" "$digest"
}
if installed; then
    echo "Sovereign Kilo is installed."
    exit 0
fi
if test -n "$extension" && docker exec "$container" sh -c 'ps -eo args | grep -q "[b]ootstrap-fork --type=extensionHost"'; then
    echo "Close the Sovereign VS Code window before replacing its Kilo extension, then run this launcher again." >&2
    exit 1
fi
upload=$(docker exec -u node "$container" mktemp -d /tmp/sovereign-extension.XXXXXX)
trap 'docker exec -u node "$container" rm -f "$upload/kilo.vsix"; docker exec -u node "$container" rmdir "$upload"' EXIT
docker exec -i -u node "$container" sh -c 'cat > "$1"' sh "$upload/kilo.vsix" < "$artifact"
docker exec -u node "$container" "$server" --install-extension "$upload/kilo.vsix" --force
extension=$(extension_path)
test -n "$extension"
docker exec -u node "$container" sh -c 'test -x "$1/bin/kilo" && printf "%s\n" "$2" > "$1/.sovereign-vsix"' sh "$extension" "$digest"
installed
'@

function Install-SovereignExtension($mode) {
    $installer | ssh -o BatchMode=yes $sshHost ('tr -d ''\015'' | bash -s -- ' + $commit + ' ' + $mode)
}

Install-SovereignExtension probe
$installStatus = $LASTEXITCODE
if ($installStatus -ne 0 -and $installStatus -ne 12) {
    throw "Sovereign extension setup failed on $sshHost."
}

code --new-window --folder-uri $folder
if ($LASTEXITCODE -ne 0) { throw 'Could not launch the Sovereign IDE workspace.' }
if ($installStatus -eq 12) {
    Install-SovereignExtension wait
    if ($LASTEXITCODE -ne 0) { throw "Sovereign extension setup failed on $sshHost." }
    code --new-window --folder-uri $folder
    if ($LASTEXITCODE -ne 0) { throw 'Could not reopen the Sovereign IDE workspace with the fork extension.' }
}
