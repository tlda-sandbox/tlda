#!/usr/bin/env node
// The daemon's process for papers: watching the linked folders, saving, Git,
// and recovery after a start. The daemon (daemon/papers-client.mjs) starts it,
// calls it, and answers what only it knows: who made an edit, and the server.
//
// Agents are not here, so what they do cannot hold up a save.
//
// It ends by itself when its daemon is gone, and holds a lock for as long as it
// runs, so there are never two for one set of folders: a new one waits for it.
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { acquireSingletonLock } from '../agent-runtime/singleton-lock.mjs'
import { createContinuousProfiler } from '../server/lib/continuous-profiler.mjs'
import { createLogger } from '../shared/logger.mjs'
import { setProgramRunner } from '../shared/run-program.mjs'
import { createSourceTimingLog } from '../shared/source-timing-log.mjs'
import { projectBelongsToWorld, readProjectWorlds } from '../shared/project-worlds.mjs'
import { createDaemonGitExecutor } from './git-executor.mjs'
import { createGitProjectSync } from './git-project-sync.mjs'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { createCallLink } from './process-calls.mjs'
import { createDaemonApi } from './server-http.mjs'

const LOCK_RETRY_MS = 200
const STOP_MS = 2000
const ACTOR_WAIT_MS = 10_000

async function start(settings) {
  const log = createLogger('daemon')
  let stopping = false
  let manager = null
  let executor = null
  let programs = null

  const link = createCallLink({
    name: 'the daemon',
    post: message => process.send(message),
    operations: new Proxy({}, {
      get: (_, op) => op === 'closeAll' ? stop : manager?.[op],
    }),
  })

  async function stop(reason = 'stopped by its daemon') {
    if (stopping) return
    stopping = true
    const exit = code => { log.info(`[papers] process exit (code=${code}): ${reason}`); process.exit(code) }
    setTimeout(() => exit(0), STOP_MS).unref?.()
    const closed = manager?.closeAll()
    void executor?.close(reason)
    setProgramRunner(null)
    await closed?.catch(error => log.warn(`source shutdown failed: ${error?.message || error}`))
    // After the answer to the daemon's own request has left.
    setTimeout(() => exit(0), 50)
  }

  process.on('message', message => link.receive(message))
  process.once('disconnect', () => { link.end('has exited'); void stop('its daemon is gone') })
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => void stop(signal))
  // A fault here ends this process only; the daemon starts another one.
  for (const event of ['uncaughtException', 'unhandledRejection']) process.on(event, error => {
    log.error(`[papers] ${event}: ${error?.stack || error}`)
    process.exit(1)
  })

  const held = { lockPath: settings.lockFile, installPath: pathToFileURL(process.argv[1]).pathname, origin: settings.server }
  for (let waited = false; ;) {
    const lock = acquireSingletonLock(held)
    if (lock.ok) break
    if (!waited) log.warn(`[papers] waiting for the previous process (pid=${lock.holder.pid ?? '?'}) to let go of the folders`)
    waited = true
    await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS))
    if (stopping) return
  }

  if (settings.profilesDir) createContinuousProfiler({ dir: settings.profilesDir }).start()
    .catch(error => log.error(`[papers] no profile will be recorded: ${error?.message || error}`))
  const recordSourceTiming = createSourceTimingLog(log)
  executor = createDaemonGitExecutor({ onSlowCommand: detail => recordSourceTiming('source-command-latency', detail) })
  programs = createDaemonGitExecutor({ niced: false })
  setProgramRunner(programs.execFile)
  const api = createDaemonApi({ server: settings.server, token: settings.token })
  const ask = op => (...args) => link.call(op, ...args)
  manager = createGitSyncManager({
    bindingsFile: settings.bindingsFile,
    daemonId: settings.daemonId,
    server: settings.server,
    token: settings.token,
    log,
    execFile: executor.execFile,
    createProjectSync: options => createGitProjectSync({ ...options, execFileImpl: executor.execFile }),
    // Read fresh per check: this is the gate that keeps another environment's
    // checkouts stopped. Unmapped directories belong everywhere.
    ownsSourceDir: sourceDir => projectBelongsToWorld({ sourceDir }, settings.envName, readProjectWorlds(settings.projectWorldsFile)),
    fetchViewing: (signal = null) => api('GET', '/api/fleet/viewing', null, { signal }),
    // The daemon knows which agent wrote what. A save does not wait for it
    // longer than this: it then goes ahead without a name, and says so.
    resolveProposalActor: request => {
      let timer
      return Promise.race([
        link.call('resolveProposalActor', request),
        new Promise(resolve => { timer = setTimeout(() => {
          log.warn(`${request.project}: saved without the name of who made the edit: the daemon gave no answer within ${ACTOR_WAIT_MS / 1000} s`)
          resolve({ unknown: 'no-answer-from-daemon' })
        }, ACTOR_WAIT_MS) }),
      ]).finally(() => clearTimeout(timer))
    },
    onProposalSubmitted: ask('onProposalSubmitted'),
    onDocumentsDropped: ask('onDocumentsDropped'),
    onSyncRefused: ask('onSyncRefused'),
    onSourceStartupWarning: ask('onSourceStartupWarning'),
    addDocumentRoot: ask('addDocumentRoot'),
    onSyncChanged: ask('onSyncChanged'),
    onRemotePublishFailed: ask('onRemotePublishFailed'),
    ...settings.manager,
  })
  log.info(`[papers] process started pid=${process.pid}`)
  process.send({ ready: true, pid: process.pid })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.send) {
    console.error('papers-process.mjs is started by the daemon')
    process.exit(2)
  }
  process.once('message', message => { void start(message.start) })
}
