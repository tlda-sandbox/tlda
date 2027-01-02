import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { MailboxLibrarian } from '../../shared/mailbox-librarian.ts'
import { SpawnLibrarian } from '../../shared/spawn-librarian.ts'
import { validateCloudMachinesConfig, geminiCloudOffer, resolveCloudMachine } from '../../shared/cloud-session-identity.mjs'
import { rejectMatchingWsRequests } from '../../shared/fleet-transport.mjs'
import { createCloudMint } from './cloud-mint.mjs'
import { agyCloudAvailability, agyProcessStart, createAgyCloudLaunch } from './agy-cloud.mjs'
import { createCloudJoin } from './cloud-join.mjs'
import { createCloudLaunch } from './cloud-launch.mjs'
import { createCloudMachineWake, dispatchOffBrokerWakes } from './cloud-machine-wake.mjs'
import { fleetRosterStatus } from './fleet-roster-truth.mjs'
import { buildSpawnMailboxStatus } from './spawn-mailbox-status.mjs'
import { createDaemonRpcSender, NoDaemonError } from './spawn-launch-rpc.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-agy-cloud-'))
process.env.TLDA_CONFIG_DIR = root
after(() => rmSync(root, { recursive: true, force: true }))
const { FleetStore } = await import('./fleet-store.mjs')
const projectId = randomUUID()
const conversationId = randomUUID()
const machine = 'cloud-test'
const daemonKey = 'launcher:testing'
const config = { daemonKey, projectId }
const machinesFor = launch => ({ [machine]: { provider: 'agy', launch } })
const legacy = machinesFor(config)
const account = 'author.one'
const other = { daemonKey: 'alternate:testing', projectId: randomUUID() }
const named = { defaultAccount: 'author.two', accounts: { [account]: config, 'author.two': other, 'author.three': null } }
const selected = { name: machine, account }
const started = { state: 'started', verified: true, projectId, conversationId }
const args = { machine, name: 'cloud-worker', operationId: randomUUID(), launchedBy: 'fleet:author' }

function setup(t, run = () => started, machines = legacy) {
  const store = new FleetStore(join(root, randomUUID() + '.db'), { taskDoc: false })
  t.after(() => store.close())
  const calls = [], reports = [], warnings = []
  const mailboxes = new MailboxLibrarian()
  const spawns = new SpawnLibrarian({ loginDeadlineMs: 1000 })
  const cloudJoin = createCloudJoin({ machines, fleetStore: store })
  const observations = []
  const start = agyProcessStart(async (...request) => { calls.push(request); return run(calls.length, ...request) },
    (...args) => observations.push(args))
  const timers = [], told = []
  const wake = createCloudMachineWake({ machines, fleetStore: store, startAgy: start,
    tell: async (...message) => told.push(message), setTimer: fn => { timers.push(fn) } })
  const launchAgy = createAgyCloudLaunch({ cloudJoin, fleetStore: store, start, mailboxes, spawns,
    failShell: async (id, reason) => { spawns.failPending(id, reason); await store.markDead(id) },
    notify: wake.notify, report: entry => reports.push(entry), log: line => warnings.push(line) })
  const launch = createCloudLaunch({ machines, fleetStore: store, cloudJoin, launchAgy })
  const login = id => {
    const agent = store.getAgent(id)
    const { cloud_session_id: expectedSession } = agent.metadata
    agent.metadata = { ...agent.metadata, shell: null, mintSubscriptionsWrittenAt: new Date().toISOString() }
    const row = store.commitCloudAgentLogin({ agent, expectedMachine: machine, expectedSession, daemonKey: machine + ':testing' })
    spawns.observeLogin(row)
    return agent
  }
  async function mail(id, metadata = {}, type = 'chat') {
    const row = await store.insertEventRecord({ type, from: args.launchedBy, to: id, text: 'private work',
      unread: true, metadata, timestamp: new Date().toISOString() }, { notify: false })
    return Number(row.id ?? row)
  }
  const mint = createCloudMint({ machines, launch, fleetStore: store, performDelegate: async msg => {
    const event = await mail(msg.agent, { task: msg.message }, 'delegate')
    return { reply: { task_id: 'task-1', delegate_event_id: event } }
  } })
  return { timers, told, mint, store, launch, login, mail, calls, reports, warnings, wake, cloudJoin, mailboxes, observations }
}

test('AGY launch is opt-in, project-specific, and cannot forward instructions or choose its own daemon', async t => {
  assert.equal(validateCloudMachinesConfig(legacy), legacy)
  for (const launch of [{}, { ...config, model: 'other' }, { ...config, projectId: 'name' },
    { ...config, daemonKey: machine + ':cloud' }, { ...config, daemonKey: 'host' }]) {
    assert.throws(() => validateCloudMachinesConfig({ [machine]: { provider: 'agy', launch } }), /launch/)
  }
  const { launch, calls, store, cloudJoin, wake } = setup(t)
  await assert.rejects(launch({ ...args, machine: selected }), /account is not configured/)
  await assert.rejects(launch({ ...args, prompt: 'do this' }), /fixed Fleet login/)
  await assert.rejects(launch({ ...args, launchedBy: '' }), /logged-in/)
  await assert.rejects(launch({ ...args, operationId: null }), /operation ID/)
  for (const model of [null, '', false, ['gemini-helium-high'], 'gemini-helium', 'gemini-4-carbon-xhigh',
    'gemini-pro-orchestrator-neon', 'gemini-helium-high ', '--continue']) {
    await assert.rejects(launch({ ...args, model }), /refused: .*AGY model/)
  }
  assert.deepEqual(store.getLiveAgentsByFriendlyName(args.name), [])
  const workspaceId = randomUUID()
  const { agent_id: id } = await cloudJoin.identity(workspaceId, machine)
  await cloudJoin.claim(id, workspaceId, machine)
  store.upsertAgent({ ...store.getAgent(id), friendly_name: args.name, metadata: { agy_launch: started } })
  store.setAgentDaemonRoute(id, machine + ':testing')
  assert.equal(await wake.route(id), null)
  await assert.rejects(launch(args), /unavailable/)
  assert.equal(calls.length, 0)
})

test('named AGY routes are closed and distinct. The picker exposes only unambiguous handles and connectivity', () => {
  const machines = machinesFor(named)
  assert.equal(validateCloudMachinesConfig(machines), machines)
  for (const invalid of [
    { ...config, enabled: true }, { ...config, enabled: false }, { ...named, enabled: false },
    { accounts: named.accounts }, { ...named, defaultAccount: 'missing' }, { ...named, ...config },
    { ...named, accounts: [] }, { ...named, accounts: null },
    ...['authorone', '.author', 'author..two', 'author.', 'Author', 'author@example.org'].map(key =>
      ({ ...named, accounts: { ...named.accounts, [key]: null } })),
    ...[{ ...config, token: 'secret' }, { ...config, daemonKey: machine + ':testing' },
      { ...config, enabled: 'false' }, { ...config, enabled: null }, { ...config, enabled: 0 },
      { ...other, enabled: false }, { enabled: false },
      { ...config, projectId: other.projectId }, { daemonKey }, false].map(route =>
      ({ ...named, accounts: { ...named.accounts, [account]: route } })),
  ]) assert.throws(() => validateCloudMachinesConfig(machinesFor(invalid)), /launch/)
  const connections = new Map([[daemonKey, { readyState: 1 }], [other.daemonKey, { readyState: 3 }]])
  assert.deepEqual(agyCloudAvailability(machines, connections), {
    machine, defaultAccount: named.defaultAccount, accounts: [
      { name: account, available: true },
      { name: 'author.two', available: false, reason: 'Launcher disconnected' },
      { name: 'author.three', available: false, reason: 'Account unavailable' },
    ],
  })
  for (const ambiguous of [{}, legacy, { ...machines, second: machines[machine] }]) {
    assert.deepEqual(agyCloudAvailability(ambiguous, connections), { machine: null, defaultAccount: null, accounts: [] })
  }
})

function sharedLauncherAccounts(enabled) {
  return {
    [account]: { ...config, enabled },
    [named.defaultAccount]: { daemonKey, projectId: other.projectId, enabled: !enabled },
    'author.three': null,
  }
}

test('a disabled account on a shared daemon cannot reserve a launch explicitly or by default', async t => {
  const routes = { defaultAccount: account, accounts: sharedLauncherAccounts(false) }
  const machines = validateCloudMachinesConfig(machinesFor(routes))
  const { launch, login, cloudJoin, calls, store, mailboxes } = setup(t,
    () => ({ ...started, projectId: other.projectId, account: named.defaultAccount }), machines)
  const claim = t.mock.method(cloudJoin, 'claim')
  assert.deepEqual(agyCloudAvailability(machines, new Map([[daemonKey, { readyState: 1 }]])).accounts, [
    { name: account, available: false, reason: 'Account disabled' },
    { name: named.defaultAccount, available: true },
    { name: 'author.three', available: false, reason: 'Account unavailable' },
  ])
  const disabled = { message: `refused: AGY account ${account} is disabled` }
  await assert.rejects(launch(args), disabled)
  routes.defaultAccount = named.defaultAccount
  await assert.rejects(launch({ ...args, machine: selected }), disabled)
  assert.equal(claim.mock.callCount(), 0)
  assert.equal(calls.length, 0)
  assert.deepEqual(store.getLiveAgentsByFriendlyName(args.name), [])
  const { agent_id: id, mailbox_id: box } = await launch(args)
  login(id)
  await tick()
  assert.equal(mailboxes.get(box).status, 'completed')
  assert.equal(claim.mock.callCount(), 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], daemonKey)
  assert.equal(calls[0][2].projectId, other.projectId)
  assert.equal(calls[0][2].account, named.defaultAccount)
  assert.equal(Object.hasOwn(store.getAgent(id).metadata.agy_launch, 'enabled'), false)
})

test('disabled legacy and named resumes keep the original conversation and leave the same mail unclaimed', async t => {
  for (const legacyStart of [true, false]) {
    const routes = { defaultAccount: named.defaultAccount, accounts: sharedLauncherAccounts(true) }
    const machines = machinesFor(legacyStart ? config : routes)
    const { launch, login, store, mail, calls, wake } = setup(t,
      n => legacyStart && n === 1 ? started : { ...started, account }, machines)
    const model = 'gemini-helium-high'
    const { agent_id: id } = await launch({ ...args, machine: legacyStart ? machine : selected, model })
    login(id)
    await tick()
    const original = store.getAgent(id).metadata.agy_launch
    assert.equal(original.conversationId, conversationId)
    assert.equal(original.account, legacyStart ? undefined : account)
    const event = { sourceEventId: await mail(id) }
    const claim = t.mock.method(store, 'claimHostedDispatch')
    machines[machine].launch = routes
    routes.accounts = sharedLauncherAccounts(false)
    assert.equal((await wake.notify(id, event)).reason, `AGY account ${account} is disabled`)
    assert.equal((await wake.route(id)).resume, null)
    routes.accounts[account] = { ...config, projectId: randomUUID(), enabled: false }
    assert.match((await wake.notify(id, event)).reason, /association changed/)
    assert.equal(claim.mock.callCount(), 0)
    assert.equal(store.isUnreadPending(event.sourceEventId, id), true)
    assert.equal(calls.length, 1)
    assert.deepEqual(store.getAgent(id).metadata.agy_launch, original)
    routes.accounts = sharedLauncherAccounts(true)
    assert.equal((await wake.notify(id, event)).status, 'started')
    assert.equal(claim.mock.callCount(), 1)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1].slice(0, 3), [daemonKey, 'agy-cloud-start', {
      projectId, workspaceId: original.workspaceId, conversationId, model, account,
    }])
    assert.deepEqual(store.getAgent(id).metadata.agy_launch, original)
  }
})

test('invalid, absent and unavailable AGY accounts never fall through to another route', async t => {
  const machines = { ...machinesFor(named), unrelated: { provider: 'muse' } }
  const { launch, calls, store } = setup(t, undefined, machines)
  for (const target of [{ name: machine }, { ...selected, account: null }, { ...selected, account: 'author@example.org' },
    { ...selected, daemonKey }, { ...selected, projectId }, { ...selected, account: 'constructor' },
    { ...selected, name: 'unrelated' }, { ...selected, account: 'authorone' }, { ...selected, account: 'author.three' }]) {
    await assert.rejects(launch({ ...args, machine: target }), error => {
      assert.match(error.message, /^refused: .*account/)
      assert.doesNotMatch(error.message, /@|launcher:|[0-9a-f]{8}-/)
      return true
    })
  }
  machines[machine].launch = { ...named, defaultAccount: 'author.three' }
  await assert.rejects(launch(args), /unavailable/)
  assert.deepEqual(store.getLiveAgentsByFriendlyName(args.name), [])
  assert.equal(calls.length, 0)
})

test('a reservation collision reports the Fleet conflict without the private workspace ID', async t => {
  const { launch, calls, store } = setup(t, undefined, machinesFor(named))
  t.mock.method(store, 'getAgentsByCloudSession', () => ['a', 'b'].map(id =>
    ({ id: 'fleet:' + id, metadata: { cloud_session_provider: 'agy' } })))
  await assert.rejects(launch({ ...args, machine: selected }), /cloud session \[workspace\] is recorded on 2 agents/)
  assert.equal(calls.length, 0)
})

test('pending reservation survives login and binds only with independent launcher proof. Early work and revisions run once', async t => {
  const proof = Promise.withResolvers()
  const { launch, login, store, mail, calls, reports, wake, mailboxes } = setup(t, n => n === 1 ? proof.promise : started)
  const { agent_id: id, mailbox_id: box, model } = await launch(args)
  assert.equal(model, 'gemini-4-neon-low')
  assert.equal(mailboxes.get(box).meta.cloudProvider, 'agy')
  const row = store.getAgent(id)
  assert.equal(row.friendly_name, args.name)
  assert.equal(row.metadata.launched_by, args.launchedBy)
  assert.equal(Object.hasOwn(row.metadata.agy_launch, 'model'), false)
  const workspaceId = row.metadata.cloud_session_id
  assert.deepEqual(calls[0].slice(0, 3), [daemonKey, 'agy-cloud-start', { workspaceId, projectId }])
  assert.notEqual(calls[0][3].requestId, workspaceId)
  await assert.rejects(launch(args), /unavailable/)
  await assert.rejects(launch({ ...args, name: 'other' }), /already reserved/)
  const first = await mail(id)
  const stale = login(id)
  assert.equal(mailboxes.get(box).status, 'pending')
  assert.equal((await wake.notify(id, { sourceEventId: first })).ok, false)
  assert.equal(calls.length, 1)
  proof.resolve(started)
  await tick()
  assert.equal(reports[0].status, 'completed')
  assert.deepEqual(calls[1].slice(0, 3), [daemonKey, 'agy-cloud-start', { projectId, workspaceId, conversationId }])
  for (const agy_launch of [null, { conversationId: randomUUID() }, stale.metadata.agy_launch]) {
    store.commitCloudAgentLogin({ agent: { ...stale, metadata: { ...stale.metadata, agy_launch } },
      expectedSession: workspaceId, expectedMachine: machine, daemonKey: machine + ':testing' })
    assert.equal(store.getAgent(id).metadata.agy_launch.conversationId, conversationId)
  }
  const again = await wake.notify(id, { sourceEventId: first })
  assert.equal(again.dispatch.duplicate, true)
  assert.equal(again.delivered, false)
  assert.equal(calls.length, 2)
  assert.equal(calls[1][3].requestId, again.dispatch.id)
  store.markRead(id)
  assert.equal((await wake.notify(id, { sourceEventId: first })).reason, 'no-unread-event')
  const revision = await mail(id)
  assert.equal((await wake.notify(id, { sourceEventIds: [first, revision] })).status, 'started')
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2][2], calls[1][2])
  assert.notEqual(calls[2][3].requestId, calls[1][3].requestId)
})

test('a restored AGY waiter keeps its launcher, account and remaining time. A failed wait stays closed', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  for (const scenario of ['wrong account', 'moved', 'disabled', 'expired', 'last second', 'retired']) {
    const machines = machinesFor({ ...named, accounts: { ...named.accounts } })
    const { launch, store, login, calls } = setup(t, () => new Promise(() => {}), machines)
    const { agent_id: id, mailbox_id: box } = await launch({ ...args, machine: selected })
    login(id)
    const { requestId } = calls[0][3]
    if (scenario === 'moved') machines[machine].launch.accounts[account] = other
    if (scenario === 'disabled') machines[machine].launch.accounts[account] = { ...config, enabled: false }
    if (scenario === 'retired') store.markDead(id)
    t.mock.timers.tick(scenario === 'expired' ? 660_000 : 659_000)
    const mailboxes = new MailboxLibrarian(), pending = new Map()
    const restored = createAgyCloudLaunch({ fleetStore: store, mailboxes, spawns: new SpawnLibrarian(),
      start: () => assert.fail('a restart must not start another worker'), report: () => {} })
    await restored.restore(pending, machines)
    if (scenario === 'retired') {
      assert.equal(pending.size, 0)
      assert.equal(mailboxes.get(box), undefined)
      continue
    }
    if (scenario === 'wrong account' || scenario === 'last second') {
      const entry = pending.get(requestId)
      assert.equal(entry.machine_id + ':' + entry.env_name, daemonKey)
      assert.equal(mailboxes.get(box).status, 'pending')
      if (scenario === 'wrong account') entry.resolve({ ...started, account: named.defaultAccount })
      else {
        t.mock.timers.tick(999)
        assert.equal(pending.size, 1)
        t.mock.timers.tick(1)
      }
      await entry.receiptSaved
    }
    await tick()
    assert.equal(pending.size, 0)
    assert.equal(mailboxes.get(box).status, 'indeterminate', scenario)
    assert.equal(store.getAgent(id).metadata.agy_launch.conversationId, undefined)
    assert.deepEqual(store.getPendingAgyStarts(), [])
    assert.equal(calls.length, 1)
  }
})

test('a new launch is waited for past ten minutes, a resume for five', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const proof = Promise.withResolvers()
  const store = {}, waits = [], bound = []
  Object.assign(store, { recordAgyStartResult: async () => true, bindAgyConversation: async row => { bound.push(row) }, getInboxDeliveriesLimited: async () => [] })
  const start = agyProcessStart((_daemon, _op, _params, { timeoutMs }) => { waits.push(timeoutMs); return proof.promise })
  const spawns = new SpawnLibrarian({ loginDeadlineMs: 60_000 })
  const mailboxes = new MailboxLibrarian()
  const launch = createAgyCloudLaunch({ cloudJoin: { claim: async () => {} }, fleetStore: store, start, mailboxes, spawns,
    report: () => {}, failShell: async () => {}, notify: async () => ({ ok: true }) })
  const { agent_id: id, mailbox_id: box } = await launch({ ...args, launch: config })
  t.mock.timers.tick(11 * 60_000)
  assert.equal(mailboxes.get(box).status, 'pending')
  // The worker's login and its launcher's answer both come as late as allowed.
  spawns.observeLogin({ id })
  proof.resolve(started)
  await tick(); await tick()
  assert.equal(mailboxes.get(box).status, 'completed')
  assert.equal(bound[0].conversationId, conversationId)
  await start({ daemonKey, projectId, workspaceId: randomUUID(), conversationId }, randomUUID())
  assert.deepEqual(waits, [660_000, 300_000])
})

test('the protected AGY model survives login and is used for the next inbox turn', async t => {
  const { launch, login, store, mail, calls, wake } = setup(t)
  const model = 'gemini-helium-xhigh'
  const { agent_id: id, model: selected } = await launch({ ...args, model })
  assert.equal(selected, model)
  const { workspaceId } = store.getAgent(id).metadata.agy_launch
  assert.deepEqual(calls[0][2], { projectId, workspaceId, model })
  const stale = login(id)
  await tick()
  store.commitCloudAgentLogin({
    agent: { ...stale, metadata: { ...stale.metadata, agy_launch: { model: 'gemini-4-neon-low' } } },
    expectedSession: workspaceId, expectedMachine: machine, daemonKey: machine + ':testing',
  })
  assert.equal(store.getAgent(id).metadata.agy_launch.model, model)
  const eventId = await mail(id)
  assert.equal((await wake.notify(id, { sourceEventId: eventId })).status, 'started')
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1][2], { projectId, workspaceId, conversationId, model })
})

test('each reservation pins the explicit or default account, project, daemon and model through login and wake', async t => {
  for (const [request, handle, route, model] of [
    [{ ...args, machine: selected, model: 'gemini-helium-high' }, account, config, 'gemini-helium-high'],
    [args, named.defaultAccount, other, 'gemini-4-neon-low'],
  ]) {
    const machines = machinesFor(named)
    const receipt = { ...started, projectId: route.projectId, account: handle }
    const { launch, login, store, calls, mail, wake, mailboxes } = setup(t, () => receipt, machines)
    const pending = await launch(request)
    const { agent_id: id, mailbox_id: box } = pending
    const { workspaceId } = store.getAgent(id).metadata.agy_launch
    const params = { projectId: route.projectId, workspaceId, model, account: handle }
    assert.deepEqual(calls[0].slice(0, 3), [route.daemonKey, 'agy-cloud-start', params])
    assert.deepEqual(pending, { pending: true, status: 'pending', mailbox_id: box, agent_id: id, name: args.name,
      launched_by: args.launchedBy, model, account: handle })
    assert.equal((await buildSpawnMailboxStatus(mailboxes.get(box))).account, handle)
    const stale = login(id)
    await tick()
    const status = await buildSpawnMailboxStatus(mailboxes.get(box))
    assert.equal(status.status, 'completed')
    assert.equal(status.account, handle)
    assert.doesNotMatch(JSON.stringify(status), new RegExp([projectId, other.projectId, workspaceId, conversationId].join('|')))
    store.commitCloudAgentLogin({
      agent: { ...stale, metadata: { ...stale.metadata, agy_launch: { account: 'replacement', ...other } } },
      expectedSession: workspaceId, expectedMachine: machine, daemonKey: machine + ':testing',
    })
    assert.deepEqual(store.getAgent(id).metadata.agy_launch, {
      ...params, machine, daemonKey: route.daemonKey, conversationId, operationId: args.operationId,
    })
    machines[machine].launch = { ...named, defaultAccount: 'author.three' }
    assert.equal((await wake.notify(id, { sourceEventId: await mail(id) })).status, 'started')
    assert.deepEqual(calls[1].slice(0, 3), [route.daemonKey, 'agy-cloud-start', { ...params, conversationId }])
    const event = { sourceEventId: await mail(id) }
    for (const changed of [undefined, route, { ...named, accounts: { [handle]: null } },
      { ...named, accounts: { replacement: route } }, { ...named, accounts: { [handle]: { ...route, projectId: randomUUID() } } },
      { ...named, accounts: { [handle]: { ...route, daemonKey: 'moved:testing' } } }]) {
      machines[machine].launch = changed
      assert.match((await wake.notify(id, event)).reason, /disabled|association changed/)
    }
    assert.equal(calls.length, 2)
  }
})

test('only an exact legacy route with a verified conversation gains a named RPC. No record is relabeled', async t => {
  const machines = machinesFor(config)
  const { launch, login, mail, wake, store, calls, cloudJoin } = setup(t, n =>
    n === 1 ? started : n === 2 ? { state: 'unknown' } : { ...started, account }, machines)
  const { agent_id: id } = await launch(args)
  login(id)
  const { agent_id: unverified } = await launch({ ...args, name: 'unverified', operationId: randomUUID() })
  login(unverified)
  const webSession = randomUUID()
  const { agent_id: web } = await cloudJoin.identity(webSession, machine)
  await cloudJoin.claim(web, webSession, machine)
  login(web)
  await tick()
  const original = store.getAgent(id).metadata.agy_launch
  assert.equal(Object.hasOwn(original, 'account'), false)
  assert.equal(original.conversationId, conversationId)
  for (const launch of [config, named]) {
    machines[machine].launch = launch
    assert.equal((await wake.route(id)).problem, null)
    assert.match((await wake.notify(unverified)).reason, /No verified AGY conversation/)
    assert.equal(await wake.route(web), null)
  }
  const event = { sourceEventId: await mail(id) }
  for (const mismatch of [null, { ...config, projectId: randomUUID() }, { ...config, daemonKey: 'other:testing' }]) {
    machines[machine].launch = { ...named, accounts: { ...named.accounts, [account]: mismatch } }
    assert.match((await wake.notify(id, event)).reason, /association changed/)
  }
  machines[machine].launch = named
  assert.equal((await wake.notify(id, event)).status, 'started')
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2].slice(0, 3), [daemonKey, 'agy-cloud-start', {
    projectId, conversationId, workspaceId: original.workspaceId, account,
  }])
  assert.deepEqual(store.getAgent(id).metadata.agy_launch, original)
  assert.equal(store.getAgent(web).metadata.agy_launch, undefined)
})

test('only a matching named confirmation can bind. Refusal is final, missing proof is indeterminate', async t => {
  for (const result of [started, { ...started, account: 'authorone' }, { ...started, account: 'private@example.org' },
    ...['invalid-launch-request', 'account-signed-out', 'account-mismatch', 'account-unverified'].map(reason => ({ state: 'refused', reason }))]) {
    const { launch, login, store, calls, mailboxes } = setup(t, () => result, machinesFor(named))
    const { agent_id: id, mailbox_id: box } = await launch({ ...args, machine: selected })
    const refused = result.state === 'refused'
    if (!refused) login(id)
    await tick()
    const status = await buildSpawnMailboxStatus(mailboxes.get(box))
    assert.equal(status.account, account)
    assert.equal(status.status, refused ? 'failed' : 'indeterminate')
    if (refused) assert.ok(status.reason.includes(result.reason))
    assert.doesNotMatch(JSON.stringify(status), /private|@/)
    assert.doesNotMatch(status.reason, /[0-9a-f]{8}-[0-9a-f]{4}-/)
    assert.equal(!!store.getAgent(id).dead, refused)
    assert.equal(store.getAgent(id).metadata.agy_launch.conversationId, undefined)
    assert.equal(calls.length, 1)
  }
})

test('a wrong account confirmation on resume leaves mail unread and cannot trigger another attempt', async t => {
  const { launch, login, wake, mail, store, calls } = setup(t, n =>
    ({ ...started, account: n === 1 ? account : named.defaultAccount }), machinesFor(named))
  const { agent_id: id } = await launch({ ...args, machine: selected })
  login(id)
  await tick()
  const event = { sourceEventId: await mail(id) }
  assert.equal((await wake.notify(id, event)).status, 'unknown')
  assert.equal((await wake.notify(id, event, { retryUnsent: true })).dispatch.duplicate, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[1][2].account, account)
  assert.equal(store.isUnreadPending(event.sourceEventId, id), true)
})

test('an ordinary notification keeps an unsent AGY refusal for an explicit wake to retry', async t => {
  const { launch, login, wake, mail, calls } = setup(t, n => {
    if (n === 2) throw new NoDaemonError('launcher', 'testing')
    return started
  })
  const { agent_id: id } = await launch(args)
  login(id)
  await tick()
  const event = { sourceEventId: await mail(id) }
  const refused = await wake.notify(id, event)
  assert.equal(refused.dispatch.code, 'launcher-offline')
  const repeated = await wake.notify(id, event)
  assert.equal(repeated.dispatch.id, refused.dispatch.id)
  assert.equal(repeated.dispatch.duplicate, true)
  assert.equal(calls.length, 2)

  const woke = await wake.notify(id, event, { retryUnsent: true })
  assert.equal(woke.status, 'started')
  assert.equal(calls[2][2].onlyIfIdle, true)
  const earlier = await wake.notify(id, event, { retryUnsent: true })
  assert.equal(earlier.dispatch.id, woke.dispatch.id)
  assert.equal(earlier.dispatch.duplicate, true)
  assert.equal(calls.length, 3)
})

test('mail committed after the login inbox check and a repeated wake share a single dispatch, even on a mismatch', async t => {
  const { launch, login, store, mail, calls, wake } = setup(t, n => n === 1 ? started : { ...started, conversationId: randomUUID() })
  const { agent_id: id } = await launch(args)
  const reservation = store.getAgent(id)
  assert.equal(reservation.metadata.agy_launch.conversationId, undefined)
  login(id)
  await tick()
  assert.equal(calls.length, 1)
  const eventId = await mail(id)
  const route = await wake.route(id)
  assert.equal(route.problem, null)
  const [a, b] = await Promise.all([1, 2].map(() => wake.notify(id, { sourceEventId: eventId })))
  assert.equal(a.status, 'unknown')
  assert.equal(b.status, 'unknown')
  assert.equal(a.dispatch.id, b.dispatch.id)
  assert.equal(calls.length, 2)
  assert.equal(store.isUnreadPending(eventId, id), true)
  assert.throws(() => store.updateAgentMeta(id, { agy_launch: null }), /Only the AGY launcher/)
  assert.throws(() => store.upsertAgent({ ...store.getAgent(id), metadata: [] }), /must be an object/)
  const second = await mail(id)
  store.setAgentDaemonRoute(id, machine + ':other')
  assert.match((await wake.notify(id, { sourceEventId: second })).reason, /association changed/)
  assert.throws(() => store.claimHostedDispatch({ recipientId: id, eventId: second, agyLaunch: route.launch,
    routeKey: 'test', mode: 'cli' }), /route changed/)
  assert.equal(calls.length, 2)
})

test('a slow AGY resume does not hold a group message for another workspace on the same launcher', async t => {
  const slow = Promise.withResolvers()
  const { launch, login, mail, wake, store, calls } = setup(t, (n, daemon, method, params) => {
    if (!params.conversationId) return { ...started, conversationId: randomUUID() }
    if (n === 3) return slow.promise
    return { ...started, conversationId: params.conversationId }
  })
  const ids = []
  for (const name of ['first', 'second']) {
    const { agent_id: id } = await launch({ ...args, name, operationId: randomUUID() })
    login(id)
    ids.push(id)
  }
  await tick()
  const eventId = await mail(ids)
  const requests = await Promise.all(ids.map(async to => ({
    to, agyWorkspace: (await wake.route(to)).launch.workspaceId, source: { sourceEventId: eventId },
  })))
  const dispatch = () => dispatchOffBrokerWakes(requests, (id, text, asker, traceId, source) => wake.notify(id, source))
  const pending = dispatch()
  await tick()
  const receipts = () => store.getEventById(eventId).metadata.hosted_dispatch
  const before = receipts()
  slow.resolve({ state: 'unknown', reason: 'provider-turn-unconfirmed' })
  const failures = await pending
  assert.equal(before[ids[0]].state, 'dispatching')
  assert.equal(before[ids[1]]?.state, 'started', 'second workspace waited for the first')
  assert.deepEqual([...failures.keys()], [ids[0]])
  assert.match(failures.get(ids[0]).reason, /provider-turn-unconfirmed/)
  assert.equal(receipts()[ids[0]].state, 'unknown')
  await dispatch()
  assert.equal(calls.length, 4, 'two launches, two resumes, no replay')
  assert.ok(ids.every(id => store.isUnreadPending(eventId, id)))
})

test('same-workspace attempts and other hosted transports retain their own order', async () => {
  const gate = Promise.withResolvers()
  const starts = []
  const pending = dispatchOffBrokerWakes([
    { to: 'a', agyWorkspace: 'same' }, { to: 'b', agyWorkspace: 'same' },
    { to: 'c' }, { to: 'd' },
  ], async to => {
    starts.push(to)
    if (to === 'a' || to === 'c') await gate.promise
    return { ok: true }
  })
  await tick()
  const before = [...starts]
  gate.resolve()
  await pending
  assert.deepEqual(before, ['a', 'c'])
  assert.ok(starts.indexOf('b') > starts.indexOf('a'))
  assert.ok(starts.indexOf('d') > starts.indexOf('c'))
})

const dailyLimit = { state: 'refused', reason: 'daily-limit', refusedAt: '2027-01-01T01:20:26.122Z' }
const reset = /Google's daily limit.*3 a\.m\. EST on January 1.*midnight Pacific/

test('the daily limit fails a new start promptly and gives the next Pacific midnight in Eastern time', async t => {
  const { launch, store, reports, mailboxes } = setup(t, () => dailyLimit)
  const pending = await launch(args)
  await tick()
  const status = await buildSpawnMailboxStatus(mailboxes.get(pending.mailbox_id))
  assert.equal(status.status, 'failed')
  assert.match(status.error, reset)
  assert.ok(store.getAgent(pending.agent_id).dead)
  assert.equal(reports.length, 1)
  for (const [refusedAt, expected] of [
    ['2027-01-01T08:00:00Z', /3 a\.m\. EST on January 2/],
    ['2027-07-01T06:59:59Z', /3 a\.m\. EDT on July 1/],
    ['2027-03-14T07:59:59Z', /4 a\.m\. EDT on March 14/],
    ['2027-11-07T06:59:59Z', /2 a\.m\. EST on November 7/],
  ]) {
    const start = agyProcessStart(async () => ({ ...dailyLimit, refusedAt }))
    assert.match((await start(config)).reason, expected)
  }
})

test('a daily limit on a wake or follow-up leaves mail unread without retries, including after restart', async t => {
  for (const first of [true, false]) {
    const { launch, login, store, mail, wake, calls, timers, told } = setup(t, n =>
      n === 1 ? started : !first && n === 2 ? { state: 'unknown' } : dailyLimit)
    const { agent_id: id } = await launch(args)
    login(id)
    await tick()
    const eventId = await mail(id)
    const source = { sourceEventId: eventId }
    const failures = await dispatchOffBrokerWakes([{ to: id, source }], () => wake.notify(id, source))
    if (first) {
      assert.match(failures.get(id).reason, reset)
      assert.match((await wake.notify(id, source, { retryUnsent: true })).reason, reset)
    } else {
      timers.shift()()
      await tick()
      assert.match(told[0][1], reset)
    }
    assert.equal(store.getAgent(id).metadata.agy_launch.conversationId, conversationId)
    assert.ok(await store.isUnreadPending(eventId, id))
    assert.equal(calls.length, first ? 2 : 3)
    assert.equal(timers.length, 0)
    await createCloudMachineWake({ machines: legacy, fleetStore: store, startAgy: async () => started,
      tell: async () => {}, setTimer: fn => { timers.push(fn) } }).resumeFollowing()
    assert.equal(timers.length, 0)
  }
})

test('a daily limit on an explicit wake stops the pending offline follow-up for that mail', async t => {
  const { launch, login, mail, wake, calls, timers } = setup(t, n => {
    if (n === 2) throw new NoDaemonError('launcher', 'testing')
    return n === 1 ? started : dailyLimit
  })
  const { agent_id: id } = await launch(args)
  login(id)
  await tick()
  const source = { sourceEventId: await mail(id) }
  assert.equal((await wake.notify(id, source)).dispatch.code, 'launcher-offline')
  assert.match((await wake.notify(id, source, { retryUnsent: true })).reason, reset)
  timers.shift()()
  await tick()
  assert.equal(calls.length, 3)
  assert.equal(timers.length, 0)
})

test('only a pre-send failure or explicit refusal frees the name. A disconnect after send holds it', async t => {
  const receipts = {
    refusal: { state: 'refused', reason: 'project-not-approved' },
    preSpawn: { state: 'refused', reason: 'client-spawn-failed' },
    withClient: { state: 'unknown', reason: 'launcher-failed' },
    projectMismatch: { state: 'unknown', reason: 'provider-project-mismatch', output: 'private-provider-output' },
    projectUnverified: { state: 'unknown', reason: 'provider-project-unverified', output: 'private-provider-output' },
    unrecognized: { state: 'unknown', reason: 'provider-project-mismatch: private-provider-output' },
  }
  for (const scenario of ['offline', ...Object.keys(receipts), 'disconnect', 'timeout']) {
    const pendingRpcs = new Map(), daemonConnections = new Map(), sent = []
    const rpc = createDaemonRpcSender({ daemonConnections, pendingRpcs })
    if (scenario !== 'offline') daemonConnections.set(daemonKey, { readyState: 1, send: data => sent.push(JSON.parse(data)) })
    const { launch, store, calls, reports } = setup(t, (_, ...args) => rpc.attempt(...args))
    const { agent_id: id } = await launch(args)
    const receipt = receipts[scenario]
    if (receipt) pendingRpcs.get(sent[0].id).resolve(receipt)
    if (scenario === 'disconnect' || scenario === 'timeout') {
      rejectMatchingWsRequests(pendingRpcs, entry => entry.machine_id === 'launcher' && entry.env_name === 'testing',
        () => Object.assign(new Error('secret'), { code: scenario === 'disconnect' ? 'NO_DAEMON' : 'RPC_DEADLINE' }))
    }
    await tick()
    assert.equal(sent.length, scenario === 'offline' ? 0 : 1)
    const refused = scenario === 'offline' || receipt?.state === 'refused'
    assert.equal(reports[0].status, refused ? 'failed' : 'indeterminate')
    const status = await buildSpawnMailboxStatus(reports[0])
    assert.equal(status.reason, reports[0].error)
    if (receipt && scenario !== 'unrecognized') assert.ok(reports[0].error.includes(`(${receipt.reason})`))
    if (scenario === 'unrecognized') assert.doesNotMatch(status.reason, /provider-project-mismatch/)
    assert.doesNotMatch(JSON.stringify([reports[0], status]), /secret|private-provider-output/)
    assert.equal(!!store.getAgent(id).dead, refused)
    assert.equal(store.checkNameAvailable([args.name], { asFriendlyName: true }).length, refused ? 0 : 1)
    await assert.rejects(launch(args), /unavailable|already reserved/)
    assert.equal(calls.length, 1)
  }
})

test('process success without the right login, proof or project cannot enable a route', async t => {
  for (const result of [started, { ...started, verified: false }, { ...started, projectId: randomUUID() },
    { ...started, conversationId: projectId }]) {
    const { launch, login, store, reports, calls, wake } = setup(t, () => result)
    const { agent_id: id } = await launch(args)
    if (result === started) {
      await tick()
      assert.equal(reports.length, 0)
      const row = store.getAgent(id)
      store.updateAgentMeta(id, { cloud_machine: 'other' })
      assert.throws(() => login(id), /association changed/)
      store.updateAgentMeta(id, { cloud_machine: machine })
      login(id)
      store.setAgentDaemonRoute(row.id, 'other:testing')
    } else login(id)
    await tick()
    assert.equal(reports[0].status, 'indeterminate')
    assert.equal(store.getAgent(id).metadata.agy_launch.conversationId, undefined)
    assert.equal((await wake.notify(id)).ok, false)
    assert.equal(calls.length, 1)
  }
})

test('a failed inbox turn after binding leaves a joined worker and an unread event with a separate failure', async t => {
  const { launch, login, store, mail, warnings, reports, calls, wake } = setup(t, n => n === 1 ? started : { state: 'refused' })
  const { agent_id: id } = await launch(args)
  const eventId = await mail(id, { recipient_delivery: [{ recipient: id, delivery: 'accepted' }] })
  login(id)
  await tick()
  assert.deepEqual(reports.map(r => r.status), ['completed'])
  assert.equal(store.isUnreadPending(eventId, id), true)
  assert.match(store.getEventById(eventId).metadata.recipient_delivery[0].reason, /refused/)
  assert.equal(warnings.length, 1)
  assert.equal((await wake.notify(id, { sourceEventId: eventId })).status, 'refused')
  assert.equal(calls.length, 2)
})

test('a one-shot timer reaches a cloud worker once, by its firing or by an inbox-only wake', async t => {
  const { launch, login, store, mail, calls, wake } = setup(t, () => started)
  const { agent_id: id } = await launch(args)
  login(id)
  await tick()
  const before = calls.length
  const fired = '2026-01-01T00:00:00.000Z'
  const eventId = await mail(id, { timer_fire_notified_at: fired }, 'timer')
  store.markEventUnread(eventId, id)
  const signal = { sourceEventId: eventId, timerFiring: { event_id: eventId, fired_at: fired } }
  assert.equal((await wake.notify(id, signal)).status, 'started')
  assert.equal(store.getEventById(eventId).metadata.hosted_dispatch[id].firing, `timer:${eventId}:${fired}`)
  assert.equal((await wake.notify(id, { sourceEventId: eventId })).dispatch.duplicate, true)
  assert.equal((await wake.notify(id, signal)).dispatch.duplicate, true)
  assert.equal(calls.length, before + 1)

  const readId = await mail(id, { timer_fire_notified_at: fired }, 'timer')
  store.markEventUnread(readId, id)
  store.markEventsRead(id, [readId])
  assert.equal((await wake.notify(id, { sourceEventId: readId, timerFiring: { event_id: readId, fired_at: fired } })).ok, false)
  assert.equal(calls.length, before + 1)
})

test('a later firing replaces the refusal on the same timer, including an inbox-only wake', async t => {
  const { launch, login, store, mail, calls, wake } = setup(t, n => n === 2 ? { state: 'refused' } : started)
  const { agent_id: id } = await launch(args)
  login(id)
  await tick()
  const first = '2026-01-01T00:00:00.000Z', next = '2026-01-01T00:01:00.000Z'
  const eventId = await mail(id, { repeat_seconds: 60, timer_fire_notified_at: first,
    hosted_dispatch: { 'fleet:other': { state: 'started' } } }, 'timer')
  // Timer rows are born read. Only firing makes an occurrence unread.
  store.markEventUnread(eventId, id)
  const firstSignal = { sourceEventId: eventId, timerFiring: { event_id: eventId, fired_at: first } }
  assert.equal((await wake.notify(id, firstSignal)).status, 'refused')
  assert.equal((await wake.notify(id, { sourceEventId: eventId })).dispatch.duplicate, true)
  store.replaceEventMetadata(eventId, { ...store.getEventById(eventId).metadata, timer_fire_notified_at: next })
  assert.match((await wake.notify(id, firstSignal)).reason, /no longer unread/)
  assert.equal((await wake.notify(id, { sourceEventId: eventId })).status, 'started')
  const receipts = store.getEventById(eventId).metadata.hosted_dispatch
  assert.equal(receipts[id].firing, `timer:${eventId}:${next}`)
  assert.equal(receipts[id].state, 'started')
  assert.equal(Object.hasOwn(receipts[id], 'reason'), false)
  assert.deepEqual(receipts['fleet:other'], { state: 'started' })
  assert.equal((await wake.notify(id, { ...firstSignal, timerFiring: { event_id: eventId, fired_at: next } })).dispatch.duplicate, true)
  assert.equal(calls.length, 3)
})

test('a mint on "cloud" with a Gemini model attaches its task before the login turn, and one later turn picks it up', async t => {
  const { mint, store, login, calls, mailboxes } = setup(t, call => ({ ...started, ...(call > 1 && { conversationId }) }))
  const minted = await mint({ machine: 'cloud', name: 'proof-reader', model: 'neon', effort: 'high', project: 'paper', delegate: { message: 'Read section 2' },
    launchedBy: args.launchedBy, operationId: randomUUID() })
  assert.equal(minted.assigned_name, 'proof-reader')
  assert.equal(minted.model, 'gemini-4-neon-high')
  assert.equal(minted.task_id, 'task-1')
  assert.equal(calls[0][2].model, 'gemini-4-neon-high')
  assert.doesNotMatch(JSON.stringify(calls[0]), /section 2/)
  assert.ok(store.getAgent(minted.agent_id).labels.includes('project:paper'))
  login(minted.agent_id)
  for (let i = 0; i < 50 && calls.length < 2; i++) await new Promise(done => setTimeout(done, 5))
  assert.equal(calls.length, 2, 'one more turn, for the waiting task')
  assert.equal(calls[1][2].conversationId, conversationId)
  assert.equal(mailboxes.get(minted.mailbox_id).status, 'completed')
  assert.equal(store.getAgent(minted.agent_id).metadata.project, 'paper')
})

test('a Gemini mint refuses an unknown effort, and Claude and Gemini models each find their own machine', async t => {
  const { mint, calls } = setup(t)
  const request = { machine: 'cloud', name: 'x', launchedBy: args.launchedBy, operationId: randomUUID() }
  await assert.rejects(mint({ ...request, model: 'carbon', effort: 'xhigh' }), /refused: model "carbon" has no effort "xhigh"; it has low, medium, high/)
  await assert.rejects(mint({ ...request, model: 'gemini-4-neon-low', effort: 'high' }), /already names its effort/)
  await assert.rejects(mint({ ...request, model: 'opus' }), /no cloud machine in server\.yaml has a launch routine/)
  assert.equal(calls.length, 0)
  const claude = { provider: 'claude', accountContext: '/a', launch: { routineId: 'trig_a', tokenEnv: 'TLDA_LAUNCH_TOKEN' } }
  const both = { ...legacy, 'claude-cloud-a': claude }
  assert.equal(resolveCloudMachine(both, 'cloud'), 'claude-cloud-a')
  assert.equal(resolveCloudMachine(both, 'cloud', 'helium'), machine)
  assert.equal(resolveCloudMachine(both, 'cloud', 'opus'), 'claude-cloud-a')
  assert.equal(geminiCloudOffer(both, () => false), null)
  const offer = geminiCloudOffer(both, key => key === daemonKey)
  assert.deepEqual(offer.models.find(model => model.alias === 'neon').efforts, ['low', 'medium', 'high', 'xhigh'])
  assert.equal(offer.models.length, 4)
  assert.doesNotMatch(JSON.stringify(geminiCloudOffer(machinesFor(named), () => true)), /author/, 'account names stay out of it')
})

test('a verified busy refusal signals work and leaves the message unread for an idle follow-up', async t => {
  const busy = { state: 'refused', reason: 'conversation-busy', conversationId }
  const { launch, login, mail, wake, store, timers, calls, observations } = setup(t, n => n === 1 ? started
    : n === 2 ? { ...busy, providerState: 'working' } : n === 3 ? { ...busy, providerState: 'tool_use' } : started)
  const { agent_id: id } = await launch(args)
  login(id)
  await tick()
  const eventId = await mail(id)
  const result = await wake.notify(id, { sourceEventId: eventId })
  assert.equal(result.status, 'refused')
  assert.equal(result.delivered, false)
  assert.match(result.reason, /No inbox prompt was submitted/)
  assert.ok(!JSON.stringify(result).includes(conversationId))
  const receipt = [id, { workspaceId: calls[0][2].workspaceId, conversationId }]
  assert.deepEqual(observations, [receipt])
  await timers.shift()()
  assert.deepEqual(observations, [receipt, receipt])
  assert.ok(await store.isUnreadPending(eventId, id))
  await timers.shift()()
  assert.equal(calls[3][2].onlyIfIdle, true)
  assert.equal(calls[3][2].conversationId, conversationId)
  assert.equal(observations.length, 2)
})

test('blocked, unverified, legacy and mismatched refusals do not show a worker as active', async () => {
  const workspaceId = randomUUID()
  const busy = { state: 'refused', reason: 'conversation-busy' }
  for (const result of [busy, { ...busy, conversationId, providerState: 'waiting' },
    { ...busy, conversationId: randomUUID(), providerState: 'working' },
    { ...busy, providerState: 'working' },
    { state: 'unknown', reason: 'provider-release-unverified', conversationId, providerState: 'working' }]) {
    const start = agyProcessStart(async () => result, () => assert.fail('unexpected working observation'))
    const response = await start({ ...config, workspaceId, conversationId }, randomUUID())
    assert.equal(response.state, result.state)
  }
})

test('a Gemini agent with unknown turn status still gets mail through its saved conversation', async t => {
  const { launch, login, mail, wake, store, calls } = setup(t)
  const { agent_id: id } = await launch(args)
  login(id)
  await tick()
  store.refreshAgentLiveness(id, { kind: 'ai', status: 'hibernating',
    evidence: { liveness: 'dead', liveness_source: 'cloud-mcp-disconnected' } })
  assert.equal(fleetRosterStatus(store.getAgent(id)), 'unknown')
  const result = await wake.notify(id, { sourceEventId: await mail(id) })
  assert.equal(result.status, 'started')
  assert.equal(calls.length, 2)
  assert.equal(calls[1][2].conversationId, conversationId)
})

test('an unread message gets a further turn on the same conversation, asked for only if it is idle, also after a restart', async t => {
  const { launch, login, mail, wake, store, calls, timers } = setup(t, n => n === 1 ? started : n === 2 ? { state: 'unknown', reason: 'provider-turn-unconfirmed' } : started)
  const { agent_id: id } = await launch(args)
  login(id)
  await tick()
  const eventId = await mail(id)
  await wake.notify(id, { sourceEventId: eventId })
  assert.equal(Object.hasOwn(calls[1][2], 'onlyIfIdle'), false, 'the first attempt is as before')
  assert.equal(timers.length, 1)
  timers.shift()()
  await tick()
  assert.equal(calls.length, 3)
  assert.equal(calls[2][2].onlyIfIdle, true)
  assert.equal(calls[2][2].conversationId, conversationId)
  assert.equal(store.getEventById(eventId).metadata.hosted_dispatch[id].state, 'unknown', 'the claimed attempt keeps its own record')
  const later = []
  await createCloudMachineWake({ machines: legacy, fleetStore: store, startAgy: async () => started, tell: async () => {}, setTimer: fn => { later.push(fn) } }).resumeFollowing()
  assert.equal(later.length, 1)
})
