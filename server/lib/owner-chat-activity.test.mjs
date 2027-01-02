import assert from 'node:assert/strict'
import test from 'node:test'

import { activityEventMessage } from '../../agent-runtime/activity-send.mjs'
import { parseCodexRecord } from '../../agent-runtime/codex-activity.mjs'
import { createActivityExtractor } from '../../agent-runtime/jsonl-event-extract.mjs'
import { buildDaemonActivityRecord } from './daemon-activity-ingest.mjs'
import { createFilterSubscriptions } from './filter-subscriptions.mjs'
import { ownerActivityHiddenIdsFor } from './fleet-history.mjs'
import { FleetStore } from './fleet-store.mjs'

test('owner chat uses addressed messages since the last close across live delivery and history pages', async t => {
  const owner = 'fleet:reader'
  const agent = 'fleet:worker'
  const peer = 'fleet:peer'
  const store = new FleetStore(':memory:', { taskDoc: false })
  t.after(() => store.close())
  for (const id of [owner, agent, peer]) store.upsertAgent({ id, friendly_name: id.slice(6), human: id !== agent })
  const timestamp = '2027-01-02T09:03:00.000Z'
  const otherTime = '2027-01-02T09:03:01.000Z'
  const insert = async (type, from, to, text, metadata) => (await store.insertEventRecord({ type, from, to, text, metadata, timestamp, unread: type !== 'activity' }, { notify: false })).id
  const close = text => insert('activity', agent, agent, text, { tool: '_text', textPhase: 'close' })
  const chat = (from, to, text, metadata) => insert('chat', from, to, text, metadata)
  const unsolicited = await close('Agent work ends')
  await chat(owner, agent, 'Question arrived while working')
  const progress = await insert('activity', agent, agent, 'Working through it', { tool: '_text', textPhase: 'progress' })
  await insert('activity', agent, agent, 'Read the source', { tool: 'Read' })
  const answer = await close('The answer')
  const nextQuestion = await chat(owner, agent, 'Another question')
  const explicit = await chat(agent, owner, 'Answer sent through chat')
  const duplicate = await close('The same answer in the terminal')
  const watched = await chat(owner, peer, 'Message to another reader')
  store.db.prepare('INSERT INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 1)').run(watched, agent, timestamp)
  const subscribed = await close('Read a subscription instead')
  await insert('timer', owner, agent, 'Reminder')
  const afterTimer = await close('Finished the reminder')
  await store.share({ type: 'chat', from: owner, to: agent, text: 'Later question', timestamp: otherTime })

  const subs = createFilterSubscriptions({
    getAgentsByIds: ids => store.getAgentsByIds(ids),
    loadMembershipSpans: (labels, bounds) => store.filterMembershipSpans(labels, bounds),
    ownerId: owner,
    ownerActivityHiddenIds: ownerActivityHiddenIdsFor(store),
  })
  const filter = [[['dm', agent]]]
  subs.subscribe({}, 'owner', filter, { humanId: owner })
  subs.subscribe({}, 'peer', filter, { humanId: peer })
  for (const id of [unsolicited, duplicate, subscribed, afterTimer]) {
    const event = store.getEventById(id)
    assert.deepEqual((await subs.match(event)).map(hit => hit.subId), ['peer'], event.text)
  }
  for (const id of [answer, progress]) {
    assert.deepEqual((await subs.match(store.getEventById(id))).map(hit => hit.subId), ['owner', 'peer'])
  }
  assert.deepEqual((await subs.match(store.getEventById(explicit))).map(hit => hit.subId), ['owner'])

  const queryPage = bounds => store.queryChatHistoryBlocks({ ...bounds, order: 'desc', continuation: true })
  const page = await subs.history(filter, { humanId: owner, limit: 1, before: timestamp, beforeId: nextQuestion, queryPage })
  assert.deepEqual(page.events.map(row => row.id), [answer], 'the question is older than the only row on the page')
  const history = await subs.history(filter, { humanId: owner, limit: 50, queryPage })
  assert.ok(history.events.some(row => row.id === explicit))
  for (const id of [unsolicited, duplicate, subscribed, afterTimer]) {
    assert.ok(!history.events.some(row => row.id === id))
    assert.equal(store.getEventById(id).type, 'activity')
    assert.deepEqual(store.getEventById(id).recipients, [agent])
  }
})

test('the Codex phase survives extraction, daemon transport and storage', () => {
  const extract = createActivityExtractor()
  for (const [phase, expected] of [['commentary', 'progress'], ['final_answer', 'close']]) {
    const record = parseCodexRecord({ type: 'response_item', timestamp: '2027-01-02T09:03:00Z', payload: {
      type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text: 'Some text' }],
    } })
    const [activity] = extract.extractActivityEvents([record])
    assert.equal(buildDaemonActivityRecord(activityEventMessage('fleet:worker', activity)).metadata.textPhase, expected)
  }
})
