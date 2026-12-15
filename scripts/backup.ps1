# Saves the database to backups\db-<date>.sql. Run from the project folder while the stack is up.
# Restore with: Get-Content backups\db-XXXX.sql | docker compose exec -T db psql -U social social
$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force -Path backups | Out-Null
$file = "backups\db-$(Get-Date -Format yyyyMMdd-HHmmss).sql"
docker compose exec -T db pg_dump -U social --clean --if-exists social | Out-File -Encoding utf8 $file
Write-Host "Saved $file"
