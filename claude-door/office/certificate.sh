#!/bin/sh
# Keeps the certificate for the web address current. It proves the address
# through DNS, so the box is never involved, and CAA lets no other account do it.
set -eu
umask 027
trap 'kill $! 2>/dev/null; exit 0' TERM INT
while :; do
  if [ -e "$CERTIFICATES/certificates/$DOOR_NAME.crt" ]; then action=renew; else action=run; fi
  if "$LEGO" --accept-tos --server "$ACME_SERVER" --email "$ACME_EMAIL" --dns cloudflare --dns.resolvers 1.1.1.1:53 --dns.propagation-disable-ans \
    --domains "$DOOR_NAME" --path "$CERTIFICATES" "$action"; then
    chmod 700 "$CERTIFICATES/accounts"; chmod 750 "$CERTIFICATES/certificates"
    chmod 640 "$CERTIFICATES/certificates/$DOOR_NAME.key" "$CERTIFICATES/certificates/$DOOR_NAME.crt"; pause=43200
  else echo "certificate: $action failed; trying again in an hour"; pause=3600; fi
  sleep $pause & wait $! || true
done
