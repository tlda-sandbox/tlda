// What the daemon itself does: it holds the connection to the server and passes
// each message to the part it is for. The work is in the parts.
//
//   papers  the linked folders, Git, saves (daemon/papers-process.mjs)
//   agents  everything about agents (daemon/agents-process.mjs)
//
// A part says which of the server's requests it answers when it is ready.
// Records a part sends are already on disk, in the buffer that the connection
// publishes from, before it says so here; so they outlast this process too.
import { rpcRequestFingerprint } from './machine-rpc.mjs'
import { evictNoticeFor, exitCodeForEvictNotice } from './evict-notice.mjs'

// How long a command on this machine, or another part, waits for a part that is
// not running.
const HOLD_MS = 30_000
const STATE_EVERY_MS = 5000
const ASK_BINDINGS_MS = 5000
const ASK_AGAIN_MS = 1000
// As many requests as a part keeps the results of (daemon/machine-rpc.mjs), twice over.
const REMEMBERED = 1000
// Messages that are the papers' without being a request.
const PAPER_MESSAGES = new Set(['source-proposal-refused', 'head-changed', 'HeadChanged', 'project-metadata-changed'])

export function createSwitchboard({ createPart, createConnection, hello, bootId, installPath, log, onEvicted, onReady = () => {}, holdMs = HOLD_MS, stateEveryMs = STATE_EVERY_MS, askBindingsMs = ASK_BINDINGS_MS, askAgainMs = ASK_AGAIN_MS }) {
  const parts = {}
  let bindings = null // as last told; null until the papers' part has been asked
  let projects = [] // the projects of this environment, as the papers' part last said
  let bindingsOwed = false // the server was told an earlier list, and is owed the present one
  let attempts = 0
  let introducing = null
  const due = new Set() // names of the parts that wait for a welcome
  const passedOn = new Set() // ids of requests a part was given, the latest last
  const welcomes = new Map() // attempt id -> names of the parts its welcome is for
  const welcomed = new Set() // parts that have done what a welcome asks of them
  let stopping = false

  for (const name of ['papers', 'agents']) {
    const part = parts[name] = { name, ops: null, local: null, underWay: new Map(), client: null }
    part.client = createPart(name, {
      operations: {
        ask: (other, op, args) => parts[other].client.callWithin(holdMs, op, ...args),
      },
      onReady: ({ ops, local }) => {
        part.ops = new Set(ops)
        part.local = new Set(local)
        part.client.post({ state: state(), connection: { reconnect: false } })
        if (name === 'agents') part.client.post({ frame: { type: 'projects', projects } })
        if (connection.connected) greet([name])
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
        due.delete(name)
        // The requests it was working on: the server hears that nobody knows.
        const open = [...part.underWay.values()]
        part.underWay.clear()
        for (const frame of open) answer(frame, `the ${name} part of the daemon ${reason} while it worked on this; whether it was carried out is unknown, and it was not repeated`, 'indeterminate-after-restart')
      },
    })
  }

  const connection = createConnection({
    onFrame: receive,
    onConnected: ({ reconnect }) => {
      tellState({ reconnect })
      greet(readyParts())
    },
    onDisconnected: reason => { due.clear(); welcomes.clear(); welcomed.clear(); tellState({ reason }) },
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

  const readyParts = () => Object.keys(parts).filter(name => parts[name].client.ready)
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms).unref?.())

  // The first message on a connection, and the one that asks for a new welcome.
  // The server answers with what has changed meanwhile; only the parts that
  // wait for one are told, so that bringing one back leaves the other alone.
  function greet(names) {
    for (const name of names) due.add(name)
    if (introducing || stopping) return
    introducing = introduce()
      .catch(error => log.error(`introducing this daemon to the server failed: ${error?.stack || error}`))
      .finally(() => {
        introducing = null
        // Asked for again just as it ended.
        if (due.size && connection.connected) greet([])
      })
  }
  async function askBindings() {
    let timer
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${askBindingsMs} ms`)), askBindingsMs)
    })
    try {
      bindings = await Promise.race([parts.papers.client.callWithin(askBindingsMs, 'bindingRecords'), late])
      return null
    } catch (error) { return error } finally { clearTimeout(timer) }
  }
  async function introduce() {
    for (let told = false; (due.size || bindingsOwed) && connection.connected && !stopping;) {
      const failure = await askBindings()
      if (!connection.connected || stopping) return
      if (failure && !told) {
        told = true
        log.warn(`the papers part has not said which folders are linked (${failure.message}); ${bindings ? 'the server is told the last list, and the present one later' : 'the server is told nothing until it has'}`)
      }
      // Told without them, the server would take every folder for unlinked.
      const names = bindings ? [...due] : []
      if (names.length || (bindingsOwed && !failure)) {
        for (const name of names) due.delete(name)
        bindingsOwed = Boolean(failure)
        const id = `${bootId}:${++attempts}`
        welcomes.set(id, names)
        const sent = connection.send({ type: 'daemon-hello', ...hello(), boot_id: bootId, source_bindings: bindings, connection_attempt_id: id })
        log.info(`[gate1-trace] hello-send ${JSON.stringify({ ts: new Date().toISOString(), boot_id: bootId, connection_attempt_id: id, parts: names, sent })}`)
      }
      if (failure) await pause(askAgainMs)
    }
  }

  function partFor(frame) {
    if (frame.type === 'rpc') return parts.papers.ops?.has(frame.op) ? parts.papers : parts.agents
    return PAPER_MESSAGES.has(frame.type) ? parts.papers : parts.agents
  }
  // A request for a part that is not there is refused at once. The server does
  // not say how long its caller waits, and one carried out after that would
  // change something for nobody, or over a later change.
  function deliver(part, frame) {
    const request = frame.type === 'rpc' && frame.id
    if (part.client.post({ frame })) {
      if (!request) return
      part.underWay.set(frame.id, frame)
      passedOn.delete(frame.id)
      passedOn.add(frame.id)
      if (passedOn.size > REMEMBERED) passedOn.delete(passedOn.values().next().value)
    } else if (request && passedOn.has(frame.id)) {
      answer(frame, `the ${part.name} part of the daemon is not running; it had been given this request before, and whether it was carried out is unknown`, 'indeterminate-after-restart')
    } else if (request) answer(frame, `the ${part.name} part of the daemon is not running; request was not executed`, 'daemon-part-down')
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
    if (frame.type === 'daemon-hello-please') return greet(readyParts())
    if (frame.type === 'daemon-evict') {
      const notice = evictNoticeFor(frame, { bootId, installPath })
      if (notice) onEvicted(notice, frame, exitCodeForEvictNotice(notice))
      return
    }
    // A part that is stopping still knows what it has done and what it refuses.
    if (!stopping || frame.type === 'rpc') deliver(partFor(frame), frame)
  }

  return {
    parts,
    connection,
    start() {
      for (const { client } of Object.values(parts)) client.start()
      return connection.start()
    },
    receive,
    /** A request by a command on this machine, for as long as it is `wanted`. */
    async local(op, params, onLifecycleEvent, wanted = () => true) {
      if (stopping) throw new Error('Daemon is shutting down; request was not executed')
      // What a part answers is known once it has been ready.
      const find = () => Object.values(parts).find(({ local }) => local?.has(op))
      for (const { client, local } of Object.values(parts)) if (!find() && !local) await client.callWithin(holdMs, 'ping')
      const part = find()
      if (!part) throw new Error(`unsupported local daemon op: ${op || '(missing)'}`)
      await part.client.callWithin(holdMs, 'ping')
      if (!wanted()) throw new Error('whoever asked has gone; request was not executed')
      return part.client.callWithin(0, 'local', op, params, onLifecycleEvent)
    },
    async stop(reason) {
      if (stopping) return
      stopping = true
      clearInterval(stateTimer)
      await Promise.all(Object.values(parts).map(({ client }) => client.stop(reason)))
      await connection.close()
    },
  }
}
