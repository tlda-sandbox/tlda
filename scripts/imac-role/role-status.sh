#!/bin/sh
# role-status.sh — what the iMac role is doing right now.
#
# Versioned at scripts/imac-role/role-status.sh; installed to ~/apps/tlda/bin/
# by copying. Edit in the repo and reinstall, never fork on the box.
set -u
case "$0" in
  */bin/role-status.sh) ROLE=$(cd "$(dirname "$0")/.." 2>/dev/null && pwd -P) || { echo "role-status: cannot resolve role root from $0" >&2; exit 1; } ;;
  *) ROLE="$HOME/apps/tlda" ;;
esac
export PATH="$ROLE/venv/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

ROLE_LISTENERS=$(sed -n 's/^[[:space:]]*\(export[[:space:]]*\)*IMAC_ROLE_LISTENERS=//p' "$ROLE/config/imac.env" 2>/dev/null | tail -n 1 | tr -d "\"'")
[ -n "$ROLE_LISTENERS" ] || ROLE_LISTENERS="testing preview static executor voice"
seen_listeners=""
for listener_name in $ROLE_LISTENERS; do
  case "$listener_name" in
    testing|preview|static|executor|voice) ;;
    *) echo "role-status: FATAL: IMAC_ROLE_LISTENERS in $ROLE/config/imac.env names unknown listener '$listener_name' (known: testing preview static executor voice)" >&2; exit 1 ;;
  esac
  case " $seen_listeners " in *" $listener_name "*) echo "role-status: FATAL: IMAC_ROLE_LISTENERS in $ROLE/config/imac.env names '$listener_name' twice" >&2; exit 1 ;; esac
  seen_listeners="$seen_listeners $listener_name"
done
[ -n "$seen_listeners" ] || { echo "role-status: FATAL: IMAC_ROLE_LISTENERS in $ROLE/config/imac.env names no listeners" >&2; exit 1; }
owns_listener() { case " $ROLE_LISTENERS " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }

if owns_listener preview; then
  PREVIEW_BROKER=$(cd "$ROLE/checkout" && TLDA_CONFIG_DIR="$ROLE/data/preview-store/config" node --input-type=module <<'NODE'
import { loadServerConfig } from './shared/config.mjs'
try {
  const config = loadServerConfig()
  console.log(config.serverEntry === 'classroom' ? '0' : (config.broker ? '1' : '0'))
}
catch { console.error('role-status: preview server configuration could not be read'); process.exit(1) }
NODE
  ) || exit 1
else
  PREVIEW_BROKER=0
fi

# The loops are the ones role-start.sh launched: each wrote run/<name>.pid. A
# hand-kept list here fell behind it (preview-integration was never shown).
NAMES=$(for pidfile in "$ROLE"/run/*.pid; do case "$pidfile" in (*.child.pid) ;; (*) [ -e "$pidfile" ] && basename "$pidfile" .pid ;; esac; done)
for name in $NAMES; do
  if [ -f "$ROLE/run/$name.pid" ] && kill -0 "$(head -n 1 "$ROLE/run/$name.pid")" 2>/dev/null; then
    loop="loop live"
  else
    loop="loop DEAD"
  fi
  if [ -f "$ROLE/run/$name.child.pid" ] && kill -0 "$(head -n 1 "$ROLE/run/$name.child.pid")" 2>/dev/null; then
    child="child live"
  else
    child="child DEAD"
  fi
  echo "$name: $loop, $child"
done
echo "---"
for target in "testing:5176:/api/health" "preview:5179:/api/health" "static:5180:/" "executor:7711:/health"; do
  name="${target%%:*}"; rest="${target#*:}"; port="${rest%%:*}"; path="${rest#*:}"
  owns_listener "$name" || continue
  if out=$(curl -fsS -m 5 "http://127.0.0.1:${port}${path}" 2>&1); then
    echo "$name : up — $(echo "$out" | head -c 120)"
  else
    echo "$name : DOWN ($(echo "$out" | head -c 150))"
  fi
done
# The bridge speaks WebSocket only; a listening loopback port is what can be
# checked without a client. Deepgram reachability is proven by a real session.
if owns_listener testing; then
  if nc -z -G 3 127.0.0.1 4222 2>/dev/null && nc -z -G 3 127.0.0.1 4223 2>/dev/null; then
    echo "broker : listening on 127.0.0.1:4222 and :4223"
  else
    echo "broker : DOWN (not listening on both 127.0.0.1:4222 and :4223)"
  fi
fi
if owns_listener preview && [ "$PREVIEW_BROKER" = 1 ]; then
  if nc -z -G 3 127.0.0.1 4224 2>/dev/null && nc -z -G 3 127.0.0.1 4225 2>/dev/null; then
    echo "preview-broker : listening on 127.0.0.1:4224 and :4225"
  else
    echo "preview-broker : DOWN (not listening on both 127.0.0.1:4224 and :4225)"
  fi
fi
if owns_listener voice; then
  if nc -z -G 3 127.0.0.1 8180 2>/dev/null; then
    echo "voice : listening on 127.0.0.1:8180"
  else
    echo "voice : DOWN (nothing listening on 127.0.0.1:8180)"
  fi
fi
if owns_listener testing; then
  FRONT_DOOR_PORT=$(sed -n 's/^[[:space:]]*\(export[[:space:]]*\)*IMAC_FRONT_DOOR_PORT=//p' "$ROLE/config/imac.env" 2>/dev/null | tail -n 1 | tr -d "\"'")
  case "$FRONT_DOOR_PORT" in
    ''|*[!0-9]*|??????*|0*) ;;
    *)
      if [ "$FRONT_DOOR_PORT" -le 65535 ]; then
        if nc -z -G 3 127.0.0.1 "$FRONT_DOOR_PORT" 2>/dev/null; then
          echo "front-door : listening on 127.0.0.1:$FRONT_DOOR_PORT"
        else
          echo "front-door : DOWN (nothing listening on 127.0.0.1:$FRONT_DOOR_PORT)"
        fi
      fi ;;
  esac
fi
