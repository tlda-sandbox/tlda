import assert from 'node:assert/strict'
import test from 'node:test'

import { createInboxPresence } from './presence-context.mjs'

const ownerId = 'fleet:skip'
const agentId = 'fleet:a'
const nowMs = Date.parse('2027-01-02T09:00:00Z')

function chat({ age = 5000, ...fields } = {}) {
  return { type: 'chat', from: ownerId, recipients: [agentId], text: 'Hello', timestamp: new Date(nowMs - age).toISOString(), ...fields }
}

function inboxPresence({ here = true } = {}) {
  return createInboxPresence({
    ownerId,
    ownerName: 'Skip',
    isHere: () => here,
    presenceSince: () => Date.parse('2027-01-02T08:47:00Z'),
    viewingFor: () => ({ doc: 'deck', page: 3, chatTargetsInView: [agentId], lastInputAt: nowMs - 60_000, updatedAt: nowMs - 8000 }),
    now: () => nowMs,
  })
}

test('only the newest recent direct owner chat on a page carries presence', () => {
  const messages = [chat({ age: 60_000 }), chat(), chat({ from: 'fleet:peer' })]
  const rows = inboxPresence()(messages, agentId)
  assert.equal(rows[1].ownerPresence, '[presence] Skip is here (browser open), viewing deck p3; chat with you in view; last input 60 s ago, reported 8 s ago.')
  assert.equal(rows[0], messages[0])
  assert.equal(rows[2], messages[2])
  assert.equal(messages[1].ownerPresence, undefined)
})

test('timers, agent messages, subscription deliveries and old owner mail carry no presence', () => {
  const messages = [
    chat({ age: 30 * 60_000 + 1 }),
    chat({ age: -1 }),
    chat({ type: 'timer' }),
    chat({ from: 'fleet:peer' }),
    chat({ metadata: { addressed_to: ['fleet:other'] } }),
  ]
  assert.equal(inboxPresence()(messages, agentId), messages)
  assert.equal(inboxPresence()(messages, ownerId), messages)
})

test('an away owner has no stale viewing information in the message', () => {
  const rows = inboxPresence({ here: false })([chat({ age: 30 * 60_000 })], agentId)
  assert.equal(rows[0].ownerPresence, '[presence] Skip is away (no app connection since 08:47 UTC).')
})
