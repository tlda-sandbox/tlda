import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { MailboxLibrarian } from '../../shared/mailbox-librarian.ts'
import { SpawnLibrarian } from '../../shared/spawn-librarian.ts'
import { validateCloudMachinesConfig } from '../../shared/cloud-session-identity.mjs'
import { rejectMatchingWsRequests } from '../../shared/fleet-transport.mjs'
import { agyProcessStart, createAgyCloudLaunch } from './agy-cloud.mjs'
import { createCloudJoin } from './cloud-join.mjs'
import { createCloudLaunch } from './cloud-launch.mjs'
import { createCloudMachineWake } from './cloud-machine-wake.mjs'
import { createDaemonRpcSender } from './spawn-launch-rpc.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-agy-cloud-'))
process.env.TLDA_CONFIG_DIR = root
after(() => rmSync(root, { recursive: true, force: true }))
const { FleetStore } = await import('./fleet-store.mjs')
const projectId = randomUUID()
const conversationId = randomUUID()
const machine = 'cloud-test'
const daemonKey = 'launcher:testing'
const config = { daemonKey, projectId }
const machines = { [machine]: { provider: 'agy', launch: config } }
const started = { state: 'started', verified: true, projectId, conversationId }
const args = { machine, name: 'cloud-worker', operationId: randomUUID(), launchedBy: 'fleet:author' }

function setup(t, run = () => started) {
  const store = new FleetStore(join(root, randomUUID() + '.db'), { taskDoc: false })
  t.after(() => store.close())
  const calls = [], reports = [], warnings = []
  const mailboxes = new MailboxLibrarian()
  const spawns = new SpawnLibrarian({ loginDeadlineMs: 1000 })
  const cloudJoin = createCloudJoin({ machines, fleetStore: store })
  const start = agyProcessStart(async (...request) => { calls.push(request); return run(calls.length, ...request) })
  const wake = createCloudMachineWake({ machines, fleetStore: store, startAgy: start })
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
  return { store, launch, login, mail, calls, reports, warnings, wake, cloudJoin, mailboxes }
}

test('AGY launch is opt-in, project-specific, and cannot forward instructions or choose its own daemon', async t => {
  assert.equal(validateCloudMachinesConfig(machines), machines)
  for (const launch of [{}, { ...config, model: 'other' }, { ...config, projectId: 'name' },
    { ...config, daemonKey: machine + ':cloud' }, { ...config, daemonKey: 'host' }]) {
    assert.throws(() => validateCloudMachinesConfig({ [machine]: { provider: 'agy', launch } }), /launch/)
  }
  const { launch, calls, store, cloudJoin, wake } = setup(t)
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

test('only a pre-send failure or explicit refusal frees the name. A disconnect after send holds it', async t => {
  const receipts = {
    refusal: { state: 'refused', reason: 'project-not-approved' },
    preSpawn: { state: 'refused', reason: 'client-spawn-failed' },
    withClient: { state: 'unknown', reason: 'launcher-failed' },
    unrecognized: { state: 'unknown', reason: 'private-provider-output' },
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
    if (receipt && scenario !== 'unrecognized') assert.ok(reports[0].error.includes(`(${receipt.reason})`))
    assert.doesNotMatch(reports[0].error, /secret|private-provider-output/)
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
