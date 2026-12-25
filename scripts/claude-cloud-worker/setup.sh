#!/bin/bash
# Turns a Claude cloud environment into a tlda worker environment. Run it from
# the environment's setup script, which is cached, so this runs once per cache
# build rather than per session. Writes user-scope Claude Code configuration,
# and the tlda MCP server at local scope for this repository; nothing in it
# holds a secret. See docs/claude-cloud-workers.md.
#
#   bash scripts/claude-cloud-worker/setup.sh
set -euo pipefail

REPO=$(cd "$(dirname "$0")/../.." && pwd)
HOOK="$HOME/.claude/hooks/tlda-tailnet.sh"
SETTINGS="$HOME/.claude/settings.json"

# The document toolchain (TeX, Quarto, R, elan), so a worker can build and
# render projects as the server image does. See toolchain.sh.
bash "$REPO/scripts/claude-cloud-worker/toolchain.sh"

# join.mjs and the MCP server it starts import the repo's npm dependencies.
bash "$REPO/scripts/claude-cloud-worker/install-deps.sh" "$REPO"

# The image's headless shell under the revision Playwright expects; the
# SessionStart hook repeats this for each fresh clone. See headless-shell-link.mjs.
node "$REPO/scripts/claude-cloud-worker/headless-shell-link.mjs" "$REPO" || true

# This script's output, the checkout included, is cached with the environment
# and rebuilt only when the environment's setup script changes or after about
# two days. The installed hook therefore first brings the checkout to
# origin's main (update-checkout.sh), in a cloud session only, then runs the
# updated hook.
mkdir -p "$(dirname "$HOOK")"
cat > "$HOOK" <<HOOK_EOF
#!/bin/bash
REPO="$REPO"
[ "\${CLAUDE_CODE_REMOTE:-}" = true ] && [ -f "\$REPO/scripts/claude-cloud-worker/update-checkout.sh" ] && bash "\$REPO/scripts/claude-cloud-worker/update-checkout.sh" "\$REPO"
HOOK_SOURCE="\$REPO/scripts/claude-cloud-worker/tailnet-hook.sh"
[ -f "\$HOOK_SOURCE" ] || exit 0
exec bash "\$HOOK_SOURCE"
HOOK_EOF
chmod 0755 "$HOOK"

# Merge the SessionStart hook without disturbing other user settings.
node --input-type=module - "$SETTINGS" "$HOOK" "$REPO/scripts/claude-cloud-worker/turn-hook.mjs" "$(command -v node)" <<'EOF'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const [file, hook, turnHook, node] = process.argv.slice(2)
const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
const groups = (settings.hooks ??= {}).SessionStart ??= []
if (!groups.some(group => group.hooks?.some(entry => entry.command === hook))) {
  groups.push({ hooks: [{ type: 'command', command: hook }] })
}
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const command = `HTTPS_PROXY=http://localhost:1055 https_proxy=http://localhost:1055 HTTP_PROXY=http://localhost:1055 http_proxy=http://localhost:1055 NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1 ${quote(node)} --use-env-proxy ${quote(turnHook)}`
for (const event of ['UserPromptSubmit', 'Stop']) {
  const entries = settings.hooks[event] ??= []
  if (!entries.some(group => group.hooks?.some(entry => entry.command === command))) entries.push({ hooks: [{ type: 'command', command, timeout: 15 }] })
}
// Claude Code gives an MCP server 30 seconds to start. join.mjs waits for the
// tailnet, which alone can take most of that.
(settings.env ??= {}).MCP_TIMEOUT ??= '90000'
writeFileSync(file, JSON.stringify(settings, null, 2) + '\n')
EOF

bash "$REPO/scripts/claude-cloud-worker/register-mcp.sh"

echo "tlda cloud worker: SessionStart hook at $HOOK; MCP server 'tlda' runs $REPO/scripts/claude-cloud-worker/join.mjs"
