import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createAgentMoveRpc, validateMove } from './agent-move-rpc.mjs'
import { createDaemonMintCore } from './mint-core.mjs'

function setup(t, facts = {}, refuse = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-move-rpc-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const dir of ['upstairs', 'paper', 'attic']) fs.mkdirSync(path.join(root, dir))
  const row = { mintId: 'm1', friendlyName: 'gardener', sessionId: 's1', joinedAt: 'now', launchRecipe: { kind: 'claude', cwd: path.join(root, 'upstairs') }, processState: {}, ...facts }
  const calls = []
  const rpc = createAgentMoveRpc({
    store: { resolve: id => (id === 'fleet:one' ? row : null) },
    ledger: { get: () => ({ permissionGrant: 'reader' }) },
    checkIdle: async () => ({ held: true }),
    projectsHere: () => ['upstairs', 'paper', 'attic', 'gone'].map(project => ({ project, sourceDir: path.join(root, project) })),
    planFor: async ({ to, requester }) => { if (refuse[path.basename(to)]) throw new Error(refuse[path.basename(to)]); calls.push(['plan', path.basename(to), requester.id]); return { permissionGrant: 'writer' } },
    move: async params => { calls.push(['move', params]) },
  })
  return { root, rpc, calls, row }
}

test('it offers the other projects it could start in, says why not the rest, and names the uncommitted files', async t => {
  const { root, rpc } = setup(t, {}, { attic: 'no configured project permission profile' })
  const upstairs = path.join(root, 'upstairs')
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd: upstairs })
  git('init', '-q')
  for (const name of ['kept.txt', 'before.txt', 'changed.txt']) fs.writeFileSync(path.join(upstairs, name), `${name}\n`)
  git('add', '.'); git('commit', '-qm', 'one')
  fs.writeFileSync(path.join(upstairs, 'changed.txt'), 'new\n')
  fs.writeFileSync(path.join(upstairs, 'näw notes.txt'), 'new\n')
  git('mv', 'before.txt', 'after.txt')
  const options = await rpc['agent-move-options']({ fleet_id: 'fleet:one', requester: { id: 'fleet:reader' } })
  assert.deepEqual(options.projects, ['paper'])
  assert.deepEqual(options.cannot, [{ project: 'attic', reason: 'agents can’t start here yet' }])
  assert.deepEqual(options.here, ['upstairs'])
  assert.deepEqual(options.uncommitted.sort(), ['after.txt', 'changed.txt', 'näw notes.txt'])
})

test('a folder without git has nothing uncommitted to name', async t => {
  const { rpc } = setup(t)
  assert.deepEqual((await rpc['agent-move-options']({ fleet_id: 'fleet:one', requester: {} })).uncommitted, [])
})

test('a supported agent waits for its first session without authorizing a move', async t => {
  const { rpc, calls, row } = setup(t, { sessionId: null })
  const params = { fleet_id: 'fleet:one', requester: { id: 'fleet:reader' } }
  assert.deepEqual(await rpc['agent-move-options'](params), { ok: true, projects: [], pending: true })
  await assert.rejects(rpc['move-agent-project']({ ...params, project: 'paper' }), /cannot be moved/)
  assert.deepEqual(calls, [])
  row.sessionId = 's1'
  assert.deepEqual((await rpc['agent-move-options'](params)).projects, ['paper', 'attic'])
})

test('an agent this machine can’t move is offered nothing, and a request for it is refused', async t => {
  for (const facts of [{ processState: { retired: true } }, { sessionId: null, launchRecipe: { kind: 'bot', cwd: '/' } }]) {
    const { rpc, calls } = setup(t, facts)
    assert.deepEqual(await rpc['agent-move-options']({ fleet_id: 'fleet:one' }), { ok: true, projects: [] })
    await assert.rejects(rpc['move-agent-project']({ fleet_id: 'fleet:one', project: 'paper', requester: { id: 'fleet:reader' } }), /cannot be moved/)
    assert.deepEqual(calls, [])
  }
})

test('a move gets what the person asking may give there', async t => {
  const { root, rpc, calls } = setup(t)
  execFileSync('git', ['init', '-q'], { cwd: path.join(root, 'paper') })
  assert.equal((await rpc['move-agent-project']({ fleet_id: 'fleet:one', project: 'paper', requester: { id: 'fleet:reader' } })).ok, true)
  assert.deepEqual(calls, [['plan', 'paper', 'fleet:reader'], ['move', { mint_id: 'm1', to: path.join(root, 'paper'), project: 'paper', permissionGrant: 'writer' }]])
  await assert.rejects(rpc['move-agent-project']({ fleet_id: 'fleet:one', project: 'gone', requester: {} }), /no folder on this machine/)
})

test('a stale binding inside another checkout is refused at sleep', async t => {
  const { root } = setup(t)
  const target = { project: 'paper', to: path.join(root, 'paper') }
  execFileSync('git', ['init', '-q'], { cwd: root })
  await assert.rejects(validateMove(target, () => []), /own Git checkout/)
  execFileSync('git', ['init', '-q'], { cwd: target.to })
  await assert.rejects(validateMove(target, () => []), /no longer linked/)
})

test('a stale confirmation and a free status read give the actual grant', async t => {
  const { rpc, calls, row } = setup(t)
  row.launchRecipe.move = { state: 'moved', project: 'upstairs' }
  const params = { fleet_id: 'fleet:one' }
  await rpc['move-agent-project']({ ...params, project: 'upstairs', requester: { id: 'fleet:writer' } })
  const result = await rpc['agent-move-status'](params)
  assert.equal(result.saved, 'upstairs')
  assert.equal(result.permissionGrant, 'reader')
  assert.deepEqual(calls, [])
})

test('only the idle check for this move can offer Move now or explain the wait', async t => {
  const { row } = setup(t)
  row.launchRecipe.move = { state: 'waiting', id: 'first', project: 'notes' }
  let check
  const rpc = createAgentMoveRpc({
    store: { resolve: () => row }, ledger: { get: () => null },
    checkIdle: async () => check(),
  })
  const status = async () => (await rpc['agent-move-status']({ fleet_id: 'fleet:one' })).move
  for (const [decision, waitFor] of [
    [{ reason: 'harness-turn-open' }, 'turn'],
    [{ reason: 'local-idle-unconfirmed', activity: 'thinking' }, 'turn'],
    [{ reason: 'local-idle-unconfirmed', activity: 'compacting' }, 'turn'],
    [{ reason: 'background-task-open' }, 'job'],
    [{ reason: 'background-process-open' }, 'job'],
    [{ reason: 'terminal-attached' }, 'terminal'],
    [{ reason: 'local-idle-threshold' }],
    [{ reason: 'local-idle-unconfirmed', activity: 'unknown' }],
    [{ reason: 'transcript-not-caught-up', activity: 'thinking' }],
    [{ reason: 'wakeup-scheduled' }],
  ]) {
    check = () => ({ held: true, ...decision })
    const answer = await status()
    assert.equal(answer.waitFor, waitFor, decision.reason)
    assert.equal(answer.canMoveNow, false)
  }
  check = () => { throw new Error('probe unavailable') }
  assert.equal((await status()).canMoveNow, false)
  check = () => ({ held: false })
  assert.equal((await status()).canMoveNow, false)
  check = () => ({ held: false, runtimePid: 123 })
  assert.equal((await status()).canMoveNow, true)
  check = () => {
    row.launchRecipe.move = { ...row.launchRecipe.move, id: 'next' }
    return { held: true, reason: 'terminal-attached' }
  }
  assert.equal((await status()).waitFor, undefined)
})

test('two projects in one checkout do not identify a saved move', async t => {
  const { row } = setup(t)
  const rpc = createAgentMoveRpc({
    store: { resolve: () => row },
    ledger: { get: () => ({ permissionGrant: 'reader' }) },
    checkIdle: async () => ({ held: true }),
    projectsHere: () => ['paper', 'appendix'].map(project => ({ project, sourceDir: row.launchRecipe.cwd })),
  })
  for (const state of ['waiting', null, 'failed']) {
    row.launchRecipe.move = state && { state, project: 'notes' }
    const answer = await rpc['agent-move-status']({ fleet_id: 'fleet:one' })
    assert.ok(!answer.saved, state)
  }
})

test('a slow first join cannot race a move after the transcript becomes visible', async t => {
  const { rpc, row, calls } = setup(t, { sessionId: null, joinedAt: null, fleetId: 'fleet:one' })
  const binding = Promise.withResolvers()
  const ready = Promise.withResolvers()
  const core = createDaemonMintCore({
    store: {
      get: () => row,
      updateSessionFacts: (_, facts) => Object.assign(row, facts),
      markJoined: () => Object.assign(row, { joinedAt: 'now' }),
    },
    launchProcess: () => assert.fail('no launch'),
    bindSeat: () => { binding.resolve(); return ready.promise },
  })
  const joining = core.recordSession('m1', { session_id: 's1' })
  await binding.promise
  const params = { fleet_id: row.fleetId, requester: { id: 'fleet:reader' } }
  assert.equal((await rpc['agent-move-options'](params)).pending, true)
  await assert.rejects(rpc['move-agent-project']({ ...params, project: 'paper' }), /until it has joined/)
  assert.deepEqual(calls, [])
  ready.resolve()
  await joining
  assert.deepEqual((await rpc['agent-move-options'](params)).projects, ['paper', 'attic'])
})
