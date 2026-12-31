#!/bin/sh
# launchd runs this as root for each part: door, line or certificate. It puts
# the firewall rules in force and checks them, only then starts the part as its
# own user inside its sandbox, and stops it if the rules ever go away.
set -eu
cd /
. "$(dirname "$0")/settings.sh"
part=$1; user=$(user_of "$part")
in_force() { pfctl -a "$ANCHOR" -s rules 2>/dev/null; }
firewall_on() {
  pfctl -s info 2>/dev/null | grep -q '^Status: Enabled' &&
    pfctl -s rules 2>/dev/null | grep -q '^anchor "com.apple/\*"' &&
    [ -n "$expected" ] && [ "$(in_force)" = "$expected" ]
}
pfctl -s rules 2>/dev/null | grep -q '^anchor "com.apple/\*"' || pfctl -f /etc/pf.conf 2>/dev/null || true
# The three parts start together, and pf takes one change at a time. `-o none`:
# the optimizer would gather addresses into a table and name it at random, so
# no two loads would compare equal.
load() { for _ in 1 2 3 4 5 6 7 8; do rules | pfctl -o none -a "$ANCHOR" -f - 2>/dev/null && return; sleep 1; done; return 1; }
load || { echo "$part: not started: the firewall refused the rules" >&2; sleep 10; exit 1; }
expected=$(in_force)
pfctl -s info 2>/dev/null | grep -q '^Status: Enabled' || pfctl -E 2>/dev/null || true
firewall_on || { echo "$part: not started: the firewall rules are not in force" >&2; sleep 10; exit 1; }

case "$part" in
  door) set -- "$ROOT/app/bin/node" --disable-warning=ExperimentalWarning "$ROOT/app/claude-door/run.mjs" serve ;;
  line) set -- /bin/sh "$ROOT/app/claude-door/office/line.sh" ;;
  certificate) set -- /bin/sh "$ROOT/app/claude-door/office/certificate.sh" ;;
esac
"$ROOT/app/claude-door/office/confined.sh" "$part" "$@" &
child=$!
trap 'pkill -TERM -U "$user" 2>/dev/null; wait $child 2>/dev/null; exit 0' TERM INT
while kill -0 $child 2>/dev/null; do
  sleep 5 & wait $! || true
  if ! firewall_on; then
    echo "$part: stopped: the firewall rules are no longer in force" >&2
    pkill -KILL -U "$user" || true
    exit 1
  fi
done
wait $child
