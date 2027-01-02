#!/bin/sh
# Claude's (and optionally Gemini's and Muse's) way into tlda, on this computer (docs/claude-door.md).
#   sudo /Library/tlda-claude-door/door start         open it, or take up new settings
#   sudo /Library/tlda-claude-door/door cut           close it and end every sign-in; it stays closed
#   sudo /Library/tlda-claude-door/door add-passkey   print a code that saves one passkey, and confirm it
#   sudo /Library/tlda-claude-door/door confirm-passkey  type what the device shows, to take a saved passkey into use
#   sudo /Library/tlda-claude-door/door connect       accept one new connection from Claude, within ten minutes
#   sudo /Library/tlda-claude-door/door gemini        save Gemini's return address, print its ID and secret, restart, and open a ten-minute window
#   sudo /Library/tlda-claude-door/door lost-passkey  forget every passkey and end every sign-in
#   sudo /Library/tlda-claude-door/door address       make the tunnel and point the web address at it
#   sudo /Library/tlda-claude-door/door status
#   sudo /Library/tlda-claude-door/door remove        take all of it off this computer
# Nothing the everyday user can set or write may choose what root runs here.
export HOME=/var/root PATH=/usr/bin:/bin:/usr/sbin:/sbin
set -eu
cd /
usage() { sed -n '2,12s/^# \{0,1\}//p' "$0"; exit 2; }
case "${1:-}" in start|cut|add-passkey|confirm-passkey|connect|gemini|lost-passkey|address|status|remove) ;; *) usage ;; esac
[ "$(id -u)" = 0 ] || { echo "claude-door: this needs the administrator password: sudo /Library/tlda-claude-door/door $1" >&2; exit 1; }
. /Library/tlda-claude-door/app/claude-door/office/settings.sh
one() { "$ROOT/app/claude-door/office/confined.sh" door "$ROOT/app/bin/node" --disable-warning=ExperimentalWarning "$ROOT/app/claude-door/run.mjs" "$@"; }
# Typed by the administrator from the device's own screen, so that the passkey that
# comes into use is the one on that device.
confirm_passkey() {
  printf 'Type what the device shows (XXXX-XXXX), or press Return to do it later with "door confirm-passkey": '
  IFS= read -r shown || [ -n "$shown" ] || { echo; return 0; }
  [ -z "$shown" ] || one confirm-passkey "$shown"
}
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
start_parts() {
  for part in door tunnel; do
    launchctl enable "system/$(label $part)"
    launchctl bootout "system/$(label $part)" 2>/dev/null || true
    for _ in $(seq 40); do loaded $part || break; sleep 0.25; done
    launchctl bootstrap system "/Library/LaunchDaemons/$(label $part).plist"
  done
  for _ in $(seq 60); do nc -z 127.0.0.1 "$PUBLIC_PORT" 2>/dev/null && break; sleep 1; done
  nc -z 127.0.0.1 "$PUBLIC_PORT" 2>/dev/null || { echo "claude-door: started, but the door is not listening. The end of $ROOT/log/door.log:" >&2; tail -3 "$ROOT/log/door.log" >&2; exit 1; }
}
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
outside_one() { # <host> <expected-text>
  said=$(curl -q -sS --max-time 10 --doh-url https://1.1.1.1/dns-query "https://$1/.well-known/oauth-protected-resource/mcp" 2>&1) || true
  case "$said" in
    *"$2"*) echo "outside: https://$1 reaches the door" ;;
    *) echo "outside: https://$1 does not reach the door yet. A new address can take Cloudflare from minutes to a day; 'door status' looks again. It answered: $(printf %s "$said" | head -c 200)"; return 1 ;;
  esac
}
outside() {
  ok=0
  outside_one "$DOOR_NAME" "Claude's servers only" || ok=1
  if [ -n "$GEMINI_NAME" ]; then
    if [ -s "$ROOT/etc/gemini_redirect" ] && [ -s "$ROOT/etc/gemini_client_secret" ] && [ -s "$ROOT/etc/upstream_token_gemini" ]; then
      outside_one "$GEMINI_NAME" "Google's servers only" || ok=1
    else
      echo "gemini: https://$GEMINI_NAME is not set up yet (run 'door gemini')"
    fi
  fi
  if muse_ready; then outside_one "$MUSE_NAME" "\"resource\":\"https://$MUSE_NAME/mcp\"" || ok=1
  elif [ -n "$MUSE_NAME" ]; then echo "muse: https://$MUSE_NAME is not set up yet (upstream_token_muse is missing: run install.sh with it in the prepared folder)"; fi
  return $ok
}
muse_ready() { [ -n "$MUSE_NAME" ] && [ -s "$ROOT/etc/upstream_token_muse" ]; }
dns_hint() {
  [ -n "$GEMINI_NAME$MUSE_NAME" ] || return 0
  tid=$(plutil -extract TunnelID raw -o - "$ROOT/etc/tunnel.json" 2>/dev/null) || tid=
  if [ -n "$tid" ]; then
    for name in $GEMINI_NAME $MUSE_NAME; do echo "Cloudflare DNS (if not added yet): proxied CNAME $name -> $tid.cfargotunnel.com"; done
  fi
}
case "$1" in
  start)
    start_parts
    echo "Open."
    dns_hint
    for _ in $(seq "${OUTSIDE_TRIES:-12}"); do outside >/dev/null && break; sleep 5; done
    outside || true ;;
  cut) one cancel || { echo "claude-door: closed, but the sign-ins could not be ended. Do not start it again before running cut once more." >&2; exit 1; }
    [ $lasts = yes ] ;;
  add-passkey) one "$1"; confirm_passkey ;;
  confirm-passkey)
    echo "For a passkey saved before this version: open $PRIVATE_URL/expect on that device, choose an app, and use the passkey. It shows what to type."
    confirm_passkey ;;
  connect) one "$1" ;;
  gemini)
    [ -n "$GEMINI_NAME" ] || { echo "claude-door: GEMINI_NAME is not set in $ROOT/etc/door.env. Nothing was changed." >&2; exit 1; }
    [ -f "$ROOT/etc/upstream_token_gemini" ] && [ ! -L "$ROOT/etc/upstream_token_gemini" ] && LC_ALL=C grep -Eqx '[a-f0-9]{64}' "$ROOT/etc/upstream_token_gemini" && [ "$(wc -c < "$ROOT/etc/upstream_token_gemini")" -le 65 ] \
      || { echo "claude-door: $ROOT/etc/upstream_token_gemini is missing or invalid. Re-run install.sh with it in the prepared folder." >&2; exit 1; }
    ! cmp -s "$ROOT/etc/upstream_token" "$ROOT/etc/upstream_token_gemini" \
      || { echo "claude-door: upstream_token_gemini must differ from upstream_token. Nothing was changed." >&2; exit 1; }
    existing_redirect=
    [ ! -s "$ROOT/etc/gemini_redirect" ] || existing_redirect=$(cat "$ROOT/etc/gemini_redirect")
    if [ -n "$existing_redirect" ]; then
      printf 'Paste Gemini'\''s return address (press Return to keep %s): ' "$existing_redirect"
    else
      printf 'Paste Gemini'\''s return address (https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-...): '
    fi
    IFS= read -r redirect || [ -n "$redirect" ]
    [ -n "$redirect" ] || redirect=$existing_redirect
    printf '%s\n' "$redirect" | LC_ALL=C grep -Eqx 'https://oauth-redirect\.googleusercontent\.com/r/user_bound_custom-mcp-[A-Za-z0-9_-]+' \
      || { echo "claude-door: that is not a valid Gemini return address. Nothing was changed." >&2; exit 1; }
    (umask 077; printf '%s\n' "$redirect" > "$ROOT/etc/gemini_redirect.new")
    chown root:_claudedoor "$ROOT/etc/gemini_redirect.new"; chmod 640 "$ROOT/etc/gemini_redirect.new"
    mv "$ROOT/etc/gemini_redirect.new" "$ROOT/etc/gemini_redirect"
    if ! { [ -f "$ROOT/etc/gemini_client_secret" ] && [ ! -L "$ROOT/etc/gemini_client_secret" ] && LC_ALL=C grep -Eqx '[a-f0-9]{64}' "$ROOT/etc/gemini_client_secret" && [ "$(wc -c < "$ROOT/etc/gemini_client_secret")" -le 65 ]; }; then
      (umask 077; "$ROOT/app/bin/node" -e "console.log(require('crypto').randomBytes(32).toString('hex'))" > "$ROOT/etc/gemini_client_secret.new")
      chown root:_claudedoor "$ROOT/etc/gemini_client_secret.new"; chmod 640 "$ROOT/etc/gemini_client_secret.new"
      mv "$ROOT/etc/gemini_client_secret.new" "$ROOT/etc/gemini_client_secret"
    fi
    secret=$(cat "$ROOT/etc/gemini_client_secret")
    start_parts
    one connect-gemini
    echo "Gemini entrance is open:"
    dns_hint
    echo "  MCP URL:       https://$GEMINI_NAME/mcp"
    echo "  Client ID:     tlda-gemini"
    echo "  Client Secret: $secret"
    echo "Enter the Client ID and Client Secret in Gemini, press Next, and approve with your passkey within ten minutes."
    echo "If Gemini fails at the last step on Google's side, run 'sudo /Library/tlda-claude-door/door gemini' again." ;;
  status)
    outside || true
    dns_hint
    one status ;;
  lost-passkey) one forget-passkeys ;;
  remove)
    stop
    for part in tunnel door; do launchctl enable "system/$(label $part)" || true; rm -f "/Library/LaunchDaemons/$(label $part).plist"; done
    pfctl -a "$ANCHOR" -F rules 2>/dev/null || true
    for part in tunnel door; do dscl . -delete "/Users/$(user_of $part)" 2>/dev/null || true; dscl . -delete "/Groups/$(user_of $part)" 2>/dev/null || true; done
    rm -rf /Library/tlda-claude-door
    echo "Removed from this computer. Still there, and done elsewhere (docs/claude-door.md, Remove): the tunnel and its address(es) at Cloudflare, two tailscale serve entries, the connector(s) in Claude/Gemini, and their token(s) on tlda's server." ;;
  address) exec "$ROOT/app/claude-door/office/address.sh" ;;
esac
