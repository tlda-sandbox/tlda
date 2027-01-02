// The daemon's side of the process for papers (daemon/papers-process.mjs).
//
// It offers what createGitSyncManager offers. What only reads the bindings
// file is answered here at once; everything else is a call to that process and
// returns a promise. Only that process writes the bindings file, and an
// operation that changes it has written it before it answers.
//
// When the process ends unasked, another is started, and `onRestarted` gives it
// the projects again. A call that was under way fails as unknown
// (ERR_PROCESS_GONE) and is not repeated; a later one waits for the new process.
import { fork } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { createCallLink } from './process-calls.mjs'

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'papers-process.mjs')
// Synchronous in the manager, and reading nothing but the bindings file and folders.
const ANSWERED_HERE = ['projectRemoteUrl', 'assertCanBindSource', 'getSourceDir', 'bindingStatus', 'bindingRecords', 'boundProjectNames', 'sourceFileForAbsolutePath']
const RESTART_MS = [500, 1000, 2000, 5000, 10_000, 30_000]
const SETTLED_AFTER_MS = 60_000
const STOP_MS = 2500

export function createPapers({ settings, callbacks, log, onRestarted = () => {}, forkProcess = fork, restartMs = RESTART_MS }) {
  // Never given anything to watch: it only reads.
  const reader = createGitSyncManager({ bindingsFile: settings.bindingsFile, daemonId: settings.daemonId, server: settings.server, token: settings.token, log })
  let current = null // { child, link, ready }
  let stopped = null
  let attempts = 0
  let restartTimer = null
  const waiting = []

  function begin(again) {
    restartTimer = null
    const child = forkProcess(SCRIPT, [], { serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 'ipc'], execArgv: [] })
    const link = createCallLink({ name: 'the process for papers', operations: callbacks, post: message => {
      if (!child.connected) throw Object.assign(new Error('the process for papers is not connected'), { code: 'ERR_PROCESS_GONE' })
      child.send(message, error => { if (error) over(`could not be reached: ${error.message}`) })
    } })
    const mine = { child, link, ready: false }
    current = mine
    const startedAt = Date.now()
    let ended = false
    function over(reason) {
      if (ended) return
      ended = true
      link.end(reason)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      if (current === mine) current = null
      if (stopped) return
      if (Date.now() - startedAt >= SETTLED_AFTER_MS) attempts = 0
      const delay = restartMs[Math.min(attempts++, restartMs.length - 1)]
      log.error(`the process for papers (pid=${child.pid ?? 'none'}) ${reason}; starting another in ${delay} ms`)
      restartTimer = setTimeout(() => begin(true), delay)
    }
    child.on('message', message => {
      if (link.receive(message)) return
      if (!message?.ready) return
      mine.ready = true
      for (const { resolve } of waiting.splice(0)) resolve(link)
      if (again) onRestarted()
    })
    child.once('error', error => over(`failed: ${error.message}`))
    child.once('exit', (code, signal) => over(`has exited (${signal || `code ${code}`})`))
    child.send({ start: settings }, () => { /* a failure arrives as 'error' or 'exit' */ })
  }

  const notSent = () => Object.assign(new Error('The process for papers has been stopped with its daemon. The call was not sent.'), { code: 'ERR_PROCESS_GONE', outcomeUnknown: false })
  const link = () => {
    if (stopped) return Promise.reject(notSent())
    return current?.ready ? Promise.resolve(current.link) : new Promise((resolve, reject) => waiting.push({ resolve, reject }))
  }

  begin(false)
  return {
    ...Object.fromEntries(Object.keys(reader).map(op => [op, ANSWERED_HERE.includes(op)
      ? reader[op]
      : async (...args) => (await link()).call(op, ...args)])),
    get pid() { return current?.child.pid ?? null },
    closeAll() {
      stopped ||= (async () => {
        clearTimeout(restartTimer)
        for (const { reject } of waiting.splice(0)) reject(notSent())
        if (!current) return
        const { child, link: last } = current
        const exited = new Promise(resolve => child.once('exit', resolve))
        const late = setTimeout(() => child.kill('SIGKILL'), STOP_MS)
        last.call('closeAll').catch(() => { /* its exit is what counts */ })
        await exited
        clearTimeout(late)
      })()
      return stopped
    },
  }
}
