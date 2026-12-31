#!/bin/sh
# The office calls the box, never the other way round. The one thing the box
# gets is a way to hand sealed connections to the door's public listener.
set -eu
umask 077
printf '[%s]:%s %s\n' "$BOX_ADDRESS" "$BOX_PORT" "$(cut -d' ' -f1,2 "$BOX_HOST_KEY")" > "$LINE_STATE/known_hosts"
trap 'kill $! 2>/dev/null; exit 0' TERM INT
while :; do
  ssh -N -T -F none -i "$LINE_KEY" -p "$BOX_PORT" \
    -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$LINE_STATE/known_hosts" -o GlobalKnownHostsFile=none -o UpdateHostKeys=no \
    -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ConnectTimeout=10 \
    -o ForwardAgent=no -o ForwardX11=no -o PermitLocalCommand=no -o BatchMode=yes \
    -R "127.0.0.1:8444:$DOOR_ADDRESS:$DOOR_PORT" "line@$BOX_ADDRESS" &
  wait $! || true
  echo "line: the connection to the box ended; trying again in 5 seconds"
  sleep 5 & wait $! || true
done
