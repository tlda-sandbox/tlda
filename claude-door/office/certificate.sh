#!/bin/sh
# Gets or renews the certificate for the web address, once. It proves the
# address through DNS, so the box is never involved, and CAA lets no other
# account do it. part.sh decides when to run it.
set -eu
umask 027
if [ -e "$CERTIFICATES/certificates/$DOOR_NAME.crt" ]; then action=renew; else action=run; fi
"$LEGO" --accept-tos --server "$ACME_SERVER" --email "$ACME_EMAIL" --dns cloudflare --dns.resolvers 1.1.1.1:53 --dns.propagation-disable-ans \
  --domains "$DOOR_NAME" --path "$CERTIFICATES" "$action"
chmod 700 "$CERTIFICATES/accounts"; chmod 750 "$CERTIFICATES/certificates"
chmod 640 "$CERTIFICATES/certificates/$DOOR_NAME.key" "$CERTIFICATES/certificates/$DOOR_NAME.crt"
