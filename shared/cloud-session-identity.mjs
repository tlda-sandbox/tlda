import { createHash } from 'node:crypto'
import { AGY_CLOUD_FAMILIES, agyCloudModel, isAgyAccount } from './agy-cloud-model.mjs'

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

// What a session joins as when nobody named it; it is asked to pick a real name.
export const cloudPlaceholderName = session => `claude-${session.slice(-8).toLowerCase()}`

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

const isMap = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// A disabled account still owns its route. Only null leaves it unassigned.
export function agyAccountProblem(route) {
  if (!route) return 'unavailable'
  return route.enabled === false ? 'disabled' : null
}

function validateAgyLaunch(launch, key, config) {
  function validateRoute(route, named = false) {
    const fields = named ? ['daemonKey', 'projectId', 'enabled'] : ['daemonKey', 'projectId']
    if (!isMap(route) || Object.keys(route).some(k => !fields.includes(k))) throw new Error(`${key} routes support only ${fields.join(', ')} for AGY`)
    if (Object.hasOwn(route, 'enabled') && typeof route.enabled !== 'boolean') throw new Error(`${key} account route enabled must be a boolean`)
    if (typeof route.daemonKey !== 'string' || !/^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*$/.test(route.daemonKey) || Object.hasOwn(config, route.daemonKey.split(':')[0])) throw new Error(`${key}.daemonKey must identify a local daemon (machine:env)`)
    if (!isAgyCloudSessionId(route.projectId) || route.projectId !== route.projectId.toLowerCase()) throw new Error(`${key}.projectId must be a lowercase AGY project UUID`)
  }
  if (!isMap(launch) || !Object.hasOwn(launch, 'accounts')) return validateRoute(launch)
  const { defaultAccount, accounts } = launch
  if (Object.keys(launch).some(k => !['defaultAccount', 'accounts'].includes(k)) ||
      !isMap(accounts) || !isAgyAccount(defaultAccount) || !Object.hasOwn(accounts, defaultAccount)) {
    throw new Error(`${key} requires accounts and a defaultAccount in that map`)
  }
  const handles = new Set(), projects = new Set()
  for (const [name, route] of Object.entries(accounts)) {
    const handle = name.replaceAll('.', '')
    if (!isAgyAccount(name) || handles.has(handle)) throw new Error(`${key}.accounts requires distinct Gmail usernames without a domain`)
    handles.add(handle)
    if (route === null) continue // Explicitly unavailable, including when selected by default.
    validateRoute(route, true)
    if (projects.has(route.projectId)) throw new Error(`${key}.accounts requires a distinct AGY project per account`)
    projects.add(route.projectId)
  }
}

function validateRoutine(routine, key, fields) {
  if (!isMap(routine) || Object.keys(routine).some(field => !fields.includes(field))) throw new Error(`${key} supports only ${fields.join(', ')}`)
  if (typeof routine.routineId !== 'string' || !/^trig_[A-Za-z0-9]+$/.test(routine.routineId)) throw new Error(`${key}.routineId must be the routine's trig_… id`)
  if (typeof routine.tokenEnv !== 'string' || !/^TLDA_LAUNCH_TOKEN(?:_[A-Z0-9]+)*$/.test(routine.tokenEnv)) throw new Error(`${key}.tokenEnv must be TLDA_LAUNCH_TOKEN or TLDA_LAUNCH_TOKEN_<NAME>, the server environment variable holding the routine's fire token`)
}

// The model a Claude launch's own routine is set to on claude.ai.
export const CLOUD_DEFAULT_MODEL = 'opus'

// Every [model, { routineId, tokenEnv }] a Claude launch can fire, default first.
export function cloudLaunchRoutines(launch) {
  if (!launch?.routineId) return []
  const { models = {}, ...own } = launch
  return [[CLOUD_DEFAULT_MODEL, own], ...Object.entries(models || {})]
}

// The configured machine a mint's `machine` names: a full cloud machine name, "agy"
// for Gemini's in Antigravity, or "cloud" for the default Claude one. An agent may
// still say "cloud" with a Gemini model. Null for anything else (a daemon key).
export function resolveCloudMachine(machines, name, model) {
  if (name !== 'cloud' && name !== 'agy') return typeof name === 'string' && Object.hasOwn(machines, name) ? name : null
  if (name === 'agy' || agyCloudModel(model)) {
    const gemini = agyLaunchMachines(machines)
    if (gemini.length === 1) return gemini[0]
    throw new Error(gemini.length
      ? `refused: more than one Gemini cloud machine is configured; name one: ${gemini.join(', ')}`
      : 'refused: no Gemini cloud machine in server.yaml has a launcher')
  }
  const launchable = Object.keys(machines).filter(machine => machines[machine].provider === 'claude' && machines[machine].launch)
  const marked = launchable.find(machine => machines[machine].default === true)
  if (marked) return marked
  if (launchable.length === 1) return launchable[0]
  throw new Error(launchable.length
    ? `refused: "cloud" needs one machine marked default: true in server.yaml cloudMachines (${launchable.join(', ')})`
    : 'refused: no cloud machine in server.yaml has a launch routine')
}

const agyLaunchMachines = machines => Object.keys(machines).filter(machine => machines[machine].provider === 'agy' && machines[machine].launch)

// The Gemini models "agy" offers now, or null: `connected` says whether a
// launcher daemon is there to start one.
export function geminiCloudOffer(machines, connected) {
  const names = agyLaunchMachines(machines)
  if (names.length !== 1) return null
  const { launch } = machines[names[0]]
  const routes = launch.accounts ? Object.values(launch.accounts).filter(route => !agyAccountProblem(route)) : [launch]
  if (!routes.some(route => connected(route.daemonKey))) return null
  return { machine: names[0], models: Object.entries(AGY_CLOUD_FAMILIES).map(([alias, { efforts }]) => ({ alias, efforts })) }
}

// What a mint on "cloud" can be offered now, or null: a model counts once the
// server holds its routine's fire token.
export function cloudMintOffer(machines, environment = {}) {
  let machine
  try { machine = resolveCloudMachine(machines, 'cloud') } catch { return null }
  const models = cloudLaunchRoutines(machines[machine].launch).filter(([, routine]) => environment[routine.tokenEnv]).map(([model]) => model)
  return models.length ? { machine, models, defaultModel: models[0] } : null
}

// Deployment-owned: which daemon machine names are cloud accounts, and (for
// Claude) the configuration directory the server uses to queue turns into their
// sessions. Muse cloud workers receive notices over /nats inside the worker VM.
export function validateCloudMachinesConfig(config, label = 'server.yaml') {
  if (config === undefined) return null
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`${label}: cloudMachines must be a map of machine name to { provider, accountContext }`)
  for (const [machine, entry] of Object.entries(config)) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(machine)) throw new Error(`${label}: cloudMachines key ${JSON.stringify(machine)} must be a daemon machine name (lowercase letters, digits, -)`)
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(key => !['provider', 'accountContext', 'launch', 'appSurfaceDaemon', 'default'].includes(key))) throw new Error(`${label}: cloudMachines.${machine} supports only provider, accountContext, launch, appSurfaceDaemon and default`)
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
    // Optional: the machine that plain "cloud" names (resolveCloudMachine).
    if (entry.default !== undefined) {
      if (entry.default !== true) throw new Error(`${label}: cloudMachines.${machine}.default must be true, or left out`)
      if (entry.provider !== 'claude' || !entry.launch) throw new Error(`${label}: cloudMachines.${machine}.default needs a launch routine on a Claude machine`)
      if (Object.entries(config).some(([other, row]) => other !== machine && row?.default !== undefined)) throw new Error(`${label}: only one cloud machine can be the default`)
    }
    if (entry.provider === 'agy' && entry.launch !== undefined) {
      validateAgyLaunch(entry.launch, `${label}: cloudMachines.${machine}.launch`, config)
      continue
    }
    // Optional: the routine a launch fires to start a new session, and the
    // server environment variable holding its per-routine fire token. A routine
    // fixes its model and the fire API cannot choose one, so each further model
    // is another routine under `models`.
    if (entry.launch !== undefined) {
      const { launch } = entry
      const key = `${label}: cloudMachines.${machine}.launch`
      validateRoutine(launch, key, ['routineId', 'tokenEnv', 'models'])
      if (launch.models === undefined) continue
      if (!isMap(launch.models)) throw new Error(`${key}.models must map a model name to its routine`)
      if (Object.hasOwn(launch.models, CLOUD_DEFAULT_MODEL)) throw new Error(`${key}.models cannot name ${CLOUD_DEFAULT_MODEL}: the launch's own routine runs it`)
      for (const [model, routine] of Object.entries(launch.models)) {
        if (!/^[a-z0-9][a-z0-9-]*$/.test(model)) throw new Error(`${key}.models key ${JSON.stringify(model)} must be a model name (lowercase letters, digits, -)`)
        validateRoutine(routine, `${key}.models.${model}`, ['routineId', 'tokenEnv'])
      }
      const routines = cloudLaunchRoutines(launch).map(([, routine]) => routine)
      for (const field of ['routineId', 'tokenEnv']) {
        if (new Set(routines.map(routine => routine[field])).size !== routines.length) throw new Error(`${key}: each model needs its own routine and token variable (repeated ${field})`)
      }
    }
  }
  return config
}
