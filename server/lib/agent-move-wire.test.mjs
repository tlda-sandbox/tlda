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
import { createBrokerInbox } from '../../mcp-server/lib/broker-inbox.mjs'

import { FleetStore } from './fleet-store.mjs'
import { ClassroomStore } from './classroom-store.mjs'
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
  // The server only accepts a goodbye from the boot and install it welcomed.
  const bootId = Date.now()
  const ws = await openDaemonSocket({ brokerHttpUrl: broker.wsUrl, dir, machineId: 'mini', envName: 'testing', bootId, installPath: dir })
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
  await helloAndWelcome(ws, { machineId: 'mini', envName: 'testing', boot_id: bootId, install_path: dir })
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

async function seedAgent(dbPath, { route, legacy }) {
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
    if (route) store.setAgentDaemonRoute(AGENT_ID, DAEMON_KEY)
    if (legacy) {
      store.db.prepare("DELETE FROM store_migrations WHERE name = 'server-owned-project-moves'").run()
      store.updateAgentMeta(AGENT_ID, { project_move: { state: 'waiting', by: 'fleet:reader', project: 'paper' } })
    }
    store.ensureSubscription({ owner: AGENT_ID, query: 'to:me', mandatory: true })
    store.upsertTask({ id: 'seed-list', agent: AGENT_ID, description: 'Count the seeds', status: 'pending' })
  } finally {
    store.close()
  }
}

async function withRig(onRpc, run, { route = true, legacy = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-move-wire-'))
  const dbPath = join(dir, 'fleet.db')
  await seedAgent(dbPath, { route, legacy })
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
    const reconnect = async whileAway => {
      await daemon.ws.close()
      await whileAway()
      daemon = await openDaemon(broker, dir, { onRpc })
    }
    const bind = () => daemon.ws.send(JSON.stringify({ type: 'agent-route', agent_id: AGENT_ID, daemon_key: DAEMON_KEY }))
    await run({ rpcs: daemon.rpcs, agent, openClient, restart, broker, reconnect, bind, dir })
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
    ? { ok: true, projects: ['paper', 'shelved', 'unknown'], cannot: [{ project: 'attic', reason: 'agents can’t start here yet' }], here: ['upstairs'], uncommitted: ['notes.txt'] }
    : answer), async ({ rpcs, agent, openClient, restart, broker }) => {
    const reader = await openClient('fleet:reader')
    const getTask = async client => (await client.request({ type: 'task-by-id', task_id: 'seed-list' })).result.task
    const task = await getTask(reader)
    assert.equal(task.agent, AGENT_ID)
    const options = (await reader.request({ type: 'agent-move-options', agent: AGENT_ID })).result
    assert.deepEqual(options.projects.sort((a, b) => a.name.localeCompare(b.name)), [
      { name: 'attic', local: true, here: false, canStart: false, reason: 'agents can’t start here yet' },
      { name: 'far', local: false, here: false, canStart: false, reason: 'Not on this machine' },
      { name: 'paper', title: 'The Paper', local: true, here: false, canStart: true },
      { name: 'upstairs', local: true, here: true, canStart: false, reason: 'Already here' },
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
    const sender = await openClient('fleet:reader')
    const mail = await sender.request({ type: 'chat', from: 'fleet:reader', to: AGENT_ID, message: 'Keep the seed list.' })
    sender.ws.close()
    assert.equal(mail.result.event_ids.length, 1)
    assert.notEqual(mail.result.receipts[0].delivery, 'no_direct_subscription')
    answer = { ok: true, from: '/work/upstairs', to: '/work/paper' }
    const moved = await settled('the move', async () => { const row = await agent(); return !row.metadata.project_move && row })
    assert.deepEqual(moved.labels.sort(), ['helper', 'project:paper'])
    assert.equal(moved.metadata.project, 'paper')
    assert.equal(moved.metadata.cwd, '/work/paper')
    assert.equal(moved.id, AGENT_ID)
    assert.equal(moved.friendly_name, 'gardener')
    const after = await openClient('fleet:reader')
    try { assert.deepEqual(await getTask(after), task) } finally { after.ws.close() }
    // The new MCP connects only after arrival. It must hear both notices.
    const notices = []
    const inbox = createBrokerInbox({
      url: broker.wsUrl.replace(/^http/, 'ws'), agentId: AGENT_ID,
      surface: async payload => { notices.push(payload); return true },
    })
    try {
      await inbox.start()
      const mailNotices = () => notices.filter(n => n.event_ids.includes(mail.result.event_ids[0]))
      const arrivals = () => notices.filter(n => n.text.includes('moved you to the project paper'))
      await settled('the message and arrival notices', () => mailNotices().length && arrivals().length)
        .catch(error => assert.fail(`${error.message}. Delivery: ${JSON.stringify(mail.result.receipts)}. Notices: ${JSON.stringify(notices)}`))
      assert.equal(mailNotices().length, 1)
      assert.equal(arrivals().length, 1)
    } finally { await inbox.stop() }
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
    const self = await openClient()
    const login = await self.request({ type: 'login', agent_id: AGENT_ID, machine_id: 'mini', env_name: 'testing',
      metadata: { project_move: { state: 'waiting', by: 'fleet:reader', project: 'paper' } } })
    assert.equal(login.error, undefined)
    assert.ok(!(await agent()).metadata.project_move)
    const proposal = { type: 'chat', from: AGENT_ID, to: 'reader', message: 'Move me to paper?', metadata: { requested_project: 'paper' } }
    assert.match(JSON.stringify((await reader.request(proposal)).error), /logged-in agent/)
    assert.equal((await self.request(proposal)).result.event_ids.length, 1)
    assert.match(JSON.stringify((await ask(self)).error), /only a person/)
    assert.ok(!(await agent()).metadata.project_move)
    self.ws.close()
    const guest = await openClient()
    await guest.request({ type: 'register', agent_id: 'fleet:visitor', name: 'visitor', human: true, guest: true })
    assert.deepEqual((await guest.request({ type: 'agent-move-options', agent: AGENT_ID })).result.projects, [])
    assert.match(JSON.stringify((await ask(guest)).error), /only a person/)
    assert.match(JSON.stringify((await clear(guest)).error), /only a person/)
    guest.ws.close()
    assert.match(JSON.stringify((await reader.request({ type: 'move-agent-project', agent: AGENT_ID, project: 'shelved' })).error), /no active project/)
    assert.equal(rpcs.filter(r => r.op === 'move-agent-project').length, 0)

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

test('one open connection can get move options after the machine reconnects and records its session', { timeout: 180_000, ...NEED_NATS }, async () => {
  let answer = { ok: true, projects: ['paper'], here: ['upstairs'] }
  await withRig(() => answer, async ({ openClient, reconnect }) => {
    const client = await openClient('fleet:reader')
    const options = async () => (await client.request({ type: 'agent-move-options', agent: AGENT_ID })).result
    const available = await options()
    assert.ok(available.projects.some(p => p.name === 'paper' && p.canStart))
    await reconnect(async () => {
      await settled('the machine to disconnect', () => client.frames.some(frame =>
        frame.event === 'daemon-capabilities' && frame.data.entries[DAEMON_KEY]?.transport?.reason === 'daemon gone (daemon-bye)'))
      assert.equal((await options()).pending, true)
    })
    answer = { ok: true, projects: [], pending: true }
    assert.equal((await options()).pending, true)
    answer = { ok: true, projects: ['paper'], here: ['upstairs'] }
    assert.deepEqual(await options(), available)
    client.ws.close()
  })
})

test('a picker opened before the first route keeps looking on the same connection', { timeout: 180_000, ...NEED_NATS }, async () => {
  await withRig(() => ({ ok: true, projects: ['paper'], here: ['upstairs'] }), async ({ openClient, bind }) => {
    const reader = await openClient('fleet:reader')
    const options = async () => (await reader.request({ type: 'agent-move-options', agent: AGENT_ID })).result
    assert.equal((await options()).pending, true)
    bind()
    await settled('the route to become visible', async () => (await options()).projects.some(row => row.canStart))
    reader.ws.close()
  }, { route: false })
})

test('legacy login metadata cannot authorize a move on upgrade', { timeout: 180_000, ...NEED_NATS }, async () => {
  await withRig(() => ({ ok: true }), async ({ agent }) => {
    assert.ok(!(await agent()).metadata.project_move)
  }, { legacy: true })
})

test('a waiting move checks project access again when a paper becomes private', { timeout: 180_000, ...NEED_NATS }, async () => {
  await withRig(() => ({ held: true, reason: 'busy' }), async ({ agent, openClient, dir, rpcs }) => {
    const reader = await openClient('fleet:reader')
    const ask = await reader.request({ type: 'move-agent-project', agent: AGENT_ID, project: 'paper' })
    assert.equal(ask.result.move.reason, 'busy')
    const store = new ClassroomStore(join(dir, 'classroom.db'))
    try {
      store.upsertCourse({ id: 'course', title: 'Course', preferredName: 'Teacher' })
      store.registerStudent({ courseId: 'course', preferredName: 'Student', universityLogin: 'student', enrollmentToken: 'example' })
      store.upsertAssignment({ id: 'one', courseId: 'course', title: 'One', dueAt: '2026-09-01T00:00:00.000Z' })
      store.submit({ assignmentId: 'one', studentId: 'course:student', contentRef: 'paper' })
    } finally { store.db.close() }
    await settled('the access refusal', async () => (await agent()).metadata.project_move?.error?.includes('access'))
    assert.equal(rpcs.filter(msg => msg.op === 'move-agent-project').length, 1)
    reader.ws.close()
  })
})

test('cancellation after a server restart cannot erase an outstanding daemon call', { timeout: 180_000, ...NEED_NATS }, async () => {
  let calls = 0
  await withRig(() => {
    if (++calls === 1) return { held: true, reason: 'busy' }
    if (calls === 2) return new Promise(() => {})
    return { ok: true, from: '/work/upstairs', to: '/work/paper' }
  }, async ({ openClient, agent, restart, rpcs }) => {
    const reader = await openClient('fleet:reader')
    await reader.request({ type: 'move-agent-project', agent: AGENT_ID, project: 'paper' })
    reader.ws.close()
    await settled('an outstanding call', () => calls === 2)
    await restart()
    const next = await openClient('fleet:reader')
    assert.equal((await next.request({ type: 'clear-agent-project-move', agent: AGENT_ID })).result.cleared, false)
    await settled('the resumed move', async () => (await agent()).labels.includes('project:paper'))
    const requests = rpcs.filter(msg => msg.op === 'move-agent-project')
    assert.deepEqual(requests[2], requests[1])
    next.ws.close()
  })
})

test('an agent whose machine is too old to move it offers nothing', { timeout: 180_000, ...NEED_NATS }, async () => {
  await withRig(() => { throw new Error('unknown op: agent-move-options') }, async ({ openClient }) => {
    const client = await openClient('fleet:reader')
    const options = (await client.request({ type: 'agent-move-options', agent: AGENT_ID })).result
    assert.deepEqual(options.projects, [])
    assert.equal(options.pending, undefined)
    client.ws.close()
  })
})
