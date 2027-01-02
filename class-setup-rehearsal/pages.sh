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
moved() { [ "$repo" != "${PAGES_REPO_NEW:-}" ] || : > "$dir/moved"; }
# The commit of a site's newest successful deployment. Nothing, if it has none; fails if GitHub could not be asked.
serving() {
  code=$(curl -sS -m 30 -o "$dir/deployments" -w '%{http_code}' "https://api.github.com/repos/$1/deployments?environment=github-pages&per_page=5") || return 1
  case $code in 404) return 0 ;; 200) ;; *) return 1 ;; esac
  list=$(field 'for (const d of a) console.log(d.id, d.sha)' < "$dir/deployments") || return 1
  while read -r id s; do
    [ -n "$id" ] || continue
    body=$(curl -fsS -m 30 "https://api.github.com/repos/$1/deployments/$id/statuses?per_page=1") || return 1
    state=$(printf %s "$body" | field 'console.log(a[0] ? a[0].state : "")') || return 1
    [ "$state" = success ] || continue
    printf %s "$s" | grep -Eq '^[0-9a-f]{40}$' || return 1
    echo "$s"; return 0
  done <<END
$list
END
  # A full page with no success is not "none": an older one may be serving.
  [ "$(printf '%s\n' "$list" | grep -c .)" -lt 5 ] || return 1
}
field() { "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s);'"$1"'})'; }

rm -rf "$dir/incoming" "$dir/incoming.tar.gz"; mkdir "$dir/incoming"
if [ -f "$DROP/pages.tar.gz" ] || [ -f "$DROP/pages.sig" ]; then
  [ -f "$DROP/pages.tar.gz" ] && [ -f "$DROP/pages.sig" ] || fail "half a hand copy is in the drop folder (pages.tar.gz and pages.sig go together)"
  # A signed copy in the drop folder stands in for the public site, for trials. Remove it to go back.
  cp "$DROP/pages.tar.gz" "$dir/incoming.tar.gz"
  openssl dgst -sha256 -verify "$(dirname "$0")/release.pub" -signature "$DROP/pages.sig" "$dir/incoming.tar.gz" >/dev/null 2>&1 || fail "the signature on the hand copy does not match"
  name=hand-$(shasum -a 256 "$dir/incoming.tar.gz" | cut -c1-12); strip=0
  [ "$have" = "$name" ] && { rm -f "$dir/incoming.tar.gz"; status "ok: hand copy $name"; exit 0; }
else
  # The class is moving to a new site: use it from the first time it has a successful deployment, and never go back.
  repo=$PAGES_REPO; name=
  [ -f "$dir/moved" ] && repo=$PAGES_REPO_NEW
  if [ ! -f "$dir/moved" ] && [ -n "${PAGES_REPO_NEW:-}" ]; then
    name=$(serving "$PAGES_REPO_NEW") || fail "could not ask GitHub about $PAGES_REPO_NEW"
    [ -n "$name" ] && repo=$PAGES_REPO_NEW
  fi
  [ -n "${name:-}" ] || name=$(serving "$repo") || fail "could not ask GitHub what $repo is serving"
  [ -n "$name" ] || fail "GitHub names no successful deployment of $repo"
  [ "$have" = "$name" ] && { moved; status "ok: $name from $repo"; exit 0; }
  curl -fsS -m 300 -o "$dir/incoming.tar.gz" "https://codeload.github.com/$repo/tar.gz/$name" || fail "could not download $name"
  strip=1; from=" from $repo"
fi

new=$dir/releases/$name
tar -xzf "$dir/incoming.tar.gz" -C "$dir/incoming" --strip-components=$strip || fail "could not unpack $name"
rm -f "$dir/incoming.tar.gz"
# A link in the site would let the server read outside the pages.
[ -z "$(find "$dir/incoming" -type l)" ] || fail "$name has a link in it"
"$NODE" -e 'const m=require(process.argv[1]); if(!m.documents||!Object.keys(m.documents).length) process.exit(1)' "$dir/incoming/manifest.json" 2>/dev/null || fail "$name has no usable manifest.json"
rm -rf "$new"; mv "$dir/incoming" "$new"
ln -sfn "releases/$name" "$dir/current.new"; mv -fh "$dir/current.new" "$dir/current"
case $name in hand-*) status "ok: hand copy $name" ;; *) moved; status "ok: $name$from" ;; esac
# The server is told where the pages are when it starts, so the first copy needs a restart. Later ones do not.
[ -n "$have" ] || pkill -U "$(id -u)" -f 'classroom-server\.mjs' || true
for d in "$dir"/releases/*; do [ "${d##*/}" = "$name" ] || [ "${d##*/}" = "$have" ] || rm -rf "$d"; done
