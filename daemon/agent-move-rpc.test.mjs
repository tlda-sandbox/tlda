import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createAgentMoveRpc } from './agent-move-rpc.mjs'

function setup(t, facts = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-move-rpc-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const dir of ['upstairs', 'paper']) fs.mkdirSync(path.join(root, dir))
  const row = { mintId: 'm1', friendlyName: 'gardener', sessionId: 's1', launchRecipe: { kind: 'claude', cwd: path.join(root, 'upstairs') }, processState: {}, ...facts }
  const calls = []
  const rpc = createAgentMoveRpc({
    store: { resolve: id => (id === 'fleet:one' ? row : null) },
    projectsHere: () => ['upstairs', 'paper', 'gone'].map(project => ({ project, sourceDir: path.join(root, project) })),
    planFor: async ({ to, requester }) => { calls.push(['plan', path.basename(to), requester.id]); return { permissionGrant: 'writer' } },
    move: async params => { calls.push(['move', params]); return { ok: true } },
  })
  return { root, rpc, calls }
}

test('it offers the other projects that have a folder here, and names the uncommitted files', async t => {
  const { root, rpc } = setup(t)
  const upstairs = path.join(root, 'upstairs')
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd: upstairs })
  git('init', '-q')
  for (const name of ['kept.txt', 'before.txt', 'changed.txt']) fs.writeFileSync(path.join(upstairs, name), `${name}\n`)
  git('add', '.'); git('commit', '-qm', 'one')
  fs.writeFileSync(path.join(upstairs, 'changed.txt'), 'new\n')
  fs.writeFileSync(path.join(upstairs, 'näw notes.txt'), 'new\n')
  git('mv', 'before.txt', 'after.txt')
  const options = await rpc['agent-move-options']({ fleet_id: 'fleet:one' })
  assert.deepEqual(options.projects, ['paper'])
  assert.deepEqual(options.uncommitted.sort(), ['after.txt', 'changed.txt', 'näw notes.txt'])
})

test('a folder without git has nothing uncommitted to name', async t => {
  const { rpc } = setup(t)
  assert.deepEqual((await rpc['agent-move-options']({ fleet_id: 'fleet:one' })).uncommitted, [])
})

test('an agent this machine can’t move is offered nothing, and a request for it is refused', async t => {
  for (const facts of [{ sessionId: null }, { processState: { retired: true } }, { launchRecipe: { kind: 'bot', cwd: '/' } }]) {
    const { rpc, calls } = setup(t, facts)
    assert.deepEqual(await rpc['agent-move-options']({ fleet_id: 'fleet:one' }), { ok: true, projects: [] })
    await assert.rejects(rpc['move-agent-project']({ fleet_id: 'fleet:one', project: 'paper', requester: { id: 'fleet:reader' } }), /cannot be moved/)
    assert.deepEqual(calls, [])
  }
})

test('a move gets what the person asking may give there', async t => {
  const { root, rpc, calls } = setup(t)
  await rpc['move-agent-project']({ fleet_id: 'fleet:one', project: 'paper', requester: { id: 'fleet:reader' } })
  assert.deepEqual(calls, [['plan', 'paper', 'fleet:reader'], ['move', { mint_id: 'm1', to: path.join(root, 'paper'), project: 'paper', permissionGrant: 'writer' }]])
  await assert.rejects(rpc['move-agent-project']({ fleet_id: 'fleet:one', project: 'gone', requester: {} }), /no other folder/)
})
