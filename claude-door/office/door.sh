#!/bin/sh
# Claude's way into tlda, on this computer (docs/claude-door.md).
#   sudo /Library/tlda-claude-door/door start         open it, or take up new settings
#   sudo /Library/tlda-claude-door/door cut           close it and end every sign-in; it stays closed
#   sudo /Library/tlda-claude-door/door add-passkey   print a code that saves one passkey
#   sudo /Library/tlda-claude-door/door connect       accept one new connection from Claude, within ten minutes
#   sudo /Library/tlda-claude-door/door lost-passkey  forget every passkey and end every sign-in
#   sudo /Library/tlda-claude-door/door address       make the tunnel and point the web address at it
#   sudo /Library/tlda-claude-door/door status
#   sudo /Library/tlda-claude-door/door remove        take all of it off this computer
# Nothing the everyday user can set or write may choose what root runs here.
export HOME=/var/root PATH=/usr/bin:/bin:/usr/sbin:/sbin
set -eu
cd /
usage() { sed -n '2,10s/^# \{0,1\}//p' "$0"; exit 2; }
case "${1:-}" in start|cut|add-passkey|connect|lost-passkey|address|status|remove) ;; *) usage ;; esac
[ "$(id -u)" = 0 ] || { echo "claude-door: this needs the administrator password: sudo /Library/tlda-claude-door/door $1" >&2; exit 1; }
. /Library/tlda-claude-door/app/claude-door/office/settings.sh
one() { "$ROOT/app/claude-door/office/confined.sh" door "$ROOT/app/bin/node" --disable-warning=ExperimentalWarning "$ROOT/app/claude-door/run.mjs" "$1"; }
label() { echo "com.tlda.claude-door.$1"; }
loaded() { launchctl print "system/$(label "$1")" >/dev/null 2>&1; }
running() { pgrep -U "$(user_of "$1")" >/dev/null 2>&1; }
# Closing never waits for anything, a mistake in door.env least of all, and goes
# on when one of its steps fails.
lasts=yes
stop() {
  # The tunnel first: whatever else goes wrong, nothing outside can call.
  for part in tunnel door; do
    launchctl disable "system/$(label $part)" || lasts=no
    launchctl bootout "system/$(label $part)" 2>/dev/null || true
    pkill -KILL -U "$(user_of $part)" 2>/dev/null || true
  done
  sleep 0.5
  if running tunnel || running door; then echo "claude-door: STILL OPEN: it could not be stopped. Shut the computer down to close it." >&2; exit 1; fi
}
show() { for part in tunnel door; do if running $part; then echo "$part: running"; else echo "$part: stopped"; fi; done; }
case "$1" in
  cut)
    stop; if [ $lasts = yes ]; then echo "Closed."; else echo "Closed, but it may open again after a restart: macOS did not take the order to keep it off."; fi
    (settings "$ROOT/etc/door.env") || { echo "claude-door: closed, but the sign-ins could not be ended until that file is right. Then run cut again, before start." >&2; exit 1; } ;;
  status) show ;;
esac
[ "$1" = remove ] || settings "$ROOT/etc/door.env"
# Calls the web address the way a stranger would. The door turning that call
# away is the proof that calls arrive. Asked of a public name server, since this
# computer's own may remember that the address was not there a minute ago.
outside() {
  said=$(curl -q -sS --max-time 10 --doh-url https://1.1.1.1/dns-query "https://$DOOR_NAME/.well-known/oauth-protected-resource/mcp" 2>&1) || true
  case "$said" in
    *"Claude's servers only"*) echo "outside: https://$DOOR_NAME reaches the door" ;;
    *) echo "outside: https://$DOOR_NAME does not reach the door yet. A new address can take Cloudflare from minutes to a day; 'door status' looks again. It answered: $(printf %s "$said" | head -c 200)"; return 1 ;;
  esac
}
case "$1" in
  start)
    for part in door tunnel; do
      launchctl enable "system/$(label $part)"
      launchctl bootout "system/$(label $part)" 2>/dev/null || true
      for _ in $(seq 40); do loaded $part || break; sleep 0.25; done
      launchctl bootstrap system "/Library/LaunchDaemons/$(label $part).plist"
    done
    for _ in $(seq 60); do nc -z 127.0.0.1 "$PUBLIC_PORT" 2>/dev/null && break; sleep 1; done
    nc -z 127.0.0.1 "$PUBLIC_PORT" 2>/dev/null || { echo "claude-door: started, but the door is not listening. The end of $ROOT/log/door.log:" >&2; tail -3 "$ROOT/log/door.log" >&2; exit 1; }
    echo "Open."
    for _ in $(seq "${OUTSIDE_TRIES:-12}"); do outside >/dev/null && break; sleep 5; done
    outside || true ;;
  cut) one cancel || { echo "claude-door: closed, but the sign-ins could not be ended. Do not start it again before running cut once more." >&2; exit 1; }
    [ $lasts = yes ] ;;
  add-passkey|connect) one "$1" ;;
  status)
    outside || true
    one status ;;
  lost-passkey) one forget-passkeys ;;
  remove)
    stop
    for part in tunnel door; do launchctl enable "system/$(label $part)" || true; rm -f "/Library/LaunchDaemons/$(label $part).plist"; done
    pfctl -a "$ANCHOR" -F rules 2>/dev/null || true
    for part in tunnel door; do dscl . -delete "/Users/$(user_of $part)" 2>/dev/null || true; dscl . -delete "/Groups/$(user_of $part)" 2>/dev/null || true; done
    rm -rf /Library/tlda-claude-door
    echo "Removed from this computer. Still there, and done elsewhere (docs/claude-door.md, Remove): the tunnel and its address at Cloudflare, two tailscale serve entries, the connector in Claude, and its token on tlda's server." ;;
  address) exec "$ROOT/app/claude-door/office/address.sh" ;;
esac
