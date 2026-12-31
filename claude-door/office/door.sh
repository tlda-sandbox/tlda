#!/bin/sh
# Claude's way into tlda, from the office computer (docs/claude-door.md).
#   sudo /Library/tlda-claude-door/door start         open it
#   sudo /Library/tlda-claude-door/door cut           close it and end every sign-in; it stays closed
#   sudo /Library/tlda-claude-door/door add-passkey   print a code that saves one passkey
#   sudo /Library/tlda-claude-door/door connect       accept one new connection from Claude, within ten minutes
#   sudo /Library/tlda-claude-door/door lost-passkey  forget every passkey and end every sign-in
#   sudo /Library/tlda-claude-door/door address       put its DNS records in place, and check them
#   sudo /Library/tlda-claude-door/door status
set -eu
cd /
usage() { sed -n '2,9s/^# \{0,1\}//p' "$0"; exit 2; }
case "${1:-}" in start|cut|add-passkey|connect|lost-passkey|address|status) ;; *) usage ;; esac
[ "$(id -u)" = 0 ] || { echo "claude-door: this needs the administrator password: sudo /Library/tlda-claude-door/door $1" >&2; exit 1; }
. /Library/tlda-claude-door/app/claude-door/office/settings.sh
one() { "$ROOT/app/claude-door/office/confined.sh" door "$ROOT/app/bin/node" --disable-warning=ExperimentalWarning "$ROOT/app/claude-door/run.mjs" "$1"; }
label() { echo "com.tlda.claude-door.$1"; }
loaded() { launchctl print "system/$(label "$1")" >/dev/null 2>&1; }
running() { pgrep -U "$(user_of "$1")" >/dev/null 2>&1; }
case "$1" in
  start)
    for part in certificate door line; do
      launchctl enable "system/$(label $part)"
      loaded $part || launchctl bootstrap system "/Library/LaunchDaemons/$(label $part).plist"
    done
    # The first time, the door waits for its certificate.
    for _ in $(seq "${START_WAIT:-240}"); do nc -z 127.0.0.1 "$PUBLIC_PORT" 2>/dev/null && { echo "Open."; exit 0; }; sleep 1; done
    echo "claude-door: started, but the door is not listening yet. The end of $ROOT/log/door.log:" >&2; tail -3 "$ROOT/log/door.log" >&2; exit 1 ;;
  cut)
    # The line first: whatever else goes wrong, nothing outside can call.
    for part in line door; do
      launchctl disable "system/$(label $part)"
      launchctl bootout "system/$(label $part)" 2>/dev/null || true
      pkill -KILL -U "$(user_of $part)" 2>/dev/null || true
    done
    sleep 0.3
    if running line || running door; then echo "claude-door: STILL OPEN: it could not be stopped. Shut the computer down to close it." >&2; exit 1; fi
    echo "Closed."
    one cancel || { echo "claude-door: closed, but the sign-ins could not be ended. Do not start it again before running cut once more." >&2; exit 1; } ;;
  add-passkey|connect) one "$1" ;;
  status)
    for part in line door; do if running $part; then echo "$part: running"; else echo "$part: stopped"; fi; done
    if loaded certificate; then echo "certificate: checked twice a day"; else echo "certificate: not being renewed"; fi
    one status ;;
  lost-passkey) one forget-passkeys ;;
  address) exec "$ROOT/app/claude-door/office/address.sh" ;;
esac
