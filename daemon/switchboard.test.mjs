// The daemon's own work, with parts and a server that the test plays.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createCallLink } from './process-calls.mjs'
import { rpcRequestFingerprint } from './machine-rpc.mjs'
import { createSwitchboard } from './switchboard.mjs'

const turn = () => new Promise(resolve => setTimeout(resolve, 5))
async function until(what, check) {
  for (const end = Date.now() + 5000; !check(); await turn()) if (Date.now() > end) throw new Error(`no ${what}`)
}

function setup(t, options = {}) {
  const sent = [], evicted = [], ready = []
  const played = {}
  let handlers, connected = false
  const connection = {
    get connected() { return connected }, maxPayload: 1000, inspect: () => ({ usable: connected }),
    send: message => { sent.push(message); return connected },
    publishLive: (...frame) => sent.push({ live: frame }), flush: () => sent.push('flush'),
    start: async () => {}, close: async () => { sent.push('goodbye') },
  }
  const board = createSwitchboard({
    bootId: 7, installPath: '/install', log: { info() {}, warn() {} }, hello: () => ({ machine_id: 'box' }), holdMs: 60, ...options,
    onEvicted: (...args) => evicted.push(args), onReady: () => ready.push(true),
    createConnection: given => { handlers = given; return connection },
    // A part: what it got, and its end of the calls.
    createPart: (name, given) => {
      const part = played[name] = { got: [], pid: name === 'papers' ? 101 : 201, running: false, operations: {}, stopped: null,
        say: message => given.onMessage(message),
        begin(ops, local = []) {
          part.running = true
          part.near = createCallLink({ post: m => setImmediate(() => part.far.receive(structuredClone(m))), operations: given.operations })
          part.far = createCallLink({ post: m => setImmediate(() => part.near.receive(structuredClone(m))), operations: part.operations })
          given.onReady({ ops, local })
        },
        die(reason = 'has exited (SIGKILL)') { part.running = false; part.near.end(reason); given.onGone({ reason }) },
        frames: () => part.got.filter(m => m.frame && m.frame.type !== 'projects').map(m => m.frame) }
      const call = async (waitMs, op, ...args) => {
        for (const end = Date.now() + waitMs; !part.running;) {
          if (Date.now() > end) throw Object.assign(new Error(`the ${name} part is not running`), { code: 'ERR_PROCESS_GONE' })
          await turn()
        }
        return part.near.call(op, ...args)
      }
      return { start() {}, get pid() { return part.pid }, get ready() { return part.running },
        post: message => { if (part.running) part.got.push(structuredClone(message)); return part.running },
        callWithin: call, stop: async reason => { part.stopped = reason } }
    },
  })
  t.after(() => board.stop('over'))
  played.papers.operations.bindingRecords = () => [{ project: 'paper' }]
  return { board, sent, evicted, ready, ...played,
    connect: (reconnect = false) => { connected = true; handlers.onConnected({ reconnect }) },
    disconnect: () => { connected = false; handlers.onDisconnected('disconnect') },
    receive: frame => handlers.onFrame(frame),
    hellos: () => sent.filter(message => message.type === 'daemon-hello'),
    replies: () => sent.filter(message => message.type === 'rpc-reply') }
}

test('each message goes to the part it is for, and an answer to the process that asked', t => {
  const s = setup(t)
  s.papers.begin(['submit']); s.agents.begin(['wake'])
  for (const frame of [{ type: 'rpc', id: '1', op: 'submit' }, { type: 'rpc', id: '2', op: 'wake' }, { type: 'rpc', id: '3', op: 'never heard of' },
    { type: 'head-changed', project: 'p' }, { type: 'anything else' }, { id: 'daemon:101:1', result: 'p' }, { id: 'daemon:201:1', result: 'a' }, { id: 'daemon:99:1', result: 'a process before' }]) s.receive(frame)
  assert.deepEqual(s.papers.frames().map(f => f.id || f.type), ['1', 'head-changed', 'daemon:101:1'])
  assert.deepEqual(s.agents.frames().map(f => f.id || f.type), ['2', '3', 'anything else', 'daemon:201:1'])
  s.agents.say({ live: ['live.x', '{}'] })
  s.agents.say({ buffered: true })
  assert.deepEqual(s.sent, [{ live: ['live.x', '{}'] }, 'flush'])
})

test('a part that comes back is introduced again without the other being told', async t => {
  const s = setup(t)
  s.papers.begin([]); s.agents.begin([])
  s.connect()
  await until('hello', () => s.hellos().length === 1)
  assert.deepEqual(s.hellos().map(h => [h.machine_id, h.boot_id, h.source_bindings]), [['box', 7, [{ project: 'paper' }]]])
  const welcome = n => s.receive({ type: 'daemon-welcome', connection_attempt_id: s.hellos()[n].connection_attempt_id })
  welcome(0)
  assert.equal(s.papers.frames().length, 1); assert.equal(s.agents.frames().length, 1)
  s.papers.say({ welcomed: true }); assert.equal(s.ready.length, 0)
  s.agents.say({ welcomed: true }); assert.equal(s.ready.length, 1)
  s.agents.die(); s.agents.begin([])
  await until('hello', () => s.hellos().length === 2)
  assert.equal(s.hellos().length, 2)
  welcome(1)
  welcome(0)
  assert.equal(s.papers.frames().length, 1); assert.equal(s.agents.frames().length, 2)
  // A server that has just started asks, and both are told.
  s.receive({ type: 'daemon-hello-please' })
  await until('hello', () => s.hellos().length === 3)
  welcome(2)
  assert.equal(s.papers.frames().length, 2); assert.equal(s.agents.frames().length, 3)
  // A welcome from before the connection was lost is for nobody.
  s.receive({ type: 'daemon-hello-please' })
  await until('hello', () => s.hellos().length === 4)
  s.disconnect()
  welcome(3)
  assert.equal(s.papers.frames().length, 2)
  assert.equal(s.papers.got.at(-1).state.connected, false)
})

test('the server is not told that no folder is linked because the papers\' part is not there', async t => {
  const s = setup(t)
  s.agents.begin([])
  s.connect()
  await turn()
  assert.equal(s.hellos().length, 0)
  s.papers.begin([])
  await until('hello', () => s.hellos().length > 0)
  assert.ok(s.hellos().length)
  for (const hello of s.hellos()) assert.deepEqual(hello.source_bindings, [{ project: 'paper' }])
})

test('a request a part died with is answered as unknown, one that may be done twice goes to the next', async t => {
  const s = setup(t)
  s.papers.begin(['submit']); s.agents.begin(['mint', 'send-key'])
  const mint = { type: 'rpc', id: 'm', op: 'mint', model: 'x' }, done = { type: 'rpc', id: 'd', op: 'mint' }, key = { type: 'rpc', id: 'k', op: 'send-key', key: 'C-End' }
  for (const frame of [mint, done, key]) s.receive(frame)
  s.agents.say({ answered: 'd' })
  s.agents.die()
  const [reply] = s.replies()
  assert.equal(s.replies().length, 1)
  assert.deepEqual([reply.id, reply.reason, reply.request_fingerprint], ['m', 'indeterminate-after-restart', rpcRequestFingerprint(mint)])
  assert.match(reply.error, /agents part .* has exited \(SIGKILL\) .*unknown, and it was not repeated/)
  // The papers' requests go on meanwhile, and one for the agents waits.
  s.receive({ type: 'rpc', id: 'p', op: 'submit' })
  s.receive({ type: 'rpc', id: 'w', op: 'mint' })
  assert.equal(s.papers.frames().at(-1).id, 'p')
  s.agents.got.length = 0
  s.agents.begin(['mint', 'send-key'])
  assert.deepEqual(s.agents.frames().map(f => f.id), ['k', 'w'])
})

test('a request for a part that stays away is refused and not carried out later', async t => {
  const s = setup(t)
  s.papers.begin([]); s.agents.begin(['mint']); s.agents.die()
  s.receive({ type: 'rpc', id: 'm', op: 'mint' })
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.deepEqual(s.replies().map(r => [r.id, r.reason]), [['m', 'daemon-part-down']])
  assert.match(s.replies()[0].error, /not running; request was not executed/)
  s.agents.got.length = 0
  s.agents.begin(['mint'])
  assert.deepEqual(s.agents.frames(), [])
})

test('the parts ask each other, and a held lock is not waited for by what it runs', async t => {
  const s = setup(t)
  let held = false
  s.papers.operations.locked = async run => { held = true; const result = await run('p'); held = false; return result }
  s.papers.operations.inside = () => held
  s.agents.operations.who = () => ({ actor: 'x', consume: revision => `settled ${revision}` })
  s.papers.begin([]); s.agents.begin([])
  const { actor, consume } = await s.papers.far.call('ask', 'agents', 'who', [])
  assert.deepEqual([actor, await consume('r')], ['x', 'settled r'])
  const agentsAsk = (op, ...args) => s.agents.far.call('ask', 'papers', op, args)
  assert.equal(await agentsAsk('locked', async project => [project, await agentsAsk('inside')]).then(String), 'p,true')
  s.agents.die()
  await assert.rejects(s.papers.far.call('ask', 'agents', 'who', []), error => error.code === 'ERR_PROCESS_GONE')
})

test('a command on this machine reaches the part that has it, also when the other is away', async t => {
  const s = setup(t)
  const events = []
  s.papers.operations.local = async (op, params, tell) => { await tell('step', { n: 1 }); return { op, params } }
  s.papers.begin([], ['project-rebuild'])
  assert.deepEqual(await s.board.local('project-rebuild', { project: 'p' }, (...event) => events.push(event)), { op: 'project-rebuild', params: { project: 'p' } })
  assert.deepEqual(events, [['step', { n: 1 }]])
  await assert.rejects(s.board.local('mint', {}, () => {}), /agents part is not running/)
  s.agents.operations.ping = () => true
  s.agents.begin([], ['mint'])
  await assert.rejects(s.board.local('no such thing', {}, () => {}), /unsupported local daemon op: no such thing/)
})

test('stopping refuses what waits, stops both parts, and then says goodbye', async t => {
  const s = setup(t)
  s.papers.begin(['submit'])
  s.receive({ type: 'rpc', id: 'm', op: 'mint' })
  await s.board.stop('SIGTERM')
  assert.deepEqual([s.papers.stopped, s.agents.stopped], ['SIGTERM', 'SIGTERM'])
  assert.deepEqual(s.replies().map(r => [r.id, r.reason]), [['m', 'daemon-shutting-down']])
  assert.equal(s.sent.at(-1), 'goodbye')
  await assert.rejects(s.board.local('submit', {}, () => {}), /shutting down; request was not executed/)
})

test('a newer daemon or a refusal ends this one, a notice about another does not', t => {
  const s = setup(t)
  s.receive({ type: 'daemon-evict', replaced_by_boot_id: 7 })
  assert.equal(s.evicted.length, 0)
  s.receive({ type: 'daemon-evict', replaced_by_boot_id: 8 })
  s.receive({ type: 'daemon-evict', refused_boot_id: 7, refused_install_path: '/install' })
  assert.deepEqual(s.evicted.map(([notice, , code]) => [notice, code]), [['replaced', 0], ['refused', 75]])
})
