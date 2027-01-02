#!/bin/sh
# Keep the server's copy of the course pages the same as the public site: fetch the commit the site
# is serving, swap it in at once, and keep the one before. If anything fails, the old pages stay.
set -eu
umask 077
. "$(dirname "$0")/class.conf"
[ -n "${PAGES_REPO:-}" ] && [ -d "$CLASS_ROOT/app" ] || exit 0
dir=$CLASS_ROOT/pages
mkdir -p "$dir/releases"
status() { ( umask 022; printf '%s pages %s\n' "$(date '+%F %T')" "$*" > "$STATUS/pages.txt.new" && mv -f "$STATUS/pages.txt.new" "$STATUS/pages.txt" ); }
have=$(readlink "$dir/current" 2>/dev/null || true); have=${have##*/}
fail() { status "old pages kept (${have:-none yet}): $*"; exit 1; }
api() { curl -fsS -m 30 "https://api.github.com/repos/$PAGES_REPO/$1"; }
field() { "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s);'"$1"'})'; }

rm -rf "$dir/incoming" "$dir/incoming.tar.gz"; mkdir "$dir/incoming"
if [ -f "$DROP/pages.tar.gz" ] && [ -f "$DROP/pages.sig" ]; then
  # A signed copy in the drop folder stands in for the public site, for trials. Remove it to go back.
  cp "$DROP/pages.tar.gz" "$dir/incoming.tar.gz"
  openssl dgst -sha256 -verify "$(dirname "$0")/release.pub" -signature "$DROP/pages.sig" "$dir/incoming.tar.gz" >/dev/null 2>&1 || fail "the signature on the hand copy does not match"
  name=hand-$(shasum -a 256 "$dir/incoming.tar.gz" | cut -c1-12); strip=0
  [ "$have" = "$name" ] && { status "ok: $name"; exit 0; }
else
  # The newest deployment that succeeded is what the site is serving.
  list=$(api 'deployments?environment=github-pages&per_page=5' | field 'for (const d of a) console.log(d.id, d.sha)') || fail "could not ask GitHub what the site is serving"
  name=
  while read -r id s; do
    [ -n "$id" ] || continue
    state=$(api "deployments/$id/statuses?per_page=1" | field 'console.log(a[0] ? a[0].state : "")') || fail "could not ask GitHub how a deployment went"
    [ "$state" = success ] && { name=$s; break; }
  done <<END
$list
END
  printf %s "$name" | grep -Eq '^[0-9a-f]{40}$' || fail "GitHub names no successful deployment"
  [ "$have" = "$name" ] && { status "ok: $name"; exit 0; }
  curl -fsS -m 300 -o "$dir/incoming.tar.gz" "https://codeload.github.com/$PAGES_REPO/tar.gz/$name" || fail "could not download $name"
  strip=1
fi

new=$dir/releases/$name
tar -xzf "$dir/incoming.tar.gz" -C "$dir/incoming" --strip-components=$strip || fail "could not unpack $name"
rm -f "$dir/incoming.tar.gz"
# A link in the site would let the server read outside the pages.
[ -z "$(find "$dir/incoming" -type l)" ] || fail "$name has a link in it"
"$NODE" -e 'const m=require(process.argv[1]); if(!m.documents||!Object.keys(m.documents).length) process.exit(1)' "$dir/incoming/manifest.json" 2>/dev/null || fail "$name has no usable manifest.json"
rm -rf "$new"; mv "$dir/incoming" "$new"
ln -sfn "releases/$name" "$dir/current.new"; mv -fh "$dir/current.new" "$dir/current"
status "ok: $name"
# The server is told where the pages are when it starts, so the first copy needs a restart. Later ones do not.
[ -n "$have" ] || pkill -U "$(id -u)" -f 'classroom-server\.mjs' || true
for d in "$dir"/releases/*; do [ "${d##*/}" = "$name" ] || [ "${d##*/}" = "$have" ] || rm -rf "$d"; done
