#!/usr/bin/env node
/**
 * fleet-daemon — what stands between one machine and the tlda server.
 *
 * At most one runs per environment and machine. It holds the connection to the
 * server and this machine's command socket, and passes each message to the part
 * it is for (daemon/switchboard.mjs). It starts the parts, each in a process of
 * its own, and starts one again when it ends:
 *
 *   daemon/papers-process.mjs   the linked folders, Git and saves
 *   daemon/agents-process.mjs   starting and watching agents, their messages
 *
 * So a part that is busy, or gone, does not hold up the other. Keep this file
 * small: work done here holds up both.
 *
 * It reads the server, the environment and the machine's name from daemon.yaml
 * and the token from tokens.json.
 */
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { defaultDaemonConfigPath, readDaemonConfig } from '../agent-launch/permission-ledger.mjs'
import { unlinkPidfileIfOwnPid } from '../agent-runtime/daemon-guards.mjs'
import { acquireSingletonLock, daemonSingletonLockPath } from '../agent-runtime/singleton-lock.mjs'
import { createDaemonBrokerTransport } from '../daemon/broker-transport.mjs'
import { createPartClient } from '../daemon/part-client.mjs'
import { createSwitchboard } from '../daemon/switchboard.mjs'
import {
  CONFIG_DIR, DEFAULT_PORT, getActiveEnvName, getFleetServerUrl, getMachineId, getRuntimeRoot, getRwToken, getServerUrl, saveMachineId,
} from '../shared/config.mjs'
import { daemonInstallIdentity, resolveDaemonIsolation } from '../shared/daemon-identity.mjs'
import { daemonLifecycleSocketPath, daemonStateSuffix } from '../shared/daemon-socket-path.mjs'
import { createLogger } from '../shared/logger.mjs'
import { projectWorldsPath } from '../shared/project-worlds.mjs'
import { checkRuntimeRoot, readCheckoutSha, runtimeStampLine } from '../shared/runtime-root.mjs'
import { terminalInputAllowedFromConfig } from '../shared/terminal-input-policy.mjs'

const VERSION = '0.2.0'
const log = createLogger('daemon')

// ---------- which daemon this is, and whether it may run ----------
const DAEMON_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// Resolve symlinks so the comparison below is on the real path.
const INSTALL_PATH = (() => {
  try { return fs.realpathSync(fileURLToPath(import.meta.url)) }
  catch { return fileURLToPath(import.meta.url) }
})()
const ACTIVE_ENV = getActiveEnvName()
if (!ACTIVE_ENV) {
  console.error('[fleet-daemon] REFUSING to start without a named active environment; daemon env is required')
  process.exit(1)
}
const { runtimeRoot: RUNTIME_ROOT, declared: ROOT_DECLARED } = getRuntimeRoot(ACTIVE_ENV, DAEMON_ROOT)

// A worktree's daemon must never silently join the live fleet as this machine.
// Refuse when something says it should be isolated and the isolation is
// incomplete. A release cut by the deploy hook is a detached worktree by
// construction, so the declared runtimeRoot is what separates "deployed
// runtime" from "somebody's rig".
{
  const { refuseReason } = resolveDaemonIsolation({ env: process.env, scriptPath: INSTALL_PATH, declaredRuntimeRoot: ROOT_DECLARED ? RUNTIME_ROOT : null })
  if (refuseReason) {
    log.error(`refusing to start: ${refuseReason}`)
    process.stderr.write(`[fleet-daemon] REFUSING TO START — ${refuseReason}\n`)
    process.exit(1)
  }
}

// The short hostname: readable in the database, the same after a reboot, and
// derived the same way by the fleet MCP. Everything after the first dot goes,
// so it is the same on a renamed tailnet machine.
let MACHINE_ID = getMachineId()
if (!MACHINE_ID) {
  MACHINE_ID = os.hostname().split('.')[0]
  saveMachineId(MACHINE_ID)
  log.info(`derived machine_id=${MACHINE_ID} (saved to daemon.yaml)`)
}
const DAEMON_KEY = `${MACHINE_ID}:${ACTIVE_ENV}`
// The active environment selects the complete database and store; TLDA_SERVER
// is not a second selector.
const SERVER = getFleetServerUrl()

// HARD INVARIANT — a dev daemon cannot target the real fleet.
// `tlda-dev serve --sandbox` starts its daemon with TLDA_DEV_DAEMON=<the exact
// sandbox base it stood up>; the named environment must resolve to that base,
// on another port than the real one.
if (process.env.TLDA_DEV_DAEMON) {
  let ok = false
  try {
    const u = new URL(SERVER)
    ok = SERVER === process.env.TLDA_DEV_DAEMON && !!u.port && Number(u.port) !== DEFAULT_PORT
  } catch { ok = false }
  if (!ok) {
    console.error(`[fleet-daemon] REFUSING to start dev daemon: resolved SERVER=${SERVER} is not the authorized sandbox target (${process.env.TLDA_DEV_DAEMON}) on a non-${DEFAULT_PORT} port. A dev daemon must never join the real fleet.`)
    process.exit(1)
  }
}

// One per machine and environment, whichever install started it.
const LOCK_FILE = daemonSingletonLockPath({ configDir: CONFIG_DIR, origin: DAEMON_KEY })
const daemonLock = acquireSingletonLock({ lockPath: LOCK_FILE, installPath: INSTALL_PATH, origin: SERVER })
if (!daemonLock.ok) {
  const h = daemonLock.holder || {}
  log.error(
    `another fleet-daemon already holds the environment lock ${LOCK_FILE} for ${ACTIVE_ENV} (${SERVER}) ` +
    `(holder pid=${h.pid ?? '?'} install=${h.installPath ?? '?'} origin=${h.origin ?? '?'}); ` +
    `refusing to start this one (${INSTALL_PATH}). At most one daemon per environment.`,
  )
  process.stderr.write(
    `fleet-daemon: refusing to start — environment lock for ${ACTIVE_ENV} (${SERVER}) held by pid=${h.pid ?? '?'} ` +
    `(${h.installPath ?? 'unknown install'}). At most one daemon per environment.\n`,
  )
  process.exit(1)
}

// Newer wins when two claim the same address.
const BOOT_ID = Date.now()
const RUNTIME_SHA = readCheckoutSha(DAEMON_ROOT)
// What the server knows this install by: the declared runtime root when it
// runs from it, so an upgrade is the same install. The hello, the goodbye and
// the refusal it reads all name this; RUNTIME_SHA is the release it runs.
const INSTALL_IDENTITY = daemonInstallIdentity({ scriptRealPath: INSTALL_PATH, actualRoot: DAEMON_ROOT, runtimeRoot: RUNTIME_ROOT, declared: ROOT_DECLARED })
const SUFFIX = daemonStateSuffix(ACTIVE_ENV)
const PID_FILE = path.join(CONFIG_DIR, `fleet-daemon${SUFFIX}.pid`)
const LOCAL_RPC_SOCKET = daemonLifecycleSocketPath(CONFIG_DIR, ACTIVE_ENV)
// Records waiting to be published to the broker; see daemon/broker-transport.mjs.
const BROKER_BUFFER_FILE = path.join(CONFIG_DIR, `daemon-broker-buffer${SUFFIX}.sqlite`)
const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR))

log.info(`fleet-daemon ${VERSION} starting pid=${process.pid}`)
log.info(`  server      = ${SERVER}`)
log.info(`  machine_id  = ${MACHINE_ID}`)
log.info(`  env_name    = ${ACTIVE_ENV}`)
log.info(`  boot_id     = ${BOOT_ID}`)
log.info(`  user        = ${os.userInfo().username}@${os.hostname()}`)
// The local runtime is one tree: daemon, MCP server, launcher, and hooks all
// load from the checkout this process started from. When daemon.yaml declares
// environments.<env>.runtimeRoot, starting from anywhere else is the hidden
// second-runtime bug — refuse, naming both trees.
{
  const verdict = checkRuntimeRoot({ declared: ROOT_DECLARED, configuredRoot: RUNTIME_ROOT, actualRoot: DAEMON_ROOT })
  if (!verdict.ok) {
    log.error(verdict.message)
    process.exit(1)
  }
  log.info(`  runtime     = ${DAEMON_ROOT}${ROOT_DECLARED ? ' (declared)' : ''}`)
  log.info(runtimeStampLine({ sha: RUNTIME_SHA, root: DAEMON_ROOT, env: ACTIVE_ENV }))
}

// ---------- the parts and the connection ----------
const TOKEN = getRwToken()
const settingsFor = name => ({
  name,
  daemonKey: DAEMON_KEY,
  machineId: MACHINE_ID,
  envName: ACTIVE_ENV,
  environments: Object.keys(daemonConfig.environments?.values || {}),
  server: SERVER,
  storeUrl: getServerUrl(),
  token: TOKEN,
  bootId: BOOT_ID,
  lockFile: path.join(CONFIG_DIR, `fleet-${name}${SUFFIX}.lock`),
  bufferFile: BROKER_BUFFER_FILE,
  executionsFile: path.join(CONFIG_DIR, 'daemon-rpc-executions.sqlite'),
  localSocket: LOCAL_RPC_SOCKET,
  ...(name === 'papers' ? {
    bindingsFile: path.join(CONFIG_DIR, `source-bindings${SUFFIX}.json`),
    projectWorldsFile: projectWorldsPath(CONFIG_DIR),
    droppedDocumentsFile: path.join(CONFIG_DIR, `dropped-documents-notified.${ACTIVE_ENV}.json`),
    profilesDir: path.join(CONFIG_DIR, `profiles-papers${SUFFIX}`),
  } : {}),
})
const switchboard = createSwitchboard({
  bootId: BOOT_ID,
  installPath: INSTALL_IDENTITY,
  log,
  hello: () => ({
    machine_id: MACHINE_ID,
    env_name: ACTIVE_ENV,
    user: os.userInfo().username,
    hostname: os.hostname(),
    version: VERSION,
    install_path: INSTALL_IDENTITY,
    runtime_sha: RUNTIME_SHA,
    capabilities: { terminalInputAllowed: terminalInputAllowedFromConfig(daemonConfig) },
  }),
  createPart: (name, options) => createPartClient({
    name, log, script: path.join(DAEMON_ROOT, 'daemon', `${name}-process.mjs`), settings: settingsFor(name), ...options,
  }),
  createConnection: handlers => createDaemonBrokerTransport({
    serverUrl: SERVER, token: TOKEN, daemonKey: DAEMON_KEY, bufferFile: BROKER_BUFFER_FILE, bootId: BOOT_ID, installPath: INSTALL_IDENTITY, log, ...handlers,
  }),
  // Said once both parts have been told that the server is there.
  onReady: () => log.info(`daemon-ready pid=${process.pid} server=${SERVER} machine_id=${MACHINE_ID} env_name=${ACTIVE_ENV} watchers=started`),
  onEvicted: (notice, frame, exitCode) => {
    if (notice === 'refused') {
      log.error(`daemon address refused by the server: ${frame.reason || 'held by another daemon'} (held by boot_id=${frame.held_by_boot_id ?? '?'}) — exiting`)
      void shutdown('refused-by-server', exitCode)
    } else {
      log.warn(`evicted by newer daemon (boot_id=${frame.replaced_by_boot_id}) — exiting`)
      void shutdown('evicted-by-newer-daemon', exitCode)
    }
  },
})

// ---------- this machine's commands ----------
// One request per connection: a line of JSON, answered by lines of events and
// then the result.
fs.mkdirSync(path.dirname(LOCAL_RPC_SOCKET), { recursive: true })
fs.rmSync(LOCAL_RPC_SOCKET, { force: true })
const commands = net.createServer({ allowHalfOpen: true }, socket => {
  let raw = ''
  const write = (method, payload) => {
    if (!socket.destroyed && socket.writable) socket[method](`${JSON.stringify(payload)}\n`)
  }
  socket.setEncoding('utf8')
  socket.on('data', chunk => { raw += chunk })
  socket.on('error', () => { /* whoever asked has gone; the work goes on */ })
  socket.on('end', async () => {
    try {
      const request = JSON.parse(raw || '{}')
      const result = await switchboard.local(String(request.op || '').trim(), request.params || {}, (event, data = {}) => write('write', { event, data }), () => !socket.destroyed)
      write('end', { ok: true, result })
    } catch (error) { write('end', { ok: false, error: error?.message || String(error) }) }
  })
})
commands.on('error', error => {
  log.error(`local lifecycle rpc failed: ${error.message}`)
  process.exit(1)
})
commands.listen(LOCAL_RPC_SOCKET, () => {
  try { fs.chmodSync(LOCAL_RPC_SOCKET, 0o600) } catch (error) {
    log.error(`local lifecycle rpc socket hardening failed: ${error.message}`)
    process.exit(1)
  }
  log.info(`local lifecycle rpc listening on ${LOCAL_RPC_SOCKET}`)
})

// ---------- its own life ----------
try { fs.writeFileSync(PID_FILE, String(process.pid)) } catch (e) { log.warn(`failed to write PID file: ${e.message}`) }

let stopping = false
async function shutdown(reason, exitCode = 0) {
  if (stopping) return
  stopping = true
  log.info(`shutdown via ${reason}; stopping the parts`)
  unlinkPidfileIfOwnPid(PID_FILE, process.pid)
  // The parts get 2.5 s, and the goodbye to the server 2 s.
  setTimeout(() => process.exit(exitCode || 1), 6000).unref()
  try { await switchboard.stop(reason) } catch (error) {
    exitCode ||= 1
    log.warn(`shutdown failed: ${error?.message || error}`)
  }
  process.exit(exitCode)
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => void shutdown(signal))
// When its output is a pipe whose reader has gone, every write fails with
// EPIPE, and logging that fails again. Nobody can read those streams any more,
// so such a failure is dropped.
for (const stream of [process.stdout, process.stderr]) stream.on('error', error => {
  if (error?.code !== 'EPIPE') throw error
})
// SIGKILL and SIGSTOP can't be handled; logging the rest narrows a post-mortem.
for (const sig of ['SIGQUIT', 'SIGABRT', 'SIGUSR1', 'SIGUSR2', 'SIGBUS', 'SIGSEGV', 'SIGFPE']) {
  try {
    process.on(sig, () => {
      log.error(`received ${sig} — exiting`)
      process.exit(1)
    })
  } catch { /* some signals can't be handled on this platform */ }
}
process.on('uncaughtException', e => log.error(`uncaught: ${e.stack || e.message}`))
process.on('unhandledRejection', e => log.error(`unhandled rejection: ${e?.stack || e?.message || e}`))
process.on('exit', code => log.info(`process exit (code=${code})`))

// A heartbeat right before silence, with no exit line, is a SIGKILL or the like.
const loopDelay = monitorEventLoopDelay({ resolution: 50 })
loopDelay.enable()
setInterval(() => {
  const mem = process.memoryUsage()
  log.info(`heartbeat pid=${process.pid} rss=${(mem.rss / 1e6).toFixed(1)}MB heap=${(mem.heapUsed / 1e6).toFixed(1)}MB uptime=${Math.round(process.uptime())}s loopMax=${Math.round(loopDelay.max / 1e6)}ms loopP99=${Math.round(loopDelay.percentile(99) / 1e6)}ms`)
  loopDelay.reset()
}, 60_000).unref()

switchboard.start().catch(error => {
  log.error(`broker connection failed to start (${SERVER}/nats): ${error?.stack || error?.message || error}`)
})
