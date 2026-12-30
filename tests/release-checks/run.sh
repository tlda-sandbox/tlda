#!/usr/bin/env bash
# On the check machine: makes sure the tools are there, builds the commit the
# way a release does (or reuses the build), then runs the checks against it.
#   run.sh <folder> <commit> [check.mjs options]
#   run.sh <folder> <commit> --script <script> [try.mjs options]
set -euo pipefail
ROOT="$1"; COMMIT="$2"; shift 2
HERE="$(cd "$(dirname "$0")" && pwd)"
# Two runs can overlap. One installs and builds at a time; the other waits.
mkdir -p "$ROOT"; chmod 700 "$ROOT"
exec 9> "$ROOT/building.lock"
flock 9
bash "$HERE/setup.sh" "$ROOT"

if [ -z "${R_LIBS_USER:-}" ] && [ -d "${HOME:-}/R" ]; then
  _rlib="$(find "$HOME/R" -maxdepth 2 -mindepth 2 -type d 2>/dev/null | head -n 1 || true)"
  if [ -n "$_rlib" ]; then export R_LIBS_USER="$_rlib"; fi
fi
export HOME="$ROOT/home" TMPDIR="$ROOT/tmp" PATH="$ROOT/tools/node/bin:$ROOT/tools/bin:$PATH"
export TEXMFHOME="$ROOT/tools/paper/usr/share/texmf"
export PLAYWRIGHT_BROWSERS_PATH="$ROOT/tools/browsers" PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1
APP="$ROOT/builds/$COMMIT"
if [ ! -e "$APP/.built" ]; then
  echo "building $COMMIT"
  rm -rf "$APP"; mkdir -p "$APP"
  tar xzf "$HERE/app.tar.gz" -C "$APP"
  cd "$APP"
  log="$ROOT/builds/$COMMIT.log"
  build() {
    export CI=1 TLDA_CONFIG_DIR="$ROOT/tmp/build-config-$COMMIT" NODE_OPTIONS=--max-old-space-size=8192
    pnpm install --frozen-lockfile --ignore-scripts
    pnpm rebuild
    pnpm exec patch-package --error-on-fail
    node cli/tlda.mjs config init
    NODE_ENV=production pnpm run build
  }
  # A subshell keeps the build's settings away from the checks.
  if ! (set -e; build) > "$log" 2>&1; then echo "The build failed. The end of its log:"; tail -40 "$log"; exit 2; fi
  printf '{"gitSha":"%s","sha":"%s","ref":"release-check","branch":"release-check","dirty":false}\n' "$COMMIT" "$COMMIT" > server/build-info.json
  touch .built
fi
touch "$APP"
# Each build is about a gigabyte of memory. Drop those unused for four hours,
# which is longer than any run, so none is taken from a run still using it.
find "$ROOT/builds" -mindepth 1 -maxdepth 1 -type d -mmin +240 -exec rm -rf {} +

exec 9>&-

cd "$HERE"
rm -rf "$HERE/results"
export LD_LIBRARY_PATH="$ROOT/tools/libs/usr/lib/x86_64-linux-gnu"
tool=check.mjs
if [ "${1:-}" = "--script" ]; then tool=try.mjs; fi
exec node "$tool" --app "$APP" --playwright "$ROOT/tools/playwright" --work "$ROOT/tmp/run-$$" --out "$HERE/results" "$@"
