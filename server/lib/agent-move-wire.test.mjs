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
  for (const [name, more] of [['paper', { title: 'The Paper' }], ['shelved', { archived: true }], ['upstairs'], ['attic'], ['far']]) {
    mkdirSync(join(dir, 'projects', name), { recursive: true })
    writeFileSync(join(dir, 'projects', name, 'project.json'), JSON.stringify({ name, format: 'markdown', mainFile: 'main.md', ...more }))
  }
  const broker = await startTestBroker(dir)
  const port = await unusedPort()
  let child = startServer({ dir, dbPath, port, broker })
  let daemon
  const openClient = async id => {
    const client = await openFleetClient(port)
    if (id) await client.request({ type: 'register', agent_id: id, name: id.slice(6), human: true })
    return client
  }
  try {
    await waitForServer(child)
    daemon = await openDaemon(broker, dir, { onRpc })
    const agent = async () => {
      const client = await openClient()
      try { return (await client.request({ type: 'store-agents-by-ids', ids: [AGENT_ID] })).result[0] } finally { client.ws.close() }
    }
    const restart = async () => {
      await stopServer(child)
      child = startServer({ dir, dbPath, port, broker })
      await waitForServer(child)
    }
    await run({ rpcs: daemon.rpcs, agent, openClient, restart })
  } finally {
    await daemon?.ws?.close()
    await stopServer(child)
    broker.stop()
    rmSync(dir, { recursive: true, force: true })
  }
}

const settled = async (what, check) => {
  const deadline = Date.now() + 20_000
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`waited 20 s for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

test('a move goes ahead without the page that asked, through a server restart, and changes the project only at the end', { timeout: 240_000, ...NEED_NATS }, async () => {
  let answer = { ok: true, held: true, reason: 'harness-turn-open' }
  await withRig(message => (message.op === 'agent-move-options'
    ? { ok: true, projects: ['paper', 'shelved', 'unknown'], cannot: [{ project: 'attic', reason: 'no permission setting' }], here: ['upstairs'], uncommitted: ['notes.txt'] }
    : answer), async ({ rpcs, agent, openClient, restart }) => {
    const reader = await openClient('fleet:reader')
    const options = (await reader.request({ type: 'agent-move-options', agent: AGENT_ID })).result
    assert.deepEqual(options.projects, [{ name: 'paper', title: 'The Paper' }])
    assert.deepEqual(options.cannot.sort((a, b) => a.name.localeCompare(b.name)), [
      { name: 'attic', title: 'attic', reason: 'no permission setting' },
      { name: 'far', title: 'far', reason: 'not on its machine' },
    ])
    assert.deepEqual(options.uncommitted, ['notes.txt'])

    const asked = () => rpcs.filter(rpc => rpc.op === 'move-agent-project')
    const ask = client => client.request({ type: 'move-agent-project', agent: AGENT_ID, project: 'paper' })
    const { move } = (await ask(reader)).result
    assert.deepEqual([move.state, move.title, move.by, move.reason], ['waiting', 'The Paper', 'fleet:reader', 'harness-turn-open'])
    assert.match(JSON.stringify((await ask(reader)).error), /already moving to The Paper/)
    reader.ws.close()
    const before = asked().length
    await settled('the server to ask again with no page open', () => asked().length > before)

    await restart()
    const again = asked().length
    await settled('the restarted server to ask again', () => asked().length > again)
    assert.deepEqual((await agent()).labels.sort(), ['helper', 'project:upstairs'])
    answer = { ok: true, from: '/work/upstairs', to: '/work/paper' }
    const moved = await settled('the move', async () => { const row = await agent(); return !row.metadata.project_move && row })
    assert.deepEqual(moved.labels.sort(), ['helper', 'project:paper'])
    const last = asked().at(-1)
    assert.deepEqual([last.fleet_id, last.project, last.requester.id, last.requester.human], [AGENT_ID, 'paper', 'fleet:reader', true])
  })
})

test('cancelling stops it, a failure stays until it is put away, and a stranger can do neither', { timeout: 180_000, ...NEED_NATS }, async () => {
  let answer = { ok: true, held: true, reason: 'harness-turn-open' }
  await withRig(() => answer, async ({ rpcs, agent, openClient }) => {
    const reader = await openClient('fleet:reader')
    const stranger = await openClient()
    const ask = client => client.request({ type: 'move-agent-project', agent: AGENT_ID, project: 'paper' })
    const clear = client => client.request({ type: 'clear-agent-project-move', agent: AGENT_ID })
    assert.match(JSON.stringify((await ask(stranger)).error), /only a person/)
    assert.equal(rpcs.length, 0)

    await ask(reader)
    assert.match(JSON.stringify((await clear(stranger)).error), /only a person/)
    assert.equal((await clear(reader)).result.cleared, true)
    const before = rpcs.length
    await new Promise(resolve => setTimeout(resolve, 4000))
    assert.equal(rpcs.length, before)
    assert.equal((await agent()).metadata.project_move, null)

    answer = { ok: false, step: 'wake', error: 'no login there', back: true, awake: true, works: 'attic' }
    const { move } = (await ask(reader)).result
    assert.deepEqual([move.state, move.title, move.back, move.error], ['failed', 'The Paper', 'attic', 'no login there'])
    assert.deepEqual((await agent()).labels.sort(), ['helper', 'project:upstairs'])
    await clear(reader)
    assert.equal((await agent()).metadata.project_move, null)
    stranger.ws.close(); reader.ws.close()
  })
})

test('an agent whose machine is too old to move it offers nothing', { timeout: 180_000, ...NEED_NATS }, async () => {
  await withRig(() => { throw new Error('unknown op: agent-move-options') }, async ({ openClient }) => {
    const client = await openClient('fleet:reader')
    assert.deepEqual((await client.request({ type: 'agent-move-options', agent: AGENT_ID })).result.projects, [])
    client.ws.close()
  })
})
