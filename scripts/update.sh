#!/usr/bin/env bash
# Updates a public server to the newest version: backup first, then download, build and restart.
# The site is away for a few seconds at the end.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ "${1:-}" != --downloaded ]; then
    before=$(git rev-parse --short HEAD)
    if ! git symbolic-ref -q HEAD >/dev/null; then
        echo "This server was put back to an earlier version ($before). To update it again, first run: git checkout main"
        exit 1
    fi
    echo "Backing up"
    scripts/backup.sh
    echo "Downloading"
    git pull --ff-only
    # The new version may do the rest differently.
    exec scripts/update.sh --downloaded "$before"
fi
before=$2

# Settings that are new since this server was set up, with what they mean.
new=$(awk -F= 'NR == FNR { if (/^[A-Z0-9_]+=/) have[$1]; next }
    /^[A-Z0-9_]+=/ { if (!($1 in have)) printf "%s%s\n", about, $0; about = ""; next }
    { about = /^# [^-]/ ? about $0 "\n" : "" }' .env .env.production.example)
if [ -n "$new" ]; then
    printf '\n%s\n' "$new" >>.env
fi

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
if [ -n "$new" ]; then
    echo
    echo "This version has new settings, added at the end of .env:"
    printf '%s\n' "$new" | sed 's/^/    /'
    echo "Fill in the empty ones with: sudo nano .env"
    echo "Then run: sudo docker compose up -d"
fi
