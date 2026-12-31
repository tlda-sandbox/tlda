import test from 'node:test'
import assert from 'node:assert/strict'
import { createIdentitySocketPresence } from './identity-socket-presence.mjs'

function harness() {
  const events = []
  const timers = []
  let clock = 1000
  const record = kind => (id, at, source) => events.push(source ? [kind, id, at, source] : [kind, id, at])
  const presence = createIdentitySocketPresence({
    socketKey: '_tldaCloudSeatId',
    onPresent: record('alive'),
    onAbsent: record('gone'),
    graceMs: 60_000,
    now: () => clock,
    schedule: (fn, ms) => { const timer = { fn, due: clock + ms, cancelled: false }; timers.push(timer); return timer },
    cancel: timer => { timer.cancelled = true },
  })
  const advance = ms => {
    clock += ms
    for (const timer of timers) if (!timer.cancelled && !timer.fired && timer.due <= clock) { timer.fired = true; timer.fn() }
  }
  return { presence, events, advance }
}

test('a logged-in cloud seat is alive, and gone once its last socket has stayed closed past the grace', () => {
  const { presence, events, advance } = harness()
  const first = {}, second = {}
  presence.attach(first, 'fleet:cloud')
  presence.attach(second, 'fleet:cloud')
  assert.deepEqual(events, [['alive', 'fleet:cloud', 1000]])
  presence.detach(first)
  advance(120_000)
  assert.equal(events.length, 1, 'one socket still open keeps the seat alive')
  presence.detach(second)
  advance(59_999)
  assert.equal(events.length, 1, 'inside the grace nothing changes')
  advance(1)
  assert.deepEqual(events[1], ['gone', 'fleet:cloud', 121_000], 'gone as of when the socket closed')
})

test('a reconnect inside the grace is not a hibernation', () => {
  const { presence, events, advance } = harness()
  const before = {}
  presence.attach(before, 'fleet:cloud')
  presence.detach(before)
  advance(10_000)
  presence.attach({}, 'fleet:cloud')
  advance(120_000)
  assert.deepEqual(events, [['alive', 'fleet:cloud', 1000]])
})

test('a working observation refreshes the last close without creating a socket', () => {
  const { presence, events, advance } = harness()
  const id = 'fleet:cloud', socket = {}
  presence.attach(socket, id)
  presence.detach(socket)
  advance(50_000)
  presence.observe(id, 'working')
  advance(50_000)
  presence.observe(id, 'working')
  advance(59_999)
  assert.equal(presence.connectionCount(id), 0)
  assert.deepEqual(presence.hereIds(), [])
  assert.deepEqual(events, [['alive', id, 1000], ['alive', id, 51_000, 'working'], ['alive', id, 101_000, 'working']])
  advance(1)
  assert.deepEqual(events[3], ['gone', id, 161_000, 'working'])
})

test('an open socket supersedes a working observation and keeps its own close time', () => {
  const { presence, events, advance } = harness()
  const id = 'fleet:cloud', socket = {}
  presence.observe(id, 'working')
  advance(5_000)
  presence.attach(socket, id)
  presence.observe(id, 'working')
  advance(120_000)
  assert.deepEqual(events, [['alive', id, 1000, 'working'], ['alive', id, 6000]])
  presence.detach(socket)
  advance(60_000)
  assert.deepEqual(events[2], ['gone', id, 126_000])
})

test('a socket that logs in again as the same seat is counted once', () => {
  const { presence, events } = harness()
  const socket = {}
  presence.attach(socket, 'fleet:cloud')
  presence.attach(socket, 'fleet:cloud')
  assert.equal(presence.connectionCount('fleet:cloud'), 1)
  assert.equal(events.length, 1)
})
