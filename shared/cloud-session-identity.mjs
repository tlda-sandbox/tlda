import { createHash } from 'node:crypto'

// A cloud session joins the fleet under an identity derived from its own
// session id, so every join of one session — a restart, a second MCP process, a
// resume on a replaced VM — lands on the same agent row without a lookup.
export const isCloudSessionId = value => typeof value === 'string' && /^(?:session|cse)_[A-Za-z0-9]{1,200}$/.test(value)
export const isMuseCloudSessionId = value => typeof value === 'string' && value.length >= 1 && value.length <= 128 && /^[\x21-\x7e]+$/.test(value)
export const isAgyCloudSessionId = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
export const isCloudSessionIdForProvider = (value, provider = 'claude') =>
  provider === 'agy' ? isAgyCloudSessionId(value) : provider === 'muse' ? isMuseCloudSessionId(value) : isCloudSessionId(value)

// Cloud login and local launcher name different machines in the same environment.
export function matchesAgyLaunchRoute(metadata, daemonKey) {
  const launch = metadata?.agy_launch
  return !!launch && metadata.cloud_session_provider === 'agy' && !metadata.shell &&
    metadata.cloud_session_id === launch.workspaceId && metadata.cloud_machine === launch.machine &&
    daemonKey === `${launch.machine}:${launch.daemonKey.split(':')[1]}`
}

export const canonicalCloudSession = id => id.replace(/^cse_/, 'session_')
export const canonicalCloudSessionForProvider = (id, provider = 'claude') =>
  provider === 'agy' ? id.toLowerCase() : provider === 'muse' ? String(id) : canonicalCloudSession(id)

export function cloudSessionFleetId(session, provider = 'claude') {
  if (provider === 'agy') {
    if (!isAgyCloudSessionId(session)) throw new Error('An AGY conversation UUID is required')
    return `fleet:${createHash('sha256').update(`tlda-cloud-session:agy:${canonicalCloudSessionForProvider(session, provider)}`).digest('hex').slice(0, 8)}`
  }
  if (provider === 'muse') {
    if (!isMuseCloudSessionId(session)) throw new Error(`Not a Muse cloud session id: ${JSON.stringify(session ?? null)}`)
    return `fleet:${createHash('sha256').update(`tlda-cloud-session:muse:${session}`).digest('hex').slice(0, 8)}`
  }
  if (!isCloudSessionId(session)) throw new Error(`Not a cloud session id: ${JSON.stringify(session ?? null)}`)
  return `fleet:${createHash('sha256').update(`tlda-cloud-session:${canonicalCloudSession(session)}`).digest('hex').slice(0, 8)}`
}

// Deployment-owned: which daemon machine names are cloud accounts, and (for
// Claude) the configuration directory the server uses to queue turns into their
// sessions. Muse cloud workers receive notices over /nats inside the worker VM.
export function validateCloudMachinesConfig(config, label = 'server.yaml') {
  if (config === undefined) return null
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`${label}: cloudMachines must be a map of machine name to { provider, accountContext }`)
  for (const [machine, entry] of Object.entries(config)) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(machine)) throw new Error(`${label}: cloudMachines key ${JSON.stringify(machine)} must be a daemon machine name (lowercase letters, digits, -)`)
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(key => !['provider', 'accountContext', 'launch', 'appSurfaceDaemon'].includes(key))) throw new Error(`${label}: cloudMachines.${machine} supports only provider, accountContext, launch and appSurfaceDaemon`)
    if (!['claude', 'muse', 'agy'].includes(entry.provider)) throw new Error(`${label}: cloudMachines.${machine}.provider must be "claude", "muse", or "agy"`)
    if (entry.provider === 'claude') {
      if (typeof entry.accountContext !== 'string' || !entry.accountContext.startsWith('/')) throw new Error(`${label}: cloudMachines.${machine}.accountContext must be the absolute path of a Claude Code config directory logged in as that account`)
    } else {
      if (entry.accountContext !== undefined && (typeof entry.accountContext !== 'string' || !entry.accountContext.startsWith('/'))) {
        throw new Error(`${label}: cloudMachines.${machine}.accountContext must be an absolute path when set`)
      }
      if (entry.launch !== undefined && entry.provider !== 'agy') {
        throw new Error(`${label}: cloudMachines.${machine}.launch is only supported for provider "claude"`)
      }
    }
    // Optional: the daemon (`machine:env`) whose app-lane guidance surface this
    // machine's sessions install at start (GET /mcp/hosted/app-surface).
    if (entry.appSurfaceDaemon !== undefined && (typeof entry.appSurfaceDaemon !== 'string' || !/^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*$/.test(entry.appSurfaceDaemon))) {
      throw new Error(`${label}: cloudMachines.${machine}.appSurfaceDaemon must be a daemon key, machine:env (e.g. mini:testing); got ${JSON.stringify(entry.appSurfaceDaemon)}`)
    }
    if (entry.provider === 'agy' && entry.launch !== undefined) {
      const { launch } = entry
      const key = `${label}: cloudMachines.${machine}.launch`
      if (!launch || typeof launch !== 'object' || Array.isArray(launch) || Object.keys(launch).some(k => !['daemonKey', 'projectId'].includes(k))) throw new Error(`${key} supports only daemonKey and projectId for AGY`)
      if (typeof launch.daemonKey !== 'string' || !/^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*$/.test(launch.daemonKey) || Object.hasOwn(config, launch.daemonKey.split(':')[0])) throw new Error(`${key}.daemonKey must identify a local daemon (machine:env)`)
      if (!isAgyCloudSessionId(launch.projectId) || launch.projectId !== launch.projectId.toLowerCase()) throw new Error(`${key}.projectId must be a lowercase AGY project UUID`)
      continue
    }
    // Optional: the routine a launch fires to start a new session, and the
    // server environment variable holding its per-routine fire token.
    if (entry.launch !== undefined) {
      const launch = entry.launch
      if (!launch || typeof launch !== 'object' || Array.isArray(launch) || Object.keys(launch).some(key => !['routineId', 'tokenEnv'].includes(key))) throw new Error(`${label}: cloudMachines.${machine}.launch supports only routineId and tokenEnv`)
      if (typeof launch.routineId !== 'string' || !/^trig_[A-Za-z0-9]+$/.test(launch.routineId)) throw new Error(`${label}: cloudMachines.${machine}.launch.routineId must be the routine's trig_… id`)
      if (typeof launch.tokenEnv !== 'string' || !/^TLDA_LAUNCH_TOKEN(?:_[A-Z0-9]+)*$/.test(launch.tokenEnv)) throw new Error(`${label}: cloudMachines.${machine}.launch.tokenEnv must be TLDA_LAUNCH_TOKEN or TLDA_LAUNCH_TOKEN_<NAME>, the server environment variable holding the routine's fire token`)
    }
  }
  return config
}
