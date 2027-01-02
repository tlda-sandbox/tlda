// A part of the daemon that runs in a process of its own: what the parts have
// in common. The daemon (bin/fleet-daemon.mjs) starts each part, holds the
// connection to the server, and passes each message on (daemon/switchboard.mjs).
//
// A part ends by itself when the daemon is gone. It holds a lock for as long as
// it runs, so the same work is never done by two: a new one waits for the last.
import { AsyncLocalStorage } from 'node:async_hooks'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { acquireSingletonLock } from '../agent-runtime/singleton-lock.mjs'
import { createFleetOperationTransport } from '../shared/fleet-operation-transport.mjs'
import { BrokerBuffer, createBrokerOutbox } from './broker-transport.mjs'
import { createMachineRpc } from './machine-rpc.mjs'
import { createCallLink } from './process-calls.mjs'

const LOCK_RETRY_MS = 200
const STOP_MS = 2000
const HEARTBEAT_MS = 60_000
// The daemon says how its connection is every few seconds. Older than this, the
// daemon is not keeping up, and nobody here can say that the connection is fine.
export const LINK_STALE_MS = 30_000

/**
 * Join the daemon that started this process. Resolves with what the daemon gave
 * it once the last process doing this work has let go; nothing that arrives is
 * handled before `serve`.
 */
export async function joinDaemon({ name, log }) {
  if (!process.send) {
    console.error(`the daemon's ${name} part is started by the daemon`)
    process.exit(2)
  }
  let handle = null
  const early = []
  let started
  const settingsGiven = new Promise(resolve => { started = resolve })
  let stop = reason => end(0, reason)
  let stopping = false
  let heartbeat = null
  const post = message => process.send(message)

  function end(code, reason) {
    log.info(`[${name}] process exit (code=${code}): ${reason}`)
    process.exit(code)
  }
  async function stopNow(reason) {
    if (stopping) return
    stopping = true
    clearInterval(heartbeat)
    setTimeout(() => end(0, `${reason}; not everything had stopped within ${STOP_MS} ms`), STOP_MS).unref?.()
    let code = 0
    try { await stop(reason) } catch (error) {
      code = 1
      log.warn(`[${name}] stopping failed: ${error?.stack || error?.message || error}`)
    }
    end(code, reason)
  }

  process.on('message', message => {
    if (message?.start) return started(message.start)
    if (message?.stop) return void stopNow(message.stop)
    if (handle) handle(message)
    else early.push(message)
  })
  process.once('disconnect', () => void stopNow('its daemon is gone'))
  process.on('SIGTERM', () => void stopNow('SIGTERM'))
  // A terminal sends this to every process at once; the daemon stops this one.
  process.on('SIGINT', () => {})
  process.on('SIGHUP', () => {})
  for (const stream of [process.stdout, process.stderr]) stream.on('error', error => {
    // Nobody reads the log any more (see bin/fleet-daemon.mjs).
    if (error?.code !== 'EPIPE') throw error
  })

  const settings = await settingsGiven
  const held = { lockPath: settings.lockFile, installPath: process.argv[1], origin: settings.server }
  for (let waited = false; ;) {
    const lock = acquireSingletonLock(held)
    if (lock.ok) break
    if (!waited) log.warn(`[${name}] waiting for the previous process (pid=${lock.holder.pid ?? '?'}) to end`)
    waited = true
    await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS))
  }

  // ---------- the server, through the daemon ----------
  const buffer = new BrokerBuffer(settings.bufferFile)
  let state = { connected: false, maxPayload: null, inspect: { usable: false, reason: 'transport-disconnected' }, at: 0 }
  const outbox = createBrokerOutbox({
    daemonKey: settings.daemonKey, buffer, log,
    publishLive: (subject, payload) => {
      if (!state.connected || !process.connected) return false
      post({ live: [subject, payload] })
      return true
    },
    onBuffered: () => { if (process.connected) post({ buffered: true }) },
    maxPayload: () => state.maxPayload,
  })
  const server = {
    send: outbox.send,
    get connected() { return state.connected },
    bufferDepth: () => buffer.depth(),
    inspect() {
      const observedAtMs = Date.now()
      if (observedAtMs - state.at > LINK_STALE_MS) return { usable: false, reason: 'transport-unknown', observedAtMs, lastHeardAtMs: state.at || null }
      return state.inspect.usable ? { ...state.inspect, pending: buffer.depth() } : state.inspect
    },
  }

  const inOperation = new AsyncLocalStorage()
  function createSend(attempt) {
    const envelope = (_operation, payload, options) => attempt({
      ...payload,
      operation_id: payload?.operation_id || options.envelope.operation_id,
      fleet_operation: options.envelope,
    })
    const transport = createFleetOperationTransport({ name: 'daemon-server', sendEphemeral: envelope, sendDurable: envelope })
    return message => transport.durable(message?.type || 'daemon-message', message, {
      operationId: message?.operation_id || null,
      sender: settings.daemonKey,
      destination: 'server',
      parentOperationId: inOperation.getStore()?.operation_id || null,
    })
  }

  return {
    settings,
    server,
    createSend,
    createRpc: sendMsg => createMachineRpc({
      sendMsg, log, getPid: () => process.pid, executionDbPath: settings.executionsFile, isShuttingDown: () => stopping,
    }),
    get stopping() { return stopping },
    /** Tell the daemon something that needs no answer. */
    tell: message => { if (process.connected) post(message) },
    /**
     * Take part. `rpc` answers the server's requests and `local` those of this
     * machine's commands; `operations` are what the other parts may ask here.
     * `onConnection` hears when the connection comes and goes, `onFrame` gets
     * every other message from the server.
     */
    serve({ rpc, local = {}, operations = {}, onConnection = () => {}, onFrame, onStop }) {
      const link = createCallLink({
        post, name: 'the daemon',
        operations: { ...operations, ping: () => true, local: (op, params, tell) => {
          if (stopping) throw new Error('Daemon is shutting down; request was not executed')
          // Whoever asked may have stopped listening; the work goes on.
          const onLifecycleEvent = (event, data) => { tell(event, data).catch(() => {}) }
          return local[op]({ ...params, onLifecycleEvent })
        } },
      })
      stop = async reason => {
        try { await onStop(reason) } finally { buffer.close() }
      }
      const failed = (what, error) => log.error(`[${name}] handling ${what} failed: ${error?.stack || error?.message || error}`)
      handle = message => {
        if (link.receive(message)) return
        if (message.state) {
          const before = state.connected
          state = { ...message.state, at: Date.now() }
          // Only a connection that was there is lost (bin/connect-attempt-teardown-guard.mjs).
          if (state.connected !== before) onConnection({ connected: state.connected, ...message.connection })
        } else if (message.frame) {
          const frame = message.frame
          if (rpc.handleReply(frame)) return
          if (frame.type === 'rpc') {
            void inOperation.run(frame.fleet_operation || null, () => rpc.handleRpc(frame))
              .catch(error => failed(`the request ${frame.op}`, error))
              .finally(() => { if (process.connected) post({ answered: frame.id }) })
          } else if (!stopping) void Promise.resolve().then(() => onFrame(frame))
            .then(() => { if (frame.type === 'daemon-welcome' && process.connected) post({ welcomed: true }) })
            .catch(error => failed(frame.type, error))
        }
      }
      for (const message of early.splice(0)) handle(message)
      const loopDelay = monitorEventLoopDelay({ resolution: 50 })
      loopDelay.enable()
      heartbeat = setInterval(() => {
        const mem = process.memoryUsage()
        log.info(`[${name}] heartbeat pid=${process.pid} rss=${(mem.rss / 1e6).toFixed(1)}MB heap=${(mem.heapUsed / 1e6).toFixed(1)}MB uptime=${Math.round(process.uptime())}s loopMax=${Math.round(loopDelay.max / 1e6)}ms loopP99=${Math.round(loopDelay.percentile(99) / 1e6)}ms`)
        loopDelay.reset()
      }, HEARTBEAT_MS)
      heartbeat.unref?.()
      post({ ready: true, ops: rpc.operations(), local: Object.keys(local) })
      /** Ask another part: `ask('papers', 'operation', ...)`. */
      return { ask: (part, op, ...args) => link.call('ask', part, op, args) }
    },
  }
}
