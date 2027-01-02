#!/bin/sh
# Install the release in the drop folder, if it is new. Goes back to the old one if the new one does not answer.
set -eu
umask 077
. "$(dirname "$0")/class.conf"
status() { ( umask 022; printf '%s update %s\n' "$(date '+%F %T')" "$*" > "$STATUS/update.txt.new" && mv -f "$STATUS/update.txt.new" "$STATUS/update.txt" ); }   # readable by the agents, who are not the class account
# The course pages follow the public site, release or no release, once the release is dealt with.
trap 'sh "$(dirname "$0")/pages.sh" || true' EXIT
[ -f "$DROP/release.tar.gz" ] && [ -f "$DROP/release.sha256" ] || exit 0
[ -d "$CLASS_ROOT/app" ] || exit 0
want=$(awk '{print $1}' "$DROP/release.sha256")
[ "$want" = "$(cat "$CLASS_ROOT/app/installed" 2>/dev/null || true)" ] && exit 0
[ "$want" = "$(cat "$CLASS_ROOT/app/refused" 2>/dev/null || true)" ] && exit 0
# Work on a copy only the class account can write: the drop folder belongs to somebody else.
got=$CLASS_ROOT/app/incoming.tar.gz
cp "$DROP/release.tar.gz" "$got"
[ "$(shasum -a 256 "$got" | awk '{print $1}')" = "$want" ] || { status "waiting: the release is not complete"; exit 0; }
# Only a release signed on the build machine gets installed. The signing key is not on this machine.
[ -f "$DROP/release.sig" ] || { status "waiting: the release is not signed"; exit 0; }
openssl dgst -sha256 -verify "$(dirname "$0")/release.pub" -signature "$DROP/release.sig" "$got" >/dev/null 2>&1 || { status "REFUSED: the signature does not match the release"; exit 1; }
# Only a commit that is on main gets installed (asked of GitHub, which is public).
commit=$(cat "$DROP/release.commit" 2>/dev/null || true)
printf %s "$commit" | grep -Eq '^[0-9a-f]{40}$' || { status "REFUSED: the release does not name its commit"; printf %s "$want" > "$CLASS_ROOT/app/refused"; exit 1; }
rel=$(curl -fsS -m 30 "https://api.github.com/repos/$REPO/compare/$commit...main" | awk -F'"' '/^  "status":/{print $4; exit}') || rel=
case $rel in ahead|identical) ;; '') status "waiting: could not ask GitHub about the commit"; exit 0 ;;
  *) status "REFUSED: $commit is not on main"; printf %s "$want" > "$CLASS_ROOT/app/refused"; exit 1 ;; esac
new=$CLASS_ROOT/app/releases/$(printf %s "$want" | cut -c1-12)
rm -rf "$new"; mkdir -p "$new"
tar -xzf "$got" -C "$new"; rm -f "$got"
grep -q "$commit" "$new/server/build-info.json" 2>/dev/null || { status "REFUSED: the release is not stamped with that commit"; printf %s "$want" > "$CLASS_ROOT/app/refused"; exit 1; }
[ -f "$new/server/classroom-server.mjs" ] || { status "REFUSED: no server in the release"; printf %s "$want" > "$CLASS_ROOT/app/refused"; exit 1; }
old=$(readlink "$CLASS_ROOT/app/current" || true)
switch() { ln -sfn "$1" "$CLASS_ROOT/app/current"; pkill -U "$(id -u)" -f 'classroom-server\.mjs' || true; }
up() { n=0; while [ $n -lt 36 ]; do sleep 5; curl -fsS -m 5 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 && return 0; n=$((n+1)); done; return 1; }
sh "$(dirname "$0")/backup.sh" || true   # a copy before changing anything
switch "$new"
if up; then
  printf %s "$want" > "$CLASS_ROOT/app/installed"; status "ok: $(basename "$new") is running"
  for d in "$CLASS_ROOT"/app/releases/*; do [ "$d" = "$new" ] || [ "$d" = "$old" ] || rm -rf "$d"; done   # keep this one and the one before
else
  printf %s "$want" > "$CLASS_ROOT/app/refused"
  if [ -n "$old" ]; then switch "$old"; up && status "REFUSED: new release did not answer; the old one is back" || status "FAILED: neither release answers"
  else status "FAILED: the first release does not answer"; fi
  exit 1
fi
