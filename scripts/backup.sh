#!/usr/bin/env sh
# Saves the database, photos and videos to backups/ now, and checks that the database copy can be
# restored. Needs the stack to be running. On a public server this also happens every night.
# To bring a copy back: scripts/restore.sh
set -eu
cd "$(dirname "$0")/.."
docker compose build -q backup
docker compose run --rm -T backup now
