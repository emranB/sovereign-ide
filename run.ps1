param(
    [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._-]*$')][string]$Peer,
    [Parameter(Mandatory)][string]$Package,
    [string]$Folder
)
$ErrorActionPreference = 'Stop'
$base = (Resolve-Path -LiteralPath $Package).Path
$launcher = Join-Path $base 'Open-Sovereign-Ubuntu.ps1'
if ($Folder) { & $launcher -Peer $Peer -Folder $Folder }
else { & $launcher -Peer $Peer }
