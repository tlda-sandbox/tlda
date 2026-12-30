import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import express from 'express'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createHostedEvents, MCP_VERSION } from './hosted-events.mjs'
import { createHostedEventsRouter } from '../routes/hosted-events.mjs'
import { validateHostedEventsConfig } from '../../shared/hosted-events-config.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-hosted-initialize-test-'))
process.env.TLDA_CONFIG_DIR = root
writeFileSync(join(root, 'server.yaml'), '{}\n')
const { FleetStore } = await import('./fleet-store.mjs')
after(() => rmSync(root, { recursive: true, force: true }))
const recipient = 'fleet:claude-ai-test', token = randomBytes(32).toString('hex')
const binding = { recipientId: recipient, hostedThreadId: 'claude-ai', tokenEnv: 'TEST_HOSTED_TOKEN' }

async function serve(t, extra) {
  const store = new FleetStore(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  await store.upsertAgent({ id: recipient, friendly_name: 'claude-ai-test', dead: false, human: false })
  const service = createHostedEvents({ namespace: 'local-test', callbackOrigins: [], bindings: [{ ...binding, ...extra }] }, { fleetStore: store, environment: { TEST_HOSTED_TOKEN: token } })
  const app = express(); app.use(createHostedEventsRouter(service))
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}/mcp/hosted`
  const post = (body, headers = {}) => fetch(url, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', ...body }) })
  const connect = async (bearer = token) => {
    const client = new Client({ name: 'initialize-client', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: 'Bearer ' + bearer } } }))
    t.after(() => client.close())
    return client
  }
  return { store, post, connect }
}

test('the official initialize-era client connects, lists, reads and acknowledges mail', async t => {
  const f = await serve(t, { initializeClient: true })
  const client = await f.connect()
  assert.equal(client.getServerVersion().name, 'tlda-hosted')
  await client.ping()
  const names = (await client.listTools()).tools.map(tool => tool.name)
  for (const name of ['hosted_binding', 'inbox', 'ack_inbox', 'reply']) assert.ok(names.includes(name), name)
  assert.equal((await client.callTool({ name: 'hosted_binding', arguments: {} })).structuredContent.recipient_id, recipient)
  const row = await f.store.insertEventRecord({ type: 'chat', from: 'fleet:sender', to: recipient, text: 'distinctive probe', timestamp: '2026-12-30T00:00:00.000Z', unread: true }, { notify: false })
  const inbox = (await client.callTool({ name: 'inbox', arguments: {} })).structuredContent
  assert.equal(inbox.messages[0].id, Number(row.id))
  await client.callTool({ name: 'ack_inbox', arguments: { fetched_receipt: inbox.fetched_receipt, event_ids: [Number(row.id)] } })
  assert.equal(await f.store.isUnreadPending(Number(row.id), recipient), false)
})

test('the option does not weaken authentication or the current-revision path', async t => {
  const f = await serve(t, { initializeClient: true })
  await assert.rejects(f.connect('x'.repeat(64)))
  assert.equal((await f.post({ id: 1, method: 'initialize', params: {} }, { origin: 'https://hostile.example' })).status, 403)
  const strict = await f.post({ id: 1, method: 'tools/list', params: {} }, { 'mcp-protocol-version': MCP_VERSION })
  assert.equal((await strict.json()).error.code, -32602)
  assert.equal((await (await f.post({ id: 1, method: 'events/list', params: {} })).json()).error.code, -32601)
})

test('without the option an initialize client is still refused', async t => {
  const f = await serve(t, {})
  await assert.rejects(f.connect())
})

test('the option is a boolean on a plain binding only', () => {
  const check = extra => validateHostedEventsConfig({ namespace: 'n', callbackOrigins: [], bindings: [{ ...binding, ...extra }] })
  assert.doesNotThrow(() => check({ initializeClient: true }))
  assert.throws(() => check({ initializeClient: 'true' }), /must be a boolean/)
  assert.throws(() => check({ initializeClient: true, openaiCloud: { owner: 'o', sessionHash: 'a'.repeat(64) } }), /plain binding/)
})
