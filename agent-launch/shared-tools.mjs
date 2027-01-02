import fs from 'node:fs'
import path from 'node:path'
import { CONFIG_DIR, getActiveEnvName } from '../shared/config.mjs'
import { toolsSocketPath } from '../shared/tools-socket-path.mjs'

// `sharedTools` in daemon.yaml: `all`, or a list of agents' names, gets its
// tlda tools from the one process the daemon keeps for that
// (mcp-server/shared-tools.mjs). Absent or empty: every agent loads its own.
export function sharedToolsFor(config) {
  const value = config?.sharedTools
  if (value === undefined || value === null) return []
  if (value === 'all') return 'all'
  if (Array.isArray(value) && value.every(name => typeof name === 'string' && name)) return value
  throw new Error(`daemon.yaml: sharedTools must be "all", a list of agent names, or absent (got ${JSON.stringify(value)})`)
}

const PERL = '/usr/bin/perl'

// What a client runs for its tlda tools: the relay, where the setting has this
// agent, and otherwise the complete tools as `managed` names them.
export function toolsCommand(managed, { config, name, configDir = CONFIG_DIR, envName = getActiveEnvName() || 'default', perl = PERL }) {
  const chosen = sharedToolsFor(config)
  if (chosen !== 'all' && !chosen.includes(name)) return managed
  // An agent whose fence lets it connect to no socket is given its complete
  // tools by the relay.
  if (!fs.existsSync(perl)) return managed
  const entry = managed.args[0]
  return {
    command: perl,
    args: [path.join(path.dirname(entry), 'tools-relay.pl'), toolsSocketPath(configDir, envName), managed.command, entry],
  }
}
