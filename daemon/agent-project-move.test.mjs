import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MintStore } from './mint-store.mjs'
import { PermissionLedger } from '../agent-launch/permission-ledger.mjs'
import { claudeProjectFolder, relocateClaudeSession } from '../agent-launch/resume.mjs'
import { createAgentProjectMove } from './agent-project-move.mjs'
import { createMachineRpc } from './machine-rpc.mjs'

const SID = '0b5a1c2e-3d4f-4a5b-8c6d-7e8f9a0b1c2d'

// Real records and a real conversation file; only the process is made up.
function setup(t, { wake = null, kind = 'claude' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-project-move-')))
  const from = path.join(root, 'upstairs'), to = path.join(root, 'paper'), projects = path.join(root, 'claude', 'projects')
  for (const dir of [from, to]) fs.mkdirSync(dir)
  const sessionPath = path.join(projects, claudeProjectFolder(from), `${SID}.jsonl`)
  fs.mkdirSync(path.join(path.dirname(sessionPath), SID), { recursive: true })
  fs.writeFileSync(sessionPath, 'the conversation\n')
  fs.writeFileSync(path.join(path.dirname(sessionPath), SID, 'part.jsonl'), 'a part\n')
  const store = new MintStore(path.join(root, 'mints.sqlite'), { defaultEnvName: 'testing' })
  const ledger = new PermissionLedger(path.join(root, 'permissions.sqlite'))
  t.after(async () => { store.close(); await ledger.close(); fs.rmSync(root, { recursive: true, force: true }) })
  store.ensure('m1')
  store.setFact('m1', 'env_name', 'testing')
  store.setFact('m1', 'fleet_id', 'fleet:one')
  store.setFact('m1', 'friendly_name', 'gardener')
  store.setFact('m1', 'launch_recipe', { cwd: from, kind, permissionGrant: 'reader' })
  store.updateProcessState('m1', { cwd: from, harness: kind, tmux_session: 'fleet-gardener' })
  store.updateSessionFacts('m1', { sessionId: SID, sessionPath })
  store.markJoined('m1')
  ledger.setSyncForTest('fleet:one', { permissionGrant: 'reader', source: 'test' })
  ledger.setSessionSync('fleet:one', { cwd: from, envName: 'testing', sessionId: SID, sessionKind: kind, sessionPath, tmuxSession: 'fleet-gardener', daemonKey: 'machine:testing', machineId: 'machine' })
  const world = { running: from, events: [], idle: { ok: true } }
  // Starts the process where the records say, if the conversation is findable from there.
  const start = async () => {
    const facts = store.get('m1')
    world.events.push(`wake ${path.basename(facts.launchRecipe.cwd)}`)
    const file = path.join(projects, claudeProjectFolder(facts.launchRecipe.cwd), `${SID}.jsonl`)
    if (kind === 'claude' && !fs.existsSync(file)) return { ok: false, error: 'No conversation found' }
    world.running = facts.launchRecipe.cwd
    store.updateProcessState('m1', { ...facts.processState, cwd: facts.launchRecipe.cwd })
    return { ok: true, resumed: true }
  }
  const parts = {
    store, ledger,
    wake: params => {
      const launch = () => {
        params.onMovePane?.({ tmuxSession: 'fleet-gardener', paneId: '%2' })
        return start()
      }
      return wake ? wake({ params, start: launch, world, store }) : launch()
    },
    alive: async () => world.running !== null,
    stopWhenIdle: async () => {
      if (world.idle.ok && !world.idle.held) { world.events.push('stop'); world.running = null; await world.stopped?.() }
      return world.idle
    },
    stop: async () => { world.events.push('stop'); world.running = null },
    sessionHome: (facts, folder) => (kind === 'claude' ? path.join(projects, claudeProjectFolder(folder), `${facts.sessionId}.jsonl`) : null),
    moveSession: relocateClaudeSession,
    runningIn: async () => world.running,
    follow: facts => world.events.push(`follow ${path.basename(path.dirname(facts.sessionPath)).split('-').at(-1)}`),
    log: { info() {}, warn() {}, error() {} },
  }
  const moves = createAgentProjectMove(parts)
  const records = () => {
    const facts = store.get('m1'), grant = ledger.get('fleet:one')
    return {
      recipe: facts.launchRecipe, process: facts.processState.cwd, session: [facts.sessionId, facts.sessionPath],
      ledger: [grant.cwd, grant.permissionGrant, grant.sessionPath], file: fs.existsSync(facts.sessionPath) && fs.readFileSync(facts.sessionPath, 'utf8'),
      part: fs.existsSync(path.join(path.dirname(facts.sessionPath), SID, 'part.jsonl')),
    }
  }
  const go = () => moves.move({ mint_id: 'm1', to, project: 'paper', permissionGrant: 'writer' })
  return { from, to, projects, store, ledger, world, moves, parts, records, go, sessionPath }
}

test('an idle agent is stopped, moved with its conversation, woken there, and gets the project’s permission', async t => {
  const s = setup(t)
  assert.deepEqual(await s.go(), { ok: true, from: s.from, to: s.to })
  assert.deepEqual(s.world.events, ['stop', 'wake paper', 'follow paper'])
  const moved = path.join(s.projects, claudeProjectFolder(s.to), `${SID}.jsonl`)
  assert.deepEqual(s.records(), {
    recipe: { cwd: s.to, kind: 'claude', permissionGrant: 'writer' }, process: s.to, session: [SID, moved],
    ledger: [s.to, 'writer', moved], file: 'the conversation\n', part: true,
  })
  assert.equal(fs.existsSync(s.sessionPath), false, 'one conversation, not a copy')
})

test('a wake that comes while the agent is stopped waits, and finds it moved', async t => {
  const s = setup(t)
  let message
  s.world.stopped = async () => {
    message = s.moves.wake({ fleet_id: 'fleet:one' })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(s.world.running, null, 'the message did not start it half moved')
  }
  assert.equal((await s.go()).ok, true)
  await message
  assert.deepEqual(s.world.events, ['stop', 'wake paper', 'follow paper', 'wake paper'])
})

test('a busy agent is left alone, and the reason is passed on', async t => {
  const s = setup(t)
  const before = s.records()
  s.world.idle = { ok: true, held: true, reason: 'background-task-open', tasks: ['server'] }
  assert.deepEqual(await s.go(), s.world.idle)
  assert.deepEqual([s.world.events, s.world.running, s.records()], [[], s.from, before])
})

for (const [name, wake, error] of [
  ['does not start', async ({ start, params }) => (params.onMovePane ? { ok: false, error: 'no login there' } : start()), /no login there/],
  ['exits during startup', async ({ start, store }) => {
    if (store.get('m1').launchRecipe.cwd.endsWith('paper')) throw new Error('wake did not produce a live runtime for m1')
    return start()
  }, /^The agent closed during startup\.$/],
  ['starts in the wrong folder', async ({ start, world, store }) => {
    const result = await start()
    if (store.get('m1').launchRecipe.cwd.endsWith('paper')) world.running = os.tmpdir()
    return result
  }, /it is running in/],
  ['starts another conversation', async ({ start, store }) => {
    const result = await start()
    if (store.get('m1').launchRecipe.cwd.endsWith('paper')) store.updateSessionFacts('m1', { sessionId: 'another' })
    return result
  }, /not its own/],
]) {
  test(`an agent that ${name} is put back exactly, and woken where it was`, async t => {
    const s = setup(t, { wake })
    const before = s.records()
    const result = await s.go()
    assert.match(result.error, error)
    assert.deepEqual([result.ok, result.step, result.back, result.awake], [false, 'wake', true, true])
    assert.equal(s.world.running, s.from)
    assert.deepEqual(s.records(), before)
    assert.equal(s.world.events.at(-1), 'follow upstairs')
  })
}

test('an existing conversation folder blocks a move even if the transcript is absent', async t => {
  const s = setup(t)
  const before = s.records()
  const folder = path.join(s.projects, claudeProjectFolder(s.to), SID)
  fs.mkdirSync(folder, { recursive: true })
  const result = await s.go()
  assert.equal(result.ok, false)
  assert.match(result.error, /conversation folder/)
  assert.deepEqual(s.records(), before)
  assert.deepEqual(fs.readdirSync(folder), [])
})

test('a conversation already in the way stops the move before the agent is woken there', async t => {
  const s = setup(t)
  const before = s.records()
  const there = path.join(s.projects, claudeProjectFolder(s.to), `${SID}.jsonl`)
  fs.mkdirSync(path.dirname(there), { recursive: true })
  fs.writeFileSync(there, 'somebody else’s\n')
  const result = await s.go()
  assert.deepEqual([result.ok, result.step, result.back, s.world.running], [false, 'change', true, s.from])
  assert.deepEqual(s.records(), before)
  assert.equal(fs.readFileSync(there, 'utf8'), 'somebody else’s\n')
})

test('a daemon that dies halfway leaves enough for the next wake to put the agent back', async t => {
  let died = false
  const s = setup(t, { wake: ({ start }) => { if (!died) { died = true; return new Promise(() => {}) } return start() } })
  const before = s.records()
  void s.go()
  while (!died) await new Promise(resolve => setImmediate(resolve))
  assert.equal(s.store.get('m1').launchRecipe.cwd, s.to)
  // A new daemon on the same records.
  const next = createAgentProjectMove({
    store: s.store, ledger: s.ledger, moveSession: relocateClaudeSession, log: { warn() {} },
    alive: async () => false, wake: async () => { s.world.events.push('next wake'); return { ok: true } },
  })
  await next.wake({ fleet_id: 'fleet:one' })
  assert.deepEqual(s.records(), before)
  assert.equal(s.world.events.at(-1), 'next wake')
})

test('an agent whose harness finds its conversation from anywhere keeps the file where it is', async t => {
  const s = setup(t, { kind: 'codex' })
  assert.equal((await s.go()).ok, true)
  assert.equal(s.records().session[1], s.sessionPath)
})

test('an agent that was asleep is moved and woken, and is asleep again if that fails', async t => {
  const s = setup(t, { wake: async () => ({ ok: false, error: 'no login there' }) })
  s.world.running = null
  const result = await s.go()
  assert.deepEqual([result.ok, result.back, result.awake, s.world.running], [false, true, false, null])
})

test('an inconclusive process lookup cannot bypass the idle check', async t => {
  const s = setup(t)
  const before = s.records()
  const moves = createAgentProjectMove({ ...s.parts, alive: async () => null })
  const result = await moves.move({ mint_id: 'm1', to: s.to, project: 'paper', permissionGrant: 'writer' })
  assert.equal(result.held, true)
  assert.deepEqual([s.world.events, s.records()], [[], before])
})

test('rollback never kills a process found by wake rather than launched by it', async t => {
  const s = setup(t, { wake: ({ world }) => {
    world.running = os.tmpdir()
    return { ok: true, alreadyAlive: true }
  } })
  s.world.running = null
  assert.equal((await s.go()).ok, false)
  assert.deepEqual(s.world.events, [])
  assert.equal(s.world.running, os.tmpdir())
})

test('recovery restores the companion even when the transcript is already back', async t => {
  const s = setup(t)
  const other = s.sessionPath.replace(claudeProjectFolder(s.from), claudeProjectFolder(s.to))
  relocateClaudeSession(s.sessionPath, other)
  fs.renameSync(other, s.sessionPath)
  relocateClaudeSession(other, s.sessionPath, { unlessThere: true })
  assert.equal(s.records().part, true)
  assert.equal(fs.existsSync(other.replace(/\.jsonl$/, '')), false)
})

function machine(s, intercept = result => result) {
  let reply
  const rpc = createMachineRpc({
    executionDbPath: path.join(s.projects, 'rpc.sqlite'),
    sendMsg: message => { reply = message }, log: s.parts.log,
  })
  const moves = createAgentProjectMove(s.parts)
  rpc.register({ 'move-agent-project': async (msg, context) => intercept(await moves.move({ ...msg, ...context })) })
  return async () => {
    await rpc.handleRpc({ id: 'request', op: 'move-agent-project', mint_id: 'm1', to: s.to, project: 'paper', permissionGrant: 'writer' })
    assert.equal(reply.error, undefined)
    return reply.result
  }
}

test('machine RPC recovery after stopping wakes the original agent where it was', async t => {
  const s = setup(t)
  const before = s.records()
  const stopped = Promise.withResolvers()
  s.world.stopped = () => { stopped.resolve(); return new Promise(() => {}) }
  void machine(s)()
  await stopped.promise
  const result = await machine(s)()
  assert.equal(result.ok, false)
  assert.equal(result.folder, s.from)
  assert.equal(s.world.running, s.from)
  assert.deepEqual(s.records(), before)
})

test('machine RPC recovers a lost reply by checking the live destination, even after a recorded success', async t => {
  const s = setup(t)
  const arrived = Promise.withResolvers()
  void machine(s, () => { arrived.resolve(); return new Promise(() => {}) })()
  await arrived.promise
  assert.equal((await machine(s)()).ok, true)
  s.world.running = null
  const result = await machine(s)()
  assert.equal(result.ok, false)
  assert.equal(result.awake, false)
  assert.deepEqual(s.world.events, ['stop', 'wake paper', 'follow paper'])
})

test('the same machine RPC retries an uncertain stop without moving files or leaving the original asleep', async t => {
  const s = setup(t)
  const before = s.records()
  const probe = s.parts.alive
  let calls = 0
  s.parts.alive = () => ++calls === 2 ? null : probe()
  const request = machine(s)
  assert.equal((await request()).started, true)
  assert.equal(s.records().session[1], s.sessionPath)
  assert.equal(s.world.running, null)
  assert.equal((await request()).folder, s.from)
  assert.equal(s.world.running, s.from)
  assert.deepEqual(s.records(), before)
})
