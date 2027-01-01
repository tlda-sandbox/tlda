#!/bin/sh
# The class server's own Tailscale, without root. Waits for the class disk.
. "$(dirname "$0")/class.conf"
until [ -d "$TS_DIR" ]; do sleep 5; done
exec "$TS_DAEMON" --tun=userspace-networking --statedir="$TS_DIR" --socket="$TS_DIR/ts.sock" --port=0
