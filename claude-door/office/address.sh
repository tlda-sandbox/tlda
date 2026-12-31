#!/bin/sh
# Puts the web address's DNS records in place and checks them from outside.
# Run by `door address`, as root: only Apple's own curl and plutil see the
# token, which is never on a command line.
#
# The lock is the CAA records. Whoever controls the box could otherwise get a
# certificate for the address and read everything. These leave only our own
# account, proved through DNS, which the box cannot touch.
set -eu
. "$(dirname "$0")/settings.sh"
API=${CLOUDFLARE_API:-https://api.cloudflare.com/client/v4}
host=${ACME_SERVER:-https://acme-v02.api.letsencrypt.org/directory}; host=${host#https://}; host=${host%%/*}
account=$(sed -n 's/.*"uri": *"\([^"]*\)".*/\1/p' "$ROOT/certificates/accounts/$host/$ACME_EMAIL/account.json" 2>/dev/null | head -1)
[ -n "$account" ] || { echo "claude-door: there is no certificate account yet. Run this again in a minute." >&2; exit 1; }
lock="letsencrypt.org; validationmethods=dns-01; accounturi=$account"

answer=$(mktemp); trap 'rm -f "$answer"' EXIT
get() { plutil -extract "$1" raw -o - "$answer" 2>/dev/null; }
api() { # <method> <path> [json]
  printf 'header = "Authorization: Bearer %s"\n' "$(cat "$ROOT/etc/dns_token")" |
    curl -sS --max-time 20 -K - -X "$1" -H 'Content-Type: application/json' ${3:+--data "$3"} "$API$2" > "$answer" || exit 1
  [ "$(get success)" = true ] || { echo "claude-door: Cloudflare refused: $(get errors.0.message || head -c 300 "$answer")" >&2; exit 1; }
}
# The zone is the address or a name above it.
zone=$DOOR_NAME
while :; do
  api GET "/zones?name=$zone"
  id=$(get result.0.id) && break
  case "$zone" in *.*.*) zone=${zone#*.} ;; *) echo "claude-door: this token cannot see $DOOR_NAME at Cloudflare" >&2; exit 1 ;; esac
done
there() { api GET "/zones/$id/dns_records?type=$1&name=$DOOR_NAME"; get result.0.id >/dev/null; }
there A || api POST "/zones/$id/dns_records" "{\"type\":\"A\",\"name\":\"$DOOR_NAME\",\"content\":\"$BOX_ADDRESS\",\"ttl\":300,\"proxied\":false}"
there CAA || {
  api POST "/zones/$id/dns_records" "{\"type\":\"CAA\",\"name\":\"$DOOR_NAME\",\"ttl\":300,\"data\":{\"flags\":0,\"tag\":\"issue\",\"value\":\"$lock\"}}"
  api POST "/zones/$id/dns_records" "{\"type\":\"CAA\",\"name\":\"$DOOR_NAME\",\"ttl\":300,\"data\":{\"flags\":0,\"tag\":\"issuewild\",\"value\":\";\"}}"
}

# Asked of the address's own name server, as a certificate authority would.
# Spacing is not part of a record's meaning; everything else has to match.
plain() { printf '%s\n' "$1" | tr -d ' \t' | sort; }
wanted=$(printf '0 issue "%s"\n0 issuewild ";"\n' "$lock" | sort)
for try in 1 2 3 4 5 6 7 8 9 10; do
  server=$(dig +short +time=3 NS "$zone" 2>/dev/null | head -1)
  a=$(dig +short +time=3 A "$DOOR_NAME" "@${server:-1.1.1.1}" 2>/dev/null) || a=
  caa=$(dig +short +time=3 CAA "$DOOR_NAME" "@${server:-1.1.1.1}" 2>/dev/null) || caa=
  [ "$a" = "$BOX_ADDRESS" ] && [ "$(plain "$caa")" = "$(plain "$wanted")" ] && { echo "address: right"; echo "lock: right"; exit 0; }
  [ -n "${ONCE:-}" ] && break
  sleep 3
done
if [ "$a" = "$BOX_ADDRESS" ]; then echo "address: right"; else echo "address: WRONG. It should be $BOX_ADDRESS and is ${a:-not there}."; fi
if [ "$(plain "$caa")" = "$(plain "$wanted")" ]; then echo "lock: right"; else
  echo "lock: NOT IN PLACE. Only these two may be there:"; printf '%s\n' "$wanted" | sed 's/^/  /'
  echo "but outside it shows:"; printf '%s\n' "${caa:-nothing}" | sed 's/^/  /'
  echo "Cloudflare adds others, and hides them in its dashboard, while Universal SSL is on. Turn that off under SSL/TLS, Edge Certificates, then run this again."
fi
exit 1
