# Shared by the scripts here. Everything installed belongs to root, so changing
# it, reading its keys or running its commands takes the administrator password.
ROOT=/Library/tlda-claude-door
ANCHOR=com.apple/tlda-claude-door

# Reads door.env as plain text. The file is prepared by whoever runs as the
# everyday user, so it is never run as commands: each line has to be one of
# these names with a value of the right form, or nothing starts.
settings() { # <file>
  bad() { echo "claude-door: in $file: $1" >&2; exit 1; }
  file=$1; [ -f "$file" ] || bad 'there is no such file'
  PUBLIC_PORT=8453 SERVER_PORT=443 DOOR_NAME= GEMINI_NAME= MUSE_NAME= PRIVATE_URL= PRIVATE_PORT= OWNER_LOGIN= FRONT_DOOR_ADDRESS= FRONT_DOOR_PORT=
  port='[1-9][0-9]{0,4}' octet='(25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})' label='[a-z0-9]([a-z0-9-]*[a-z0-9])?'
  while IFS= read -r line || [ -n "$line" ]; do
    name=${line%%=*} value=${line#*=}
    case "$line" in '' | '#'*) continue ;; esac
    case "$name" in
      DOOR_NAME | GEMINI_NAME | MUSE_NAME) form="$label(\\.$label)+" ;;
      PRIVATE_URL) form="https://$label(\\.$label)+(:$port)?" ;;
      OWNER_LOGIN) form='[A-Za-z0-9._+@-]+' ;;
      FRONT_DOOR_ADDRESS) form="127\\.0\\.0\\.1|100\\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])(\\.$octet){2}" ;; # this computer, or Tailscale's range, in numbers: a name would let whoever answers for it choose
      PRIVATE_PORT | PUBLIC_PORT | FRONT_DOOR_PORT | SERVER_PORT) form=$port ;;
      *) bad 'a line that is not one of the settings' ;;
    esac
    printf '%s\n' "$value" | LC_ALL=C grep -Eqx "$form" || bad "$name does not have the right form"
    case "$name" in
      DOOR_NAME) DOOR_NAME=$value ;; GEMINI_NAME) GEMINI_NAME=$value ;; MUSE_NAME) MUSE_NAME=$value ;; PRIVATE_URL) PRIVATE_URL=$value ;; OWNER_LOGIN) OWNER_LOGIN=$value ;; FRONT_DOOR_ADDRESS) FRONT_DOOR_ADDRESS=$value ;;
      PRIVATE_PORT) PRIVATE_PORT=$value ;; PUBLIC_PORT) PUBLIC_PORT=$value ;; FRONT_DOOR_PORT) FRONT_DOOR_PORT=$value ;; SERVER_PORT) SERVER_PORT=$value ;;
    esac
  done < "$file"
  for value in "$DOOR_NAME" "$PRIVATE_URL" "$PRIVATE_PORT" "$OWNER_LOGIN" "$FRONT_DOOR_ADDRESS" "$FRONT_DOOR_PORT"; do [ -n "$value" ] || bad 'a setting is missing'; done
  [ -z "$GEMINI_NAME" ] || [ "$GEMINI_NAME" != "$DOOR_NAME" ] || bad 'GEMINI_NAME and DOOR_NAME are the same'
  case "$MUSE_NAME" in '') ;; "$DOOR_NAME" | "$GEMINI_NAME") bad 'MUSE_NAME is the same as another name' ;; esac
  for value in "$PUBLIC_PORT" "$PRIVATE_PORT" "$FRONT_DOOR_PORT" "$SERVER_PORT"; do [ "$value" -le 65535 ] || bad "$value is not a port"; done
  [ "$PUBLIC_PORT" != "$PRIVATE_PORT" ] || bad 'PUBLIC_PORT and PRIVATE_PORT are the same'
  [ "$FRONT_DOOR_ADDRESS" != 127.0.0.1 ] || case "$FRONT_DOOR_PORT" in "$PUBLIC_PORT" | "$PRIVATE_PORT") bad "FRONT_DOOR_PORT is one of the door's own" ;; esac
  case "$FRONT_DOOR_PORT" in 443 | "$SERVER_PORT") bad "FRONT_DOOR_PORT is tlda's own port, which the door must never reach" ;; esac
}
# Where Cloudflare's tunnels end, from https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-with-firewall/
EDGE='198.41.192.0/24, 198.41.200.0/24' EDGE_PORT=7844
# How cloudflared finds them when it may not use the network's own name server,
# which on a tailnet is a tailnet address: Cloudflare's, over TLS.
NAMES=1.1.1.1 NAMES_PORT=853
user_of() { case "$1" in door) echo _claudedoor ;; tunnel) echo _claudetunnel ;; *) return 1 ;; esac; }

# What each user may open a connection to. The sandbox profiles limit the same
# things separately, except that they cannot name another computer: for the
# front door they hold the port and these rules hold the address as well.
rules() {
  cat <<RULES
pass in quick inet proto tcp from any to 127.0.0.1 port { $PUBLIC_PORT, $PRIVATE_PORT } user _claudedoor keep state
pass out quick inet proto tcp from any to $FRONT_DOOR_ADDRESS port $FRONT_DOOR_PORT user _claudedoor keep state
pass out quick inet proto tcp from any to 127.0.0.1 port $PUBLIC_PORT user _claudetunnel keep state
pass out quick inet proto tcp from any to { $EDGE } port $EDGE_PORT user _claudetunnel keep state
pass out quick inet proto tcp from any to $NAMES port $NAMES_PORT user _claudetunnel keep state
block drop quick proto { tcp, udp } all user { _claudedoor, _claudetunnel }
RULES
}
