// A move crosses from a page to the server to the agent's machine. These run a
// real server and broker, with the machine's answers made up: what the page is
// told, what the machine is asked, and what the agent's record says afterwards.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'

import { FleetStore } from './fleet-store.mjs'
import { NEED_NATS, startTestBroker } from './test-support/broker.mjs'
import { helloAndWelcome, openDaemonSocket } from './test-support/broker-daemon.mjs'

const AGENT_ID = 'fleet:move-wire'
const DAEMON_KEY = 'mini:testing'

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

function startServer({ dir, dbPath, port, broker }) {
  return spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..', '..'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PROJECTS_DIR: join(dir, 'projects'),
      TLDA_FLEET_DB: dbPath,
      TLDA_DEV_SERVER: '1',
      // Plain HTTP, whatever certificate this machine has.
      TLDA_TLS_CERT: join(dir, 'no-cert.pem'), TLDA_TLS_KEY: join(dir, 'no-key.pem'),
      TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
      ...broker.serverEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function waitForServer(child) {
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const deadline = Date.now() + 90_000
  while (!output.includes('Unified server running') || !output.includes('[broker] daemon link started')) {
    if (child.exitCode != null) throw new Error(`server exited ${child.exitCode}: ${output}`)
    if (Date.now() >= deadline) throw new Error(`server did not start: ${output}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

async function stopServer(child) {
  if (!child || child.exitCode != null) return
  child.kill('SIGTERM')
  await new Promise(resolve => child.once('exit', resolve))
}

async function openDaemon(broker, dir, { onRpc }) {
  const ws = await openDaemonSocket({ brokerHttpUrl: broker.wsUrl, dir, machineId: 'mini', envName: 'testing' })
  const rpcs = []
  ws.on('message', raw => {
    const message = JSON.parse(String(raw))
    if (message.type !== 'rpc') return
    // Sent with every welcome, and not part of a move.
    if (message.op === 'sync-course-lock') {
      ws.send(JSON.stringify({ type: 'rpc-reply', id: message.id, result: { ok: true } }))
      return
    }
    rpcs.push(message)
    void Promise.resolve().then(() => onRpc(message)).then(
      result => ws.send(JSON.stringify({ type: 'rpc-reply', id: message.id, result })),
      error => ws.send(JSON.stringify({ type: 'rpc-reply', id: message.id, error: error?.message || String(error) })),
    )
  })
  await helloAndWelcome(ws, { machineId: 'mini', envName: 'testing' })
  return { ws, rpcs }
}

async function openFleetClient(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/fleet`)
  const frames = []
  ws.on('message', raw => frames.push(JSON.parse(String(raw))))
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  let nextId = 1
  async function request(msg, timeoutMs = 30_000) {
    const id = nextId++
    ws.send(JSON.stringify({ id, ...msg }))
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const frame = frames.find(f => f.id === id)
      if (frame) return frame
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error(`no response frame for ${msg.type}`)
  }
  return { ws, request, frames }
}

async function seedAgent(dbPath) {
  const store = new FleetStore(dbPath, { taskDoc: false })
  const now = new Date().toISOString()
  try {
    await store.upsertAgent({
      id: AGENT_ID,
      friendly_name: 'gardener',
      labels: ['project:upstairs', 'helper'],
      registered_at: now,
      last_seen: now,
      dead: false,
      metadata: { kind: 'claude' },
    })
    store.setAgentDaemonRoute(AGENT_ID, DAEMON_KEY)
  } finally {
    store.close()
  }
}

async function withRig(onRpc, run) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-move-wire-'))
  const dbPath = join(dir, 'fleet.db')
  await seedAgent(dbPath)
  for (const [name, more] of [['paper', { title: 'The Paper' }], ['shelved', { archived: true }]]) {
    mkdirSync(join(dir, 'projects', name), { recursive: true })
    writeFileSync(join(dir, 'projects', name, 'project.json'), JSON.stringify({ name, format: 'markdown', mainFile: 'main.md', ...more }))
  }
  const broker = await startTestBroker(dir)
  const port = await unusedPort()
  const child = startServer({ dir, dbPath, port, broker })
  let daemon, client
  try {
    await waitForServer(child)
    daemon = await openDaemon(broker, dir, { onRpc })
    client = await openFleetClient(port)
    await client.request({ type: 'register', agent_id: 'fleet:reader', name: 'reader', human: true })
    const labels = async () => (await client.request({ type: 'store-agents-by-ids', ids: [AGENT_ID] })).result[0].labels
    await run({ client, rpcs: daemon.rpcs, labels, openClient: () => openFleetClient(port) })
  } finally {
    client?.ws?.close()
    await daemon?.ws?.close()
    await stopServer(child)
    broker.stop()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a person moves an agent: told to wait while it is busy, and its project changes only once it has moved', { timeout: 180_000, ...NEED_NATS }, async () => {
  const answers = [
    { ok: true, held: true, reason: 'harness-turn-open' },
    { ok: false, step: 'wake', error: 'no login there', back: true, awake: true },
    { ok: true, from: '/work/upstairs', to: '/work/paper' },
  ]
  await withRig(message => (message.op === 'agent-move-options'
    ? { ok: true, projects: ['paper', 'shelved', 'unknown'], folder: '/work/upstairs', uncommitted: ['notes.txt'] }
    : answers.shift()), async ({ client, rpcs, labels, openClient }) => {
    const options = (await client.request({ type: 'agent-move-options', agent: AGENT_ID })).result
    assert.deepEqual(options.projects, [{ name: 'paper', title: 'The Paper' }])
    assert.deepEqual(options.uncommitted, ['notes.txt'])

    const move = () => client.request({ type: 'move-agent-project', agent: AGENT_ID, project: 'paper' })
    assert.equal((await move()).result.reason, 'harness-turn-open')
    assert.equal((await move()).result.error, 'no login there')
    assert.deepEqual((await labels()).sort(), ['helper', 'project:upstairs'])
    assert.equal((await move()).result.ok, true)
    assert.deepEqual((await labels()).sort(), ['helper', 'project:paper'])
    const asked = rpcs.filter(rpc => rpc.op === 'move-agent-project').at(-1)
    assert.deepEqual([asked.fleet_id, asked.project, asked.requester.id, asked.requester.human], [AGENT_ID, 'paper', 'fleet:reader', true])

    // Nobody signed in, and so nobody whose permission it could have.
    const stranger = await openClient()
    const before = rpcs.length
    assert.match(JSON.stringify((await stranger.request({ type: 'move-agent-project', agent: AGENT_ID, project: 'paper' })).error), /only a person/)
    stranger.ws.close()
    assert.equal(rpcs.length, before)
  })
})

test('an agent whose machine is too old to move it offers nothing', { timeout: 180_000, ...NEED_NATS }, async () => {
  await withRig(() => { throw new Error('unknown op: agent-move-options') }, async ({ client }) => {
    assert.deepEqual((await client.request({ type: 'agent-move-options', agent: AGENT_ID })).result.projects, [])
  })
})
