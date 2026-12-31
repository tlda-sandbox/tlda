import './test-support/wire-env.mjs'
import { markLines } from '../../shared/quoted-message.mjs'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { createGitSyncManager } from '../../daemon/git-sync-manager.mjs'
import { FleetStore } from './fleet-store.mjs'
import { createInboxGuidanceHints } from './inbox-guidance-hints.mjs'
import { NEED_NATS, startTestBroker } from './test-support/broker.mjs'
import { helloAndWelcome, openDaemonSocket } from './test-support/broker-daemon.mjs'
import { removeTempDir } from './test-support/remove-temp-dir.mjs'
import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'

const ownerId = 'fleet:owner'
const reader = 'fleet:reader'
const chat = { from: ownerId, type: 'chat', text: 'Please outline this.' }
const config = {
  enabled: true, sourceProject: 'guidance', sourceFile: 'guide.md',
  rules: [{ id: 'outline', section: 'outline', pattern: String.raw`\boutlin(?:e|es|ed|ing)\b` }],
}
const body = 'Definition.\n\n- Claim\n  - Evidence\n\n**Tool:** send'
const content = `## Example {#outline}\n\n${body}\n\n## Changes {#diff}\nOnly changes.`
const reminder = page => page[0].metadata?.chatReminder

test('absent configuration and mismatched source paths leave inbox reads alone', async () => {
  const page = [chat]
  let calls = 0
  for (const raw of [undefined, { ...config, sourceProject: undefined }, { ...config, sourceFile: '/guide.md' }]) {
    const add = createInboxGuidanceHints({
      config: raw, ownerId, sendProjectSourceDaemon: async () => { calls++; return { content } },
    })
    assert.equal(await add(page, reader), page)
  }
  assert.equal(calls, 0)
})

test('configured senderId overrides SERVER_OWNER_ID when host login and fleet id differ', async () => {
  const add = createInboxGuidanceHints({
    config: { ...config, senderId: 'fleet:human-sender' },
    ownerId: 'fleet:host-account',
    sendProjectSourceDaemon: async () => ({ content }),
  })
  const fromHost = [{ ...chat, from: 'fleet:host-account' }]
  assert.equal(await add(fromHost, reader), fromHost)
  const fromHuman = [{ ...chat, from: 'fleet:human-sender' }]
  assert.ok(reminder(await add(fromHuman, reader)).endsWith(body))
})

test('peeks, bursts, concurrent reads and cooldowns across agents and rules', async () => {
  let time = 0
  const add = createInboxGuidanceHints({
    config: { ...config, rules: [...config.rules, { id: 'diff', section: 'diff', pattern: 'diff' }] },
    ownerId, now: () => time, sendProjectSourceDaemon: async () => ({ content }),
  })
  const page = [chat, chat]
  const preview = await add(page, reader, true)
  assert.ok(reminder(preview).endsWith(body))
  assert.equal(preview[1], chat)
  const results = await Promise.all([add(page, reader), add(page, reader)])
  assert.equal(results.filter(reminder).length, 1)
  assert.equal(reminder(await add(page, 'fleet:other')), reminder(preview))
  const both = [{ ...chat, text: 'Outline and diff.' }]
  assert.match(reminder(await add(both, reader)), /#diff .*\n\nOnly changes\.$/)
  time = 3_599_999
  assert.equal(await add(page, reader), page)
  time++
  const again = reminder(await add(both, reader))
  assert.match(again, /#outline /)
  assert.match(again, /#diff /)
})

test('only matching reads load guidance, sharing one refresh and retaining it through failures', async () => {
  let time = 0
  let calls = 0
  const add = createInboxGuidanceHints({
    config, ownerId, now: () => time, timeoutMs: 30,
    sendProjectSourceDaemon: async () => {
      calls++
      if (calls === 1 || calls === 4) throw new Error('offline')
      if (calls === 2) return new Promise(() => {})
      return { content: calls === 3 ? content : content.replace('Claim', 'Revision') }
    },
  })
  const page = [chat]
  const read = () => add(page, reader)
  await add([{ ...chat, text: 'No match' }], reader)
  assert.equal(calls, 0)
  assert.equal(await read(), page)
  time += 30_000
  assert.equal(await read(), page)
  time += 30_000
  const concurrent = await Promise.all([add(page, 'fleet:other'), add(page, 'fleet:other')])
  assert.equal(calls, 3)
  assert.equal(concurrent.filter(reminder).length, 1)
  assert.ok(reminder(await add(page, reader, true)).endsWith(body))
  time += 30_000
  assert.ok(reminder(await read()).endsWith(body))
  time += 29_999
  assert.ok(reminder(await add(page, 'fleet:second', true)).endsWith(body))
  assert.equal(calls, 4)
  time++
  assert.match(reminder(await add(page, 'fleet:second')), /Revision/)
})

test('missing local files and sections leave the event and cooldown untouched', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-'))
  t.after(() => removeTempDir(dir))
  const sourceFile = join(dir, 'guide.md')
  const add = createInboxGuidanceHints({
    config: { ...config, sourceFile, sourceProject: undefined, cacheTtlMs: 0 }, ownerId,
  })
  const page = [chat]
  assert.equal(await add(page, reader), page)
  writeFileSync(sourceFile, '## Another {#another}\nOther text')
  assert.equal(await add(page, reader), page)
  writeFileSync(sourceFile, content)
  const note = reminder(await add(page, reader))
  assert.ok(note.endsWith(body))
  assert.ok(!note.includes(dir))
})

test('my-task shares guidance across HTTP and the running MCP inbox without editing the event', NEED_NATS, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-guidance-'))
  const broker = await startTestBroker(dir)
  let server, socket, client
  t.after(async () => {
    await client?.close()
    await socket?.close()
    await stopServer(server)
    broker.stop()
    removeTempDir(dir)
  })
  const port = await unusedPort()
  const origin = `http://127.0.0.1:${port}`
  const fleetDb = join(dir, 'fleet.db')
  const store = new FleetStore(fleetDb, { taskDoc: false })
  await store.upsertAgent({ id: reader, friendly_name: 'reader', human: false })
  const event = await store.insertEventRecord({ ...chat, to: reader, unread: true }, { notify: false })
  await store.close()
  const bindingsFile = join(dir, 'bindings.json')
  writeFileSync(bindingsFile, JSON.stringify({ guidance: { sourceDir: dir, bindingId: 'guide' } }))
  const source = createGitSyncManager({ bindingsFile, daemonId: 'guide', server: origin })
  const env = { ...broker.serverEnv, TLDA_ENV: 'wire-test', TLDA_USER: 'owner',
    TLDA_TLS_CERT: join(dir, 'absent.pem'), TLDA_TLS_KEY: join(dir, 'absent.key') }
  writeFileSync(join(broker.configDir, 'daemon.yaml'), `environments:\n  default: wire-test\n  values:\n    wire-test:\n      database: ${origin}\n      store: ${origin}\n      licenseKey: ""\n`)
  appendFileSync(join(broker.configDir, 'server.yaml'), `inboxGuidanceHints: ${JSON.stringify(config)}\n`)
  server = await startServer({ port, projectsDir: join(dir, 'projects'), fleetDb, env })
  socket = await openDaemonSocket({ brokerHttpUrl: broker.wsUrl, dir, machineId: 'guide', envName: 'wire-test' })
  socket.on('message', async raw => {
    const msg = JSON.parse(raw)
    if (msg.type !== 'rpc' || msg.op !== 'project-git-remote') return
    const result = await source.remoteOperation(msg.project, msg.operation, msg)
    socket.send({ type: 'rpc-reply', id: msg.id, operation_id: `rpc-reply:${msg.id}`, result })
  })
  await helloAndWelcome(socket, { machineId: 'guide', envName: 'wire-test', source_bindings: source.bindingRecords() })

  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(import.meta.dirname, '../../mcp-server/index.mjs')],
    env: { ...process.env, ...env, HOME: dir, FLEET_ID: reader, FLEET_HARNESS: 'codex' },
  })
  client = new Client({ name: 'inbox-test', version: '1' })
  await client.connect(transport)
  writeFileSync(join(dir, config.sourceFile), content)
  const http = async peek => {
    const response = await fetch(`${origin}/api/my-task?agent=${reader}&peek=${peek}`)
    assert.equal(response.status, 200)
    return (await response.json()).messages
  }
  const note = reminder(await http(true))
  assert.ok(note.endsWith(body))
  const inbox = async () => {
    const result = await client.callTool({ name: 'inbox', arguments: { peek: true } })
    assert.ok(!result.isError, JSON.stringify(result.content))
    return result.content.map(block => block.text).join('\n')
  }
  assert.ok((await inbox()).includes(`${markLines(chat.text)}\n${markLines(note, '⚠️')}`))
  assert.equal(reminder(await http(false)), note)
  const repeat = await inbox()
  assert.ok(repeat.includes(chat.text))
  assert.ok(!repeat.includes(note))
  const check = new FleetStore(fleetDb, { taskDoc: false })
  try {
    const stored = await check.getEventById(event.id)
    assert.equal(stored.metadata.chatReminder, undefined)
    assert.equal(stored.text, chat.text)
  } finally {
    await check.close()
  }
})
