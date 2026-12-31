// An agent's row carries `usage_limit` while Claude Code's usage-limit refusal
// is the newest thing it said, read from the events it already writes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FleetStore } from './fleet-store.mjs'
import { recordLocalAccountMove } from './usage-limit-move.mjs'
import { daemonRoute } from '../../daemon/delivery-policy.mjs'

const REFUSAL = "You've hit your 5-hour limit · resets 11am (America/New_York)"

function freshStore() {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-usage-limit-'))
  const store = new FleetStore(join(dir, 'fleet.db'))
  store.upsertAgent({ id: 'fleet:limited', friendly_name: 'limited' })
  return { store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }) } }
}

const said = (store, text, timestamp, tool = '_text') => store.share({
  type: 'activity', from: 'fleet:limited', text, metadata: { tool, arg: text }, timestamp, unread: false,
})

test('the refusal as the newest event marks the agent usage-limited', async () => {
  const { store, cleanup } = freshStore()
  try {
    await said(store, 'working on it', '2026-11-24T05:00:00.000Z')
    assert.equal(store.getAgent('fleet:limited').usage_limit, null)
    await said(store, REFUSAL, '2026-11-24T05:01:00.000Z')
    assert.deepEqual(store.getAgent('fleet:limited').usage_limit, { at: '2026-11-24T05:01:00.000Z', text: REFUSAL })
    const listed = store.getAliveAgents().find(agent => agent.id === 'fleet:limited')
    assert.equal(listed.usage_limit?.text, REFUSAL, 'the roster read carries the same field')
    assert.deepEqual(store.findAgent('limited').usage_limit, listed.usage_limit, 'opening the DM by name preserves the refusal')
    assert.deepEqual(store.findAgentStored('limited').usage_limit, listed.usage_limit)
    await store.renameAgentFriendlyName('fleet:limited', 'renamed')
    assert.deepEqual(store.findAgent('limited').usage_limit, listed.usage_limit, 'the previous name resolves the same row')
    assert.deepEqual(store.findAgent('renamed').usage_limit, listed.usage_limit)
    assert.equal('usage_limit_json' in listed, false)
  } finally { cleanup() }
})

test('later real activity clears it, and so does the move lifecycle event', async () => {
  const { store, cleanup } = freshStore()
  try {
    await said(store, REFUSAL, '2026-11-24T05:01:00.000Z')
    await said(store, 'Read', '2026-11-24T05:02:00.000Z', 'Read')
    assert.equal(store.getAgent('fleet:limited').usage_limit, null)

    await said(store, REFUSAL, '2026-11-24T05:03:00.000Z')
    assert.ok(store.getAgent('fleet:limited').usage_limit)
    await store.share({ type: 'login', from: 'fleet:limited', text: 'login', timestamp: '2026-11-24T05:03:30.000Z' })
    assert.ok(store.getAgent('fleet:limited').usage_limit, 'a reconnect is not activity and does not clear it')
    await store.insertEventRecord({
      type: 'lifecycle', from: 'fleet:limited', to: 'fleet:limited', text: 'Moved to account team',
      timestamp: '2026-11-24T05:04:00.000Z', unread: false,
    }, { notify: false })
    assert.equal(store.getAgent('fleet:limited').usage_limit, null)
  } finally { cleanup() }
})

test('terminal observations preserve the refusal and its reset on a warm roster', async () => {
  const { store, cleanup } = freshStore()
  const id = 'fleet:limited'
  const roster = () => store.getAliveAgents().find(agent => agent.id === id).usage_limit
  const text = 'out of credits: ∷ Usage limit reached · set to continue automatically at 11:10pm'
  const prompt = timestamp => store.share({ type: 'terminal_attention', from: id, text, timestamp })
  try {
    assert.equal(roster(), null)
    await prompt('2026-11-24T05:00:00.000Z')
    assert.equal(roster()?.text, text)
    await said(store, REFUSAL, '2026-11-24T05:01:00.000Z')
    await prompt('2026-11-24T05:02:00.000Z')
    assert.equal(roster()?.text, REFUSAL)
    assert.deepEqual(roster(), store.getAgent(id).usage_limit)
    await store.share({ type: 'chat', from: id, to: id, text: 'Back', timestamp: '2026-11-24T05:03:00.000Z' })
    assert.equal(roster(), null)
    assert.equal(store.getAgent(id).usage_limit, null)
  } finally { cleanup() }
})

test('a local account change retires only the refusal before that wake on its owning daemon', async () => {
  const { store, cleanup } = freshStore()
  const id = 'fleet:limited'
  const daemon = 'desk:testing'
  const move = { type: 'wake-account-moved', agent_id: id, account: 'team', ts: '2026-11-24T05:02:00.000Z' }
  const roster = () => store.getAliveAgents().find(agent => agent.id === id).usage_limit
  try {
    assert.deepEqual(daemonRoute(move), { kind: 'durable', cls: 'other' })
    store.setAgentDaemonRoute(id, daemon)
    await said(store, REFUSAL, '2026-11-24T05:01:00.000Z')
    assert.equal(await recordLocalAccountMove(store, 'other:testing', move), false)
    assert.ok(roster())
    assert.equal(await recordLocalAccountMove(store, daemon, move), true)
    assert.equal(store.getAgent(id).usage_limit, null)
    assert.equal(roster(), null)
    assert.equal(await recordLocalAccountMove(store, daemon, move), false)
    await said(store, REFUSAL, '2026-11-24T05:03:00.000Z')
    assert.equal(await recordLocalAccountMove(store, daemon, move), false)
    assert.ok(roster())
    assert.deepEqual(roster(), store.getAgent(id).usage_limit)
  } finally { cleanup() }
})

test('the same words in a chat, or from a dead agent, are not a limit', async () => {
  const { store, cleanup } = freshStore()
  try {
    await store.share({ type: 'chat', from: 'fleet:limited', to: 'fleet:limited', text: REFUSAL, timestamp: '2026-11-24T05:01:00.000Z' })
    assert.equal(store.getAgent('fleet:limited').usage_limit, null)
    await said(store, REFUSAL, '2026-11-24T05:02:00.000Z')
    store.markDead('fleet:limited')
    assert.equal(store.getAgent('fleet:limited').usage_limit, null)
  } finally { cleanup() }
})
