#!/bin/sh
set -eu
for name in DOOR_NAME OFFICE_ADDRESS BOX_HOST_KEY LINE_PUBLIC_KEY; do
  eval "[ -n \"\${$name:-}\" ]" || { echo "box: $name is not set" >&2; exit 1; }
done
umask 077
printf '%s\n' "$BOX_HOST_KEY" > /run/sshd/host_key
printf 'restrict,port-forwarding,permitlisten="127.0.0.1:8444" %s\n' "$LINE_PUBLIC_KEY" > /run/sshd/authorized_keys
chmod 755 /run/sshd; chmod 644 /run/sshd/authorized_keys
unset BOX_HOST_KEY
/usr/sbin/sshd -D -e &
haproxy -W -db -f /etc/haproxy/haproxy.cfg &
# If either ends, end: the host starts the box again.
while kill -0 %1 2>/dev/null && kill -0 %2 2>/dev/null; do sleep 2; done
echo "box: a part of it stopped" >&2
exit 1
