#!/bin/sh
# launchd runs this as root for each part: door or tunnel. It puts the firewall
# rules in force and checks them, only then starts the part as its own user
# inside its sandbox, and stops it if the rules ever go away.
# Nothing the everyday user can set or write may choose what root runs here.
export HOME=/var/root PATH=/usr/bin:/bin:/usr/sbin:/sbin
set -eu
cd /
. "$(dirname "$0")/settings.sh"
part=$1; user=$(user_of "$part")
fail() { echo "$part: not started: $1" >&2; sleep 10; exit 1; }
(settings "$ROOT/etc/door.env") || fail 'its settings cannot be used'
settings "$ROOT/etc/door.env"
in_force() { pfctl -a "$ANCHOR" -s rules 2>/dev/null; }
firewall_on() {
  pfctl -s info 2>/dev/null | grep -q '^Status: Enabled' &&
    pfctl -s rules 2>/dev/null | grep -q '^anchor "com.apple/\*"' &&
    [ -n "$expected" ] && [ "$(in_force)" = "$expected" ]
}
pfctl -s rules 2>/dev/null | grep -q '^anchor "com.apple/\*"' || pfctl -f /etc/pf.conf 2>/dev/null || true
# The parts start together, and pf takes one change at a time. `-o none`: the
# optimizer would gather addresses into a table and name it at random, so no
# two loads would compare equal.
load() { for _ in 1 2 3 4 5 6 7 8; do rules | pfctl -o none -a "$ANCHOR" -f - 2>/dev/null && return; sleep 1; done; return 1; }
load || fail 'the firewall refused the rules'
expected=$(in_force)
pfctl -s info 2>/dev/null | grep -q '^Status: Enabled' || pfctl -E 2>/dev/null || true
firewall_on || fail 'the firewall rules are not in force'
# Loaded is not the same as holding, on a network interface that another program
# made. So the part's user tries tlda's own port, which has to be out of reach.
# root tries it first: if nobody can connect, the test shows nothing.
nc -z -G 3 -w 3 "$FRONT_DOOR_ADDRESS" "$SERVER_PORT" 2>/dev/null || fail "tlda does not answer at $FRONT_DOOR_ADDRESS port $SERVER_PORT, so the firewall cannot be tested. It tries again by itself"
! sudo -n -u "$user" nc -z -G 3 -w 3 "$FRONT_DOOR_ADDRESS" "$SERVER_PORT" 2>/dev/null || fail "the firewall does not hold: $user can reach $FRONT_DOOR_ADDRESS port $SERVER_PORT"

case "$part" in
  door) set -- "$ROOT/app/bin/node" --disable-warning=ExperimentalWarning "$ROOT/app/claude-door/run.mjs" serve ;;
  tunnel)
    id=$(plutil -extract TunnelID raw -o - "$ROOT/etc/tunnel.json" 2>/dev/null) || fail "there is no tunnel yet: run 'door address'"
    # Kept here and not at Cloudflare, so nobody there or in the account can
    # point it at anything else. Only what each app calls is passed on.
    path_regex='^/(mcp|token|\.well-known/(oauth-protected-resource(/mcp)?|oauth-authorization-server|openid-configuration))$'
    {
      printf 'tunnel: %s\ncredentials-file: %s/etc/tunnel.json\ningress:\n' "$id" "$ROOT"
      printf '  - hostname: %s\n    path: %s\n    service: http://127.0.0.1:%s\n' "$DOOR_NAME" "$path_regex" "$PUBLIC_PORT"
      if [ -n "$GEMINI_NAME" ]; then
        printf '  - hostname: %s\n    path: %s\n    service: http://127.0.0.1:%s\n' "$GEMINI_NAME" "$path_regex" "$PUBLIC_PORT"
      fi
      if [ -n "$MUSE_NAME" ]; then
        printf '  - hostname: %s\n    path: %s\n    service: http://127.0.0.1:%s\n' "$MUSE_NAME" "$(printf %s "$path_regex" | sed 's/(mcp|/(mcp|authorize|/')" "$PUBLIC_PORT"
      fi
      printf '  - service: http_status:404\n'
    } > "$ROOT/etc/tunnel.yml"
    chmod 644 "$ROOT/etc/tunnel.yml"
    set -- "$ROOT/app/bin/cloudflared" tunnel --config "$ROOT/etc/tunnel.yml" --no-autoupdate --no-prechecks --management-diagnostics=false \
      --metrics 127.0.0.1:0 --protocol http2 --edge-ip-version 4 run ;;
esac
trap 'pkill -TERM -U "$user" 2>/dev/null; wait 2>/dev/null; exit 0' TERM INT
# Kills everything the part has the moment a check finds the rules gone.
# launchd then starts this script, and the rules, again.
"$ROOT/app/claude-door/office/confined.sh" "$part" "$@" & child=$!
while kill -0 $child 2>/dev/null; do
  if ! firewall_on; then
    pkill -KILL -U "$user" || true
    echo "$part: stopped: the firewall rules are no longer in force" >&2
    exit 1
  fi
  sleep 5 & wait $! || true
done
wait $child
