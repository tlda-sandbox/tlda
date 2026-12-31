# Shared by the scripts here. Everything installed belongs to root, so changing
# it, reading its keys or running its commands takes the administrator password.
ROOT=/Library/tlda-claude-door
ANCHOR=com.apple/tlda-claude-door
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
[ ! -r "$ROOT/etc/door.env" ] || . "$ROOT/etc/door.env"
PUBLIC_PORT=${PUBLIC_PORT:-8453}
BOX_PORT=${BOX_PORT:-2222}
user_of() { case "$1" in door) echo _claudedoor ;; line) echo _claudeline ;; certificate) echo _claudecert ;; *) return 1 ;; esac; }

# What each user may open a connection to. The sandbox profiles say the same
# thing separately; either one alone is enough. One address to a rule: pf names
# a list at random each time it loads one, and part.sh compares what is in force.
rules() {
  for range in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/3; do
    echo "block drop out quick inet proto { tcp, udp } from any to $range user _claudecert"
  done
  cat <<RULES
pass in quick inet proto tcp from any to 127.0.0.1 port { $PUBLIC_PORT, $PRIVATE_PORT } user _claudedoor keep state
pass out quick inet proto tcp from any to 127.0.0.1 port $FRONT_DOOR_PORT user _claudedoor keep state
pass out quick inet proto tcp from any to 127.0.0.1 port $PUBLIC_PORT user _claudeline keep state
pass out quick inet proto tcp from any to $BOX_ADDRESS port $BOX_PORT user _claudeline keep state
pass out quick inet proto tcp from any to any port 443 user _claudecert keep state
pass out quick inet proto { tcp, udp } from any to 1.1.1.1 port 53 user _claudecert keep state
block drop out quick proto { tcp, udp } all user { _claudedoor, _claudeline, _claudecert }
RULES
}
