import './test-support/wire-env.mjs'
import { markLines } from '../../shared/quoted-message.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import Database from 'better-sqlite3'
import { FleetStore } from './fleet-store.mjs'
import { appendTaskLifecycle, transferTaskLifecycle } from './task-lifecycle.mjs'
import { NEED_NATS, startTestBroker } from './test-support/broker.mjs'
import { removeTempDir } from './test-support/remove-temp-dir.mjs'
import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'

test('HTTP and MCP inbox and task thread share the latest handoff and open the intact brief', NEED_NATS, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'task-brief-'))
  const broker = await startTestBroker(dir)
  let server, client
  t.after(async () => {
    await client?.close()
    await stopServer(server)
    broker.stop()
    removeTempDir(dir)
  })
  const fleetDb = join(dir, 'fleet.db')
  const store = new FleetStore(fleetDb, { taskDoc: false })
  const reader = 'fleet:reader'
  const owner = 'fleet:owner'
  const move = async (task, toAgentId, message, handoff = false) => (await transferTaskLifecycle({
    fleetStore: store, task, fromAgentId: task.agent, toAgentId, message, handoff,
    eventMetadata: { handoff, message }, eventOptions: { unread: false },
  })).task
  let task = { id: 'task:long', description: 'Long task', message: 'Original instructions',
    agent: owner, delegated_by: owner, delegated_at: new Date().toISOString(), status: 'pending' }
  let plain
  try {
    for (const id of [reader, owner]) await store.upsertAgent({ id, friendly_name: id.slice(6) })
    plain = await move({ ...task, id: 'task:plain', description: 'Plain task',
      message: 'Plain assignment\n\n---\n\n### Handed off to someone\n\nA quoted example.' }, reader, 'Plain transfer')
    await store.upsertTask(task)
    await store.delegate(owner, owner, task.id, task.description, { message: task.message })
    for (let i = 1; i <= 8; i++) {
      task = await move(task, `fleet:worker-${i}`, `Assignment ${i}\n${'漢é'.repeat(1050)}`, true)
    }
    task = (await appendTaskLifecycle({ fleetStore: store, task, caller: { id: owner },
      message: 'Keep this follow-up', operationId: 'follow-up' })).task
    task = await move(task, reader, 'Later ordinary transfer')
    assert.ok(Buffer.byteLength(task.message) > 40000)
  } finally {
    await store.close()
  }
  const port = await unusedPort()
  const origin = `http://127.0.0.1:${port}`
  const env = { ...broker.serverEnv, TLDA_ENV: 'wire-test',
    TLDA_TLS_CERT: join(dir, 'absent.pem'), TLDA_TLS_KEY: join(dir, 'absent.key') }
  writeFileSync(join(broker.configDir, 'daemon.yaml'), `environments:\n  default: wire-test\n  values:\n    wire-test:\n      database: ${origin}\n      store: ${origin}\n      licenseKey: ""\n`)
  server = await startServer({ port, projectsDir: join(dir, 'projects'), fleetDb, env })
  client = new Client({ name: 'task-brief-test', version: '1' })
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(import.meta.dirname, '../../mcp-server/index.mjs')],
    env: { ...process.env, ...env, HOME: dir, FLEET_ID: reader, FLEET_HARNESS: 'codex' },
  }))
  const read = async (name, args) => {
    const result = await client.callTool({ name, arguments: args })
    const text = result.content.map(block => block.text).join('\n')
    assert.ok(!result.isError, text.slice(0, 500))
    return text
  }
  const http = await fetch(`${origin}/api/my-task?agent=${reader}&peek=true`)
  assert.equal(http.status, 200)
  const { task: first, tasks } = await http.json()
  assert.deepEqual(first, tasks[0])
  assert.equal(tasks.find(row => row.id === plain.id).message, plain.message)
  const visible = tasks.find(row => row.id === task.id).message
  const suffix = task.message.slice(task.message.lastIndexOf('### Handed off to'))
  assert.ok(visible.startsWith(suffix + '\n\n8 earlier sections omitted (7 handovers)'))
  const inbox = await read('inbox', { peek: true })
  const thread = await read('thread', { task_id: task.id })
  for (const text of [inbox, thread]) {
    assert.ok(text.includes(markLines(text === inbox ? visible : visible.slice(0, visible.indexOf('\n\n8 earlier sections')))))
    assert.doesNotMatch(text, /Original instructions|Assignment [1-7]/)
    assert.equal(text.match(/Assignment 8/g).length, 1)
    assert.equal(text.match(/"brief_offset":0/g).length, 1)
  }
  assert.ok(inbox.includes(markLines(plain.message)))
  assert.ok((await read('thread', { task_id: plain.id })).includes(markLines(plain.message)))
  assert.match(thread.split('## Recorded task events')[1], /Later ordinary transfer/)

  const link = text => JSON.parse(/thread\((\{[^\n]*"brief_offset"[^\n]*\})\)/.exec(text)?.[1] || 'null')
  let next = link(visible)
  assert.deepEqual(next, { task_id: task.id, env: 'wire-test', brief_offset: 0 })
  let full = ''
  while (next) {
    assert.equal(next.brief_offset, Buffer.byteLength(full))
    const page = await read('thread', next)
    assert.ok(Buffer.byteLength(page) <= 25000)
    const chunk = page.split(/## Current brief[^\n]*\n\n/)[1].split(/\n\n(?:\[Current brief: bytes|## Recorded task events)/)[0]
    assert.ok(chunk.length)
    full += chunk.replace(/^> ?/gm, '')
    next = link(page)
  }
  assert.equal(full, task.message)
  const db = new Database(fleetDb, { readonly: true })
  try {
    assert.equal(db.prepare('SELECT message FROM tasks WHERE id = ?').get(task.id).message, task.message)
  } finally {
    db.close()
  }
})
