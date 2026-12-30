import assert from 'node:assert/strict'
import test from 'node:test'

import { createDaemonRpcSender } from './spawn-launch-rpc.mjs'

test('durable skips a 1ms leftover retry sliver after three 60s attempts and keeps the 60s timeout error', async () => {
  let clock = 0
  const attempts = []
  const pendingRpcs = new Map()
  const daemonConnections = new Map([['mini:testing', {
    readyState: 1,
    _lastSeenMs: 0,
    send(raw) {
      const frame = JSON.parse(raw)
      const entry = pendingRpcs.get(frame.id)
      // Simulate three 60s attempt timeouts whose monotonic timers complete at 179,999ms.
      attempts.push({ op: frame.op, deadlineMs: entry?.deadlineMs ?? null })
      clock += attempts.length < 3 ? 60_000 : 59_999
      queueMicrotask(() => {
        pendingRpcs.delete(frame.id)
        entry?.reject(new Error(`RPC timeout after ${entry.deadlineMs}ms (op=${frame.op}, daemon=mini:testing)`))
      })
    },
  }]])

  // Wrap Map.set so the test can observe the exact timeout passed to startWsRequest.
  const observedTimeouts = []
  const origSet = pendingRpcs.set.bind(pendingRpcs)
  pendingRpcs.set = (id, entry) => {
    // startWsRequest schedules setTimeout(..., deadlineMs); inspect via error thrown on reject or capture below.
    return origSet(id, entry)
  }

  const origSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) => {
    observedTimeouts.push(ms)
    return origSetTimeout(fn, ms, ...args)
  }

  try {
    const sender = createDaemonRpcSender({
      daemonConnections,
      daemonWelcomeSeenAt: new Map(),
      pendingRpcs,
      waitForDaemonReady: async () => {},
      isTransientRpcError: err => /RPC timeout after/i.test(err?.message || ''),
      logSpawnDaemonMiss() {},
      reconnectGraceMs: 1,
      now: () => clock,
    })

    const err = await sender.durable('mini:testing', 'rechat', { text: 'hi' }, {
      attemptTimeoutMs: 60_000,
      totalDeadlineMs: 180_000,
    }).then(() => null, e => e)

    assert.ok(err, 'expected durable RPC to reject after exhausting budget')
    assert.equal(attempts.length, 3, 'must not fire a doomed 4th 1ms attempt')
    assert.deepEqual(observedTimeouts, [60_000, 60_000, 60_000])
    assert.doesNotMatch(err.message, /after 1ms/)
  } finally {
    globalThis.setTimeout = origSetTimeout
  }
})

test('durable recomputes remaining budget after waiting for daemon reconnect', async () => {
  let clock = 0
  let sent = 0
  const daemonConnections = new Map()
  const sender = createDaemonRpcSender({
    daemonConnections,
    daemonWelcomeSeenAt: new Map(),
    pendingRpcs: new Map(),
    waitForDaemonReady: async (_key, ms) => {
      clock += ms
      daemonConnections.set('mini:testing', {
        readyState: 1,
        send() { sent += 1 },
      })
    },
    isTransientRpcError: () => true,
    logSpawnDaemonMiss() {},
    reconnectGraceMs: 1,
    now: () => clock,
  })

  await assert.rejects(
    sender.durable('mini:testing', 'rechat', {}, { attemptTimeoutMs: 60_000, totalDeadlineMs: 180_000 }),
    error => error?.code === 'RPC_DEADLINE',
  )
  assert.equal(sent, 0, 'must not send an attempt after waitForDaemonReady spent the whole deadline')
})

test('durable still runs the first attempt when the caller explicitly passes a 1ms budget', async () => {
  let sent = 0
  const pendingRpcs = new Map()
  const daemonConnections = new Map([['mini:testing', {
    readyState: 1,
    send(raw) {
      sent += 1
      const frame = JSON.parse(raw)
      queueMicrotask(() => pendingRpcs.get(frame.id)?.resolve({ ok: true }))
    },
  }]])
  const sender = createDaemonRpcSender({
    daemonConnections,
    daemonWelcomeSeenAt: new Map(),
    pendingRpcs,
    waitForDaemonReady: async () => {},
    isTransientRpcError: () => false,
    logSpawnDaemonMiss() {},
    reconnectGraceMs: 1,
  })

  const result = await sender.durable('mini:testing', 'wake', {}, { attemptTimeoutMs: 1, totalDeadlineMs: 1 })
  assert.deepEqual(result, { ok: true })
  assert.equal(sent, 1)
})
