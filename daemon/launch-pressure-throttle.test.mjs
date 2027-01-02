// Row 4: Memory-pressure launch throttling (hold/wait and report why) and
// batch launch stagger so simultaneous wakes cannot trigger a launch storm.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createAgentCapGate, NO_CAP } from './agent-cap.mjs'
import { createDeferredNotificationWakes, DEFERRED_WAKE_CAUSE } from './deferred-notification-wakes.mjs'
import {
  createLaunchPressureThrottle,
  parseHostMemoryPressure,
  probeHostMemoryPressure,
} from './launch-pressure-throttle.mjs'

test('parseHostMemoryPressure classifies normal (1) vs raised (2 warn, 4 critical)', () => {
  const normal = parseHostMemoryPressure('1\n', { observedAt: '2026-12-28T05:10:00.000Z' })
  assert.deepEqual(normal, {
    probed: true,
    level: 1,
    label: 'normal',
    raised: false,
    observedAt: '2026-12-28T05:10:00.000Z',
  })
  const warn = parseHostMemoryPressure('2\n', { observedAt: '2026-12-28T05:11:00.000Z' })
  assert.equal(warn.raised, true)
  assert.equal(warn.label, 'warn')
  const critical = parseHostMemoryPressure('4', { observedAt: '2026-12-28T05:12:00.000Z' })
  assert.equal(critical.raised, true)
  assert.equal(critical.label, 'critical')
  const garbage = parseHostMemoryPressure('not-a-number')
  assert.equal(garbage.probed, false)
  assert.equal(garbage.raised, false)
})

test('probeHostMemoryPressure queries sysctl on darwin and skips non-darwin cleanly', async () => {
  const calls = []
  const darwin = await probeHostMemoryPressure({
    platform: 'darwin',
    now: () => Date.parse('2026-12-28T05:11:00.000Z'),
    execFileImpl: async (cmd, args) => {
      calls.push([cmd, args])
      return { stdout: '2\n' }
    },
  })
  assert.deepEqual(calls, [['sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']]])
  assert.equal(darwin.probed, true)
  assert.equal(darwin.raised, true)
  assert.equal(darwin.level, 2)

  const linux = await probeHostMemoryPressure({
    platform: 'linux',
    execFileImpl: async () => { throw new Error('must not run sysctl on linux') },
  })
  assert.equal(linux.probed, false)
  assert.equal(linux.raised, false)
})

test('a launch requested under raised memory pressure waits, states why, and proceeds once pressure clears', async () => {
  let clock = Date.parse('2026-12-28T05:11:00.000Z')
  const readings = [2, 2, 1]
  let probeIdx = 0
  const logs = []
  const holds = []
  const throttle = createLaunchPressureThrottle({
    probePressure: async () => {
      const level = readings[Math.min(probeIdx++, readings.length - 1)]
      return parseHostMemoryPressure(String(level), { observedAt: new Date(clock).toISOString() })
    },
    pollIntervalMs: 2_000,
    maxWaitMs: 30_000,
    staggerIntervalMs: 0,
    now: () => clock,
    sleep: async ms => { clock += ms },
    log: line => logs.push(line),
    onHold: event => holds.push(event),
  })

  const receipt = await throttle.admit('wake', { name: 'paper-writer' })
  assert.equal(receipt.heldForMemoryPressure, true)
  assert.equal(receipt.waitedMs, 4_000)
  assert.match(receipt.holdReason, /host memory pressure is raised/)
  assert.match(receipt.holdReason, /kern\.memorystatus_vm_pressure_level=2 \[warn\]/)
  assert.match(holds[0].reason, /2026-12-28T05:11:00\.000Z/)
  assert.match(receipt.holdReason, /2026-12-28T05:11:02\.000Z/)
  assert.equal(holds.length, 1, 'reports the hold once while level stays unchanged')
  assert.ok(logs.some(line => line.includes('resumed after 4000ms')))
})

test('pressure holds explicit starts past a minute in order and reports every waiter', async () => {
  let clock = 0
  let clear
  const paused = Promise.withResolvers()
  const release = Promise.withResolvers()
  const events = []
  const order = []
  const throttle = createLaunchPressureThrottle({
    probePressure: async () => parseHostMemoryPressure(clear ? '1' : '4'),
    now: () => clock,
    sleep: async ms => {
      clock += ms
      if (clock > 60_000 && !clear) {
        paused.resolve()
        await release.promise
      }
    },
  })
  const gate = createAgentCapGate({
    readCap: () => NO_CAP,
    probe: () => assert.fail('an uncapped launch must not run an agent census'),
    launchThrottle: throttle,
  })
  const start = (operation, name) => gate.run(operation, {
    name, onLifecycleEvent: (event, data) => events.push([name, event, data.reason]),
  }, () => order.push([name, clock]))
  const first = start('wake', 'one')
  const second = start('mint', 'two')
  await paused.promise
  const third = start('spawn', 'three')
  assert.deepEqual(order, [])
  assert.deepEqual(events.map(([name, event]) => [name, event]), [
    ['one', 'launch-waiting'], ['two', 'launch-waiting'], ['three', 'launch-waiting'],
  ])
  for (const [name, , reason] of events) {
    assert.ok(reason.includes(name))
    assert.match(reason, /memory pressure.*level=4/)
  }
  await assert.rejects(gate.reserve('wake', { name: 'notification', pressureMaxWaitMs: 0 }),
    { code: 'memory-pressure-held' })
  assert.equal((await throttle.admit('wake', { kind: 'bot' })).bypassed, 'bot')
  clear = true
  release.resolve()
  await Promise.all([first, second, third])
  assert.deepEqual(order, [['one', 62_000], ['two', 67_000], ['three', 72_000]])
  assert.deepEqual(events.slice(3).map(([name, event]) => [name, event]), [
    ['one', 'launch-resumed'], ['two', 'launch-resumed'], ['three', 'launch-resumed'],
  ])
})

test('a retired waiter never launches or strands the next request', async () => {
  let level = '2'
  const throttle = createLaunchPressureThrottle({
    probePressure: async () => parseHostMemoryPressure(level),
    sleep: async () => { level = '1' },
  })
  const retired = throttle.admit('wake', { name: 'retired', checkWaiting: () => { throw new Error('retired') } })
  const next = throttle.admit('mint', { name: 'next' })
  await assert.rejects(retired, /retired/)
  assert.equal((await next).pressureReading.level, 1)
})

test('a launch held past maxWaitMs throws memory-pressure-held naming the pressure reading', async () => {
  let clock = Date.parse('2026-12-28T05:11:00.000Z')
  const throttle = createLaunchPressureThrottle({
    probePressure: async () => parseHostMemoryPressure('4', { observedAt: new Date(clock).toISOString() }),
    pollIntervalMs: 1_000,
    maxWaitMs: 3_000,
    staggerIntervalMs: 0,
    now: () => clock,
    sleep: async ms => { clock += ms },
  })

  await assert.rejects(
    throttle.admit('mint', { name: 'course-helper' }),
    error => {
      assert.equal(error.code, 'memory-pressure-held')
      assert.match(error.message, /host memory pressure is raised/)
      assert.match(error.message, /level=4 \[critical\]/)
      assert.match(error.message, /after waiting 3000ms/)
      return true
    },
  )
})

test('simultaneous batch launches are spaced out by staggerIntervalMs, while bots bypass throttling', async () => {
  let clock = Date.parse('2026-12-28T05:20:00.000Z')
  const throttle = createLaunchPressureThrottle({
    probePressure: async () => parseHostMemoryPressure('1', { observedAt: new Date(clock).toISOString() }),
    staggerIntervalMs: 5_000,
    now: () => clock,
    sleep: async ms => { clock += ms },
  })
  const gate = createAgentCapGate({
    readCap: () => NO_CAP,
    probe: async () => ({ probed: true, names: [] }),
    daemonKey: 'mini:testing',
    launchThrottle: throttle,
    now: () => clock,
  })

  const startedAt = []
  await Promise.all([
    gate.run('wake', { name: 'agent-1' }, async () => { startedAt.push({ name: 'agent-1', at: clock }) }),
    gate.run('wake', { name: 'agent-2' }, async () => { startedAt.push({ name: 'agent-2', at: clock }) }),
    gate.run('wake', { name: 'agent-3' }, async () => { startedAt.push({ name: 'agent-3', at: clock }) }),
  ])

  assert.equal(startedAt.length, 3)
  assert.equal(startedAt[1].at - startedAt[0].at, 5_000, 'second launch waits full stagger interval')
  assert.equal(startedAt[2].at - startedAt[1].at, 5_000, 'third launch waits full stagger interval')

  // Bots bypass pressure hold and stagger even under critical pressure.
  const botThrottle = createLaunchPressureThrottle({
    probePressure: async () => parseHostMemoryPressure('4', { observedAt: new Date(clock).toISOString() }),
    maxWaitMs: 0,
    staggerIntervalMs: 5_000,
    now: () => clock,
  })
  const botReceipt = await botThrottle.admit('wake', { name: 'dev', kind: 'bot' })
  assert.equal(botReceipt.bypassed, 'bot')
})

test('deferred notification wakes hold under raised pressure with reason and drain staggered once clear', async () => {
  let clock = Date.parse('2026-12-28T05:11:00.000Z')
  let level = 2
  const logs = []
  const wokenAt = []
  const throttle = createLaunchPressureThrottle({
    probePressure: async () => parseHostMemoryPressure(String(level), { observedAt: new Date(clock).toISOString() }),
    staggerIntervalMs: 5_000,
    maxWaitMs: 0,
    now: () => clock,
    sleep: async ms => { clock += ms },
    log: line => logs.push(line),
  })
  const gate = createAgentCapGate({
    readCap: () => 10,
    probe: async () => ({ probed: true, names: [] }),
    daemonKey: 'mini:testing',
    launchThrottle: throttle,
    now: () => clock,
  })
  const wake = async (agentId, cause) => {
    const slot = await gate.reserve('wake', { name: agentId, pressureMaxWaitMs: 0 })
    slot?.release()
    wokenAt.push({ agentId, cause, at: clock })
    return { fleet_id: agentId }
  }
  const deferred = createDeferredNotificationWakes({
    census: () => gate.census(),
    checkPressure: () => throttle.inspectPressure(),
    wake: agentId => wake(agentId, DEFERRED_WAKE_CAUSE),
    now: () => clock,
    log: line => logs.push(line),
  })

  // Simultaneous notification wakes arrive during pressure=2: both defer with reason.
  for (const id of ['fleet:a', 'fleet:b']) {
    await assert.rejects(
      wake(id, 'notification'),
      error => {
        assert.equal(error.code, 'memory-pressure-held')
        deferred.defer(id, { reason: error.reason })
        return true
      },
    )
  }
  assert.equal(deferred.size(), 2)
  assert.ok(logs.some(line => line.includes('host memory pressure is raised')))

  // Serving while pressure is still raised holds both and logs why.
  const held = await deferred.serve()
  assert.equal(held.served, 0)
  assert.equal(held.heldByPressure, true)
  assert.equal(deferred.size(), 2)

  // Pressure returns to normal: serve drains both, staggered by 5_000ms.
  level = 1
  clock += 10_000
  const drained = await deferred.serve()
  assert.equal(drained.served, 2)
  assert.equal(deferred.size(), 0)
  assert.equal(wokenAt[1].at - wokenAt[0].at, 5_000)
})

test('what a person asked for does not wait for memory, and the next launch is spaced from it', async () => {
  let at = 1000
  const throttle = createLaunchPressureThrottle({
    probePressure: async () => ({ probed: true, level: 4, raised: true, observedAt: 'then' }), now: () => at, sleep: async ms => { at += ms },
  })
  assert.equal((await throttle.admit('wake', { name: 'x', byPerson: true })).bypassed, 'person')
  assert.equal(throttle.lastLaunchAt(), 1000)
  await assert.rejects(throttle.admit('wake', { name: 'y', pressureMaxWaitMs: 0 }), error => error.code === 'memory-pressure-held')
})
