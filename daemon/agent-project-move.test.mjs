import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MintStore } from './mint-store.mjs'
import { PermissionLedger } from '../agent-launch/permission-ledger.mjs'
import { claudeProjectFolder, relocateClaudeSession } from '../agent-launch/resume.mjs'
import { createAgentProjectMove } from './agent-project-move.mjs'
import { claudeSessionHome, createAgentMoveRpc } from './agent-move-rpc.mjs'

const SID = '0b5a1c2e-3d4f-4a5b-8c6d-7e8f9a0b1c2d'

// Real records and a real conversation file; only the process is made up.
function setup(t, { kind = 'claude' } = {}) {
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
  const world = { running: null, events: [] }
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
    wake: start,
    alive: async () => world.unknown ? null : world.running !== null,
    validate: async () => world.validate?.(),
    changed: id => world.events.push('changed ' + id),
    sessionHome: (facts, folder) => (kind === 'claude' ? path.join(projects, claudeProjectFolder(folder), `${facts.sessionId}.jsonl`) : null),
    moveSession: relocateClaudeSession,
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

test('a named account needs a destination it can wake in, even with guidance optional', async t => {
  const { from, to, store, ledger, parts, records, world } = setup(t)
  const root = path.dirname(to)
  const configRoot = path.join(root, 'account')
  const token = path.join(root, 'test-token')
  fs.writeFileSync(token, 'test-only')
  const other = { configRoot: path.join(root, 'other'), token: path.join(root, 'other-token') }
  fs.writeFileSync(other.token, 'default-only')
  const chosen = { configRoot, token }
  const accounts = { claude: { default: 'other', values: { chosen, other } } }
  const config = { requireGuidance: false, accounts }
  const lane = path.join(other.configRoot, 'notes')
  fs.mkdirSync(path.join(lane, 'claude'), { recursive: true })
  const ownLane = path.join(chosen.configRoot, 'notes')
  store.updateLaunchRecipe('m1', { ...records().recipe, claudeCenter: 'chosen' })
  const sessionHome = (facts, dir) => claudeSessionHome(facts, dir, config)
  const moves = createAgentProjectMove({ ...parts, sessionHome })
  const rpc = createAgentMoveRpc({
    store, ledger, move: moves.move,
    projectsHere: () => [{ project: 'paper', sourceDir: to }],
    planFor: ({ facts, to }) => {
      sessionHome(facts, to)
      return { permissionGrant: 'writer' }
    },
  })
  const request = { fleet_id: 'fleet:one', project: 'paper' }
  const ask = () => rpc['move-agent-project'](request)
  const options = () => rpc['agent-move-options'](request)
  const original = records()
  world.running = from
  assert.deepEqual((await options()).cannot, [{ project: 'paper', reason: 'agents can’t start here yet' }])
  await assert.rejects(ask, /agents can’t start here yet/)
  assert.deepEqual(records(), original)

  config.agentConfigDir = lane
  assert.deepEqual((await options()).projects, [])
  fs.mkdirSync(path.join(ownLane, 'claude'), { recursive: true })
  assert.deepEqual((await options()).projects, ['paper'])
  await ask()
  assert.equal(records().recipe.move.state, 'waiting')
  delete accounts.claude.values.chosen
  assert.deepEqual((await options()).cannot, [{ project: 'paper', reason: 'agents can’t start here yet' }])
  world.running = null
  await moves.asleep(request.fleet_id)
  const failed = records()
  assert.equal(failed.recipe.move.state, 'failed')
  assert.match(failed.recipe.move.error, /agents can’t start here yet/)
  delete failed.recipe.move
  assert.deepEqual(failed, original)
  assert.deepEqual(world.events, [])

  accounts.claude.values.chosen = chosen
  await ask()
  assert.equal(records().recipe.move.state, 'moved')
  assert.equal(records().session[1], path.join(ownLane, 'claude', 'projects', claudeProjectFolder(to), SID + '.jsonl'))
})

test('a sleeping move holds mail until commit, without a launch of its own', async t => {
  const s = setup(t)
  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  s.world.validate = () => { entered.resolve(); return resume.promise }
  const moving = s.go()
  await entered.promise
  const mail = s.moves.wake({ fleet_id: 'fleet:one' })
  assert.deepEqual(s.world.events, [])
  resume.resolve()
  await moving
  await mail
  assert.deepEqual(s.world.events, ['follow paper', 'changed fleet:one', 'wake paper'])
  const moved = s.records()
  assert.equal(moved.recipe.move.state, 'moved')
  assert.equal(moved.recipe.cwd, s.to)
  assert.equal(moved.process, s.to)
  assert.equal(moved.file, 'the conversation\n')
  assert.equal(moved.part, true)
  assert.equal(moved.session[0], SID)
  assert.deepEqual(moved.ledger, [s.to, 'writer', moved.session[1]])
  assert.equal(fs.existsSync(s.sessionPath), false)
})

test('busy or uncertain stays queued and cancellable, even during a probe', async t => {
  const s = setup(t)
  s.world.running = s.from
  await s.go()
  const first = s.records().recipe.move
  assert.equal(first.state, 'waiting')
  s.moves.cancel('fleet:one', first.id)
  assert.equal(s.records().recipe.move, null)
  s.world.running = null
  s.world.unknown = true
  await s.go()
  s.moves.cancel('fleet:one', first.id)
  const second = s.records().recipe.move
  assert.equal(second.state, 'waiting')
  s.world.unknown = false
  s.world.validate = () => s.moves.cancel('fleet:one', second.id)
  await s.moves.asleep('fleet:one')
  assert.equal(s.records().recipe.move, null)
  assert.deepEqual(s.world.events, [])
  assert.equal(s.records().recipe.cwd, s.from)
})

test('sleep after a daemon restart moves once, and a lost answer leaves a saved, sleeping agent', async t => {
  const s = setup(t)
  s.world.running = s.from
  await s.go()
  const next = createAgentProjectMove(s.parts)
  next.reconnect()
  s.world.running = null
  await new Promise(resolve => setImmediate(resolve))
  await next.asleep('fleet:one')
  assert.equal(s.records().recipe.move.state, 'moved')
  assert.equal(s.world.running, null)
  const again = createAgentProjectMove(s.parts)
  again.reconnect()
  await again.wake({ mint_id: 'm1' })
  assert.equal(s.world.running, s.to)
  assert.equal(s.records().recipe.move.state, 'moved')
  assert.equal(s.world.events.filter(x => x.startsWith('wake')).length, 1)
})

test('a refused destination remains failed through wake, cancel and reconnect', async t => {
  const s = setup(t)
  s.world.validate = () => { throw new Error('no longer linked') }
  await s.go()
  s.moves.cancel('fleet:one', undefined)
  s.moves.reconnect()
  await s.moves.wake({ fleet_id: 'fleet:one' })
  assert.deepEqual(s.records().recipe.move, { state: 'failed', project: 'paper', error: 'no longer linked' })
  assert.equal(s.world.running, s.from)
  assert.equal(s.records().ledger[1], 'reader')
})

test('a partial write rolls back the transcript, companion, folder and permission', async t => {
  const s = setup(t)
  const old = s.records()
  const set = s.ledger.setSync.bind(s.ledger)
  s.ledger.setSync = (id, grant) => {
    set(id, grant)
    if (grant.permissionGrant === 'writer') throw new Error('write failed')
  }
  await s.go()
  const after = s.records()
  assert.equal(after.recipe.move.error, 'write failed')
  delete after.recipe.move
  assert.deepEqual(after, old)
  assert.deepEqual(s.world.events, [])
})

test('restart after just the first rename restores both files before the held wake', async t => {
  const s = setup(t)
  const broken = createAgentProjectMove({ ...s.parts, moveSession(from, to, options) {
    if (!options) { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(from, to) }
    throw new Error('cut off')
  } })
  await assert.rejects(broken.move({ mint_id: 'm1', project: 'paper', to: s.to, permissionGrant: 'writer' }), /cut off/)
  assert.equal(s.records().recipe.move.state, 'moving')
  await s.moves.wake({ mint_id: 'm1' })
  assert.equal(s.world.running, s.from)
  assert.equal(s.records().part, true)
  assert.equal(s.records().recipe.move.state, 'failed')
})

test('a destination companion is never taken or overwritten', async t => {
  const s = setup(t)
  const dir = path.join(s.projects, claudeProjectFolder(s.to), SID)
  fs.mkdirSync(dir, { recursive: true })
  await s.go()
  assert.match(s.records().recipe.move.error, /already there/)
  assert.ok(fs.existsSync(dir))
  assert.ok(fs.existsSync(s.sessionPath))
})
