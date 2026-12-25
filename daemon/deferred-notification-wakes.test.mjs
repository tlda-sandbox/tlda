import assert from 'node:assert/strict'
import test from 'node:test'

import { createAgentCapGate } from './agent-cap.mjs'
import { createDeferredNotificationWakes, DEFERRED_WAKE_CAUSE } from './deferred-notification-wakes.mjs'

// A box with a cap of 2, the real cap gate over a fake tmux census, and the
// daemon's handling of one notification wake: skip it while deferred, else
// wake, and defer a cap refusal.
function box({ cap = 2, running = ['fleet-a', 'fleet-b'], maxAgeMs = 20 * 60_000 } = {}) {
  let clock = Date.parse('2026-12-05T04:53:00Z')
  const sessions = { names: [...running] }
  const sessionOf = id => `fleet-${id.replace(/^fleet:/, '')}`
  const gate = createAgentCapGate({ readCap: () => cap, probe: async () => ({ probed: true, names: sessions.names }), daemonKey: 'example:testing', now: () => clock })
  const log = []
  const woken = []
  const wake = async (agentId, cause) => {
    const slot = await gate.reserve('wake', { name: agentId })
    slot.release()
    sessions.names.push(sessionOf(agentId))
    woken.push(`${agentId} (${cause})`)
    deferred.noteWoken(agentId, cause)
    return { fleet_id: agentId }
  }
  const deferred = createDeferredNotificationWakes({
    census: () => gate.census(),
    wake: agentId => wake(agentId, DEFERRED_WAKE_CAUSE),
    sessionOf,
    maxAgeMs: () => maxAgeMs,
    now: () => clock,
    log: line => log.push(line),
  })
  const wakeAttempts = []
  async function notify(agentId, observedAt = new Date(clock).toISOString()) {
    if (deferred.refreshIfPending(agentId, observedAt)) return 'deferred-already'
    wakeAttempts.push(agentId)
    try {
      await wake(agentId, 'notification with no reader (no-channel)')
      return 'woken'
    } catch (error) {
      if (error?.code !== 'cap-refused') throw error
      deferred.defer(agentId, { observedAt, census: error.census })
      return 'deferred'
    }
  }
  return {
    gate, deferred, notify, wake, log, woken, wakeAttempts, sessions,
    tick: ms => { clock += ms },
    free: session => { sessions.names = sessions.names.filter(name => name !== session) },
  }
}

test('a fresh notice keeps its original place at the cap even if an older notice arrives late', async () => {
  const b = box()
  await b.notify('fleet:first')
  const original = b.deferred.entries()[0]
  b.tick(15 * 60_000)
  await b.notify('fleet:second')
  await b.notify('fleet:first')
  await b.notify('fleet:first', original.observedAt)
  b.tick(6 * 60_000)
  b.free('fleet-a')
  assert.equal(b.deferred.entries()[0].deferredAt, original.deferredAt)
  assert.deepEqual(b.wakeAttempts, ['fleet:first', 'fleet:second'])
  assert.deepEqual(await b.deferred.serve(), { served: 1 })
  assert.deepEqual(b.woken, [`fleet:first (${DEFERRED_WAKE_CAUSE})`])
  assert.deepEqual(b.deferred.entries().map(e => e.agentId), ['fleet:second'])
})

test('a missing timestamp counts from receipt without resetting the wait time', async () => {
  const b = box()
  await b.notify('fleet:first')
  const start = b.deferred.entries()[0].deferredAt
  b.tick(19 * 60_000)
  await b.notify('fleet:first', null)
  b.tick(2 * 60_000)
  assert.equal(b.deferred.entries()[0].deferredAt, start)
  b.free('fleet-a')
  assert.deepEqual(await b.deferred.serve(), { served: 1 })
})

test('a slow earlier wake cannot revive an expired or independently satisfied notice', async () => {
  let clock = 0
  const attempts = []
  const deferred = createDeferredNotificationWakes({
    now: () => clock, maxAgeMs: () => 20 * 60_000,
    census: async () => ({ probed: true, names: [], awake: 0, cap: 4 }),
    wake: async id => {
      attempts.push(id)
      if (id === 'fleet:first') {
        clock += 6 * 60_000
        deferred.noteWoken('fleet:running', 'explicit wake')
      }
    },
  })
  deferred.defer('fleet:first')
  deferred.defer('fleet:expires')
  clock += 15 * 60_000
  deferred.defer('fleet:running')
  deferred.defer('fleet:recent')
  await deferred.serve()
  assert.deepEqual(attempts, ['fleet:first', 'fleet:recent'])
  assert.equal(deferred.size(), 0)
})

test('a notification wake refused at the cap is served when a slot frees, and its burst makes one wake attempt', async () => {
  const b = box()
  assert.equal(await b.notify('fleet:sol'), 'deferred')
  // The burst: every further notification is held, with no census of the box.
  for (let i = 0; i < 10; i++) { b.tick(5_000); assert.equal(await b.notify('fleet:sol'), 'deferred-already') }
  assert.deepEqual(b.wakeAttempts, ['fleet:sol'])
  // A census at a full cap serves nothing.
  assert.deepEqual(await b.deferred.serve(), { served: 0 })
  assert.equal(b.deferred.has('fleet:sol'), true)
  // A slot frees: the next census serves it.
  b.free('fleet-a')
  assert.deepEqual(await b.deferred.serve(), { served: 1 })
  assert.deepEqual(b.woken, [`fleet:sol (${DEFERRED_WAKE_CAUSE})`])
  assert.equal(b.deferred.size(), 0)
  assert.equal(b.log.filter(line => line.includes('created:')).length, 1)
  assert.match(b.log[0], /created: agent=fleet:sol awake=2 cap=2 queued=1/)
  assert.match(b.log[0], /Runtime sessions: fleet-a, fleet-b/)
  assert.doesNotMatch(b.log[0], /Nothing was queued/)
  assert.ok(b.log.some(line => /served: agent=fleet:sol waited=\d+s/.test(line)))
})

test('deferred wakes are served oldest first, one per free slot', async () => {
  const b = box()
  for (const agent of ['fleet:first', 'fleet:second', 'fleet:third']) {
    assert.equal(await b.notify(agent), 'deferred')
    b.tick(1_000)
  }
  b.free('fleet-a')
  assert.deepEqual(await b.deferred.serve(), { served: 1 })
  assert.deepEqual(b.woken, [`fleet:first (${DEFERRED_WAKE_CAUSE})`])
  b.free('fleet-b')
  b.free('fleet-first')
  assert.deepEqual(await b.deferred.serve(), { served: 2 })
  assert.deepEqual(b.woken.slice(1), [`fleet:second (${DEFERRED_WAKE_CAUSE})`, `fleet:third (${DEFERRED_WAKE_CAUSE})`])
})

test('a deferred wake is dropped when the agent runs another way, when its notice goes stale, and when its wake fails', async () => {
  const b = box()
  await b.notify('fleet:explicit')
  await b.notify('fleet:seen')
  await b.notify('fleet:old')
  // Woken by someone else: an explicit wake when a slot is free.
  b.free('fleet-a')
  await b.wake('fleet:explicit', 'explicit wake')
  assert.equal(b.deferred.has('fleet:explicit'), false)
  assert.ok(b.log.some(line => /dropped: agent=fleet:explicit reason=woken another way \(explicit wake\)/.test(line)))
  // Seen running at a census (it woke, read its mail): dropped, not woken again.
  b.sessions.names.push('fleet-seen')
  b.tick(21 * 60_000)
  assert.deepEqual(await b.deferred.serve(), { served: 0 })
  assert.equal(b.deferred.has('fleet:seen'), false)
  assert.ok(b.log.some(line => /dropped: agent=fleet:seen reason=running \(session fleet-seen alive\)/.test(line)))
  // Older than the wake age limit: dropped.
  assert.equal(b.deferred.has('fleet:old'), false)
  assert.ok(b.log.some(line => /dropped: agent=fleet:old reason=stale/.test(line)))

  // A wake that fails for another reason (a retired agent) is dropped, not retried.
  const failing = createDeferredNotificationWakes({
    census: async () => ({ probed: true, names: [], awake: 0, cap: 2 }),
    wake: async () => { throw new Error('wake refused: retired') },
    log: () => {},
  })
  failing.defer('fleet:retired')
  assert.deepEqual(await failing.serve(), { served: 0 })
  assert.equal(failing.size(), 0)
})

test('a freed slot taken by another launch first keeps the deferred wake at the front', async () => {
  let refuse = true
  const deferred = createDeferredNotificationWakes({
    census: async () => ({ probed: true, names: [], awake: 1, cap: 2 }),
    wake: async () => { if (refuse) throw Object.assign(new Error('wake refused: 2 slots occupied'), { code: 'cap-refused' }); return {} },
    log: () => {},
  })
  deferred.defer('fleet:first')
  deferred.defer('fleet:second')
  assert.deepEqual(await deferred.serve(), { served: 0 })
  assert.deepEqual(deferred.entries().map(e => e.agentId), ['fleet:first', 'fleet:second'])
  refuse = false
  assert.deepEqual(await deferred.serve(), { served: 1 })
  assert.deepEqual(deferred.entries().map(e => e.agentId), ['fleet:second'])
})

test('a late cap refusal cannot recreate a wake already satisfied by another launch', async () => {
  const queue = createDeferredNotificationWakes({
    census: async () => ({ probed: true, names: [], awake: 0, cap: 1 }),
    wake: async id => {
      queue.noteWoken(id, 'explicit wake')
      throw Object.assign(new Error('slot taken'), { code: 'cap-refused' })
    },
  })
  queue.defer('fleet:first')
  await queue.serve()
  assert.equal(queue.size(), 0)
})

test('a second notice joins an in-flight wake and survives its failure', async () => {
  let attempts = 0, joined
  const queue = createDeferredNotificationWakes({
    now: () => 1000,
    census: async () => ({ probed: true, names: [], awake: 0, cap: 1 }),
    wake: async id => {
      if (++attempts === 1) {
        joined = queue.refreshIfPending(id, new Date(2000).toISOString())
        throw new Error('first launch failed')
      }
    },
  })
  queue.defer('fleet:first')
  assert.deepEqual(await queue.serve(), { served: 0 })
  assert.equal(joined, true)
  assert.deepEqual(await queue.serve(), { served: 1 })
  assert.equal(attempts, 2)
  assert.equal(queue.size(), 0)
})

test('settling the previous wake leaves a replacement at its own position', async () => {
  for (const refused of [true, false]) {
    const queue = createDeferredNotificationWakes({
      census: async () => ({ probed: true, names: [], awake: 0, cap: 1 }),
      wake: async id => {
        queue.noteWoken(id, 'explicit wake')
        queue.defer(id)
        if (refused) throw Object.assign(new Error('slot taken'), { code: 'cap-refused' })
      },
    })
    queue.defer('fleet:first')
    queue.defer('fleet:second')
    await queue.serve()
    assert.deepEqual(queue.entries().map(e => e.agentId), ['fleet:second', 'fleet:first'])
  }
})

test('nothing is deferred twice, and an unprobed census serves nothing', async () => {
  const deferred = createDeferredNotificationWakes({ census: async () => ({ probed: false }), wake: async () => { throw new Error('not reached') } })
  assert.equal(deferred.defer('fleet:x'), true)
  assert.equal(deferred.defer('fleet:x'), false)
  assert.deepEqual(await deferred.serve(), { served: 0 })
  assert.equal(deferred.size(), 1)
})
