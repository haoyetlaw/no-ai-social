#!/usr/bin/env bash
# Updates a public server to the newest version: backup first, then download, build and restart.
# The site is away for a few seconds at the end.
set -euo pipefail
cd "$(dirname "$0")/.."
before=$(git rev-parse --short HEAD)
echo "Backing up"
scripts/backup.sh
echo "Downloading"
git pull --ff-only
echo "Building"
docker compose build
docker compose run --rm --no-deps -T api api check
docker compose up -d --wait --wait-timeout 600 --remove-orphans || {
    docker compose logs --tail 30 api worker web
    echo "The new version ($(git rev-parse --short HEAD)) didn't start. You came from $before."
    echo "docs/LAUNCH.md, \"An update went wrong\", says how to go back."
    exit 1
}
docker image prune -f >/dev/null
echo "Updated from $before to $(git rev-parse --short HEAD)."
