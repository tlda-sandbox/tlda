// What the daemon itself does: it holds the connection to the server and passes
// each message to the part it is for. The work is in the parts.
//
//   papers  the linked folders, Git, saves (daemon/papers-process.mjs)
//   agents  everything about agents (daemon/agents-process.mjs)
//
// A part says which of the server's requests it answers when it is ready.
// Records a part sends are already on disk, in the buffer that the connection
// publishes from, before it says so here; so they outlast this process too.
import { rpcRequestFingerprint, canReplayIndeterminateRpc } from './machine-rpc.mjs'
import { evictNoticeFor, exitCodeForEvictNotice } from './evict-notice.mjs'

// How long a request waits for a part that is not running. The server's own
// callers wait ten seconds or more; one that starts after they gave up would be
// carried out for nobody.
const HOLD_MS = 30_000
const STATE_EVERY_MS = 5000
const ASK_BINDINGS_MS = 5000
// Messages that are the papers' without being a request.
const PAPER_MESSAGES = new Set(['source-proposal-refused', 'head-changed', 'HeadChanged', 'project-metadata-changed'])

export function createSwitchboard({ createPart, createConnection, hello, bootId, installPath, log, onEvicted, onReady = () => {}, holdMs = HOLD_MS, stateEveryMs = STATE_EVERY_MS }) {
  const parts = {}
  let bindings = null // as last told; null until the papers' part has been asked
  let projects = [] // the projects of this environment, as the papers' part last said
  let attempts = 0
  const welcomes = new Map() // attempt id -> names of the parts its welcome is for
  const welcomed = new Set() // parts that have done what a welcome asks of them
  let stopping = false

  for (const name of ['papers', 'agents']) {
    const part = parts[name] = { name, ops: null, local: null, held: [], underWay: new Map(), client: null }
    part.client = createPart(name, {
      operations: {
        ask: (other, op, args) => parts[other].client.callWithin(holdMs, op, ...args),
      },
      onReady: ({ ops, local }) => {
        part.ops = new Set(ops)
        part.local = new Set(local)
        part.client.post({ state: state(), connection: { reconnect: false } })
        for (const { frame, timer } of part.held.splice(0)) { clearTimeout(timer); deliver(part, frame) }
        if (name === 'agents') part.client.post({ frame: { type: 'projects', projects } })
        if (connection.connected) void greet([name])
      },
      onMessage: message => {
        if (message?.buffered) void connection.flush()
        else if (message?.live) connection.publishLive(...message.live)
        else if (message?.answered !== undefined) part.underWay.delete(message.answered)
        else if (message?.welcomed) {
          welcomed.add(name)
          if (Object.keys(parts).every(each => welcomed.has(each))) onReady()
        } else if (message?.projects) { projects = message.projects; parts.agents.client.post({ frame: { type: 'projects', projects } }) }
      },
      onGone: ({ reason }) => {
        welcomed.delete(name)
        // The requests it was working on. One that may be done twice goes to
        // the next process; for any other the server hears that nobody knows.
        const open = [...part.underWay.values()]
        part.underWay.clear()
        for (const frame of open) {
          if (!stopping && canReplayIndeterminateRpc(frame)) hold(part, frame)
          else answer(frame, `the ${name} part of the daemon ${reason} while it worked on this; whether it was carried out is unknown, and it was not repeated`, 'indeterminate-after-restart')
        }
      },
    })
  }

  const connection = createConnection({
    onFrame: receive,
    onConnected: ({ reconnect }) => {
      tellState({ reconnect })
      void greet(Object.keys(parts).filter(name => parts[name].client.ready))
    },
    onDisconnected: reason => { welcomes.clear(); welcomed.clear(); tellState({ reason }) },
  })

  const state = () => ({ connected: connection.connected, maxPayload: connection.maxPayload, inspect: connection.inspect() })
  function tellState(change) {
    for (const part of Object.values(parts)) part.client.post({ state: state(), ...(change ? { connection: change } : {}) })
  }
  const stateTimer = setInterval(() => tellState(), stateEveryMs)
  stateTimer.unref?.()

  function answer(frame, error, reason) {
    connection.send({ type: 'rpc-reply', id: frame.id, request_fingerprint: rpcRequestFingerprint(frame), error, reason })
  }

  // The first message on a connection, and the one that asks for a new welcome.
  // The server answers with what has changed meanwhile; only the parts named
  // here are told, so that bringing one back leaves the other alone.
  async function greet(names) {
    if (!names.length || stopping) return
    const id = `${bootId}:${++attempts}`
    welcomes.set(id, names)
    try { bindings = await parts.papers.client.callWithin(ASK_BINDINGS_MS, 'bindingRecords') } catch (error) {
      if (!bindings) {
        // Said without them, the server would take every folder for unlinked.
        welcomes.delete(id)
        log.warn(`not introduced to the server yet: the papers part has not said which folders are linked (${error.message})`)
        return
      }
    }
    if (!connection.connected || stopping || !welcomes.has(id)) return
    const sent = connection.send({ type: 'daemon-hello', ...hello(), boot_id: bootId, source_bindings: bindings, connection_attempt_id: id })
    log.info(`[gate1-trace] hello-send ${JSON.stringify({ ts: new Date().toISOString(), boot_id: bootId, connection_attempt_id: id, parts: names, sent })}`)
  }

  function partFor(frame) {
    if (frame.type === 'rpc') return parts.papers.ops?.has(frame.op) ? parts.papers : parts.agents
    return PAPER_MESSAGES.has(frame.type) ? parts.papers : parts.agents
  }
  function deliver(part, frame) {
    if (frame.type === 'rpc' && frame.id) part.underWay.set(frame.id, frame)
    if (part.client.post({ frame })) return
    part.underWay.delete(frame.id)
    hold(part, frame)
  }
  function hold(part, frame) {
    // Anything but a request is in the next welcome.
    if (frame.type !== 'rpc') return
    const entry = { frame, timer: setTimeout(() => {
      part.held.splice(part.held.indexOf(entry), 1)
      answer(frame, `the ${part.name} part of the daemon is not running; request was not executed`, 'daemon-part-down')
    }, holdMs) }
    part.held.push(entry)
  }

  function receive(frame) {
    // An answer to a part's own request names the process that asked.
    const asker = /^daemon:(\d+):/.exec(frame?.id)?.[1]
    if (asker && frame.type !== 'rpc') {
      Object.values(parts).find(part => String(part.client.pid) === asker)?.client.post({ frame })
      return
    }
    if (frame.type === 'daemon-welcome') {
      const names = frame.connection_attempt_id ? welcomes.get(frame.connection_attempt_id) : Object.keys(parts)
      log.info(`[gate1-trace] welcome-received ${JSON.stringify({ ts: new Date().toISOString(), boot_id: bootId, server_ws_session_id: frame.server_ws_session_id || null, echoed_connection_attempt_id: frame.connection_attempt_id || null, parts: names || [] })}`)
      welcomes.delete(frame.connection_attempt_id)
      for (const name of names || []) parts[name].client.post({ frame })
      return
    }
    // A server that started after the last hello asks for one; the connection
    // never dropped, so nothing else would send it.
    if (frame.type === 'daemon-hello-please') return void greet(Object.keys(parts).filter(name => parts[name].client.ready))
    if (frame.type === 'daemon-evict') {
      const notice = evictNoticeFor(frame, { bootId, installPath })
      if (notice) onEvicted(notice, frame, exitCodeForEvictNotice(notice))
      return
    }
    if (stopping && frame.type !== 'rpc') return
    const part = partFor(frame)
    // Requests that came while a part was starting keep their order.
    if (part.client.ready) deliver(part, frame)
    else hold(part, frame)
  }

  return {
    parts,
    connection,
    start() {
      for (const { client } of Object.values(parts)) client.start()
      return connection.start()
    },
    receive,
    /** A request by a command on this machine. */
    async local(op, params, onLifecycleEvent) {
      if (stopping) throw new Error('Daemon is shutting down; request was not executed')
      // What a part answers is known once it has been ready.
      const find = () => Object.values(parts).find(({ local }) => local?.has(op))
      for (const { client, local } of Object.values(parts)) if (!find() && !local) await client.callWithin(holdMs, 'ping')
      const part = find()
      if (!part) throw new Error(`unsupported local daemon op: ${op || '(missing)'}`)
      return part.client.callWithin(holdMs, 'local', op, params, onLifecycleEvent)
    },
    async stop(reason) {
      if (stopping) return
      stopping = true
      clearInterval(stateTimer)
      for (const part of Object.values(parts)) for (const { frame, timer } of part.held.splice(0)) {
        clearTimeout(timer)
        answer(frame, 'Daemon is shutting down; request was not executed', 'daemon-shutting-down')
      }
      await Promise.all(Object.values(parts).map(({ client }) => client.stop(reason)))
      await connection.close()
    },
  }
}
