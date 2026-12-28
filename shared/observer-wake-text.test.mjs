import test from 'node:test'
import assert from 'node:assert/strict'
import { formatAddressees, formatObserverBatchWakeText, formatObserverChatWakeText } from './observer-wake-text.mjs'

test('formatAddressees formats single, multiple, overflow, and empty lists', () => {
  assert.equal(formatAddressees(['bh-writer-b']), 'bh-writer-b')
  assert.equal(formatAddressees(['a', 'b', 'c']), 'a, b, c')
  assert.equal(formatAddressees(['a', 'b', 'c', 'd', 'e']), 'a, b, c +2 others')
  assert.equal(formatAddressees([]), 'another agent')
})

test('observer chat notice clearly separates subscribed traffic from direct inbox mail', () => {
  const text = formatObserverChatWakeText({
    fromName: 'skip',
    toNames: ['bh-writer-b'],
    eventId: 12512773,
    preview: 'opus high or xhigh idk not fking max',
  })
  assert.equal(
    text,
    '📬 [Subscription · not addressed to you] skip → bh-writer-b (id:12512773; not in your inbox — read with thread({ message_id: 12512773 })): opus high or xhigh idk not fking max',
  )
  assert.doesNotMatch(text, /Check your inbox\s*\(/i)
  assert.doesNotMatch(text, /You have a message from/i)
})

test('observer batch notice collapses single-item batch and summarizes multi-item batches', () => {
  const one = formatObserverBatchWakeText({
    fromName: 'skip',
    toNames: ['writer-a'],
    count: 1,
    latestEventId: 42,
    preview: 'hello',
  })
  assert.match(one, /^📬 \[Subscription · not addressed to you\] skip → writer-a \(id:42; not in your inbox/)
  assert.doesNotMatch(one, /Check your inbox\s*\(/i)

  const many = formatObserverBatchWakeText({
    fromName: 'skip',
    toNames: ['writer-a', 'writer-b'],
    count: 3,
    latestEventId: 99,
    preview: 'tighten section 4',
  })
  assert.equal(
    many,
    '📬 [Subscription · not addressed to you] 3 subscribed messages (latest: skip → writer-a, writer-b, id:99; not in your inbox — read with thread({ message_id: 99 })): tighten section 4',
  )
  assert.doesNotMatch(many, /Check your inbox\s*\(/i)
})
