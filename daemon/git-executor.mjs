import { execFile as execFileCallback } from 'node:child_process'
import { constants, getPriority, setPriority } from 'node:os'
import { promisify } from 'node:util'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { redactUrlCredentials } from '../shared/redact-url-credentials.mjs'

const execFile = promisify(execFileCallback)
// Source sync runs below agents and the person's own work: on 2026-11-11 the
// daemon's git children held the Mini's load near 25. Niceness is set on the
// child once it exists; what it starts after that inherits it.
const CHILD_NICENESS = 10
// Relative to this process, as `nice -n 10` is: a daemon already started niced
// keeps its children below itself. Setting an absolute 10 under a parent at 15
// would ask to raise them, which is refused. Node takes nothing past
// PRIORITY_LOW (19); a parent already there passes its own on unchanged.
const childNiceness = () => Math.min(constants.priority.PRIORITY_LOW, getPriority() + CHILD_NICENESS)
const ERROR_FIELDS = ['name', 'message', 'stack', 'code', 'errno', 'syscall', 'path', 'spawnargs', 'killed', 'signal', 'stdout', 'stderr', 'cmd']
const ERROR_TYPES = { Error, TypeError, RangeError, SyntaxError }
const GIT_COMMAND = /^(archive|cat-file|checkout|commit-tree|config|diff|diff-tree|fetch|log|ls-files|ls-tree|merge-base|push|read-tree|rev-parse|status|update-ref|write-tree)$/

// Copy only the visible bytes, not a pooled Buffer's unrelated backing bytes.
function encode(value) {
  return Buffer.isBuffer(value) ? { buffer: Uint8Array.from(value) } : { value }
}

function decode(value) {
  return value.buffer === undefined ? value.value : Buffer.from(value.buffer)
}

function encodeError(error) {
  return Object.fromEntries(ERROR_FIELDS.filter(key => key in error).map(key => [key, encode(error[key])]))
}

function decodeError(fields) {
  const values = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, decode(value)]))
  const Constructor = ERROR_TYPES[values.name] || Error
  return Object.assign(new Constructor(values.message), values)
}

if (!isMainThread) {
  parentPort.on('message', async ({ id, file, args, options }) => {
    const startedAt = performance.now()
    let reply
    try {
      // `input` is what the child reads, whole. Without it stdin stays as execFile leaves it.
      const { input, ...rest } = options
      const running = execFile(file, args, rest)
      if (input !== undefined) {
        running.child.stdin?.on('error', () => { /* it exited without reading; its own error says why */ })
        running.child.stdin?.end(input)
      }
      // No pid means no child (a failed spawn). An undefined pid would be
      // read as 0, this process, and renice the whole daemon.
      const pid = running.child?.pid
      if (pid && workerData?.niced !== false) try { setPriority(pid, childNiceness()) } catch { /* already exited */ }
      const result = await running
      reply = { id, ok: true, stdout: encode(result.stdout), stderr: encode(result.stderr) }
    } catch (error) {
      reply = { id, ok: false, error: encodeError(error) }
    }
    parentPort.postMessage({ ...reply, startedAt, finishedAt: performance.now() })
  })
}

/** One daemon-owned execution boundary; Git/source decisions stay with callers. */
export function createDaemonGitExecutor({
  // Source sync is niced; what agents and terminals wait for is not.
  niced = true,
  createWorker = () => new Worker(new URL('./git-executor.mjs', import.meta.url), { execArgv: [], workerData: { niced } }),
  onSlowCommand = null,
} = {}) {
  let worker = null
  let workerThreadId = null
  let failure = null
  let termination = null
  let nextId = 0
  const pending = new Map()

  function fail(reason, detail = null) {
    if (failure) return
    failure = {
      reason, observedAt: new Date().toISOString(), threadId: workerThreadId,
      detail: detail == null ? null : redactUrlCredentials(String(detail)),
    }
    for (const request of pending.values()) request.finish(unavailable(request.dispatched))
  }

  function unavailable(dispatched, observed = failure) {
    const effect = dispatched
      ? 'The invocation was dispatched; whether the child process completed is unknown.'
      : 'This invocation was not dispatched.'
    const error = new Error(`Daemon Git executor ${observed.reason}, observed ${observed.observedAt} (thread ${observed.threadId ?? 'not started'})`
      + `${observed.detail ? `: ${observed.detail}` : ''}. ${effect} No automatic replay or fallback was performed; further executor calls are refused.`)
    error.code = 'ERR_DAEMON_GIT_EXECUTOR_UNAVAILABLE'
    error.reason = observed.reason
    error.outcomeUnknown = dispatched
    error.observedAt = observed.observedAt
    error.workerThreadId = observed.threadId
    return error
  }

  function getWorker() {
    if (!worker) {
      try {
        worker = createWorker()
        workerThreadId = worker.threadId
        worker.on('error', error => fail('failed', error.message))
        worker.on('exit', code => fail('exited', `exit code ${code}`))
        worker.on('messageerror', error => fail('reply could not be decoded', error.message))
        worker.on('message', reply => {
          if (failure) return
          const request = pending.get(reply?.id)
          if (!request) { fail('returned an invalid reply'); return }
          const receivedAt = performance.now()
          if (onSlowCommand && receivedAt - request.sentAt >= 2000 && Number.isFinite(reply.finishedAt)) {
            try {
              onSlowCommand({
                program: request.program,
                command: request.command,
                startWaitMs: Math.round(reply.startedAt - request.sentAt),
                childMs: Math.round(reply.finishedAt - reply.startedAt),
                replyWaitMs: Math.round(receivedAt - reply.finishedAt),
                inFlight: pending.size,
                ok: reply.ok === true,
              })
            } catch { /* Incoming Git replies must survive diagnostic failures. */ }
          }
          try {
            if (reply.ok === true) request.finish(null, { stdout: decode(reply.stdout), stderr: decode(reply.stderr) })
            else if (reply.ok === false && reply.error) request.finish(decodeError(reply.error))
            else fail('returned an invalid reply')
          } catch (error) { fail('returned an unreadable reply', error.message) }
        })
        worker.unref()
      } catch (error) { fail('could not start', error.message) }
    }
    return worker
  }

  function execute(file, args, options = {}) {
    return new Promise((resolve, reject) => {
      if (failure) { reject(unavailable(false)); return }
      const target = getWorker()
      if (failure) { reject(unavailable(false)); return }
      const id = ++nextId
      const request = {
        dispatched: false,
        sentAt: performance.now(),
        program: file === 'git' || file === 'tar' ? file : 'other',
        command: file === 'git' && GIT_COMMAND.test(args?.[0]) ? args[0] : null,
        finish(error, result) {
          if (!pending.delete(id)) return
          if (pending.size === 0) target.unref()
          if (error) reject(error)
          else resolve(result)
        },
      }
      pending.set(id, request)
      try {
        // Keep active calls alive; an idle executor must not pin shutdown.
        // Reuse the Worker's lifetime channel: closing transferred reply ports
        // per invocation can block Node's main thread in SiblingGroup::Disentangle.
        target.ref()
        // Defaults belong to this invocation, not the worker's startup snapshot.
        const effective = { ...options, cwd: options.cwd ?? process.cwd(), env: options.env ?? { ...process.env } }
        request.dispatched = true
        target.postMessage({ id, file, args, options: effective })
      } catch (error) {
        // Structured-clone failure occurs before dispatch and does not poison
        // a healthy executor or alter other invocations.
        error.outcomeUnknown = false
        request.dispatched = false
        request.finish(error)
      }
    })
  }

  function close(reason = 'shutdown') {
    if (termination) return termination
    fail('closed', reason)
    try { termination = worker ? worker.terminate() : Promise.resolve() }
    catch (error) { termination = Promise.reject(error) }
    return termination
  }

  return { execFile: execute, close }
}
