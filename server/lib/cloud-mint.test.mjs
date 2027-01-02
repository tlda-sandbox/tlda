import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { cloudMintOffer, cloudSessionFleetId, resolveCloudMachine, validateCloudMachinesConfig } from '../../shared/cloud-session-identity.mjs'
import { createCloudJoin } from './cloud-join.mjs'
import { createCloudLaunch } from './cloud-launch.mjs'
import { createCloudMint, cloudFirstTurn } from './cloud-mint.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-cloud-mint-'))
process.env.TLDA_CONFIG_DIR = root
after(() => rmSync(root, { recursive: true, force: true }))
const { FleetStore } = await import('./fleet-store.mjs')

const machines = {
  'claude-cloud-a': { provider: 'claude', accountContext: '/accounts/a', launch: { routineId: 'trig_other', tokenEnv: 'TLDA_LAUNCH_TOKEN' } },
  'claude-cloud-b': { provider: 'claude', accountContext: '/accounts/b', default: true, launch: { routineId: 'trig_opus', tokenEnv: 'TLDA_LAUNCH_TOKEN_B',
    models: { sonnet: { routineId: 'trig_sonnet', tokenEnv: 'TLDA_LAUNCH_TOKEN_B_SONNET' } } } },
  'muse-cloud': { provider: 'muse' },
}
const tokens = { TLDA_LAUNCH_TOKEN: 'x', TLDA_LAUNCH_TOKEN_B: 'x', TLDA_LAUNCH_TOKEN_B_SONNET: 'x' }

test('"cloud" is the marked default machine, or the only one that can launch', () => {
  assert.equal(resolveCloudMachine(machines, 'cloud'), 'claude-cloud-b')
  assert.equal(resolveCloudMachine(machines, 'claude-cloud-a'), 'claude-cloud-a')
  assert.equal(resolveCloudMachine(machines, 'air:testing'), null)
  assert.equal(resolveCloudMachine({ 'claude-cloud-a': machines['claude-cloud-a'] }, 'cloud'), 'claude-cloud-a')
  const { default: _marked, ...unmarked } = machines['claude-cloud-b']
  assert.throws(() => resolveCloudMachine({ ...machines, 'claude-cloud-b': unmarked }, 'cloud'), /default: true.*claude-cloud-a, claude-cloud-b/)
  assert.throws(() => resolveCloudMachine({}, 'cloud'), /no cloud machine/)
})

test('a model is offered only once the server holds its routine token', () => {
  assert.deepEqual(cloudMintOffer(machines, tokens), { machine: 'claude-cloud-b', models: ['opus', 'sonnet'], defaultModel: 'opus' })
  assert.deepEqual(cloudMintOffer(machines, { TLDA_LAUNCH_TOKEN_B: 'x' }), { machine: 'claude-cloud-b', models: ['opus'], defaultModel: 'opus' })
  assert.equal(cloudMintOffer(machines, {}), null)
  assert.equal(cloudMintOffer({ 'muse-cloud': { provider: 'muse' } }, tokens), null)
})

test('the configuration accepts one default and one routine per model', () => {
  assert.equal(validateCloudMachinesConfig(machines), machines)
  const bad = (change, pattern) => { const next = structuredClone(machines); change(next); assert.throws(() => validateCloudMachinesConfig(next), pattern) }
  bad(m => { m['claude-cloud-a'].default = true }, /only one cloud machine can be the default/)
  bad(m => { m['claude-cloud-b'].default = 'yes' }, /default must be true/)
  bad(m => { m['muse-cloud'].default = true; delete m['claude-cloud-b'].default }, /default.*needs a launch routine/)
  bad(m => { m['claude-cloud-b'].launch.models.sonnet.routineId = 'trig_opus' }, /own routine/)
  bad(m => { m['claude-cloud-b'].launch.models.sonnet.tokenEnv = 'PATH' }, /tokenEnv/)
  bad(m => { m['claude-cloud-b'].launch.models.opus = { routineId: 'trig_x', tokenEnv: 'TLDA_LAUNCH_TOKEN_X' } }, /opus/)
})

function fixture(t, { session = 'session_minted', delegate, fire, login = { ok: true }, startWebChat } = {}) {
  const store = new FleetStore(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  const fires = [], delegated = [], watched = [], settled = []
  const launch = createCloudLaunch({ machines, fleetStore: store, cloudJoin: createCloudJoin({ machines, fleetStore: store }), log: () => {},
    fireRoutine: async request => { fires.push(request); return fire ? fire() : { status: 200, body: JSON.stringify({ type: 'routine_fire', claude_code_session_id: session }) } } })
  const mint = createCloudMint({ machines, launch, fleetStore: store,
    performDelegate: async msg => { delegated.push(msg); return delegate ? delegate(msg) : { reply: { task_id: 'task-1', delegate_event_id: 7 } } },
    mailboxes: { start: entry => ({ id: 'mailbox-1', ...entry }), complete: (id, detail) => ({ id, detail }), fail: (id, reason) => ({ id, reason }) },
    spawns: { awaitLogin: async () => login },
    report: (entry, status) => settled.push(status),
    watch: launched => watched.push(launched), startWebChat })
  return { store, fires, delegated, watched, settled, mint }
}
const BY = 'fleet:launcher'
const id = cloudSessionFleetId('session_minted')

test('a mint on "cloud" starts one session with a short first turn and attaches the task', async t => {
  const { store, fires, delegated, watched, settled, mint } = fixture(t)
  const result = await mint({ machine: 'cloud', name: 'phone-zoom', model: 'sonnet', project: 'deck', launchedBy: BY, operationId: 'op-1',
    delegate: { from: 'fleet:someone-else', message: 'the whole job', description: 'Phone zoom' } })
  assert.deepEqual(fires, [{ routineId: 'trig_sonnet', tokenEnv: 'TLDA_LAUNCH_TOKEN_B_SONNET', text: cloudFirstTurn('phone-zoom') }])
  assert.doesNotMatch(fires[0].text, /whole job/, 'the job travels as a task, not in the first turn')
  assert.equal(delegated.length, 1)
  assert.equal(delegated[0].agent, id)
  assert.equal(delegated[0].from, BY, 'the task is from the logged-in launcher, never one the message names')
  assert.equal(delegated[0].allow_pending_agent, true)
  assert.equal(result.agent_id, id)
  assert.equal(result.task_id, 'task-1')
  assert.equal(result.mailbox_id, 'mailbox-1')
  assert.equal(result.assigned_name, 'phone-zoom')
  assert.equal(result.model, 'sonnet')
  const row = await store.getAgent(id)
  assert.equal(row.friendly_name, 'phone-zoom')
  assert.equal(row.metadata.model, 'sonnet')
  assert.equal(row.metadata.project, 'deck')
  assert.ok(row.labels.includes('project:deck'))
  assert.equal(watched[0].machine, 'claude-cloud-b')
  await new Promise(done => setImmediate(done))
  assert.deepEqual(settled, ['completed'])
})

test('a taken name gets a variant, as on any other machine', async t => {
  const { store, fires, mint } = fixture(t)
  store.upsertAgent({ id: 'fleet:holder', friendly_name: 'phone-zoom', registered_at: new Date().toISOString() })
  const result = await mint({ machine: 'cloud', name: 'phone-zoom', launchedBy: BY, operationId: 'op-2' })
  assert.notEqual(result.assigned_name, 'phone-zoom')
  assert.equal((await store.getAgent(id)).friendly_name, result.assigned_name)
  assert.match(fires[0].text, new RegExp(`"${result.assigned_name}"`))
  assert.equal(result.model, 'opus')
})

test('an unknown model is refused before anything starts', async t => {
  const { fires, delegated, mint } = fixture(t)
  await assert.rejects(mint({ machine: 'cloud', name: 'x', model: 'haiku', launchedBy: BY, operationId: 'op-3' }), /^Error: refused: .*haiku.*opus, sonnet/)
  assert.equal(fires.length + delegated.length, 0)
})

test('a refused launch attaches no task; a refused task says the agent is running without one', async t => {
  const refused = fixture(t, { fire: () => ({ status: 429, body: '{}' }) })
  await assert.rejects(refused.mint({ machine: 'cloud', name: 'x', launchedBy: BY, operationId: 'op-4', delegate: { message: 'm' } }), /no session was created/)
  assert.equal(refused.delegated.length, 0)
  const untasked = fixture(t, { delegate: () => ({ error: 'task not found' }) })
  await assert.rejects(untasked.mint({ machine: 'cloud', name: 'y', launchedBy: BY, operationId: 'op-5', delegate: { message: 'm' } }),
    /registration-incomplete: .*y.*is running.*task not found.*do not start another/s)
})

test('a chat on the web starts no session: the agent is made, then its task is attached', async t => {
  const started = []; let told = 0
  const { store, fires, delegated, watched, mint } = fixture(t, { startWebChat: async request => {
    started.push(request); store.upsertAgent({ id: 'fleet:gemini-1', friendly_name: request.name, registered_at: new Date().toISOString() })
    return { agent_id: 'fleet:gemini-1', model: request.model }
  }, delegate: () => ({ reply: { task_id: 'task-1' }, finish: async () => { told++ } }) })
  const request = { machine: 'cloud', name: 'reader', model: 'gemini-web', project: 'deck', launchedBy: BY, delegate: { from: 'fleet:someone-else', description: 'Read' } }
  const result = await mint(request)
  assert.deepEqual(started, [{ model: 'gemini-web', name: 'reader', launchedBy: BY }])
  assert.equal(fires.length + watched.length, 0)
  assert.equal(delegated[0].from, BY); assert.equal(delegated[0].agent, 'fleet:gemini-1')
  assert.equal(result.status, 'completed'); assert.equal(result.task_id, 'task-1'); assert.equal(result.mailbox_id, undefined)
  assert.ok((await store.getAgent('fleet:gemini-1')).labels.includes('project:deck'))
  await assert.rejects(mint({ ...request, effort: 'high' }), /refused: gemini-web takes no effort/)
  await assert.rejects(mint({ ...request, machine: 'claude-cloud-b' }), /refused: gemini-web starts on "cloud"/)
  await assert.rejects(fixture(t).mint(request), /refused: this server has no connector/)
  assert.equal(started.length, 1); assert.equal(told, 1)
})
