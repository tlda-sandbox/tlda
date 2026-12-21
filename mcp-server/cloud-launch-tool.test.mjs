import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildSpawnMailboxStatus } from '../server/lib/spawn-mailbox-status.mjs'
import { ResilientWS } from '../shared/resilient-ws.mjs'

process.env.FLEET_ID = 'fleet:launcher'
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

test('the MCP socket sends an operation ID for AGY launch, then polls the returned mailbox', async t => {
  const messages = []
  const meta = { name: 'worker', agentId: 'fleet:abc', cloudProvider: 'agy' }
  const mailbox = { id: 'mailbox:trial', kind: 'spawn', status: 'pending', meta }
  // Exercise the transport adapter before replacing it in the tests below.
  // Stop at the socket send boundary so no login or remote start is possible.
  t.mock.method(ResilientWS.prototype, 'connect', function () {
    Object.defineProperty(this, 'connected', { value: true })
    this.send = message => {
      messages.push(JSON.parse(JSON.stringify(message)))
      const result = message.type === 'cloud-launch'
        ? { ok: true, pending: true, agent_id: meta.agentId, mailbox_id: mailbox.id, name: meta.name, model: message.model }
        : buildSpawnMailboxStatus(mailbox)
      Promise.resolve(result).then(value => this._onMessage({ id: message.id, result: value }))
      return true
    }
  })
  t.after(__closeFleetChannelForTest)
  initFleet({})
  const schema = getFleetTools().find(tool => tool.name === 'cloud_launch').inputSchema
  assert.deepEqual(schema.required, ['machine', 'name'])
  const model = 'gemini-helium-xhigh'
  const expected = ['gemini-4-neon', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-4-carbon'].flatMap(family =>
    ['low', 'medium', 'high', ...(family === 'gemini-4-carbon' ? [] : ['xhigh'])].map(effort => `${family}-${effort}`))
  assert.deepEqual([...schema.properties.model.enum].sort(), expected.sort())
  const launched = await handleFleetTool('cloud_launch', { machine: 'agy-test', name: meta.name, model })
  assert.match(launched.content[0].text, /pending.*mailbox:trial/)
  assert.match(launched.content[0].text, /gemini-helium-xhigh/)
  const poll = await handleFleetTool('mint-mailbox', { mailbox_id: mailbox.id })
  assert.match(poll.content[0].text, /Fleet can store work now/)
  assert.deepEqual(messages.map(m => m.type), ['cloud-launch', 'spawn-mailbox'])
  const [request, status] = messages
  assert.ok(request.operation_id)
  assert.equal(request.operation_id, request.fleet_operation.operation_id)
  assert.equal(request.fleet_operation.delivery_class, 'ephemeral')
  assert.equal(request.prompt, undefined)
  assert.equal(request.model, model)
  assert.equal(status.mailbox_id, mailbox.id)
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
  assert.equal(calls[0].payload.prompt, undefined)
  assert.equal(Object.hasOwn(calls[0].payload, 'model'), false)
  assert.match(result.content[0].text, /gemini-4-neon-low/)
  assert.match(result.content[0].text, /fleet:abc.*pending.*mint-mailbox mailbox:trial/)
  assert.doesNotMatch(result.content[0].text, /undefined|Launched/)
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
    ['indeterminate', /reservation remains/],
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
    [options => { throw options.makeDeadlineError() }, /^cloud_launch failed: unknown-outcome: no answer within 90s after the launch request; a session may have been created; not retried$/],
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
