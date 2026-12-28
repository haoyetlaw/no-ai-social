#!/usr/bin/env bash
# Brings back a backup. The site is offline while it runs.
#
#   scripts/restore.sh                             shows the backups
#   scripts/restore.sh db-20270101-030000.dump     replaces the live data with this one
#   scripts/restore.sh --offsite                   first downloads the off-site copy (new server)
#
# Add --yes to skip the question.
set -euo pipefail
cd "$(dirname "$0")/.."
yes=false
name=""
docker compose build -q backup
for a in "$@"; do
    case "$a" in
        --yes) yes=true ;;
        --offsite)
            docker compose stop backup
            docker compose run --rm -T backup fetch
            ;;
        *) name=$a ;;
    esac
done

if [ -z "$name" ]; then
    echo "Backups, newest first (times are UTC):"
    docker compose run --rm -T backup list
    echo
    echo "To bring one back: scripts/restore.sh <name>"
    exit 0
fi

if ! $yes; then
    echo "This takes the site back to $name. What people did since then disappears from it"
    echo "(it stays in a separate database until you remove it)."
    read -r -p "Type yes to go on: " answer
    [ "$answer" = yes ] || exit 1
fi
docker compose stop api
docker compose run --rm -T backup restore "$name" || {
    echo "Nothing was replaced in the database. Starting the site again as it was."
    docker compose up -d --wait
    exit 1
}
docker compose up -d --wait
echo "The site is back."
