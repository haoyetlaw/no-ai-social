# Brings back a backup on this computer. Without a name, shows the backups.
#   scripts\restore.ps1 db-20270101-030000.dump
param([string]$Name)
Set-Location (Join-Path $PSScriptRoot "..")
if (-not $Name) {
    docker compose run --rm -T backup list
    Write-Host "To bring one back: scripts\restore.ps1 <name>"
    exit 0
}
$answer = Read-Host "This replaces what's in the app now with $Name. Type yes to go on"
if ($answer -ne "yes") { exit 1 }
docker compose stop api
docker compose run --rm -T backup restore $Name
$failed = $LASTEXITCODE
docker compose up -d --wait
if ($failed) { Write-Host "The restore failed. The app is running with the data it had."; exit 1 }
Write-Host "Done."
