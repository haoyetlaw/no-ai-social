# Saves the database, photos and videos to backups\ now, and checks that the database copy can be
# restored. Needs the stack to be running. To bring a copy back: scripts\restore.ps1
Set-Location (Join-Path $PSScriptRoot "..")
docker compose build -q backup
if ($LASTEXITCODE) { exit 1 }
docker compose run --rm -T backup now
exit $LASTEXITCODE
