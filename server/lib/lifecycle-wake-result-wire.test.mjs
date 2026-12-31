// The `lifecycle` wake's reply is the daemon's result when
// the wake settles inside the reply window; past it, the reply is pending under
// the operation id and the caller is messaged the outcome when it settles.
// Real server and broker; the daemon is on the broker, answering `wake`.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import WebSocket from 'ws'

import { cloudSessionFleetId } from '../../shared/cloud-session-identity.mjs'
import { createCloudJoin } from './cloud-join.mjs'
import { FleetStore } from './fleet-store.mjs'
import { openBrokerDaemon } from './test-support/broker-daemon.mjs'

const NATS_SERVER = process.env.NATS_SERVER || 'nats-server'
const HAVE_NATS = spawnSync(NATS_SERVER, ['--version']).status === 0
const SKIP = !HAVE_NATS && `no nats-server (tried ${NATS_SERVER}; set NATS_SERVER to its path)`
const TOKEN = randomBytes(24).toString('hex')
const BROKER_PASSWORD = randomBytes(24).toString('hex')
const ENV_NAME = 'lifecycle-wake-wire-test'

const CALLER = 'fleet:wake-caller'
const SLEEPER = 'fleet:wake-sleeper'

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function startServer(t, { replyWaitMs, cloudMachines, seed }) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lifecycle-wake-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  const now = new Date().toISOString()
  const agent = id => ({ id, friendly_name: id.slice(6), labels: [], registered_at: now, last_seen: now, dead: false, metadata: { kind: 'claude' } })
  await store.upsertAgent(agent(CALLER))
  if (seed) await seed(store)
  else {
    await store.upsertAgent(agent(SLEEPER))
    store.setAgentDaemonRoute(SLEEPER, 'mini:testing')
  }
  store.close()
  const port = await unusedPort()
  const natsPort = await unusedPort()
  const wsPort = await unusedPort()
  const configDir = join(dir, 'config')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'server.yaml'), [
    ...(cloudMachines ? [`cloudMachines: ${JSON.stringify(cloudMachines)}`] : []),
    'tokenGating: true', 'tokensFromEnvironmentOnly: true', 'broker:',
    `  url: nats://127.0.0.1:${natsPort}`, '  user: tlda-server', '  passwordEnv: TLDA_BROKER_PASSWORD',
    `  clientWebsocketUrl: ws://127.0.0.1:${wsPort}`, '  maxBytes: 8388608', '  maxAge: 2h', '  duplicateWindow: 2m', '  ackWait: 30s', '',
  ].join('\n'))
  writeFileSync(join(configDir, 'daemon.yaml'), [
    'environments:', `  default: ${ENV_NAME}`, '  values:', `    ${ENV_NAME}:`,
    `      database: http://127.0.0.1:${port}`, `      store: http://127.0.0.1:${port}`, '      licenseKey: ""', '',
  ].join('\n'))
  const natsConf = join(dir, 'nats-server.conf')
  writeFileSync(natsConf, readFileSync(join(import.meta.dirname, '..', '..', 'config', 'examples', 'nats-server.conf'), 'utf8')
    .replaceAll('@PORT@', String(natsPort)).replaceAll('@WEBSOCKET_PORT@', String(wsPort))
    .replaceAll('@STORE_DIR@', join(dir, 'jetstream')).replaceAll('@SERVER_PASSWORD@', BROKER_PASSWORD))
  const nats = spawn(NATS_SERVER, ['-c', natsConf], { stdio: 'ignore' })
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..', '..'),
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port), PROJECTS_DIR: join(dir, 'projects'), TLDA_FLEET_DB: dbPath,
      TLDA_CONFIG_DIR: configDir, TLDA_ENV: ENV_NAME, TLDA_TOKEN_RW: TOKEN, TLDA_BROKER_PASSWORD: BROKER_PASSWORD,
      TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', TLDA_LIFECYCLE_WAKE_REPLY_WAIT_MS: String(replyWaitMs),
      // Plain HTTP, whatever certificate this machine has.
      TLDA_TLS_CERT: join(dir, 'no-cert.pem'), TLDA_TLS_KEY: join(dir, 'no-key.pem'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const sockets = []
  const daemons = []
  t.after(async () => {
    for (const ws of sockets) ws.close()
    for (const daemon of daemons) await daemon.close().catch(() => {})
    if (child.exitCode == null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)) }
    nats.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  })
  const deadline = Date.now() + 90_000
  while (!output.includes('[broker] daemon link started')) {
    if (child.exitCode != null) throw new Error(`server exited ${child.exitCode}: ${output}`)
    if (Date.now() >= deadline) throw new Error(`server did not start: ${output}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  const open = async path => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}?token=${TOKEN}`)
    sockets.push(ws)
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    return ws
  }
  const openDaemon = async (answerWake, wakeOp = 'wake') => {
    const daemon = await openBrokerDaemon({ brokerHttpUrl: `http://127.0.0.1:${port}`, token: TOKEN, dir,
      reply: msg => msg.op === wakeOp ? answerWake(msg) : null })
    daemons.push(daemon)
    return daemon
  }
  return { dbPath, open, openDaemon }
}

async function lifecycleWake(open, agent = 'wake-sleeper') {
  const ws = await open('/ws/fleet')
  const id = randomUUID()
  const operationId = `${CALLER}:mcp-spawn:${randomUUID()}`
  const reply = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no spawn reply within 60s')), 60_000)
    ws.on('message', raw => {
      const message = JSON.parse(String(raw))
      if (message.id !== id) return
      clearTimeout(timer)
      resolve(message)
    })
  })
  // What the MCP lifecycle wake sends.
  ws.send(JSON.stringify({ type: 'spawn', id, from: CALLER, operation_id: operationId, agent, fresh: false, await_ready: true }))
  return { reply: await reply, operationId }
}

const wakeResult = { ok: true, resumed: true, harness: 'claude', tmux_session: 'fleet-wake-sleeper' }

test('a wake settled inside the window replies with the daemon\'s result', { skip: SKIP, timeout: 180_000 }, async (t) => {
  const { open, openDaemon } = await startServer(t, { replyWaitMs: 20_000 })
  await openDaemon(() => wakeResult)
  const { reply } = await lifecycleWake(open)
  assert.equal(reply.error, undefined, JSON.stringify(reply))
  assert.equal(reply.result.ok, true, JSON.stringify(reply))
  assert.equal(reply.result.resumed, true)
  assert.notEqual(reply.result.status, 'pending')
})

test('a manual AGY wake retries an unsent refusal once and dates a replayed uncertain result', { skip: SKIP, timeout: 180_000 }, async t => {
  const machine = 'agy-cloud-wire'
  const launch = { name: 'cloud-sleeper', daemonKey: 'mini:testing', projectId: randomUUID(), operationId: randomUUID(), launchedBy: CALLER }
  const workspaceId = randomUUID()
  const conversationId = randomUUID()
  const agentId = cloudSessionFleetId(workspaceId, 'agy')
  const cloudMachines = { [machine]: { provider: 'agy', launch: { daemonKey: launch.daemonKey, projectId: launch.projectId } } }
  let eventId
  const { open, openDaemon, dbPath } = await startServer(t, { replyWaitMs: 20_000, cloudMachines, seed: async store => {
    const join = createCloudJoin({ machines: cloudMachines, fleetStore: store })
    await join.claim(agentId, workspaceId, machine, launch)
    const agent = store.getAgent(agentId)
    agent.metadata = { ...agent.metadata, shell: null, mintSubscriptionsWrittenAt: new Date().toISOString() }
    store.commitCloudAgentLogin({ agent, expectedMachine: machine, expectedSession: workspaceId, daemonKey: `${machine}:testing` })
    store.bindAgyConversation({ agentId, machine, workspaceId, operationId: launch.operationId, conversationId })
    eventId = (await store.insertEventRecord({ type: 'chat', from: CALLER, to: agentId,
      text: 'Unread work', timestamp: new Date().toISOString(), unread: true }, { notify: false })).id
  } })
  const dispatch = () => {
    const db = new Database(dbPath, { readonly: true })
    try { return JSON.parse(db.prepare('SELECT metadata FROM events WHERE id = ?').get(eventId).metadata).hosted_dispatch[agentId] }
    finally { db.close() }
  }
  const wake = async () => (await lifecycleWake(open, agentId)).reply.result
  const offline = await wake()
  assert.equal(offline.ok, false)
  assert.match(offline.error, /No AGY launcher connected on mini:testing/)
  const refused = dispatch()
  assert.equal(refused.code, 'launcher-offline')

  const proof = Promise.withResolvers()
  const sent = Promise.withResolvers()
  const daemon = await openDaemon(request => { sent.resolve(request); return proof.promise }, 'agy-cloud-start')
  const retry = wake()
  try {
    const request = await Promise.race([sent.promise, retry.then(result => assert.fail(`Wake replayed the old refusal: ${result.error}`))])
    assert.notEqual(request.id, refused.id)
    assert.equal(request.conversationId, conversationId)
    assert.equal(request.onlyIfIdle, true)
    const concurrent = await wake()
    assert.equal(concurrent.ok, false)
    assert.match(concurrent.error, /Prior dispatch may have reached the provider/)
  } finally { proof.resolve({ state: 'unknown', reason: 'provider-turn-unconfirmed' }) }

  const uncertain = await retry
  assert.equal(uncertain.ok, false)
  const previous = dispatch()
  assert.equal(previous.state, 'unknown')
  const replay = await wake()
  assert.equal(replay.reason, uncertain.reason)
  assert.ok(replay.error.includes(`Fleet recorded the prior dispatch at ${previous.updatedAt}.`))
  assert.deepEqual(dispatch(), previous)
  assert.equal(daemon.rpcs.filter(({ op }) => op === 'agy-cloud-start').length, 1)
})

test('a wake settled after the window replies pending under its operation id, and the caller is told the outcome', { skip: SKIP, timeout: 180_000 }, async (t) => {
  const { open, dbPath, openDaemon } = await startServer(t, { replyWaitMs: 1000 })
  await openDaemon(() => new Promise(resolve => setTimeout(() => resolve(wakeResult), 3000)))
  const { reply, operationId } = await lifecycleWake(open)
  assert.equal(reply.result.status, 'pending', JSON.stringify(reply))
  assert.equal(reply.result.outcome_by_message, true)
  assert.equal(reply.result.operation_id, operationId)
  const deadline = Date.now() + 30_000
  let notice = null
  while (!notice && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250))
    const db = new Database(dbPath, { readonly: true })
    try {
      const row = db.prepare("SELECT from_id, text, metadata, (SELECT json_group_array(agent_id) FROM recipients WHERE event_id = events.id) AS to_json FROM events WHERE from_id = 'fleet:tlda' AND metadata LIKE '%wake_completed%' ORDER BY id DESC LIMIT 1").get()
      notice = row ? { ...row, metadata: JSON.parse(row.metadata) } : null
    } finally {
      db.close()
    }
  }
  assert.ok(notice, 'the caller has a wake_completed message')
  assert.equal(notice.from_id, 'fleet:tlda')
  assert.deepEqual(JSON.parse(notice.to_json), [CALLER], 'to the caller only')
  assert.equal(notice.metadata.operation_id, operationId)
  assert.equal(notice.metadata.already_alive, false)
  assert.match(notice.text, /^\*\*wake completed\*\* — `.*`\.\n\nprocess started\. .*'s MCP announces its unread mail once Claude has listed the tools; this does not confirm that .* takes a turn \(a message shows read once .* has fetched it\)\.\n\noperation: `/)
})
