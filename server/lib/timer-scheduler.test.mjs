import assert from 'node:assert/strict'
import test from 'node:test'

import { FleetStore } from './fleet-store.mjs'
import { ServerTimerScheduler } from './timer-scheduler.mjs'

test('firing a timer stores, broadcasts, and reports delivered notification ACKs', async () => {
  const event = {
    id: 42,
    type: 'timer',
    from: 'fleet:sender',
    recipients: ['fleet:recipient'],
    text: 'Timer fired',
    metadata: {},
  }
  const broadcasts = []
  const notifyCalls = []
  const scheduler = new ServerTimerScheduler({
    store: {
      getEventById: async () => event,
      claimTimerTerminal: async () => true,
      listPendingTimerEvents: async () => [],
    },
    broadcast: (event, data) => broadcasts.push({ event, data }),
    notify: async input => {
      notifyCalls.push(input)
      return { ok: true, delivered: true, channel: 'mcp' }
    },
    now: () => Date.parse('2026-08-11T12:00:00.000Z'),
  })

  const result = await scheduler.fire(42)

  assert.equal(result.ok, true)
  assert.equal(result.to, 'fleet:recipient')
  assert.equal(result.notified, true)
  assert.equal(notifyCalls.length, 1)
  assert.equal(notifyCalls[0].to, 'fleet:recipient')
  assert.equal(broadcasts.length, 1)
  assert.equal(broadcasts[0].event, 'event-update')
  assert.equal(broadcasts[0].data.metadata.state, 'fired')
})

// Notified means the broker accepted the notice. A notice the server could not
// publish (held for the broker's return) is not notified.
for (const [wake, notified] of [
  [{ ok: false, delivered: false, status: 'notification-held' }, false],
  [{ ok: true, delivered: false, status: 'symptom-reported' }, true],
]) {
  test(`firing a timer reports notified=${notified} when the wake is ${wake.status}`, async () => {
    const event = {
      id: 43,
      type: 'timer',
      from: 'fleet:sender',
      to: 'fleet:recipient',
      text: 'Timer fired',
      metadata: {},
    }
    const scheduler = new ServerTimerScheduler({
      store: {
        getEventById: async () => event,
        claimTimerTerminal: async () => true,
        listPendingTimerEvents: async () => [],
      },
      broadcast: () => {},
      notify: async () => wake,
      now: () => Date.parse('2026-08-11T12:00:00.000Z'),
    })

    const result = await scheduler.fire(43)

    assert.equal(result.ok, true)
    assert.equal(result.notified, notified)
  })
}

const nowMs = Date.parse('2026-08-11T12:00:00.000Z')
const recipient = 'fleet:timer-recipient'
const iso = ms => new Date(ms).toISOString()

function setupScheduler(t) {
  const store = new FleetStore(':memory:', { taskDoc: false })
  const notifications = []
  const timeouts = new Set()
  let now = nowMs
  const scheduler = new ServerTimerScheduler({
    store,
    now: () => now,
    notify: input => {
      notifications.push(input)
      return { ok: true }
    },
    setTimeoutFn: (run, delay) => {
      const timeout = { run, dueAt: now + delay }
      timeouts.add(timeout)
      return timeout
    },
    clearTimeoutFn: timeout => timeouts.delete(timeout),
  })
  t.after(() => {
    scheduler.stop()
    store.close()
  })
  const addTimer = (fireAt, metadata = {}) => store.share({
    from: 'fleet:timer-sender', to: recipient, type: 'timer', text: 'Task reminder',
    unread: false,
    metadata: { pending: true, fire_at: iso(fireAt), ...metadata },
  })
  return { store, scheduler, addTimer, notifications, timeouts, setNow: ms => { now = ms } }
}

test('a delayed scheduled claim cannot reopen the next occurrence of a recurring timer', async t => {
  const { store, scheduler, addTimer, notifications, setNow } = setupScheduler(t)
  const timer = await addTimer(nowMs, { repeat_seconds: 60 })
  const claimStarted = Promise.withResolvers()
  const releaseClaim = Promise.withResolvers()
  const claim = store.claimTimerTerminal.bind(store)
  let delayFirstClaim = true
  store.claimTimerTerminal = async (...args) => {
    if (delayFirstClaim) {
      delayFirstClaim = false
      claimStarted.resolve()
      await releaseClaim.promise
    }
    return claim(...args)
  }

  const delayedRefresh = scheduler.refresh()
  await claimStarted.promise
  try {
    setNow(nowMs + 26)
    await scheduler.refresh()
    assert.equal(notifications.length, 1)
    assert.deepEqual(store.markEventsRead(recipient, [timer.id]), [timer.id])
  } finally {
    releaseClaim.resolve()
    await delayedRefresh
  }

  const next = store.getEventById(timer.id)
  assert.equal(notifications.length, 1)
  assert.equal(next.metadata.timer_fire_notified_at, iso(nowMs + 26))
  assert.equal(next.metadata.fire_at, iso(nowMs + 60_026))
  assert.equal(store.getInboxDeliveryCount(recipient), 0)

  setNow(nowMs + 60_026)
  await scheduler.refresh()
  assert.equal(notifications.length, 2)
  assert.equal(notifications[1].event.metadata.timer_fire_notified_at, iso(nowMs + 60_026))
})

test('a refresh reentered by a recurring fire keeps only the earliest current timeout', async t => {
  const { scheduler, addTimer, notifications, timeouts } = setupScheduler(t)
  await addTimer(nowMs, { repeat_seconds: 60 })
  await addTimer(nowMs + 120_000)

  await scheduler.refresh()

  assert.equal(notifications.length, 1)
  assert.deepEqual([...timeouts].map(timeout => timeout.dueAt), [nowMs + 60_000])
})

test('a queued callback from a superseded refresh leaves the current timeout alone', async t => {
  const { scheduler, addTimer, notifications, setNow, timeouts } = setupScheduler(t)
  await addTimer(nowMs + 1_000)
  await scheduler.refresh()
  const [stale] = timeouts
  await scheduler.refresh()
  const [current] = timeouts
  assert.notEqual(stale, current)

  setNow(nowMs + 1_000)
  await stale.run()
  assert.deepEqual([...timeouts], [current])
  assert.equal(notifications.length, 0)

  await current.run()
  assert.equal(notifications.length, 1)
})

test('an explicit fire can still fire a recurring timer before its scheduled time', async t => {
  const { store, scheduler, addTimer, notifications } = setupScheduler(t)
  const timer = await addTimer(nowMs + 30_000, { repeat_seconds: 60 })

  const result = await scheduler.fire(timer.id, { message: 'Fire now' })

  assert.equal(result.notified, true)
  assert.equal(result.next_fire_at, iso(nowMs + 60_000))
  assert.equal(notifications[0].message, 'Fire now')
  assert.equal(store.getEventById(timer.id).metadata.timer_fire_notified_at, iso(nowMs))
})
