#!/bin/sh
# Makes the tunnel at Cloudflare and points the web address at it. Run by `door
# address`, as root. Asks for the Cloudflare token, uses it here and forgets it:
# it is never written down or on a command line. What stays on this computer is
# the tunnel's own key, which can run this one tunnel and nothing else.
# Nothing the everyday user can set or write may choose what root runs here.
export HOME=/var/root PATH=/usr/bin:/bin:/usr/sbin:/sbin
set -eu
. "$(dirname "$0")/settings.sh"
settings "$ROOT/etc/door.env"
API=${CLOUDFLARE_API:-https://api.cloudflare.com/client/v4}
answer=$(mktemp)
trap 'rm -f "$answer"; [ ! -t 0 ] || stty echo' EXIT
trap 'exit 130' INT TERM HUP
# Hidden before it is asked for, so a quick paste is hidden too.
[ ! -t 0 ] || stty -echo
printf 'Paste the Cloudflare token and press Return (it will not be shown): '
IFS= read -r token || [ -n "$token" ]; echo
[ ! -t 0 ] || stty echo
case "$token" in '' | *[!A-Za-z0-9_-]*) echo "claude-door: that is not a Cloudflare token. Nothing was changed." >&2; exit 1 ;; esac

get() { plutil -extract "$1" raw -o - "$answer" 2>/dev/null; }
api() { # <method> <path> [json]
  printf 'header = "Authorization: Bearer %s"\n' "$token" |
    curl -q -sS --max-time 20 -K - -X "$1" -H 'Content-Type: application/json' ${3:+--data "$3"} "$API$2" > "$answer" || exit 1
  [ "$(get success)" = true ] || { echo "claude-door: Cloudflare refused $1 ${2%%\?*}: $(get errors.0.message || head -c 300 "$answer")" >&2; exit 1; }
}
# The zone is the address or a name above it.
zone=$DOOR_NAME
while :; do
  api GET "/zones?name=$zone"
  id=$(get result.0.id) && break
  case "$zone" in *.*.*) zone=${zone#*.} ;; *) echo "claude-door: this token cannot see $DOOR_NAME at Cloudflare" >&2; exit 1 ;; esac
done
account=$(get result.0.account.id)
api GET "/zones/$id/dns_records?name=$DOOR_NAME"
record=$(get result.0.content) || record=
tunnel=$(plutil -extract TunnelID raw -o - "$ROOT/etc/tunnel.json" 2>/dev/null) || tunnel=
if [ -n "$record" ] && [ "$record" != "$tunnel.cfargotunnel.com" ]; then
  echo "claude-door: $DOOR_NAME already points at $record. Nothing was changed." >&2; exit 1
fi
if [ -z "$tunnel" ]; then
  api POST "/accounts/$account/cfd_tunnel" "{\"name\":\"tlda-claude-door-$(date +%Y%m%d-%H%M%S)\",\"config_src\":\"local\"}"
  (umask 077; plutil -extract result.credentials_file json -o "$ROOT/etc/tunnel.new" "$answer")
  tunnel=$(plutil -extract TunnelID raw -o - "$ROOT/etc/tunnel.new")
  chown root:_claudetunnel "$ROOT/etc/tunnel.new"; chmod 640 "$ROOT/etc/tunnel.new"; mv "$ROOT/etc/tunnel.new" "$ROOT/etc/tunnel.json"
fi
[ -n "$record" ] || api POST "/zones/$id/dns_records" "{\"type\":\"CNAME\",\"name\":\"$DOOR_NAME\",\"content\":\"$tunnel.cfargotunnel.com\",\"proxied\":true}"
echo "address: $DOOR_NAME leads to this computer's tunnel"
