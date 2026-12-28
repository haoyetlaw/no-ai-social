# Brings back a backup on this computer. Without a name, shows the backups and asks which one.
#   scripts\restore.ps1 db-20270101-030000.dump
param([string]$Name)
Set-Location (Join-Path $PSScriptRoot "..")
docker compose build -q backup
if (-not $Name) {
    Write-Host "Your backups, newest first. The name says when it was made (year, month, day, then UTC time):"
    # Without an input of its own, Docker would swallow what is typed next.
    $null | docker compose run --rm -T backup list
    $Name = Read-Host "Copy the name of the one to bring back and paste it here (or press Enter to stop)"
    if (-not $Name) { exit 0 }
    $Name = $Name.Trim()
}
$answer = Read-Host "This replaces what's in the app now with $Name. Type yes to go on"
if ($answer -ne "yes") { exit 1 }
docker compose stop api
docker compose run --rm -T backup restore $Name
$failed = $LASTEXITCODE
docker compose up -d --wait
if ($failed) { Write-Host "The restore failed. The app is running with the data it had."; exit 1 }
Write-Host "Done. Everything is back as it was when that backup was made."
