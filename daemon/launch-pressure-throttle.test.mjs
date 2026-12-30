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

test('normal pressure admits consecutive launches immediately and bots bypass pressure holds', async () => {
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
  assert.equal(startedAt[1].at, startedAt[0].at)
  assert.equal(startedAt[2].at, startedAt[0].at)

  const unknown = createLaunchPressureThrottle({
    probePressure: async () => ({ probed: false }),
    now: () => clock, sleep: async ms => { clock += ms },
  })
  await unknown.admit('mint')
  assert.equal((await unknown.admit('mint')).staggerWaitMs, 5_000)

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

test('explicit launches wait in order outside the cap mutex and report a full or unknown count', async () => {
  const states = [
    { probed: true, names: Array.from({ length: 32 }, (_, i) => 'session-' + i) },
    { probed: false, names: [], uncertain: ['tmux unavailable'] },
    new Error('census offline'),
  ]
  const notices = []
  const onLifecycleEvent = (event, data) => notices.push([event, data.reason])
  let polls = 0
  const gate = createAgentCapGate({
    readCap: () => 32,
    probe: async () => {
      const state = states.shift()
      if (state instanceof Error) throw state
      return state || { probed: true, names: [] }
    },
    sleep: async () => {
      polls++
      const bot = await gate.reserve('wake', { name: 'continuity', kind: 'bot' })
      await bot.release()
    },
  })
  const order = []
  const wait = async (operation, name) => {
    const slot = await gate.waitForSlot(operation, { name, onLifecycleEvent })
    order.push(name)
    await slot.release()
  }
  await Promise.all([wait('mint', 'first'), wait('spawn', 'second')])
  assert.deepEqual(order, ['first', 'second'])
  assert.equal(polls, 3)
  assert.match(JSON.stringify(notices), /32.*occupied/)
  assert.match(JSON.stringify(notices), /tmux unavailable/)
  assert.match(JSON.stringify(notices), /census offline/)
  assert.match(JSON.stringify(notices), /second.*waiting/)
  assert.equal(notices.filter(([event]) => event === 'launch-resumed').length, 2)
  assert.equal((await gate.census()).awake, 0)
})

test('an explicit wake outlasts the pressure deadline, while notification remediation still defers', async () => {
  let clock = 0
  const notices = []
  const throttle = createLaunchPressureThrottle({
    now: () => clock,
    sleep: async ms => { clock += ms },
    probePressure: async () => parseHostMemoryPressure(clock < 66_000 ? '4' : '1'),
  })
  const gate = createAgentCapGate({
    readCap: () => 32, probe: async () => ({ probed: true, names: [] }), launchThrottle: throttle,
    now: () => clock, sleep: async ms => { clock += ms },
  })
  await assert.rejects(gate.run('wake', { name: 'mail', pressureMaxWaitMs: 0 }, assert.fail),
    error => error.code === 'memory-pressure-held')
  const result = await gate.run('wake', {
    name: 'agent', onLifecycleEvent: (event, data) => notices.push([event, data.reason]),
  }, () => clock)
  assert.ok(result >= 66_000)
  assert.deepEqual(notices.map(n => n[0]), ['launch-waiting', 'launch-resumed'])
  assert.match(notices[0][1], /memory pressure.*4/)
})

test('an agent retired during a wait never starts and does not strand the next launch', async () => {
  let retired = false
  const gate = createAgentCapGate({
    readCap: () => 1,
    probe: async () => ({ probed: true, names: retired ? [] : ['occupied'] }),
    sleep: async () => { retired = true },
  })
  const first = gate.run('wake', {
    name: 'retired', checkWaiting: () => { if (retired) throw new Error('retired during wait') },
  }, assert.fail)
  const second = gate.run('wake', { name: 'second' }, () => 'started')
  await assert.rejects(first, /retired during wait/)
  assert.equal(await second, 'started')
  assert.equal((await gate.census()).awake, 0)
})

test('deferred notification wakes hold under raised pressure and drain immediately once clear', async () => {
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

  // Both wakes see normal pressure.
  level = 1
  clock += 10_000
  const drained = await deferred.serve()
  assert.equal(drained.served, 2)
  assert.equal(deferred.size(), 0)
  assert.equal(wokenAt[1].at, wokenAt[0].at)
})
