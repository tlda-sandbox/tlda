#!/bin/sh
# Nightly copy of the term: 7 daily, 4 Sundays. Writes a status line with counts only.
# WHERE THEY LIVE: $CLASS_ROOT/$TERM_NAME/backups, on the iMac's class disk, never on the Mini.
# That protects against mistakes, NOT against losing the iMac or its disk: there is no off-machine copy yet.
set -eu
umask 077
. "$(dirname "$0")/class.conf"
term=$CLASS_ROOT/$TERM_NAME
day=$(date +%F)
dst=$term/backups/$day
status() { ( umask 022; printf '%s backup %s\n' "$(date '+%F %T')" "$*" > "$STATUS/backup.txt.new" && mv -f "$STATUS/backup.txt.new" "$STATUS/backup.txt" ); }   # readable by the agents, who are not the class account
[ -f "$term/classroom.db" ] || { status "skipped: no database yet"; exit 0; }
touch "$term/started"   # from now on a missing database is an error, not a new start
trap 'status "FAILED"' EXIT
rm -rf "$dst.part" "$dst"
mkdir -p "$dst.part"
/usr/bin/sqlite3 "$term/classroom.db" ".backup '$dst.part/classroom.db'"
[ "$(/usr/bin/sqlite3 "$dst.part/classroom.db" 'pragma quick_check')" = ok ]
cp -Rc "$term/files" "$term/rooms" "$dst.part/"
mv "$dst.part" "$dst"
n=0; sundays=0
for d in $(ls -1 "$term/backups" | grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' | sort -r); do
  n=$((n+1)); keep=
  [ $n -le 7 ] && keep=1
  if [ "$(date -j -f %F "$d" +%u)" = 7 ] && [ $sundays -lt 4 ]; then sundays=$((sundays+1)); keep=1; fi
  [ -n "$keep" ] || rm -rf "$term/backups/$d"
done
q() { /usr/bin/sqlite3 "$dst/classroom.db" "select count(*) from $1" 2>/dev/null || echo '?'; }
trap - EXIT
# The Tailscale sign-in can run out (about 180 days); say when, every night.
ends=$("$TS_CLI" --socket="$TS_DIR/ts.sock" status --json 2>/dev/null | plutil -extract Self.KeyExpiry raw -o - - 2>/dev/null | cut -c1-10) || ends=
status "Tailscale sign-in ends: ${ends:-not set or not known}; ok: students $(q students), hand-ins $(q submissions), size $(du -sk "$dst" | awk '{print int($1/1024)}') MB, copies $(ls -1 "$term/backups" | wc -l | tr -d ' ')"
