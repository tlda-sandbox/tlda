#!/bin/sh
# Claude's way into tlda, from the office computer (docs/claude-door.md).
#   sudo /Library/tlda-claude-door/door start         open it
#   sudo /Library/tlda-claude-door/door cut           close it and end every sign-in; it stays closed
#   sudo /Library/tlda-claude-door/door add-passkey   print a code that saves one passkey
#   sudo /Library/tlda-claude-door/door connect       accept one new connection from Claude, within ten minutes
#   sudo /Library/tlda-claude-door/door lost-passkey  forget every passkey and end every sign-in
#   sudo /Library/tlda-claude-door/door address       the DNS records it needs, and whether they are there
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
    for _ in $(seq 30); do nc -z 127.0.0.1 "$PUBLIC_PORT" 2>/dev/null && { echo "Open."; exit 0; }; sleep 1; done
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
  address)
    # Whoever controls the box could otherwise get a certificate for the
    # address, and with it read everything. This leaves only our own account.
    host=${ACME_SERVER:-https://acme-v02.api.letsencrypt.org/directory}; host=${host#https://}; host=${host%%/*}
    account=$(sed -n 's/.*"uri": *"\([^"]*\)".*/\1/p' "$ROOT/certificates/accounts/$host/$ACME_EMAIL/account.json" 2>/dev/null | head -1)
    [ -n "$account" ] || { echo "claude-door: there is no certificate account yet; run start first, then this again in a few minutes" >&2; exit 1; }
    lock="letsencrypt.org; validationmethods=dns-01; accounturi=$account"
    echo "$DOOR_NAME needs these records:"
    echo "  A              $BOX_ADDRESS"
    echo "  CAA issue      $lock"
    echo "  CAA issuewild  ;"
    found=$(dig +short +time=3 +tries=2 CAA "$DOOR_NAME" @1.1.1.1 2>/dev/null) || found=
    wrong=0
    [ "$(dig +short +time=3 +tries=2 A "$DOOR_NAME" @1.1.1.1 2>/dev/null)" = "$BOX_ADDRESS" ] && echo "address: right" || { echo "address: NOT THERE YET"; wrong=1; }
    # Exactly these two: any other issuer listed would be let in as well.
    if [ "$(printf '%s\n' "$found" | sort)" = "$(printf '0 issue "%s"\n0 issuewild ";"\n' "$lock" | sort)" ]; then echo "lock: right"; else echo "lock: NOT IN PLACE. Found: ${found:-nothing}"; wrong=1; fi
    exit $wrong ;;
esac
