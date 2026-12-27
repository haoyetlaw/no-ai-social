#!/usr/bin/env bash
# First-time setup on a public server: asks five questions, makes up the secrets, saves
# everything in .env and starts the site. Safe to run again: it never changes an existing .env.
#
# To skip the questions: DOMAIN=human.example ADMIN_EMAILS=you@example.com TURN_EXTERNAL_IP=1.2.3.4 \
#   OPERATOR_NAME="Your name" CONTACT_EMAIL=hello@human.example scripts/setup-server.sh --yes
set -euo pipefail
cd "$(dirname "$0")/.."

yes=false
[ "${1:-}" = "--yes" ] && yes=true
stop() { echo; echo "Stopped: $*" >&2; exit 1; }
ask() { # <variable> <question> <default>
    local given="${!1:-$3}" answer=""
    if ! $yes; then
        read -r -p "$2${given:+ [$given]}: " answer
    fi
    printf -v "$1" '%s' "${answer:-$given}"
}

command -v docker >/dev/null || stop "Docker isn't installed. See docs/LAUNCH.md, step 4."
docker compose version >/dev/null 2>&1 || stop "Docker's compose plugin is missing. See docs/LAUNCH.md, step 4."
docker info >/dev/null 2>&1 || stop "Docker isn't running, or this user may not use it. Try: sudo $0"

if [ -f .env ]; then
    grep -q '^COMPOSE_FILE=.*docker-compose.prod.yml' .env ||
        stop "There is already a .env here, for test use. Move it away (mv .env env-old) and run this again."
    echo "Keeping the settings in .env."
else
    # The address this server uses to reach the internet. Nothing is sent.
    here=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1 || true)
    case "$here" in 10.* | 192.168.* | 127.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].* | 100.*) here="" ;; esac

    echo "Setting up Human on this server. Press Enter to accept what's in [brackets]."
    echo
    ask DOMAIN "Your site's name, such as human.example" ""
    DOMAIN=${DOMAIN#http://}
    DOMAIN=${DOMAIN#https://}
    DOMAIN=$(printf %s "${DOMAIN%%/*}" | tr 'A-Z' 'a-z')
    [[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || stop "\"$DOMAIN\" doesn't look like a site name."
    ask ADMIN_EMAILS "Your email, to become the admin" ""
    [[ "$ADMIN_EMAILS" =~ ^[^[:space:]\"\'\$]+@[^[:space:]\"\'\$]+$ ]] || stop "\"$ADMIN_EMAILS\" doesn't look like an email."
    ask TURN_EXTERNAL_IP "This server's public IPv4 address (your host's page shows it)" "$here"
    [[ "$TURN_EXTERNAL_IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || stop "\"$TURN_EXTERNAL_IP\" isn't an IPv4 address."
    echo
    echo "The privacy policy has to say who runs the site. Everyone can see the next two answers."
    ask OPERATOR_NAME "Your name or your company's" ""
    ask CONTACT_EMAIL "An email people can write to" ""
    # Only what's safe between quotes in .env and in the sed below.
    OPERATOR_NAME=$(printf %s "$OPERATOR_NAME" | tr -d '"$`|\\\n')
    [[ -z "$CONTACT_EMAIL" || "$CONTACT_EMAIL" =~ ^[^[:space:]\"\'\$]+@[^[:space:]\"\'\$]+$ ]] || stop "\"$CONTACT_EMAIL\" doesn't look like an email."

    umask 077
    random() { od -An -N "$1" -tx1 /dev/urandom | tr -d ' \n'; }
    sed -e "s|^DOMAIN=.*|DOMAIN=$DOMAIN|" \
        -e "s|^ADMIN_EMAILS=.*|ADMIN_EMAILS=${ADMIN_EMAILS//[|&\\]/}|" \
        -e "s|^OPERATOR_NAME=.*|OPERATOR_NAME=\"${OPERATOR_NAME//&/\\&}\"|" \
        -e "s|^CONTACT_EMAIL=.*|CONTACT_EMAIL=${CONTACT_EMAIL//[|&\\]/}|" \
        -e "s|^TURN_EXTERNAL_IP=.*|TURN_EXTERNAL_IP=$TURN_EXTERNAL_IP|" \
        -e "s|^MAIL_FROM=.*|MAIL_FROM=\"Human <no-reply@$DOMAIN>\"|" \
        -e "s|^JWT_SECRET=.*|JWT_SECRET=$(random 32)|" \
        -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(random 24)|" \
        -e "s|^S3_ACCESS_KEY=.*|S3_ACCESS_KEY=$(random 16)|" \
        -e "s|^S3_SECRET_KEY=.*|S3_SECRET_KEY=$(random 32)|" \
        -e "s|^TURN_SECRET=.*|TURN_SECRET=$(random 32)|" \
        -e "s|^OFFSITE_PASSPHRASE=.*|OFFSITE_PASSPHRASE=$(random 24)|" \
        .env.production.example >.env.new
    mv .env.new .env
    echo
    echo "Saved the settings and new secrets in .env. Copy that file into your password manager."
fi

setting() { sed -n "s/^$1=//p" .env | tail -n 1 | tr -d "\"'"; }
domain=$(setting DOMAIN)
ip=$(setting TURN_EXTERNAL_IP)

# Let's Encrypt allows only a few failed tries an hour, so look before asking for a certificate.
if [ "$domain" != localhost ]; then
    found=$(getent ahostsv4 "$domain" | awk '{print $1; exit}' || true)
    if [ "$found" != "$ip" ]; then
        echo
        echo "$domain points to ${found:-nothing} instead of $ip."
        echo "Add an A record for it at the place where you bought the name (docs/LAUNCH.md, step 3)."
        echo "New records can take up to an hour. Then run this again."
        exit 1
    fi
fi

echo
echo "Building the app. This takes 10 to 20 minutes the first time."
docker compose build
echo
echo "Checking the settings"
docker compose run --rm --no-deps -T api api check || stop "Fix the settings in .env and run this again."
# Caddy needs the two web ports for itself. Say what has them, or its own error is all there is to go on.
# With CADDY_OPTIONS (the automatic checks) it keeps to one address, and others may have the rest.
if [ -z "${CADDY_OPTIONS:-}" ] && command -v ss >/dev/null && [ -z "$(docker compose ps -q --status running caddy)" ]; then
    taken=$(ss -Hltnp '( sport = :80 or sport = :443 )')
    [ -z "$taken" ] || stop "Another program on this server uses port 80 or 443. Turn it off and run this again:
$taken"
fi
echo
echo "Starting"
docker compose up -d --wait --wait-timeout 600 || {
    docker compose ps -a
    docker compose logs --tail 30 api worker caddy
    stop "Something didn't start. The last log lines are above."
}
echo
echo "Human is running at https://$domain (the certificate can take a minute)."
echo "Next: scripts/launch-check.sh"
