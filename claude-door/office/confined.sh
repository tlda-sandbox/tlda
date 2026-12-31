#!/bin/sh
# Runs a command as one part's user, inside its sandbox, with only the settings
# that part needs. Must be started by root.
set -eu
. "$(dirname "$0")/settings.sh"
part=$1; user=$(user_of "$part"); shift
profile=$ROOT/app/claude-door/office/$part.sb
case "$part" in
  door) set -- DOOR_PUBLIC_URL="https://$DOOR_NAME" DOOR_PRIVATE_URL="$PRIVATE_URL" DOOR_PUBLIC_PORT="$PUBLIC_PORT" DOOR_PRIVATE_PORT="$PRIVATE_PORT" \
      DOOR_UPSTREAM="http://127.0.0.1:$FRONT_DOOR_PORT" DOOR_UPSTREAM_TOKEN_FILE="$ROOT/etc/upstream_token" DOOR_DATABASE="$ROOT/data/door.db" \
      DOOR_CERT="$ROOT/certificates/certificates/$DOOR_NAME.crt" DOOR_KEY="$ROOT/certificates/certificates/$DOOR_NAME.key" "$@" ;;
  line) set -- BOX_ADDRESS="$BOX_ADDRESS" BOX_PORT="$BOX_PORT" DOOR_ADDRESS=127.0.0.1 DOOR_PORT="$PUBLIC_PORT" LINE_KEY="$ROOT/etc/line_key" BOX_HOST_KEY="$ROOT/etc/box_host_key.pub" LINE_STATE="$ROOT/line" "$@" ;;
  certificate) set -- DOOR_NAME="$DOOR_NAME" ACME_EMAIL="$ACME_EMAIL" ACME_SERVER="${ACME_SERVER:-https://acme-v02.api.letsencrypt.org/directory}" CF_DNS_API_TOKEN_FILE="$ROOT/etc/dns_token" LEGO="$ROOT/app/bin/lego" CERTIFICATES="$ROOT/certificates" "$@" ;;
esac
exec /usr/bin/sudo -n -u "$user" /usr/bin/env -i PATH=/usr/bin:/bin HOME=/var/empty TMPDIR=/tmp \
  /usr/bin/sandbox-exec -D ROOT="$ROOT" -D FRONT="localhost:$FRONT_DOOR_PORT" -D PUBLIC="localhost:$PUBLIC_PORT" -D PRIVATE="localhost:$PRIVATE_PORT" -D BOX="*:$BOX_PORT" \
  -f "$profile" /usr/bin/env "$@"
