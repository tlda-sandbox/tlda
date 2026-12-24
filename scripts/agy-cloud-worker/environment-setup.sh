#!/usr/bin/env bash
# Paste this into the Antigravity project's Environment setup script.
set +x
set -euo pipefail

# Project credentials are available to the running agent. Setup only installs tools.
unset TS_AUTHKEY R2_LEAN_KEY_ID R2_LEAN_ACCESS_KEY

fleet_configured=false
if [[ -n ${TLDA_FLEET_SERVER:-}${TLDA_CLOUD_MACHINE:-}${TLDA_TAILSCALE_TAG:-} ]]; then
  if [[ -z ${TLDA_FLEET_SERVER:-} || -z ${TLDA_CLOUD_MACHINE:-} || -z ${TLDA_TAILSCALE_TAG:-} ]]; then
    printf 'AGY Tilda setup requires TLDA_FLEET_SERVER, TLDA_CLOUD_MACHINE and TLDA_TAILSCALE_TAG for Fleet\n' >&2
    exit 1
  fi
  fleet_configured=true
fi

origin=https://github.com/tlda-sandbox/tlda
repo="$HOME/tlda"
export GIT_TERMINAL_PROMPT=0

if [[ -e $repo || -L $repo ]]; then
  if [[ -L $repo ]] ||
    [[ $(git -C "$repo" rev-parse --show-toplevel) != "$(cd -- "$repo" && pwd -P)" ]] ||
    [[ $(git -C "$repo" config --get remote.origin.url) != "$origin" ]] ||
    [[ $(git -C "$repo" symbolic-ref --short HEAD) != main ]] ||
    [[ -n $(git -C "$repo" status --porcelain) ]]; then
    printf 'AGY Tilda setup: expected a clean main checkout of %s at %s\n' "$origin" "$repo" >&2
    exit 1
  fi
  git -C "$repo" fetch origin main
  git -C "$repo" merge --ff-only FETCH_HEAD
  if [[ $(git -C "$repo" rev-parse HEAD) != "$(git -C "$repo" rev-parse FETCH_HEAD)" ]]; then
    printf 'AGY Tilda setup: %s has local commits outside origin main\n' "$repo" >&2
    exit 1
  fi
else
  git clone --depth 1 --single-branch --branch main "$origin" "$repo"
fi

elan_home=${ELAN_HOME:-$HOME/.elan}
managed_lean=$fleet_configured
if [[ -n ${TLDA_LEAN_CACHE_BUCKET:-} ]]; then managed_lean=true; fi
if $managed_lean; then
  lean_setup="$repo/scripts/cloud-lean-toolchain.sh"
  if [[ ! -f $lean_setup || ! -f $repo/scripts/lean-cache.py ]]; then
    printf 'AGY Tilda setup: sandbox main %s did not ship the shared Lean cache installer and launcher\n' \
      "$(git -C "$repo" rev-parse HEAD)" >&2
    exit 1
  fi
  bash "$lean_setup"
else
  elan="$elan_home/bin/elan"
  toolchain=leanprover/lean4:v4.36.0
  if [[ ! -x $elan ]]; then
    installer=$(mktemp)
    trap 'rm -f -- "$installer"' EXIT
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --connect-timeout 20 --max-time 120 --output "$installer" https://elan.lean-lang.org/elan-init.sh
    sh "$installer" -y --default-toolchain none
  fi
  if ! "$elan" toolchain list | awk -v pin="$toolchain" '$1 == pin { found = 1 } END { exit !found }'; then
    "$elan" toolchain install "$toolchain"
  fi
  "$elan" default "$toolchain"
  "$elan" run "$toolchain" lean --version
  "$elan" run "$toolchain" lake --version
fi

# The lockfile pins the prebuilt fork via SSH. The public HTTPS URL serves
# the same repository. Limit the rewrite to the dependency installer.
install_log="$HOME/.local/state/tlda/agy-dependencies.log"
install_status=0
(
  umask 077
  mkdir -p -- "${install_log%/*}" || exit "$?"
  index=${GIT_CONFIG_COUNT:-0}
  export "GIT_CONFIG_KEY_$index=url.https://github.com/tlda-app/tldraw-fork.git.insteadOf"
  export "GIT_CONFIG_VALUE_$index=ssh://git@github.com/tlda-app/tldraw-fork.git"
  export GIT_CONFIG_COUNT=$((index + 1))
  # npm 12 requires explicit permission for the root's pinned Git dependency.
  export npm_config_allow_git=root
  # The shared installer rebuilds only better-sqlite3. Allow that locked version.
  npmrc=$(mktemp) || exit "$?"
  trap 'rm -f -- "$npmrc"' EXIT
  sqlite_version=$(node -p 'require(process.argv[1]).packages["node_modules/better-sqlite3"].version' "$repo/package-lock.json") || exit "$?"
  printf 'allow-scripts=better-sqlite3@%s\n' "$sqlite_version" > "$npmrc" || exit "$?"
  export npm_config_userconfig="$npmrc"

  cd -- "$repo" || exit "$?"
  args=("$repo")
  if [[ -f node_modules/.tlda-deps-installed ]] && node -e 'require("better-sqlite3")(":memory:").close()' >/dev/null 2>&1; then
    args=(--if-needed "$repo")
  fi
  bash "$repo/scripts/claude-cloud-worker/install-deps.sh" "${args[@]}" >"$install_log" 2>&1 || exit "$?"
  node -e 'require("better-sqlite3")(":memory:").close()' >>"$install_log" 2>&1
) || install_status=$?
if [[ -r $install_log ]]; then cat -- "$install_log" || :; fi
if (( install_status != 0 )); then
  printf 'AGY Tilda setup: dependency installation or SQLite check exited %d. Diagnostic: %s\n' "$install_status" "$install_log" >&2
  exit "$install_status"
fi
node "$repo/scripts/claude-cloud-worker/headless-shell-link.mjs" "$repo" || true

bin="$HOME/.local/bin"
mkdir -p -- "$bin"

# Private setup can supply nonsecret routing values without opening the
# project credential editor. Keep those values available to later tool calls.
install_workspace_command() (
  local link=$1 entry=$2 settings=$3 temporary
  temporary=$(mktemp "$bin/.tlda-command.XXXXXX")
  trap 'rm -f -- "$temporary"' EXIT
  printf '#!/usr/bin/env bash\n%s\nexec %q "$@"\n' "$settings" "$entry" > "$temporary"
  chmod 755 "$temporary"
  if [[ ! -e $link && ! -L $link ]]; then
    mv -- "$temporary" "$link"
  elif [[ -L $link || ! -x $link ]] || ! cmp -s -- "$temporary" "$link"; then
    printf 'AGY Tilda setup: %s already differs from the workspace launcher\n' "$link" >&2
    exit 1
  fi
)

commands=(tlda tlda-dev)
if $fleet_configured; then commands+=(tlda-fleet); fi
if $managed_lean; then commands+=(lean lake); fi
for command in "${commands[@]}"; do
  link="$bin/$command"
  settings=
  case "$command" in
    tlda-fleet)
      entry="$repo/scripts/agy-cloud-worker/mcp-client.mjs"
      printf -v settings 'export TLDA_FLEET_SERVER=%q TLDA_CLOUD_MACHINE=%q TLDA_TAILSCALE_TAG=%q' \
        "$TLDA_FLEET_SERVER" "$TLDA_CLOUD_MACHINE" "$TLDA_TAILSCALE_TAG"
      ;;
    lake)
      entry="$elan_home/tlda/bin/lake"
      endpoint=${AWS_ENDPOINT_URL_S3:-${AWS_ENDPOINT_URL:-}}
      if [[ -n ${TLDA_LEAN_CACHE_BUCKET:-} && -n $endpoint ]]; then
        printf -v settings 'export TLDA_LEAN_CACHE_BUCKET=%q AWS_ENDPOINT_URL_S3=%q' \
          "$TLDA_LEAN_CACHE_BUCKET" "$endpoint"
      elif [[ -n ${TLDA_LEAN_CACHE_BUCKET:-} ]]; then
        printf -v settings 'export TLDA_LEAN_CACHE_BUCKET=%q' "$TLDA_LEAN_CACHE_BUCKET"
      elif [[ -n $endpoint ]]; then
        printf -v settings 'export AWS_ENDPOINT_URL_S3=%q' "$endpoint"
      fi
      ;;
    lean) entry="$elan_home/bin/lean" ;;
    *) entry="$repo/cli/$command.mjs" ;;
  esac
  if [[ ! -x $entry ]]; then
    printf 'AGY Tilda setup: sandbox main %s did not install executable %s\n' "$(git -C "$repo" rev-parse HEAD)" "$entry" >&2
    exit 1
  fi
  if [[ -n $settings ]]; then
    install_workspace_command "$link" "$entry" "$settings"
  elif [[ ! -e $link && ! -L $link ]]; then
    ln -s -- "$entry" "$link"
  elif [[ ! -L $link || $(readlink -- "$link") != "$entry" ]]; then
    printf 'AGY Tilda setup: %s already points to a different executable\n' "$link" >&2
    exit 1
  fi
done
if $managed_lean || [[ :$PATH: != *":$bin:"* ]]; then
  path_entry='export PATH="$HOME/.local/bin:$PATH"'
  grep -Fqx -- "$path_entry" "$HOME/.profile" 2>/dev/null ||
    printf '\n%s\n' "$path_entry" >> "$HOME/.profile"
  if [[ $PATH != "$bin" && $PATH != "$bin:"* ]]; then export PATH="$bin:$PATH"; fi
fi

# Check the installed CLI and MCP modules locally.
tlda --help >/dev/null
if $managed_lean; then
  "$bin/lean" --version
  lake_path=$(command -v lake || true)
  if [[ $lake_path != "$bin/lake" ]]; then
    printf 'AGY Tilda setup: PATH resolved lake to %s, expected %s\n' "${lake_path:-nothing}" "$bin/lake" >&2
    exit 1
  fi
  lake --version
fi
(
  cd -- "$repo"
  node <<'JS'
const modules = [
  './mcp-server/index.mjs',
  '@modelcontextprotocol/sdk/server/index.js',
  '@modelcontextprotocol/sdk/server/stdio.js',
  '@modelcontextprotocol/sdk/types.js',
]
for (const module of modules) {
  console.log('AGY Tilda setup: resolved', require.resolve(module))
}
JS
)
printf 'AGY Tilda setup: installed main %s at %s. CLI: %s/cli/tlda.mjs\n' \
  "$(git -C "$repo" rev-parse HEAD)" "$repo" "$repo"

if $fleet_configured; then
  bash "$repo/scripts/agy-cloud-worker/tailnet-setup.sh" --install-only
  printf 'Use tlda-fleet tools or tlda-fleet call TOOL to work in testing Fleet.\n'
fi
