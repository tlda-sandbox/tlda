# Shared by the scripts here. Everything installed belongs to root, so changing
# it, reading its keys or running its commands takes the administrator password.
ROOT=/Library/tlda-claude-door
ANCHOR=com.apple/tlda-claude-door
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
[ ! -r "$ROOT/etc/door.env" ] || . "$ROOT/etc/door.env"
PUBLIC_PORT=${PUBLIC_PORT:-8453}
# Where Cloudflare's tunnels end, from https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-with-firewall/
EDGE='198.41.192.0/24, 198.41.200.0/24' EDGE_PORT=7844
user_of() { case "$1" in door) echo _claudedoor ;; tunnel) echo _claudetunnel ;; *) return 1 ;; esac; }
# An address, never a name: a name would let whoever answers for it choose.
address_ok() { printf '%s\n' "${FRONT_DOOR_ADDRESS:-}" | grep -Eqx '[0-9]{1,3}(\.[0-9]{1,3}){3}'; }

# What each user may open a connection to. The sandbox profiles limit the same
# things separately, except that they cannot name another computer: for the
# front door they hold the port and these rules hold the address as well.
rules() {
  cat <<RULES
pass in quick inet proto tcp from any to 127.0.0.1 port { $PUBLIC_PORT, $PRIVATE_PORT } user _claudedoor keep state
pass out quick inet proto tcp from any to $FRONT_DOOR_ADDRESS port $FRONT_DOOR_PORT user _claudedoor keep state
pass out quick inet proto tcp from any to 127.0.0.1 port $PUBLIC_PORT user _claudetunnel keep state
pass out quick inet proto tcp from any to { $EDGE } port $EDGE_PORT user _claudetunnel keep state
block drop quick proto { tcp, udp } all user { _claudedoor, _claudetunnel }
RULES
}
