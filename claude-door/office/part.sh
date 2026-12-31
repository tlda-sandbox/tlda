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

trap 'pkill -TERM -U "$user" 2>/dev/null; wait 2>/dev/null; exit 0' TERM INT
# Runs a command as the part, and kills everything it has the moment a check
# finds the rules gone. launchd then starts this script, and the rules, again.
watched() { # <seconds between checks> <command...>
  every=$1; shift
  "$ROOT/app/claude-door/office/confined.sh" "$part" "$@" & child=$!
  while kill -0 $child 2>/dev/null; do
    if ! firewall_on; then
      pkill -KILL -U "$user" || true
      echo "$part: stopped: the firewall rules are no longer in force" >&2
      exit 1
    fi
    sleep "$every" & wait $! || true
  done
  wait $child
}
case "$part" in
  door) watched 5 "$ROOT/app/bin/node" --disable-warning=ExperimentalWarning "$ROOT/app/claude-door/run.mjs" serve ;;
  line) watched 5 /bin/sh "$ROOT/app/claude-door/office/line.sh" ;;
  # A sandbox profile cannot name address ranges, so for the local network and
  # the tailnet this part has the firewall alone. It therefore exists only while
  # it is needed, about a minute twice a day, and is watched more closely.
  certificate)
    while :; do
      if watched 0.5 /bin/sh "$ROOT/app/claude-door/office/certificate.sh"; then pause=43200; else echo "certificate: failed; trying again in an hour"; pause=3600; fi
      sleep $pause & wait $! || true
      firewall_on || { echo "certificate: the firewall rules are not in force; starting over" >&2; exit 1; }
    done ;;
esac
