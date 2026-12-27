#!/bin/sh
# Behind an HTTPS proxy or load balancer, every visitor seems to come from the proxy's address
# and shares one rate limit. TRUSTED_PROXIES lists the proxies whose X-Forwarded-For header can
# be believed: addresses or ranges, separated by commas, such as "10.0.0.0/8,172.16.0.0/12".
set -eu
out=/tmp/trusted_proxies.conf
: >"$out"
[ -n "${TRUSTED_PROXIES:-}" ] || exit 0
for p in $(echo "$TRUSTED_PROXIES" | tr ',' ' '); do
    case "$p" in
        *[!0-9a-fA-F.:/]*)
            echo "TRUSTED_PROXIES: \"$p\" is not an address or range" >&2
            exit 1
            ;;
    esac
    echo "set_real_ip_from $p;" >>"$out"
done
echo "real_ip_header X-Forwarded-For;" >>"$out"
echo "real_ip_recursive on;" >>"$out"
