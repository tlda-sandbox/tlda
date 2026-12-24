import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createAgentLauncher } from './agent-launch.mjs'
import { readDaemonConfig, readDaemonConfigForCwd } from './permission-ledger.mjs'

const HARNESSES = ['claude', 'codex', 'agy', 'muse']
const models = `models: {default: codex, values: {${HARNESSES.map(kind => `${kind}: {id: ${kind}, harness: {kind: ${kind}}}`).join(', ')}}}\n`

function machine(t, setting = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mint-guidance-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const project = path.join(root, 'project')
  const cwd = path.join(project, 'subdir')
  fs.mkdirSync(cwd, { recursive: true })
  const base = path.join(root, 'daemon.yaml')
  fs.writeFileSync(base, models + setting)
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
  return { root, project, cwd, base, calls, spawn, mintGuidanceRefusal, override: path.join(project, '.tlda-daemon.yaml') }
}

for (const [name, setting] of [['says nothing', ''], ['turns requireGuidance off', 'requireGuidance: false\n']]) {
  test(`a machine whose daemon.yaml ${name} starts any harness in a folder with no guidance`, async t => {
    const { root, calls, spawn } = machine(t, setting)
    for (const model of HARNESSES) {
      assert.match((await spawn({ model })).error, /stopped at grant/, model)
      assert.match((await spawn({ model, cwd: root })).error, /stopped at grant/, model)
    }
    assert.deepEqual(calls, Array(2 * HARNESSES.length).fill('grant'))
  })
}

test('requireGuidance refuses each harness without its own guidance, before any ledger write', async t => {
  const { root, project, cwd, calls, spawn, override, mintGuidanceRefusal } = machine(t, 'requireGuidance: true\n')
  const lane = path.join(root, 'guidance')
  const blocked = async (params, pattern) => {
    const result = await spawn(params)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'missing-project-guidance', result.error)
    assert.match(result.error, pattern)
    assert.match(result.error, /requireGuidance: true/, 'the refusal names the setting that caused it')
    assert.ok(result.error.includes(params.cwd || cwd), 'the refusal names the folder')
    assert.deepEqual(calls, [])
  }
  await blocked({}, /no \.tlda-daemon\.yaml applies/)
  fs.writeFileSync(override, 'grants: {}\n')
  await blocked({}, /does not set agentConfigDir/)
  fs.writeFileSync(override, `agentConfigDir: ${JSON.stringify(lane)}\n`)
  for (const kind of HARNESSES) {
    const file = path.join(lane, kind, kind === 'claude' ? 'CLAUDE.md' : 'AGENTS.md')
    await blocked({ model: kind }, /could not be read \(ENOENT\)/)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '')
    await blocked({ model: kind }, /is empty or not a file/)
    fs.writeFileSync(file, 'Project guidance')
    assert.match((await spawn({ model: kind })).error, /stopped at grant/, `${kind} starts below the configured folder`)
    assert.deepEqual(calls.splice(0), ['grant'])
  }
  await blocked({ cwd: root }, /no \.tlda-daemon\.yaml applies/)
  assert.match((await spawn({ cwd: root, session_id: 'existing', kind: 'codex', model: 'codex' })).error,
    /stopped at grant/, 'enrolling an existing session is not checked')
  assert.equal(mintGuidanceRefusal({ cwd: project, config: { requireGuidance: true }, kind: 'bot' }), null)
})

test('requireGuidance is the machine owner\'s boolean and a project cannot set it', t => {
  const { cwd, base, override } = machine(t, 'requireGuidance: true\n')
  assert.equal(readDaemonConfigForCwd(cwd, base).requireGuidance, true)
  fs.writeFileSync(override, 'requireGuidance: false\n')
  assert.throws(() => readDaemonConfigForCwd(cwd, base), /"requireGuidance" applies to the whole machine/)
  fs.writeFileSync(base, 'requireGuidance: "yes"\n')
  assert.throws(() => readDaemonConfig(base), /"requireGuidance" must be a boolean/)
})
