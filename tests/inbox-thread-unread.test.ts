import assert from 'node:assert/strict'
import test from 'node:test'
import { fleetParticipantResolver } from '../src/fleet/participant-resolver'
import { inboxDmLabel, inboxThreadBuckets, withEarlierQuestions } from '../src/fleet/inbox-threads'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'

const agents = [
  { id: 'fleet:skip', friendly_name: 'skip', labels: [] },
  { id: 'fleet:chief', friendly_name: 'chief', labels: [] },
  { id: 'fleet:writer', friendly_name: 'writer', labels: [] },
]
const resolve = fleetParticipantResolver(agents, 'fleet:skip', 'skip')
const chat = (id: number, from: string, recipients: string[], read?: boolean) =>
  ({ id, type: 'chat', from, recipients, timestamp: `2026-10-25T05:00:0${id}Z`, ...(read === undefined ? {} : { read }) })

test('older questions stay in the right conversation and live answers supersede the opening read', () => {
  const q = (id: number, from: string) => ({ id, from, type: 'terminal_attention', timestamp: new Date(id * 1000).toISOString() })
  const earlier = [q(1, 'A'), q(2, 'B'), q(4, 'B')]
  const answered = { ...q(2, 'B'), _dbId: 2, _promptResponse: 'approved' }
  const live = [answered, q(3, 'A')]
  assert.deepEqual(withEarlierQuestions(live, earlier), [earlier[0], ...live, earlier[2]])
  assert.deepEqual(withEarlierQuestions([answered], earlier, new Set(['B'])), [answered, earlier[2]])
  assert.deepEqual(withEarlierQuestions([], earlier, new Set(['C'])), [])
})

test('each thread counts its unread messages to me', () => {
  const events = [
    chat(1, 'fleet:chief', ['fleet:skip'], true),
    chat(2, 'fleet:chief', ['fleet:skip'], false),
    chat(3, 'fleet:chief', ['fleet:skip']),             // a live arrival carries no read state yet
    chat(4, 'fleet:skip', ['fleet:chief']),             // my own message is never unread
    chat(5, 'fleet:writer', ['fleet:skip'], true),
  ]
  const { byPartner, unreadByPartner } = inboxThreadBuckets(events, resolve, 'fleet:skip')
  assert.deepEqual([...byPartner.keys()].sort(), ['fleet:chief', 'fleet:writer'])
  assert.equal(byPartner.get('fleet:chief')!.length, 4)
  assert.equal(unreadByPartner.get('fleet:chief'), 2)
  assert.equal(unreadByPartner.get('fleet:writer') || 0, 0)
})

test('a message counts as read once its row says so', () => {
  const before = inboxThreadBuckets([chat(1, 'fleet:chief', ['fleet:skip'], false)], resolve, 'fleet:skip')
  const after = inboxThreadBuckets([chat(1, 'fleet:chief', ['fleet:skip'], true)], resolve, 'fleet:skip')
  assert.equal(before.unreadByPartner.get('fleet:chief'), 1)
  assert.equal(after.unreadByPartner.get('fleet:chief') || 0, 0)
})

test('only a new message to me after my last answer lights the dot', () => {
  const older = chat(1, 'fleet:chief', ['fleet:skip'])
  const answer = chat(2, 'fleet:skip', ['fleet:chief'])
  const later = chat(3, 'fleet:chief', ['fleet:skip'])
  const observed = convertChatEvent({ ...chat(4, 'fleet:chief', ['fleet:skip', 'fleet:writer']),
    metadata: JSON.stringify({ addressed_to: ['fleet:writer'] }) })
  const dots = (...rows: any[]) => [...inboxThreadBuckets(rows, resolve, 'fleet:skip').newByPartner]
  assert.deepEqual(dots(older), ['fleet:chief'])
  assert.deepEqual(dots(answer, older, observed), [])
  assert.deepEqual(dots(answer, older, later, observed), ['fleet:chief'])
  const read = { ...later, readers: ['fleet:skip'] }
  const after = inboxThreadBuckets([read, older, observed], resolve, 'fleet:skip')
  assert.equal(after.newByPartner.size, 0)
  assert.equal(after.unreadByPartner.get('fleet:chief'), 1)
  assert.deepEqual(after.byPartner.get('fleet:chief'), [read, older])
  assert.deepEqual(dots(later, { ...answer, timestamp: later.timestamp, id: 4 }), [])
  assert.deepEqual(dots({ ...later, type: 'terminal_attention' }), [])
})

test('a group message I have read clears my badge even while others have not read it', () => {
  // The update pushed after a read receipt is resolved without a reader, so
  // `read` there means "everyone has read it". My own read is in `readers`.
  const group = { id: 7, type: 'chat', from: 'fleet:chief', recipients: ['fleet:skip', 'fleet:writer'], timestamp: '2026-10-25T05:00:07Z' }
  const unreadByAll = inboxThreadBuckets([{ ...group, read: false, readers: [] }], resolve, 'fleet:skip')
  const readByMeOnly = inboxThreadBuckets([{ ...group, read: false, readers: ['fleet:skip'] }], resolve, 'fleet:skip')
  const readByOtherOnly = inboxThreadBuckets([{ ...group, read: false, readers: ['fleet:writer'] }], resolve, 'fleet:skip')
  assert.equal(unreadByAll.unreadByPartner.get('fleet:chief'), 1)
  assert.equal(readByMeOnly.unreadByPartner.get('fleet:chief') || 0, 0)
  assert.equal(readByOtherOnly.unreadByPartner.get('fleet:chief'), 1, "someone else's read does not clear mine")
})

test('the unread floor follows the history page, not live arrivals', async () => {
  const { olderHistoryUnloaded } = await import('../src/fleet/inbox-threads')
  // Full history loaded: the server's read ran short, so no "+".
  let older = olderHistoryUnloaded(false, { hasMore: false })
  assert.equal(older, false)
  older = olderHistoryUnloaded(older, {})                       // a live arrival
  assert.equal(older, false, 'a live arrival does not invent older history')
  // Older history remains: "+", and a live arrival does not clear it.
  older = olderHistoryUnloaded(false, { hasMore: true })
  assert.equal(older, true)
  older = olderHistoryUnloaded(older, {})
  assert.equal(older, true, 'a live arrival does not erase older history')
})

test('a failed or truncated history page leaves the floor on', async () => {
  const { olderHistoryUnloaded } = await import('../src/fleet/inbox-threads')
  assert.equal(olderHistoryUnloaded(false, { hasMore: false, error: 'history query failed' }), true)
  assert.equal(olderHistoryUnloaded(false, { hasMore: false, truncated: true }), true)
  assert.equal(olderHistoryUnloaded(true, { reason: 'update' } as never), true, 'an update keeps it')
})

test('an opened thread asks by name, except the app itself, which is asked for by id', () => {
  assert.equal(inboxDmLabel('fleet:chief', 'chief'), 'chief')
  assert.equal(inboxDmLabel('fleet:nameless', undefined), 'fleet:nameless')
  assert.equal(inboxDmLabel('fleet:tlda', 'tlda'), 'fleet:tlda')
})
