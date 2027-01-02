#!/bin/sh
# Runs a command as one part's user, inside its sandbox, with only the settings
# that part needs. Must be started by root.
# Nothing the everyday user can set or write may choose what root runs here.
export HOME=/var/root PATH=/usr/bin:/bin:/usr/sbin:/sbin
set -eu
. "$(dirname "$0")/settings.sh"
settings "$ROOT/etc/door.env"
part=$1; user=$(user_of "$part"); shift
if [ "$part" = door ]; then
  if [ -n "$GEMINI_NAME" ]; then
    set -- DOOR_GEMINI_PUBLIC_URL="https://$GEMINI_NAME" DOOR_GEMINI_UPSTREAM_TOKEN_FILE="$ROOT/etc/upstream_token_gemini" \
      DOOR_GEMINI_CLIENT_ID="tlda-gemini" DOOR_GEMINI_CLIENT_SECRET_FILE="$ROOT/etc/gemini_client_secret" \
      DOOR_GEMINI_REDIRECT_FILE="$ROOT/etc/gemini_redirect" "$@"
  fi
  if [ -n "$MUSE_NAME" ]; then
    set -- DOOR_MUSE_PUBLIC_URL="https://$MUSE_NAME" DOOR_MUSE_UPSTREAM_TOKEN_FILE="$ROOT/etc/upstream_token_muse" "$@"
  fi
  set -- DOOR_PUBLIC_URL="https://$DOOR_NAME" DOOR_PRIVATE_URL="$PRIVATE_URL" DOOR_PUBLIC_PORT="$PUBLIC_PORT" DOOR_PRIVATE_PORT="$PRIVATE_PORT" DOOR_OWNER_LOGIN="$OWNER_LOGIN" \
    DOOR_UPSTREAM="http://$FRONT_DOOR_ADDRESS:$FRONT_DOOR_PORT" DOOR_UPSTREAM_TOKEN_FILE="$ROOT/etc/upstream_token" DOOR_DATABASE="$ROOT/data/door.db" "$@"
fi
# A profile can say "this computer" or "any computer", and nothing between.
if [ "$FRONT_DOOR_ADDRESS" = 127.0.0.1 ]; then front=localhost; else front='*'; fi
exec /usr/bin/sudo -n -u "$user" /usr/bin/env -i PATH=/usr/bin:/bin HOME=/var/empty TMPDIR=/tmp \
  /usr/bin/sandbox-exec -D ROOT="$ROOT" -D FRONT="$front:$FRONT_DOOR_PORT" -D PUBLIC="localhost:$PUBLIC_PORT" -D PRIVATE="localhost:$PRIVATE_PORT" -D EDGE="*:$EDGE_PORT" -D NAMES="*:$NAMES_PORT" \
  -f "$ROOT/app/claude-door/office/$part.sb" /usr/bin/env "$@"
