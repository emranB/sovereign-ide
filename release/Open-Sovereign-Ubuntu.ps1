param(
    [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._-]*$')][string]$Peer,
    [switch]$TunnelOnly,
    [string]$Folder
)
$ErrorActionPreference = 'Stop'
$stage = $PSScriptRoot
$ssh = (Get-Command ssh.exe).Source
$port = 11435
$endpoint = "http://127.0.0.1:$port"
$profile = Join-Path $stage 'Ubuntu-Profile'
$statePath = Join-Path $stage 'ubuntu-ollama-tunnel.json'
$release = Join-Path $stage 'VSCode-win32-x64'
$currentRelease = Join-Path $stage 'active-windows-build.txt'
if (Test-Path -LiteralPath $currentRelease -PathType Leaf) {
    $candidate = [IO.Path]::GetFullPath((Get-Content -LiteralPath $currentRelease -Raw).Trim())
    if (!$candidate.StartsWith($stage.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The active Windows release must be inside the Sovereign release directory.'
    }
    $release = $candidate
}
$exe = Join-Path $release 'Sovereign IDE.exe'

if (!$TunnelOnly) {
    if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Sovereign IDE executable is missing.' }

    $config = Get-Content -LiteralPath (Join-Path $stage 'sovereign.local.jsonc') -Raw | ConvertFrom-Json
    $config.provider.ollama.options.baseURL = "$endpoint/v1"
    $config.indexing.ollama.baseUrl = $endpoint
    $remoteConfig = Join-Path $stage 'sovereign.ubuntu.jsonc'
    [IO.File]::WriteAllText($remoteConfig, ($config | ConvertTo-Json -Depth 20))
    $prior = $env:KILO_CONFIG
    $priorContent = $env:KILO_CONFIG_CONTENT
    $priorBackend = $env:SOVEREIGN_BACKEND_LABEL
    $priorLauncher = $env:SOVEREIGN_BACKEND_LAUNCHER
    $priorPeer = $env:SOVEREIGN_BACKEND_PEER
    try {
        $env:SOVEREIGN_BACKEND_LABEL = 'Ubuntu Ollama'
        $env:SOVEREIGN_BACKEND_LAUNCHER = $PSCommandPath
        $env:SOVEREIGN_BACKEND_PEER = $Peer
        $env:KILO_CONFIG = $remoteConfig
        $env:KILO_CONFIG_CONTENT = @{
            provider = @{ ollama = @{ options = @{ baseURL = "$endpoint/v1" }; models = $config.provider.ollama.models } }
            agent = @{ compaction = @{ options = @{ reasoningEffort = 'none' } } }
            indexing = @{ ollama = @{ baseUrl = $endpoint } }
        } | ConvertTo-Json -Depth 10 -Compress
        $arguments = '--user-data-dir "' + $profile + '"'
        if ($Folder) {
            $workspace = (Resolve-Path -LiteralPath $Folder).Path
            $arguments += ' --new-window "' + $workspace + '"'
        }
        Start-Process -FilePath $exe -ArgumentList $arguments
    } finally {
        $env:KILO_CONFIG = $prior
        $env:KILO_CONFIG_CONTENT = $priorContent
        $env:SOVEREIGN_BACKEND_LABEL = $priorBackend
        $env:SOVEREIGN_BACKEND_LAUNCHER = $priorLauncher
        $env:SOVEREIGN_BACKEND_PEER = $priorPeer
    }
    return
}

$inspection = & $ssh -o BatchMode=yes -o ConnectTimeout=8 $peer 'docker container inspect sovereign-ide-ollama-1' | Out-String
if ($LASTEXITCODE -ne 0) { throw 'Could not inspect the Ollama container on Ubuntu.' }
$networks = @(($inspection | ConvertFrom-Json)[0].NetworkSettings.Networks.PSObject.Properties.Value)
$destination = ($networks | Where-Object { $_.IPAddress } | Select-Object -First 1).IPAddress
if ($LASTEXITCODE -ne 0 -or $destination -notmatch '^(\d{1,3}\.){3}\d{1,3}$') {
    throw 'Could not find the Ollama container on Ubuntu.'
}

$listener = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
if ($listener.Count) {
    if (!(Test-Path -LiteralPath $statePath)) { throw "Port $port is already in use." }
    $state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
    $process = Get-Process -Id $state.pid -ErrorAction SilentlyContinue
    if (!$process -or $process.Path -ne $ssh -or $process.StartTime.ToUniversalTime().Ticks -ne [long]$state.started -or
        @($listener | Where-Object { $_.OwningProcess -ne $state.pid -or $_.LocalAddress -ne '127.0.0.1' }).Count) {
        throw "Port $port belongs to another process."
    }
    if ($state.destination -ne $destination) {
        Stop-Process -Id $process.Id
        $process.WaitForExit(4000) | Out-Null
        $listener = @()
    }
}

if (!$listener.Count) {
    $arguments = @('-N','-T','-o','BatchMode=yes','-o','ExitOnForwardFailure=yes','-o','ConnectTimeout=8','-o',
        'ServerAliveInterval=30','-o','ServerAliveCountMax=3','-L',"127.0.0.1:${port}:${destination}:11434",$peer)
    $process = Start-Process -FilePath $ssh -ArgumentList $arguments -WindowStyle Hidden -PassThru -RedirectStandardError (Join-Path $stage 'ubuntu-ollama-ssh.log')
    @{pid=$process.Id;started=$process.StartTime.ToUniversalTime().Ticks.ToString();destination=$destination} |
        ConvertTo-Json | Set-Content -LiteralPath $statePath -Encoding utf8
}

$tags = $null
for ($attempt=0; $attempt -lt 30 -and !$tags; $attempt++) {
    try { $tags = Invoke-RestMethod -Uri "$endpoint/api/tags" -TimeoutSec 2 } catch { Start-Sleep -Milliseconds 350 }
}
if (!$tags) { throw "The Ubuntu tunnel did not return a model inventory." }
$tags.models | Select-Object -ExpandProperty name
