// Bot `dev` `ack` delivery accuracy + server-side `diagnose-agent` wire proof.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import https from 'node:https'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createBot } from '../../packages/bot/index.mjs'
import { ResilientWS } from '../../shared/resilient-ws.mjs'
import { channelSymptomTerms, formatAttentionReceipt } from '../../shared/inbox-attention.mjs'
import { formatRecipientStatusSummary } from '../../mcp-server/fleet-tools.mjs'
import { botDirectSocketChannelHealth, isManagedBotAgent } from './bot-delivery-channel.mjs'
import { FleetStore } from './fleet-store.mjs'
import { NEED_NATS, startTestBroker } from './test-support/broker.mjs'
import { openBrokerDaemon } from './test-support/broker-daemon.mjs'
import { removeTempDir } from './test-support/remove-temp-dir.mjs'

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function waitForServer(child) {
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const deadline = Date.now() + 90_000
  while (!output.includes('Unified server running')) {
    if (child.exitCode != null) throw new Error(`server exited ${child.exitCode}: ${output}`)
    if (Date.now() >= deadline) throw new Error(`server did not start: ${output}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { rejectUnauthorized: false }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`HTTP ${res.statusCode}: ${body}`))
          return
        }
        try { resolve(JSON.parse(body)) } catch (e) { reject(e) }
      })
    })
    req.on('error', reject)
  })
}

async function openClient(port) {
  const pending = new Map()
  let opened
  const ready = new Promise(resolve => { opened = resolve })
  const client = new ResilientWS({
    url: () => `wss://127.0.0.1:${port}/ws/fleet`,
    label: 'bot-delivery-test-client',
    wsOptions: { rejectUnauthorized: false },
    onOpen: () => opened(),
    onMessage: msg => {
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(typeof msg.error === 'string' ? msg.error : JSON.stringify(msg.error)))
        else resolve(msg.result)
      }
    },
  })
  client.connect()
  await ready
  let seq = 1
  return {
    request(type, payload = {}) {
      const id = seq++
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        client.send({ id, type, ...payload })
      })
    },
    close: () => client.close(),
  }
}

test('bot-delivery-channel identifies managed bots and formats disconnected bot terms accurately', () => {
  assert.equal(isManagedBotAgent({ id: 'fleet:dev', labels: ['bot'] }), true)
  assert.equal(isManagedBotAgent({ id: 'fleet:dev', metadata: { kind: 'bot', bot: 'dev' } }), true)
  assert.equal(isManagedBotAgent({ id: 'fleet:skip', human: true, labels: ['bot'] }), false)
  assert.equal(isManagedBotAgent({ id: 'fleet:agent', labels: ['on-call'] }), false)

  const connected = botDirectSocketChannelHealth({
    agent: { id: 'fleet:dev', labels: ['bot'] },
    hasOpenSocket: true,
    now: () => '2026-12-29T23:00:00.000Z',
  })
  assert.deepEqual(connected, { symptom: null, observed_at: '2026-12-29T23:00:00.000Z', transport: 'fleet-ws' })

  const disconnected = botDirectSocketChannelHealth({
    agent: { id: 'fleet:dev', labels: ['bot'] },
    hasOpenSocket: false,
    now: () => '2026-12-29T23:00:00.000Z',
  })
  assert.deepEqual(disconnected, { symptom: 'no-channel', observed_at: '2026-12-29T23:00:00.000Z', transport: 'fleet-ws' })

  const reason = channelSymptomTerms({
    symptom: 'no-channel',
    observedAt: '2026-12-29T23:00:00.000Z',
    mcpConnected: false,
    heldFor: '2h',
    isBot: true,
  })
  assert.match(reason, /recipient bot is not connected to \/ws\/fleet/)
  assert.doesNotMatch(reason, /MCP/)

  const receipt = formatAttentionReceipt({
    recipientLabel: 'dev',
    status: 'available',
    delivery: 'notified',
  })
  assert.match(receipt, /Notify queued for dev/)
  assert.doesNotMatch(receipt, /not delivered/)
})

test('sending ack to a connected managed bot reports delivered/notified (never not delivered) and diagnose-agent names all causes', { ...NEED_NATS, timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-bot-delivery-'))
  t.after(() => removeTempDir(dir))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  const now = new Date().toISOString()

  await store.upsertAgent({ id: 'fleet:ops', friendly_name: 'ops-sonnet', labels: ['ops'], registered_at: now, last_seen: now })
  await store.upsertAgent({ id: 'fleet:dev', friendly_name: 'dev', labels: ['bot'], metadata: { kind: 'bot', bot: 'dev', model: 'dev' }, registered_at: now, last_seen: now })
  await store.upsertAgent({ id: 'fleet:credits', friendly_name: 'agy-credits', labels: [], registered_at: now, last_seen: now })
  await store.upsertAgent({ id: 'fleet:login', friendly_name: 'agy-login', labels: [], registered_at: now, last_seen: now })
  await store.upsertAgent({ id: 'fleet:gone', friendly_name: 'gone-agent', labels: [], registered_at: now, last_seen: now })
  await store.upsertAgent({ id: 'fleet:air', friendly_name: 'air-agent', labels: [], registered_at: now, last_seen: now })
  store.setAgentDaemonRoute('fleet:dev', 'mini:test')
  store.setAgentDaemonRoute('fleet:credits', 'mini:test')
  store.setAgentDaemonRoute('fleet:login', 'mini:test')
  store.setAgentDaemonRoute('fleet:gone', 'mini:test')
  store.setAgentDaemonRoute('fleet:air', 'air:test')
  await store.ensureSubscription({ owner: 'fleet:dev', query: 'to:me', notificationPolicy: 'immediate' })
  await store.close()

  const broker = await startTestBroker(dir)
  const port = await unusedPort()
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..', '..'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PROJECTS_DIR: join(dir, 'projects'),
      TLDA_FLEET_DB: dbPath,
      TLDA_DEV_SERVER: '1',
      TLDA_ENV: 'wire-test',
      TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
      ...broker.serverEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let daemon, sender, bot
  const symptoms = []
  try {
    await waitForServer(child)
    daemon = await openBrokerDaemon({
      brokerHttpUrl: broker.wsUrl,
      dir,
      machineId: 'mini',
      envName: 'test',
      reply: msg => {
        const agentId = msg.agent_id || msg.params?.agent_id
        if (msg.op === 'notification-symptom') {
          symptoms.push({ ...msg, agent_id: agentId })
          return { ok: true, acted: true, action: 'wake', already_alive: true }
        }
        if (msg.op === 'check-alive') {
          return { alive: agentId !== 'fleet:gone' }
        }
        if (msg.op === 'capture-pane') {
          if (agentId === 'fleet:credits') return { pane: 'Error: Out of AI credits\nTop up to continue' }
          if (agentId === 'fleet:login') return { pane: "You are currently not signed in.\nRun 'agy login' to sign in." }
          return { pane: '❯ ' }
        }
        return { ok: true }
      },
    })
    daemon.socket.send({ type: 'process-liveness', agent_id: 'fleet:dev', alive: true })
    daemon.socket.send({ type: 'process-liveness', agent_id: 'fleet:credits', alive: true })
    daemon.socket.send({ type: 'process-liveness', agent_id: 'fleet:login', alive: true })

    // Connect a real @tlda/bot instance as `dev` (with daemon route proof, matching bot harness launch).
    const prevDaemonKey = process.env.FLEET_DAEMON_KEY
    process.env.FLEET_DAEMON_KEY = 'mini:test'
    const receivedCommands = []
    let botOpened
    const botReady = new Promise(resolve => { botOpened = resolve })
    bot = createBot({
      name: 'dev',
      fleetId: 'fleet:dev',
      server: `https://127.0.0.1:${port}`,
      pidFile: join(dir, 'dev.pid'),
      livenessProbeIntervalMs: 0,
      canonicalRefreshIntervalMs: 0,
    })
    if (prevDaemonKey === undefined) delete process.env.FLEET_DAEMON_KEY
    else process.env.FLEET_DAEMON_KEY = prevDaemonKey
    bot.onOpen(() => botOpened())
    bot.onCommand(({ text, from, reply }) => {
      receivedCommands.push({ text, from })
      if (text.startsWith('ack ')) reply(`Acknowledged alert ${text.slice(4)}.`)
    })
    bot.start()
    await botReady

    sender = await openClient(port)

    // 1. Roster shows dev healthy (no bogus `no-channel`).
    const tableRow = (await getJson(`https://127.0.0.1:${port}/api/fleet-table?filter=dev`)).agents.find(a => a.id === 'fleet:dev')
    assert.equal(tableRow?.channel_health?.symptom, null)
    assert.equal(tableRow?.channel_health?.transport, 'fleet-ws')

    // 2. Sending `ack 8feac6fc-795` to connected `dev` reports delivered/notified, NOT "not delivered".
    const sent = await sender.request('chat', {
      from: 'fleet:ops',
      to: 'dev',
      message: 'ack 8feac6fc-795',
      _tempId: 'bot-ack-connected',
    })
    const receipt = sent.receipts[0]
    assert.equal(receipt.delivery, 'notified')
    assert.equal(receipt.channel_health?.symptom, null)
    assert.equal(receipt.channel_health?.transport, 'fleet-ws')
    const formatted = formatRecipientStatusSummary(sent.recipients, [], sent.receipts)
    assert.match(formatted, /Notify queued/)
    assert.doesNotMatch(formatted, /not delivered|not pulling/)
    assert.equal(symptoms.filter(s => s.agent_id === 'fleet:dev').length, 0, 'no bogus no-channel symptom sent for connected bot')

    // Wait briefly to confirm dev bot actually received the ack command on /ws/fleet.
    const deadline = Date.now() + 5_000
    while (receivedCommands.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.deepEqual(receivedCommands, [{ text: 'ack 8feac6fc-795', from: 'fleet:ops' }])

    // 3. Counterfactual: once dev disconnects, chat accurately reports not connected (no MCP blame).
    bot.stop()
    const discDeadline = Date.now() + 5_000
    while (Date.now() < discDeadline) {
      const r = (await getJson(`https://127.0.0.1:${port}/api/fleet-table?filter=dev`)).agents.find(a => a.id === 'fleet:dev')
      if (r?.channel_health?.symptom === 'no-channel') break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const afterDisconnect = await sender.request('chat', {
      from: 'fleet:ops',
      to: 'dev',
      message: 'ack 8feac6fc-795',
      _tempId: 'bot-ack-disconnected',
    })
    assert.equal(afterDisconnect.receipts[0].delivery, 'accepted')
    assert.equal(afterDisconnect.receipts[0].channel_health?.symptom, 'no-channel')
    assert.match(afterDisconnect.receipts[0].reason, /recipient bot is not connected to \/ws\/fleet/)
    assert.doesNotMatch(afterDisconnect.receipts[0].reason, /MCP/)

    // 4. Server-side `diagnose-agent` identifies all 4 staged silent-agent causes cleanly.
    const diagCredits = await sender.request('diagnose-agent', { agent: 'fleet:credits' })
    assert.equal(diagCredits.diagnosis.cause, 'out of credits')
    assert.match(diagCredits.diagnosis.detail, /Out of AI credits/)

    const diagLogin = await sender.request('diagnose-agent', { agent: 'fleet:login' })
    assert.equal(diagLogin.diagnosis.cause, 'waiting at a prompt')
    assert.equal(diagLogin.diagnosis.subcause, 'not signed in')

    const diagGone = await sender.request('diagnose-agent', { agent: 'fleet:gone' })
    assert.equal(diagGone.diagnosis.cause, 'process gone')

    const diagAir = await sender.request('diagnose-agent', { agent: 'fleet:air' })
    assert.equal(diagAir.diagnosis.cause, 'machine unreachable')
    assert.equal(diagAir.daemon_connected, false)
  } finally {
    bot?.stop()
    sender?.close()
    await daemon?.close?.()
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    await broker.stop()
  }
})
