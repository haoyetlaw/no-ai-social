#!/usr/bin/env bash
# Run this on the server: says in plain words whether the site is ready for real people.
# Changes nothing.
set -u
cd "$(dirname "$0")/.." || exit

bad=0
later=0
ok() { echo "  ok     $*"; }
no() { echo "  FIX    $*"; bad=$((bad + 1)); }
hmm() { echo "  LATER  $*"; later=$((later + 1)); }
setting() { sed -n "s/^$1=//p" .env | tail -n 1 | tr -d "\"'"; }

grep -qs '^COMPOSE_FILE=.*docker-compose.prod.yml' .env || {
    echo "This isn't set up as a public server yet. Run scripts/setup-server.sh first."
    exit 1
}
domain=$(setting DOMAIN)
site="https://$domain"
# For trying this out on one computer, where the certificate is home-made.
curl_opts=(-sS -m 15)
[ "$domain" = localhost ] && curl_opts+=(-k)

echo "Settings"
if out=$(docker compose run --rm --no-deps -T api api check 2>&1); then
    ok "Nothing unsafe in .env"
    [ -n "$(setting SMTP_HOST)" ] && ok "The email provider accepts the login"
else
    no "$(echo "$out" | grep -v '^warning:' | sed 's/^Error: //')"
fi
while read -r w; do
    [ -n "$w" ] || continue
    case "$w" in
        *SMTP_HOST* | *MAIL_FROM* | *ADMIN_EMAILS* | *OPERATOR_NAME*) no "$w" ;;
        *) hmm "$w" ;;
    esac
done < <(echo "$out" | sed -n 's/^warning: //p')
[ "$(stat -c %a .env)" = 600 ] && ok ".env can only be read by its owner" || no "Others on this server can read .env. Run: chmod 600 .env"

echo "Running"
down=$(comm -23 <(docker compose config --services | sort) <(docker compose ps --status running --services | sort) | xargs)
[ -z "$down" ] && ok "Every part is running" || no "Not running: $down. See: docker compose logs $down"

echo "Website"
if answer=$(curl "${curl_opts[@]}" "$site/api/health" 2>&1) && [[ "$answer" == *'"ok":true'* ]]; then
    ok "$site answers, with a valid certificate"
    curl "${curl_opts[@]}" -o /dev/null -D - "$site/" | grep -qi '^strict-transport-security' &&
        ok "Browsers are told to always use https" || no "The Strict-Transport-Security header is missing"
    config=$(curl "${curl_opts[@]}" "$site/api/auth/config")
    [[ "$config" == *'"phone_dev_mode":false'* && "$config" == *'"google_dev_mode":false'* ]] &&
        ok "Test sign-ins are off" || no "Test sign-ins are ON: anyone can sign in as anyone"
else
    no "$site doesn't work: ${answer:0:200}. See: docker compose logs caddy"
fi
to=$(curl "${curl_opts[@]}" -o /dev/null -w '%{redirect_url}' "http://$domain/" 2>/dev/null)
[[ "$to" == https://* ]] && ok "http:// sends people to https://" || no "http://$domain doesn't lead to https"

echo "Closed doors"
open=""
for port in 5432 6379 8000 8001 8080 8333 9100; do
    # What listens on this port (state 0A) at any address other than this computer's own.
    cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk -v p="$(printf ':%04X' "$port")" '
        $4 == "0A" && substr($2, length($2) - 4) == p &&
        $2 !~ /^[0-9A-F]{6}7F:/ && $2 !~ /^0{24}01000000:/ && $2 !~ /^0{16}FFFF0000[0-9A-F]{6}7F:/ { found = 1 }
        END { exit !found }' && open="$open $port"
done
[ -z "$open" ] && ok "The database, storage and other inside parts can't be reached from outside" ||
    no "These inside ports are open to the world:$open"

echo "Backups"
status() { docker compose exec -T backup cat "/status/$1" 2>/dev/null; }
last=$(status ok || true)
if [ -n "$(status error)" ]; then
    no "The last backup failed: $(status error)"
elif [ -z "$last" ]; then
    no "No backup yet. Run: scripts/backup.sh"
elif [ $(($(date +%s) - last)) -gt 93600 ]; then
    no "The last good backup is over a day old. See: docker compose logs backup"
else
    ok "The last backup is recent, and was test-restored"
fi
[ -n "$(status offsite)" ] && ok "A copy is kept on other storage" ||
    hmm "Backups are only on this server. If it's lost, so are they. Set OFFSITE_BUCKET in .env (docs/LAUNCH.md, step 7)"

echo "Room"
free=$(df -Pk . | awk 'NR==2 {print int($4 / 1048576)}')
[ "$free" -ge 10 ] && ok "$free GB of disk free" || no "Only $free GB of disk free"
mem=$(awk '/MemTotal/ {print int($2 / 1048576 + 0.5)}' /proc/meminfo)
[ "$mem" -ge 4 ] && ok "$mem GB of memory" || hmm "$mem GB of memory is tight for converting videos; 8 GB is comfortable"

echo
if [ $bad -gt 0 ]; then
    echo "Not ready: $bad to fix."
    exit 1
fi
echo "Ready for people.$([ $later -gt 0 ] && echo " $later to look at when you can.")"
echo "Two things only you can check: a real confirmation email arrives, and a call connects with one phone on mobile data."
