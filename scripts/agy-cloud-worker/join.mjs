#!/usr/bin/env node
// Join the ordinary MCP server under the workspace's durable Fleet identity.
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonicalCloudSessionForProvider, isAgyCloudSessionId } from '../../shared/cloud-session-identity.mjs'
import { checkRuntime, validateServer } from '../cloud-fleet.mjs'

const routeName = /^[a-z0-9][a-z0-9-]{0,62}$/
const repo = fileURLToPath(new URL('../..', import.meta.url))

export function agyJoinSettings({ TLDA_FLEET_SERVER, TLDA_CLOUD_MACHINE: machine }, workspaceId) {
  if (!isAgyCloudSessionId(workspaceId)) throw new Error('The saved AGY workspace ID must be a UUID')
  if (typeof machine !== 'string' || !routeName.test(machine)) {
    throw new Error('The project Environment must supply TLDA_CLOUD_MACHINE')
  }
  let server
  try { server = new URL(validateServer(TLDA_FLEET_SERVER)) } catch {
    throw new Error('The project Environment must supply TLDA_FLEET_SERVER as an HTTPS tailnet origin on port 443')
  }
  if (server.protocol !== 'https:' || !server.hostname.endsWith('.ts.net') || server.port) {
    throw new Error('The project Environment must supply TLDA_FLEET_SERVER as an HTTPS tailnet origin on port 443')
  }
  return { sessionId: canonicalCloudSessionForProvider(workspaceId, 'agy'), server: server.origin, machine, envName: 'testing' }
}

function writePrivateOnce(path, data) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(join(dirname(path), '.write-'))
  try {
    const temp = join(dir, 'value')
    writeFileSync(temp, data, { mode: 0o600 })
    try { linkSync(temp, path) } catch (error) { if (error.code !== 'EEXIST') throw error }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function readWorkspaceId(dir, reservedId) {
  if (reservedId !== undefined && (!isAgyCloudSessionId(reservedId) || reservedId !== reservedId.toLowerCase())) {
    throw new Error('The reserved AGY workspace ID must be a lowercase UUID')
  }
  // The hosted shell doesn't supply the AGY conversation UUID. This ID
  // follows the workspace storage across resumes.
  const file = join(dir, 'workspace-id')
  if (!existsSync(file)) writePrivateOnce(file, `${reservedId ?? randomUUID()}\n`)
  const state = lstatSync(file)
  if (!state.isFile() || (state.mode & 0o077)) throw new Error('The AGY workspace ID file must be private')
  const workspaceId = readFileSync(file, 'utf8').trim()
  if (reservedId !== undefined && workspaceId !== reservedId) {
    throw new Error('The saved AGY workspace ID differs from the Fleet reservation')
  }
  return workspaceId
}

export function agyMcpConfigDir(root, { sessionId, server, machine, envName }) {
  const dir = join(root, 'fleet', sessionId)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const state = lstatSync(dir)
  if (!state.isDirectory() || (state.mode & 0o077)) throw new Error('The AGY Fleet state directory must be private')
  if (existsSync(join(dir, 'tokens.json'))) throw new Error('Unexpected token file in the AGY Fleet state directory')
  const file = join(dir, 'daemon.yaml')
  const config = JSON.stringify({
    machineId: machine,
    environments: { default: envName, values: { [envName]: { database: server, store: server, licenseKey: '', runtimeRoot: repo } } },
    terminalInputAllowed: false,
  }) + '\n'
  writePrivateOnce(file, config)
  const stored = lstatSync(file)
  if (!stored.isFile() || (stored.mode & 0o077) || readFileSync(file, 'utf8') !== config) {
    throw new Error('The saved Fleet configuration differs from the AGY project Environment')
  }
  return dir
}

export async function joinAgyFleet({ sessionId, server, machine, envName }, register) {
  const { fleetId, joined } = await register.wsCloudIdentity(sessionId, machine, { api: server, expectedProvider: 'agy' })
  if (!joined) {
    const result = await register.wsMintShell({
      fleetId, name: `agy-${sessionId.slice(-8)}`, kind: 'agy', machineId: machine, envName, api: server,
      metadata: { cloud_session_id: sessionId, cloud_machine: machine },
    })
    if (!result?.ok || result.server_agent_id !== fleetId) {
      throw new Error(`Fleet did not confirm the AGY shell reservation for ${fleetId}`)
    }
  }
  return fleetId
}

async function main([stateDir]) {
  if (!stateDir) throw new Error('The AGY Fleet client must supply its workspace state directory')
  const settings = agyJoinSettings(process.env, readWorkspaceId(stateDir))
  checkRuntime()
  const { machine, envName } = settings
  // The ordinary Fleet outbox must survive later client invocations.
  const dir = agyMcpConfigDir(stateDir, settings)

  // The ordinary MCP reads its configuration and identity at import time.
  delete process.env.FLEET_ID
  Object.assign(process.env, {
    FLEET_HARNESS: 'agy', TLDA_CONFIG_DIR: dir, TLDA_ENV: envName,
    TLDA_MACHINE_ID: machine, FLEET_DAEMON_KEY: `${machine}:${envName}`,
  })
  process.env.FLEET_ID = await joinAgyFleet(settings, await import('../../agent-launch/register.mjs'))
  await import('../../mcp-server/index.mjs')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error(`tlda AGY join: ${error.message}`)
    process.exitCode = 1
  }
}
