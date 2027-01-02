import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildSpawnMailboxStatus } from '../server/lib/spawn-mailbox-status.mjs'
import { ResilientWS } from '../shared/resilient-ws.mjs'

process.env.FLEET_ID = 'fleet:launcher'
process.env.FLEET_HARNESS = 'agy'
const configDir = mkdtempSync(join(tmpdir(), 'cloud-launch-tool-'))
process.env.TLDA_CONFIG_DIR = configDir
process.env.TLDA_ENV = 'cloud-launch-tool-test'
writeFileSync(join(configDir, 'daemon.yaml'), [
  'environments:',
  '  default: cloud-launch-tool-test',
  '  values:',
  '    cloud-launch-tool-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const { __closeFleetChannelForTest, __setFleetTransportForTest, getFleetTools, handleFleetTool, initFleet } = await import('./fleet-tools.mjs')
const ARGS = { machine: 'claude-cloud-a', name: 'worker', prompt: 'first task' }

function transport(ephemeral) {
  const calls = []
  __setFleetTransportForTest({
    ephemeral: async (operation, payload, options) => { calls.push({ operation, payload, options }); return ephemeral(options) },
    durable: async operation => { calls.push({ operation, durable: true }); throw new Error('a launch must not use the durable outbox') },
  })
  return calls
}

const turn = () => new Promise(resolve => setImmediate(resolve))
const login = { ok: true, agent: { id: process.env.FLEET_ID } }

// Keep the real transport, including its outbox, and control only the
// connection and replies. No frame reaches a provider.
function captureChannel(t, answer = () => undefined) {
  const messages = []
  let channel
  t.mock.method(ResilientWS.prototype, 'connect', function () {
    channel = this
    Object.defineProperty(this, 'connected', { value: false, writable: true })
    this.send = message => {
      messages.push(JSON.parse(JSON.stringify(message)))
      const result = answer(message)
      if (result) queueMicrotask(() => this._onMessage({ id: message.id, result }))
      return true
    }
  })
  t.after(__closeFleetChannelForTest)
  initFleet({})
  return {
    messages,
    open() { channel.connected = true; channel._onOpen() },
    close() { channel.connected = false; channel._onClose() },
    reply({ id }, result) { channel._onMessage(result ? { id, result } : { id, error: 'login refused' }) },
  }
}

test('a buffered launch waits for its own login and keeps its envelope during a concurrent env call', async t => {
  const meta = { name: 'worker', agentId: 'fleet:abc', cloudProvider: 'agy', account: 'author.one' }
  const mailbox = { id: 'mailbox:trial', kind: 'spawn', status: 'pending', meta }
  const { messages, open, reply } = captureChannel(t, message => {
    if (message.type === 'cloud-launch') return { ok: true, pending: true, status: 'pending', agent_id: meta.agentId,
      mailbox_id: mailbox.id, name: meta.name, model: message.model, account: message.machine.account }
    if (message.type === 'spawn-mailbox') return buildSpawnMailboxStatus(mailbox)
  })
  const schema = getFleetTools().find(tool => tool.name === 'cloud_launch').inputSchema
  assert.deepEqual(schema.required, ['machine', 'name'])
  assert.equal(schema.properties.account.type, 'string')
  const model = 'gemini-helium-xhigh'
  const expected = ['gemini-4-neon', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-4-carbon'].flatMap(family =>
    ['low', 'medium', 'high', ...(family === 'gemini-4-carbon' ? [] : ['xhigh'])].map(effort => `${family}-${effort}`))
  assert.deepEqual([...schema.properties.model.enum].sort(), expected.sort())
  const viewing = Promise.withResolvers()
  const get = t.mock.method(globalThis, 'fetch', () => viewing.promise)
  const viewer = handleFleetTool('viewer', { env: process.env.TLDA_ENV })
  await turn()
  assert.equal(get.mock.callCount(), 1)
  const pending = handleFleetTool('cloud_launch', { machine: 'agy-test', name: meta.name, model, account: meta.account })
  await turn()
  assert.equal(messages.length, 0)
  open()
  await turn()
  reply(messages[0], login)
  assert.deepEqual(messages.map(m => m.type), ['login'])
  assert.equal(messages[0].channel, true)
  assert.equal(messages[0].operation_id, messages[0].fleet_operation.operation_id)
  const launched = await pending
  viewing.resolve(Response.json({}))
  assert.match((await viewer).content[0].text, /^Environment: cloud-launch-tool-test/)
  assert.match(launched.content[0].text, /pending.*mailbox:trial/)
  assert.match(launched.content[0].text, /gemini-helium-xhigh/)
  assert.match(launched.content[0].text, /author\.one/)
  const poll = await handleFleetTool('mint-mailbox', { mailbox_id: mailbox.id })
  assert.match(poll.content[0].text, /Fleet can store work now/)
  assert.match(poll.content[0].text, /author\.one/)
  assert.deepEqual(messages.map(m => m.type), ['login', 'cloud-launch', 'spawn-mailbox'])
  const [, request, status] = messages
  assert.ok(request.operation_id)
  assert.equal(request.operation_id, request.fleet_operation.operation_id)
  assert.equal(request.fleet_operation.delivery_class, 'ephemeral')
  assert.deepEqual(request.machine, { name: 'agy-test', account: meta.account })
  assert.equal(Object.hasOwn(request, 'account'), false)
  assert.equal(request.prompt, undefined)
  assert.equal(request.model, model)
  assert.equal(status.mailbox_id, mailbox.id)
})

test('reconnect and login time come out of the one launch budget, with no retry after dispatch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const { messages, open, close, reply } = captureChannel(t)
  open()
  reply(messages[0], login)
  await turn()
  close()
  // Delay the next outbox dispatch until after the buffered tool call wakes.
  const dispatch = Promise.withResolvers()
  const previous = __setFleetTransportForTest({
    durable: async (...args) => { await dispatch.promise; return previous.durable(...args) },
  })
  t.after(() => __setFleetTransportForTest(previous))
  const pending = handleFleetTool('cloud_launch', ARGS)
  await turn()
  t.mock.timers.tick(2000)
  open()
  await turn()
  assert.equal(messages.length, 1)
  dispatch.resolve()
  await turn()
  assert.deepEqual(messages.map(m => m.type), ['login', 'login'])
  t.mock.timers.tick(4000)
  reply(messages[1], login)
  await turn()
  assert.deepEqual(messages.map(m => m.type), ['login', 'login', 'cloud-launch'])
  t.mock.timers.tick(83999)
  const waiting = Symbol()
  assert.equal(await Promise.race([pending, waiting]), waiting)
  t.mock.timers.tick(1)
  const result = await pending
  assert.match(result.content[0].text, /unknown-outcome: .*not retried/)
  assert.equal(messages.length, 3)
})

test('a settled outbox result without a socket reply cannot authenticate a replacement connection', async t => {
  const { messages, open, close, reply } = captureChannel(t)
  open()
  reply(messages[0], login)
  await turn()
  close()
  const previous = __setFleetTransportForTest({ durable: async () => login })
  t.after(() => __setFleetTransportForTest(previous))
  open()
  const refused = await handleFleetTool('cloud_launch', ARGS)
  assert.match(refused.content[0].text, /no matching login reply.*request was never sent/)
  assert.deepEqual(messages.map(m => m.type), ['login'])
})

test('a stale, mismatched, refused or queued login leaves the request unsent', async t => {
  const { messages, open, close, reply } = captureChannel(t)
  for (const result of [login, { ok: true, agent: { id: 'fleet:other' } }, null, { ok: true, queued: true }]) {
    const before = messages.length
    open()
    const attempt = handleFleetTool('cloud_launch', ARGS)
    await turn()
    assert.equal(messages.length, before + 1)
    const frame = messages.at(-1)
    assert.equal(frame.type, 'login')
    reply(frame, result)
    if (result === login) close() // ACK raced with a disconnect before dispatch.
    const failure = (await attempt).content[0].text
    assert.match(failure, /refused: .*request was never sent/)
    if (!result) assert.match(failure, /login refused/)
    await turn()
    if (result !== login) close()
  }
  assert.equal(messages.filter(m => m.type === 'cloud-launch').length, 0)
})

test('cloud_launch sends one ephemeral request and reports the launched agent', async () => {
  const calls = transport(async () => ({ ok: true, agent_id: 'fleet:abc', name: 'worker', session_url: 'https://claude.ai/code/session_x' }))
  const result = await handleFleetTool('cloud_launch', ARGS)
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].text, /^Launched worker as fleet:abc in https:\/\/claude\.ai\/code\/session_x\./)
  assert.deepEqual(calls.map(call => [call.operation, call.payload]), [['cloud-launch', ARGS]])
})

test('AGY reports the server-selected default without inventing a provider URL or claiming login', async () => {
  const calls = transport(async () => ({ ok: true, pending: true, agent_id: 'fleet:abc', name: 'worker',
    mailbox_id: 'mailbox:trial', model: 'gemini-4-neon-low' }))
  const result = await handleFleetTool('cloud_launch', { machine: 'agy-test', name: 'worker' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].payload.machine, 'agy-test')
  assert.equal(calls[0].payload.prompt, undefined)
  assert.equal(Object.hasOwn(calls[0].payload, 'model'), false)
  assert.match(result.content[0].text, /gemini-4-neon-low/)
  assert.match(result.content[0].text, /fleet:abc.*pending.*mint-mailbox mailbox:trial/)
  assert.doesNotMatch(result.content[0].text, /undefined|Launched/)
})

test('invalid AGY handles are never sent. An explicit choice cannot silently default or retry', async () => {
  const args = { machine: 'agy-test', name: 'worker' }
  const pending = { ok: true, pending: true, status: 'pending', agent_id: 'fleet:abc', name: 'worker',
    mailbox_id: 'mailbox:trial', model: 'gemini-4-neon-low' }
  const calls = transport(() => ({ ...pending, account: 'author.one' }))
  for (const account of ['', 'Author', 'author@example.org', 'bad..handle', null, ['author.one']]) {
    const result = await handleFleetTool('cloud_launch', { ...args, account })
    assert.equal(result.isError, true)
    assert.doesNotMatch(result.content[0].text, /@/)
  }
  assert.equal(calls.length, 0)
  const omitted = await handleFleetTool('cloud_launch', args)
  assert.match(omitted.content[0].text, /author\.one/)
  assert.equal(calls[0].payload.machine, args.machine)
  for (const mismatch of [{ account: undefined }, { account: 'author.two' }, { status: undefined }, { ok: false },
    { queued: true }, { name: 'other' }, { model: 'gemini-helium-high' }]) {
    const sent = transport(() => ({ ...pending, account: 'author.one', ...mismatch }))
    const result = await handleFleetTool('cloud_launch', { ...args, account: 'author.one', model: pending.model })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /unknown-outcome.*mint-mailbox mailbox:trial/)
    assert.doesNotMatch(result.content[0].text, /Reserved|author\./)
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0].payload.machine, { name: args.machine, account: 'author.one' })
  }
})

test('the receipt does not echo an unconfirmed model when the server omits it', async () => {
  transport(async () => ({ pending: true, agent_id: 'fleet:abc', name: 'worker', mailbox_id: 'mailbox:trial' }))
  const result = await handleFleetTool('cloud_launch', { machine: 'agy-test', name: 'worker', model: 'gemini-helium-high' })
  assert.doesNotMatch(result.content[0].text, /gemini-|undefined/)
  assert.match(result.content[0].text, /model.*unconfirmed.*mailbox:trial/i)
})

test('AGY mailbox keeps immediate jobs, uncertain starts and actual refusals distinct', async () => {
  for (const [status, expected] of [
    ['pending', /Fleet can store work now/],
    ['expired', /may still finish/],
    ['failed', /could not start .*project-not-approved/],
    ['indeterminate', /Fleet kept the reservation when the launch went unconfirmed\.$/],
    ['completed', /joined/],
  ]) {
    const id = 'mailbox:trial'
    transport(() => buildSpawnMailboxStatus({ id, kind: 'spawn', status, deadlineAt: 300000,
      error: status === 'failed' ? 'project-not-approved' : 'unconfirmed',
      meta: { cloudProvider: 'agy', agentId: 'fleet:abc', name: 'worker' } }))
    const result = await handleFleetTool('mint-mailbox', { mailbox_id: id })
    assert.equal(!!result.isError, status === 'failed' || status === 'indeterminate')
    assert.match(result.content[0].text, expected)
    assert.doesNotMatch(result.content[0].text, /retracted|Do not chat|undefined|No record/)
  }
})

test('an unanswered or dropped launch is an unknown outcome; a server category and an unsent request pass through', async () => {
  const cases = [
    [options => { throw options.makeDeadlineError() }, /^cloud_launch failed: unknown-outcome: no answer by the 90s deadline\. A session may have been created\. The launch was not retried\.$/],
    [() => { throw new Error('closed during cloud-launch: reconnect') }, /^cloud_launch failed: unknown-outcome: the connection failed after the launch request was sent \(closed during cloud-launch: reconnect\); a session may have been created; not retried$/],
    [() => { throw new Error('refused: name "worker" is unavailable: x') }, /^cloud_launch failed: refused: name "worker" is unavailable: x$/],
    [() => { throw new Error('fleet WS request was not accepted before deadline after 90000ms (type=cloud-launch); the fleet websocket was disconnected when we gave up, so the request was never sent — a transport outage, not a slow server') }, /^cloud_launch failed: fleet WS request .* so the request was never sent/],
  ]
  for (const [fail, expected] of cases) {
    const calls = transport(fail)
    const result = await handleFleetTool('cloud_launch', ARGS)
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, expected)
    assert.equal(calls.length, 1, 'one attempt, never retried')
  }
})

function health(t, body) {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ ok: true, machines: ['mini:testing'], ...body }), { headers: { 'content-type': 'application/json' } }))
}
const CLOUD = { places: { cloud: { kind: 'claude', models: [{ alias: 'opus' }, { alias: 'sonnet' }], defaultModel: 'opus' } }, cloudMachines: ['claude-cloud-a'] }
const minted = { ok: true, agent_id: 'fleet:minted', name: 'phone-zoom-decks', assigned_name: 'phone-zoom-decks', model: 'sonnet', task_id: 'task-1', mailbox_id: 'mailbox-1', session_url: 'https://claude.ai/code/session_x' }

for (const machine of ['cloud', 'claude-cloud-a']) test(`delegate mint on ${machine} starts one agent with its task, named from the job`, async t => {
  health(t, CLOUD)
  const calls = transport(async () => minted)
  const result = await handleFleetTool('delegate', { mint: { machine, model: 'sonnet' }, message: 'Fix the phone zoom in decks.', success_criteria: ['it zooms'], notify_every: 600 }, {})
  assert.ok(!result.isError, result.content[0].text)
  assert.equal(calls.length, 1)
  const { operation, payload } = calls[0]
  assert.equal(operation, 'cloud-launch')
  assert.deepEqual([payload.machine, payload.name, payload.model], [machine, 'phone-zoom-decks', 'sonnet'])
  assert.match(payload.delegate.message, /Fix the phone zoom in decks\./)
  assert.deepEqual(payload.delegate.success_criteria, ['it zooms'])
  assert.equal(payload.delegate.notify_every, 600)
  assert.match(result.content[0].text, /Minted phone-zoom-decks on cloud \(sonnet\) and delegated \[task-1\] to fleet:minted/)
})

test('a cloud mint refuses settings a cloud session cannot take, and starts nothing', async t => {
  health(t, CLOUD)
  const calls = transport(async () => minted)
  const result = await handleFleetTool('delegate', { mint: { machine: 'cloud', name: 'x', effort: 'high', cwd: '/tmp' }, message: 'Do a job.' }, {})
  assert.ok(result.isError)
  assert.match(result.content[0].text, /only a name, a model and \(for Gemini\) an effort, not cwd/)
  assert.equal(calls.length, 0)
})

test('a cloud mint says when the name was taken, and never retries an unanswered launch', async t => {
  health(t, CLOUD)
  transport(async () => ({ ...minted, assigned_name: 'x-2' }))
  const taken = await handleFleetTool('delegate', { mint: { machine: 'cloud', name: 'x' }, message: 'Do a job.' }, {})
  assert.match(taken.content[0].text, /"x" was taken — this agent is "x-2"/)
  const calls = transport(async () => { throw new Error('socket closed') })
  const lost = await handleFleetTool('delegate', { mint: { machine: 'cloud', name: 'x' }, message: 'Do a job.' }, {})
  assert.ok(lost.isError)
  assert.match(lost.content[0].text, /unknown-outcome: .*a session may have been created; not retried/)
  assert.equal(calls.length, 1)
})
