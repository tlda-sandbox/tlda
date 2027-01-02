// The daemon's side of one of its parts (daemon/part.mjs): starts the process,
// starts it again when it ends, and calls it.
//
// A call that was under way when it ended fails as unknown (ERR_PROCESS_GONE)
// and is not repeated. A later one waits for the next process, for as long as
// its caller allows.
import { fork } from 'node:child_process'
import { createCallLink } from './process-calls.mjs'

const RESTART_MS = [500, 1000, 2000, 5000, 10_000, 30_000]
const SETTLED_AFTER_MS = 60_000
const STOP_MS = 2500

export function createPartClient({ name, script, settings, operations = {}, log, onReady = () => {}, onMessage = () => {}, onGone = () => {}, forkProcess = fork, restartMs = RESTART_MS }) {
  let current = null // { child, link, ready }
  let stopped = null
  let attempts = 0
  let restartTimer = null
  const waiting = new Set()

  function begin() {
    restartTimer = null
    const child = forkProcess(script, [], { serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
    const link = createCallLink({ name: `the ${name} part of the daemon`, operations, post: message => {
      if (!child.connected) throw Object.assign(new Error(`the ${name} part of the daemon is not connected`), { code: 'ERR_PROCESS_GONE' })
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
      onGone({ pid: child.pid ?? null, reason, wasReady: mine.ready })
      if (stopped) return
      if (Date.now() - startedAt >= SETTLED_AFTER_MS) attempts = 0
      const delay = restartMs[Math.min(attempts++, restartMs.length - 1)]
      log.error(`the ${name} part (pid=${child.pid ?? 'none'}) ${reason}; starting another in ${delay} ms`)
      restartTimer = setTimeout(begin, delay)
    }
    child.on('message', message => {
      if (ended || link.receive(message)) return
      if (message?.ready) {
        mine.ready = true
        onReady(message)
        for (const waiter of [...waiting]) waiter(link)
      } else onMessage(message)
    })
    child.once('error', error => over(`failed: ${error.message}`))
    child.once('exit', (code, signal) => over(`has exited (${signal || `code ${code}`})`))
    child.send({ start: settings }, () => { /* a failure arrives as 'error' or 'exit' */ })
  }

  const notSent = why => Object.assign(new Error(`The ${name} part of the daemon ${why}. The call was not sent.`), { code: 'ERR_PROCESS_GONE', outcomeUnknown: false })
  function link(waitMs) {
    if (stopped) return Promise.reject(notSent('has been stopped with its daemon'))
    if (current?.ready) return Promise.resolve(current.link)
    return new Promise((resolve, reject) => {
      const timer = waitMs === undefined ? null : setTimeout(() => done(null), waitMs)
      function done(ready) {
        clearTimeout(timer)
        waiting.delete(done)
        if (ready) resolve(ready)
        else reject(notSent(stopped ? 'has been stopped with its daemon' : `is not running, and did not start within ${waitMs} ms`))
      }
      waiting.add(done)
    })
  }

  return {
    start: begin,
    get pid() { return current?.child.pid ?? null },
    get ready() { return Boolean(current?.ready) },
    /** Send a message if the process is there and ready; false when it is not. */
    post(message) {
      if (!current?.ready || !current.child.connected) return false
      current.child.send(message, () => { /* its end arrives as 'exit' */ })
      return true
    },
    call: async (op, ...args) => (await link()).call(op, ...args),
    /** As `call`, waiting at most `waitMs` for a process that is not there. */
    callWithin: async (waitMs, op, ...args) => (await link(waitMs)).call(op, ...args),
    stop(reason) {
      stopped ||= (async () => {
        clearTimeout(restartTimer)
        for (const waiter of [...waiting]) waiter(null)
        if (!current) return
        const { child } = current
        const exited = new Promise(resolve => child.once('exit', resolve))
        const late = setTimeout(() => child.kill('SIGKILL'), STOP_MS)
        if (child.connected) child.send({ stop: reason }, () => {})
        await exited
        clearTimeout(late)
      })()
      return stopped
    },
  }
}
