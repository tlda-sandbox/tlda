#!/bin/sh
# Restore the newest backup beside the term and check it: the database opens, and counts and files match.
set -eu
umask 077
. "$(dirname "$0")/class.conf"
term=$CLASS_ROOT/$TERM_NAME
day=$(ls -1 "$term/backups" | grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' | sort -r | head -1)
[ -n "$day" ] || { echo "no backup to restore" >&2; exit 1; }
t=$term/restore-check
rm -rf "$t"; mkdir "$t"
cp -Rc "$term/backups/$day/." "$t/"
[ "$(/usr/bin/sqlite3 "$t/classroom.db" 'pragma quick_check')" = ok ]
for table in courses assignments instructors students submissions; do
  a=$(/usr/bin/sqlite3 "$t/classroom.db" "select count(*) from $table"); b=$(/usr/bin/sqlite3 "$term/classroom.db" "select count(*) from $table")
  [ "$a" = "$b" ] || { echo "$table: backup has $a, server has $b" >&2; exit 1; }
done
[ "$(find "$t/files" -type f | wc -l)" = "$(find "$term/files" -type f | wc -l)" ]
rm -rf "$t"
echo "restored $day: database and files match"
