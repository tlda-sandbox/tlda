#!/bin/sh
# Claude's way into tlda, from the office computer (docs/claude-door.md).
#   door.sh start         open it
#   door.sh cut           close it and end every sign-in; it stays closed
#   door.sh add-passkey   print a code that saves one passkey
#   door.sh connect       accept one new connection from Claude, within ten minutes
#   door.sh lost-passkey  forget every passkey and end every sign-in
#   door.sh status
set -eu
DOOR_DIR=${CLAUDE_DOOR_DIR:-$HOME/.config/tlda/claude-door}; export DOOR_DIR
[ -f "$DOOR_DIR/door.env" ] || { echo "door: no settings at $DOOR_DIR/door.env" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
compose() { docker compose --env-file "$DOOR_DIR/door.env" -f "$here/compose.yaml" "$@"; }
one() { compose run --rm --no-deps -T door node run.mjs "$1"; }
case "${1:-}" in
  start) compose up -d --build --wait --wait-timeout 120 ;;
  cut)
    # The line first: whatever else goes wrong, nothing outside can call.
    compose kill line door || compose down
    [ -z "$(compose ps -q --status running line door)" ] || { echo "door: STILL OPEN: the containers are running. Quit Docker to close it." >&2; exit 1; }
    echo "Closed."
    one cancel || { echo "door: closed, but the sign-ins could not be ended. Do not start it again before running cut once more." >&2; exit 1; } ;;
  add-passkey|connect|status) one "$1" ;;
  lost-passkey) one forget-passkeys ;;
  *) sed -n '2,9s/^# \{0,1\}//p' "$0"; exit 2 ;;
esac
