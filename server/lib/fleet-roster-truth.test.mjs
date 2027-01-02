import assert from 'node:assert/strict'
import test from 'node:test'

import { fleetRosterStatus, observeRosterChannelHealth, summarizeFleetRosterTruth } from './fleet-roster-truth.mjs'
import { fleetTableLabelsForAgent, fleetTableRow, readFleetRoster } from './fleet-roster-page.mjs'
import { createAgentRuntimeStatusStore } from './agent-runtime-status.mjs'
import { isRuntimeWaitingAtStartup } from '../../shared/fleet-runtime-status.mjs'

test('startup waiting is projected for a live process until a later ready or exit observation', () => {
  const agent = { id: 'fleet:waiting' }
  const runtime = createAgentRuntimeStatusStore({ now: () => 40_000 })
  const view = () => ({ ...agent, runtime_status: runtime.project(agent) })
  runtime.markAlive(agent.id, 'daemon', { atMs: 1_000 })
  assert.equal(runtime.updateStartupWaiting(agent.id, true, 16_000), true)
  runtime.markAlive(agent.id, 'daemon', { atMs: 17_000 })
  assert.equal(isRuntimeWaitingAtStartup(view()), true)
  assert.deepEqual(runtime.aliveAgentIds(), [agent.id])
  assert.equal(runtime.updateStartupWaiting(agent.id, false, 15_000), false)
  assert.equal(isRuntimeWaitingAtStartup(view()), true)
  assert.equal(runtime.updateStartupWaiting(agent.id, false, 20_000), true)
  assert.equal(isRuntimeWaitingAtStartup(view()), false)
  assert.equal(view().runtime_status.evidence.startup_wait_cleared_at, new Date(20_000).toISOString())
  assert.equal(runtime.updateStartupWaiting(agent.id, true, 16_000), false)
  assert.equal(runtime.updateStartupWaiting(agent.id, true, 32_000), true)
  runtime.markNotAlive(agent.id, 'daemon', { atMs: 38_000 })
  assert.equal(isRuntimeWaitingAtStartup(view()), false)
  assert.equal(runtime.updateStartupWaiting(agent.id, true, 32_000), false)
})

test('a 500-row roster observes only awake agents, with at most eight reads in flight', async () => {
  const rows = Array.from({ length: 500 }, (_, id) => ({ id, status: id < 32 ? 'awake' : 'hibernating' }))
  rows[32] = { id: 32, status: 'awake', human: true }
  rows[33] = { id: 33, status: 'awake', pending: true }
  let active = 0, peak = 0
  const read = []
  await observeRosterChannelHealth(rows, async row => {
    read.push(row.id)
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setTimeout(resolve, 1))
    active--
    return { symptom: 'no-channel', observed_at: '2026-11-16T00:00:00Z' }
  })
  assert.equal(peak, 8)
  assert.deepEqual(read, Array.from({ length: 32 }, (_, id) => id))
  assert.ok(rows.slice(32).every(row => row.channel_health === null))
})

test('a cancelled roster stops scheduling channel observations', async () => {
  const controller = new AbortController()
  let reads = 0
  await observeRosterChannelHealth(Array.from({ length: 500 }, () => ({ status: 'awake' })), async () => {
    reads++
    controller.abort()
    return null
  }, { signal: controller.signal })
  assert.equal(reads, 1)
})

test('unknown liveness is displayed and counted separately from a confirmed absent process', () => {
  const observed = '2026-10-21T18:40:00.000Z'
  const unknown = { id: 'fleet:unknown', runtime_status: { kind: 'ai', status: 'hibernating', reason: 'no-current-positive-runtime-evidence', evidence: { liveness: 'unknown', liveness_reason: 'daemon has not reported process state', liveness_at: observed } } }
  const absent = { id: 'fleet:absent', runtime_status: { kind: 'ai', status: 'hibernating', evidence: { liveness: 'dead', liveness_at: observed } } }
  const noEvidence = { id: 'fleet:no-evidence' }
  const result = summarizeFleetRosterTruth({ roster: [unknown, absent, noEvidence], now: Date.parse('2026-10-21T19:00:00.000Z') })
  assert.deepEqual(result.agents.map(row => row.status), ['unknown', 'hibernating', 'unknown'])
  assert.equal(result.totals.unknown, 2)
  assert.equal(result.totals.hibernating, 1)
  assert.equal(result.agents[0].runtime_status.evidence.liveness_reason, 'daemon has not reported process state')
  assert.equal(result.agents[0].runtime_status.evidence.liveness_at, observed)
  assert.equal(result.agents[2].runtime_status, null)
  assert.ok(fleetTableLabelsForAgent(unknown).includes('unknown'))
  assert.ok(!fleetTableLabelsForAgent(unknown).includes('hibernating'))
  assert.ok(fleetTableLabelsForAgent(absent).includes('hibernating'))
})

test('fleet table rows expose bot category without duplicating friendly name as a label', () => {
  const result = summarizeFleetRosterTruth({
    roster: [{
      id: 'fleet:todd',
      friendly_name: 'todd',
      labels: ['bot'],
      last_seen: '2026-08-06T19:00:00.000Z',
      metadata: { model: 'todd', kind: 'bot' },
      runtime_status: { kind: 'ai', status: 'awake' },
    }],
    now: new Date('2026-08-06T19:01:00.000Z').getTime(),
  })

  assert.deepEqual(result.agents[0].labels, ['bot'])
  assert.equal(result.agents[0].name, 'todd')
  assert.equal(result.agents[0].model, 'todd')
})

test('fleet table rows retain human identity used by automation consumers', () => {
  const result = summarizeFleetRosterTruth({
    roster: [{
      id: 'fleet:skip',
      friendly_name: 'skip',
      human: true,
      runtime_status: { kind: 'human', status: 'here' },
    }],
  })

  assert.equal(result.agents[0].human, true)
})

test('fleet table rows retain native subagent parent identity used by lifecycle automation', () => {
  const result = summarizeFleetRosterTruth({
    roster: [{
      id: 'fleet:child',
      friendly_name: 'chief:child',
      parent_agent_id: 'fleet:chief',
      runtime_status: { kind: 'ai', status: 'awake' },
    }],
  })

  assert.equal(result.agents[0].parent_agent_id, 'fleet:chief')
})

test('fleet table resolves a retired model alias to the current name in rows and counts', () => {
  const result = summarizeFleetRosterTruth({
    roster: [
      { id: 'fleet:old', friendly_name: 'old', metadata: { model: 'muse-meta' }, runtime_status: { kind: 'ai', status: 'awake' } },
      { id: 'fleet:new', friendly_name: 'new', metadata: { model: 'muse' }, runtime_status: { kind: 'ai', status: 'awake' } },
    ],
  })

  assert.equal(result.agents[0].model, 'muse')
  assert.equal(result.agents[1].model, 'muse')
  assert.deepEqual(result.summary.models, [{ value: 'muse', count: 2 }])
})

test('a saved Gemini conversation is a wake route, not evidence that the last turn stopped', () => {
  const quiet = { kind: 'ai', status: 'hibernating', evidence: { liveness: 'unknown' } }
  const status = (metadata, runtime_status = quiet) => fleetRosterStatus({ id: 'fleet:c', metadata, runtime_status })
  const gemini = { cloud_session_provider: 'agy', cloud_session_id: 'w', cloud_machine: 'agy' }
  assert.equal(status({ ...gemini, agy_launch: { conversationId: 'c' } }), 'unknown')
  assert.equal(status({ ...gemini, agy_launch: { conversationId: 'c' } }, { kind: 'ai', status: 'awake', evidence: { liveness: 'alive' } }), 'awake')
  assert.equal(status(gemini), 'unknown')
  assert.equal(status({ cloud_session_id: 'session_a', cloud_machine: 'claude-cloud-a' }), 'hibernating')
  assert.equal(status({}), 'unknown')
})

test('after a one-shot Gemini call, roster rows, counts and filters agree on unknown', async () => {
  const runtime = createAgentRuntimeStatusStore()
  const gemini = { id: 'fleet:g', metadata: { cloud_session_provider: 'agy', cloud_machine: 'gemini',
    cloud_session_id: 'workspace', agy_launch: { conversationId: 'saved' } } }
  const claude = { id: 'fleet:c', metadata: { cloud_machine: 'claude-cloud', cloud_session_id: 'session_a' } }
  const store = { getFleetTableSnapshot: () => ({
    roster: [gemini, claude].map(agent => ({ ...fleetTableRow(agent), runtime_status: runtime.project(agent) })),
  }) }
  const ids = async filter => (await readFleetRoster(store, { filter })).agents.map(row => row.id).sort()
  for (const agent of [gemini, claude]) runtime.markAlive(agent.id, 'cloud-mcp-connected')
  assert.deepEqual(await ids('awake'), [claude.id, gemini.id])
  for (const agent of [gemini, claude]) {
    runtime.markNotAlive(agent.id, 'cloud-mcp-disconnected', { reason: 'cloud-mcp-socket-closed' })
  }
  const page = await readFleetRoster(store, { filter: gemini.id })
  assert.equal(page.agents[0].status, 'unknown')
  assert.equal(page.totals.unknown, 1)
  assert.equal(page.totals.hibernating, 1)
  assert.deepEqual(await ids('unknown'), [gemini.id])
  assert.deepEqual(await ids('hibernating'), [claude.id])
  runtime.markAlive(gemini.id, 'agy-provider-working')
  assert.deepEqual(await ids('awake'), [gemini.id])
  runtime.markNotAlive(gemini.id, 'agy-observation-expired')
  assert.deepEqual(await ids('unknown'), [gemini.id])
  runtime.markAlive(gemini.id, 'cloud-mcp-connected')
  assert.deepEqual(await ids('awake'), [gemini.id])
  runtime.markNotAlive(gemini.id, 'confirmed-process-exit')
  assert.deepEqual(await ids('hibernating'), [claude.id, gemini.id])
  assert.equal(fleetRosterStatus({ ...gemini, dead: true }), 'dead')
})
