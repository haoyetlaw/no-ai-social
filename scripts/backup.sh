#!/usr/bin/env sh
# Saves the database to backups/db-<date>.sql.gz. Run from the project folder while the stack is up.
# Restore with: gunzip -c backups/db-XXXX.sql.gz | docker compose exec -T db psql -U social social
set -eu
mkdir -p backups
file="backups/db-$(date +%Y%m%d-%H%M%S).sql.gz"
docker compose exec -T db pg_dump -U social --clean --if-exists social | gzip > "$file"
echo "Saved $file"
# Photos and videos live in the "media" Docker volume. To copy it:
#   docker run --rm -v no-ai-social_media:/data -v "$PWD/backups":/out alpine tar czf /out/media-$(date +%Y%m%d).tgz -C /data .
