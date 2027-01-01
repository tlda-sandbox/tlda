#!/bin/sh
# Build a class-server release and (if asked) put it in the drop folder, where the update job installs it.
#   sh make-release.sh <tlda checkout at the commit> <out dir> [private patches dir]
# The checkout is changed (patches applied, dependencies installed): give it a throwaway clone.
# Layout follows Dockerfile.live: server manifest at app/, the files it COPYs, the built client in app/dist.
set -eu
src=$(cd "$1" && pwd); out=$2; patches=${3:-}
export PATH="${NODE_BIN:-/opt/homebrew/opt/node@24/bin}:$PATH"
node --version | grep -q '^v24\.' || { echo "needs Node 24 first on PATH (NODE_BIN)" >&2; exit 1; }
cd "$src"
commit=$(git rev-parse HEAD)
git diff --quiet HEAD || { echo "the checkout has changes already; use a clean one" >&2; exit 1; }
if [ -n "$patches" ]; then
  for p in snapshot-tokens solutions-private classroom-client-log; do
    git apply --check "$patches/$p.patch"; git apply "$patches/$p.patch"
  done
  git diff --check
  node scripts/check-server-imports.mjs
fi
if [ -n "${STUB_CLIENT:-}" ]; then mkdir -p dist && echo stub > dist/classroom.html   # rehearsal only: server without the built pages
else npm ci --no-audit --no-fund; npm run build; fi
mkdir -p "$out"; out=$(cd "$out" && pwd); app=$out/app; rm -rf "$app"; mkdir -p "$app/server"
cp server/package.json server/package-lock.json "$app/"
# Which private patches are in, by fingerprint. build-info.json is inside the signed release.
in=; if [ -n "$patches" ]; then for p in snapshot-tokens solutions-private classroom-client-log; do
  in="$in${in:+,}\"$p\":\"$(shasum -a 256 "$patches/$p.patch" | awk '{print $1}')\""; done; fi
printf '{"sha":"%s","ref":"main","branch":"main","builtAt":"%s","dirty":%s,"patches":{%s}}\n' "$commit" "$(date -u +%FT%TZ)" "$([ -n "$patches" ] && echo true || echo false)" "$in" > server/build-info.json
# Every COPY in Dockerfile.live that takes source from the checkout, at the same place under app/.
grep -E '^COPY [^-]' Dockerfile.live | grep -vE 'package(-lock)?\.json' | while read -r _ rest; do
  set -f; set -- $rest; set +f
  eval "dst=\${$#}"
  case $dst in /*) continue ;; esac
  i=1
  for s in "$@"; do
    [ $i -lt $# ] || break; i=$((i+1))
    for f in $s; do
      [ -e "$f" ] || { echo "skipped, not in checkout: $f" >&2; continue; }
      case $dst in */) mkdir -p "$app/$dst"; if [ -d "$f" ]; then cp -R "$f/." "$app/$dst"; else cp "$f" "$app/$dst"; fi ;;
        *) mkdir -p "$(dirname "$app/$dst")"; cp "$f" "$app/$dst" ;;
      esac
    done
  done
done
cp -R dist "$app/dist"
(cd "$app" && npm install --production --no-audit --no-fund)
[ -f "$app/server/classroom-server.mjs" ] && [ -f "$app/server/build-info.json" ] && [ -f "$app/dist/classroom.html" ] || { echo "the release is missing files" >&2; exit 1; }
tar -czf "$out/release.tar.gz" -C "$app" .
printf '%s\n' "$commit" > "$out/release.commit"
shasum -a 256 "$out/release.tar.gz" | awk '{print $1}' > "$out/release.sha256"
key=${RELEASE_KEY:-$HOME/.config/tlda/class-release-key.pem}
if [ -f "$key" ]; then openssl dgst -sha256 -sign "$key" -out "$out/release.sig" "$out/release.tar.gz"
else echo "NOT SIGNED: sign on the Mini:  openssl dgst -sha256 -sign $key -out release.sig release.tar.gz"; fi
echo "release $commit in $out"
# To send it: copy release.tar.gz, release.commit and release.sig into the drop folder first, release.sha256 LAST.
