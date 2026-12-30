// Busy-Mini hibernate RPC timeout fixes:
// 1. rpcKillSession must not block its RPC reply on a slow full-fleet
//    onSessionInventoryChanged (agentStatus.scanStatus) sweep.
// 2. agentStatus.inspectIdle skips redundant scanAgent subprocess spawns when
//    the agent is already confirmed idle, while still verifying fresh
//    transcript evidence, background work, and final pane readiness.
// 3. checkProcessExit stays bounded inside the automatic-hibernation budget.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createAgentStatus } from './agent-status.mjs'
import { createTerminalRpc } from './terminal-rpc.mjs'

const OBSERVED_TERMINAL = { id: '$41', created: 1000, serverPid: '42', panePid: '55' }

test('kill-session replies immediately without awaiting a slow full-fleet onSessionInventoryChanged scan', async () => {
  let inventoryStarted = 0
  let inventoryResolved = false
  let releaseInventory
  const slowInventory = new Promise(resolve => { releaseInventory = resolve })

  const row = { id: 'fleet:idle-1', sessionId: 'sess-1', tmuxSession: 'fleet-idle-1' }
  const rpc = createTerminalRpc({
    tmuxArgs: [],
    alivenessCache: new Map(),
    onSessionInventoryChanged: async () => {
      inventoryStarted++
      await slowInventory
      inventoryResolved = true
    },
    resolveTerminalAgent: () => row,
    validateTmuxOwner: () => true,
    guardAutomaticHibernation: async () => ({ held: false, terminal: OBSERVED_TERMINAL, runtimePid: '1234' }),
    findLiveSessionProcess: async () => null,
    execFileImpl: async () => ({ stdout: '' }),
  })

  const startedAt = Date.now()
  const result = await rpc.handlers['kill-session']({
    agent_id: 'fleet:idle-1',
    automatic_hibernation: { idle_seconds: 1200, requested_at_ms: Date.now() },
  })
  const elapsedMs = Date.now() - startedAt

  assert.equal(result.ok, true)
  assert.equal(result.hibernated, true)
  assert.equal(inventoryStarted, 1, 'inventory refresh was triggered')
  assert.equal(inventoryResolved, false, 'kill-session did not block waiting for slow full-fleet scan')
  assert.ok(elapsedMs < 2000, `expected non-blocking reply, took ${elapsedMs}ms`)

  releaseInventory()
  await slowInventory
})

test('onSessionInventoryChanged rejection never breaks or rejects the kill-session RPC reply', async () => {
  const warnings = []
  const row = { id: 'fleet:idle-2', sessionId: 'sess-2', tmuxSession: 'fleet-idle-2' }
  const rpc = createTerminalRpc({
    tmuxArgs: [],
    alivenessCache: new Map(),
    log: { warn: msg => warnings.push(msg), info() {}, error() {} },
    onSessionInventoryChanged: async () => { throw new Error('tmux busy during scanStatus') },
    resolveTerminalAgent: () => row,
    validateTmuxOwner: () => true,
    guardAutomaticHibernation: async () => ({ held: false, terminal: OBSERVED_TERMINAL, runtimePid: '1234' }),
    findLiveSessionProcess: async () => null,
    execFileImpl: async () => ({ stdout: '' }),
  })

  const result = await rpc.handlers['kill-session']({
    agent_id: 'fleet:idle-2',
    automatic_hibernation: { idle_seconds: 1200, requested_at_ms: Date.now() },
  })
  assert.equal(result.ok, true)
  assert.equal(result.hibernated, true)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(warnings.some(line => line.includes('tmux busy during scanStatus')))
})

test('inspectIdle skips redundant scanAgent captures when already confirmed idle, yet still vetoes active finalPane', async () => {
  let clock = Date.parse('2026-12-29T12:00:00.000Z')
  let paneCaptures = 0
  let proofReads = 0
  let currentPane = '────\n❯\n────\n? for shortcuts\n'
  const agent = {
    id: 'fleet:idle-fast',
    tmux_session: 'fleet-idle-fast',
    session_id: 'sess-fast',
    runtimeKind: 'claude',
    metadata: { kind: 'claude' },
  }

  const status = createAgentStatus({
    tmuxArgs: [],
    sendMsg: () => {},
    log: { info() {}, warn() {}, error() {} },
    getAgents: () => [agent],
    getAdmit: () => envelope => {
      status.consumeActivity(envelope.agentId, envelope.activity, envelope)
      return { admitted: true, activity: false }
    },
    getTranscriptEvidence: async () => {
      proofReads++
      return { held: false, binding: 'b1', completedTurnNow: true, completedAtMs: clock - 1_500_000 }
    },
    getBackgroundWork: async () => ({ openTasks: [], pastCap: [], unreadable: null, wakeupDueAtMs: null }),
    harnessForAgent: () => ({ kind: 'claude' }),
    isConnected: () => true,
    statusScanMs: 5000,
    now: () => clock,
    capturePane: async () => {
      paneCaptures++
      return { stdout: currentPane }
    },
  })

  // Establish confirmed idle state from an earlier completed turn.
  status.consumeActivity(agent.id, 'idle', {
    source: 'hook',
    atMs: clock - 1_300_000,
    idleSinceMs: clock - 1_300_000,
    ready: true,
  })

  const confirmed = await status.inspectIdle(agent.id, 1200, agent.tmux_session)
  assert.equal(confirmed.held, false)
  assert.equal(paneCaptures, 1, 'only the single finalPane capture ran (no redundant scanAgent capture)')
  assert.equal(proofReads, 1, 'only one transcript proof read ran instead of three')

  // Counterfactual: if the final pane now shows active thinking, inspectIdle still vetoes!
  currentPane = '✻ Thinking… (esc to interrupt)\n'
  const vetoed = await status.inspectIdle(agent.id, 1200, agent.tmux_session)
  assert.equal(vetoed.held, true)
  assert.equal(vetoed.reason, 'pane-not-ready')
})
