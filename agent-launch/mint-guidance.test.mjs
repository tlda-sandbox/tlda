import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createAgentLauncher } from './agent-launch.mjs'
import { readDaemonConfigForCwd } from './permission-ledger.mjs'

test('a fresh spawn requires guidance for its actual workspace and harness before any ledger write', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mint-guidance-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const project = path.join(root, 'project')
  const cwd = path.join(project, 'subdir')
  const file = path.join(project, '.tlda-daemon.yaml')
  const lane = path.join(root, 'base')
  const guidance = path.join(lane, 'codex', 'AGENTS.md')
  fs.mkdirSync(cwd, { recursive: true })
  const base = path.join(root, 'daemon.yaml')
  fs.writeFileSync(base, 'models: {default: local, values: {local: {id: local, harness: {kind: codex}}}}\n')
  const calls = []
  const { handlers, mintGuidanceRefusal } = createAgentLauncher({
    configDir: root, getProjects: () => [{ name: 'linked', sourceDir: cwd }],
    loadDaemonLaunchConfig: () => ({}),
    loadDaemonConfigForCwd: dir => readDaemonConfigForCwd(dir, base),
    permissionLedger: {
      grantFor() { calls.push('grant'); throw new Error('stopped at grant') },
      set() { calls.push('write') },
    },
    spawnImpl() { calls.push('launch') },
  })
  const spawn = params => handlers.spawn({ project: 'linked', requester: { id: 'local' }, ...params })
  const blocked = async (params, pattern) => {
    const result = await spawn(params)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'missing-project-guidance', result.error)
    assert.match(result.error, pattern)
    assert.deepEqual(calls, [])
  }
  await blocked({}, /No project .tlda-daemon.yaml/)
  fs.writeFileSync(file, 'models: {}\n')
  await blocked({}, /has no agentConfigDir/)
  fs.writeFileSync(file, `agentConfigDir: ${JSON.stringify(lane)}\n`)
  await blocked({}, /codex\/AGENTS.md/)
  fs.mkdirSync(path.dirname(guidance), { recursive: true })
  fs.writeFileSync(guidance, '')
  await blocked({}, /nonempty/)
  fs.writeFileSync(guidance, 'Project guidance')
  await blocked({ cwd: root }, /No project .tlda-daemon.yaml/)
  assert.match((await spawn({})).error, /stopped at grant/, 'an explicit base bundle is valid in its configured subtree')
  assert.match((await spawn({ cwd: root, session_id: 'existing', kind: 'codex', model: 'local' })).error,
    /stopped at grant/, 'enrolling an existing session does not require a new project configuration')
  assert.deepEqual(calls, ['grant', 'grant'])
  for (const kind of ['agy', 'muse']) {
    assert.equal(mintGuidanceRefusal({ cwd, config: { agentConfigDir: lane }, kind }).ok, false)
  }
  assert.equal(mintGuidanceRefusal({ cwd, config: {}, kind: 'bot' }), null)
})
