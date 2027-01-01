#!/usr/bin/env bash
# The launcher owns the local archive. The remote job cannot remove it.
set -euo pipefail
stage=${1:?expected a staging directory}
revision=${2:?expected a Git revision}
shift 2
: "${1:?expected a command to run with the bundle}"
repo="$(cd "$(dirname "$0")/.." && pwd)"
bundle="$stage/app.tar.gz"
umask 077
# A second launcher must never overwrite or clean up another round's bundle.
(set -C; : > "$bundle")
cleanup() {
  # A host's rm may move the archive to Trash and keep all its disk space.
  node -e "require('node:fs').rmSync(process.argv[1], { force: true })" -- "$bundle"
}
trap cleanup EXIT
git -C "$repo" archive --format=tar.gz "$revision" > "$bundle"
"$@"
