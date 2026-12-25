#!/bin/bash
# Session startup can select the project's portable `tlda mcp` even when
# user and local scope both name join.mjs. Make all three use the same
# command and proxy. No machine, session or credential is cached here.
set -euo pipefail
REPO=$(cd "$(dirname "$0")/../.." && pwd)
NODE=$(command -v node)
PROXY=http://localhost:1055
network=(
  NODE_USE_ENV_PROXY=1
  HTTPS_PROXY="$PROXY" https_proxy="$PROXY" HTTP_PROXY="$PROXY" http_proxy="$PROXY"
  NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1
)
entry=("$NODE" "$REPO/scripts/claude-cloud-worker/join.mjs")

# Cloud images without the CLI already have node on the MCP process's PATH.
# Keep existing executables untouched, including on repeated setup.
if ! command -v tlda >/dev/null; then
  launcher="$(dirname "$NODE")/tlda"
  (
    set -C
    {
      echo '#!/bin/bash'
      echo 'if [ "$#" != 1 ] || [ "$1" != mcp ]; then echo "This cloud worker supports tlda mcp only" >&2; exit 2; fi'
      printf 'exec env'
      printf ' %q' "${network[@]}" "${entry[@]}"
      printf '\n'
    } > "$launcher"
  )
  chmod 0755 "$launcher"
fi

options=()
for pair in "${network[@]}"; do options+=(-e "$pair"); done
for scope in user local; do
  (
    cd "$REPO"
    claude mcp remove tlda --scope "$scope" >/dev/null 2>&1 || true
    claude mcp add tlda --scope "$scope" "${options[@]}" -- "${entry[@]}"
  )
done
