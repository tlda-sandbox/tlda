import assert from 'node:assert/strict'
import test from 'node:test'

import {
  NO_CAP,
  agentCapCommandPlan,
  agentCapFromConfig,
  agentCapRefusal,
  awakeLocalAgentBindings,
  countAwakeLocalAgents,
  createAgentCapGate, askedByPerson, fromThisMachine } from './agent-cap.mjs'
import { runtimeSessionsFromProcessList } from '../agent-launch/tmux.mjs'
import { createDaemonWakeCore } from './wake-core.mjs'

// Shaped after the live mini ledger: `fleet-dev` is a stable bot seat that seven
// bindings have held, six of them last seen weeks ago. One process is running in
// it.
const DEV_SEAT = [
  { id: 'fleet:4c3667ac', tmuxSession: 'fleet-dev', daemonKey: 'mini:testing', lastSeen: '2026-08-13T12:58:34.307Z' },
  { id: 'fleet:458fe62d', tmuxSession: 'fleet-dev', daemonKey: 'mini:testing', lastSeen: '2026-08-15T04:03:44.494Z' },
  { id: 'fleet:1e7ed065', tmuxSession: 'fleet-dev', daemonKey: 'mini:testing', lastSeen: '2026-08-17T04:50:20.821Z' },
  { id: 'fleet:ab55db5f', tmuxSession: 'fleet-dev', daemonKey: 'mini:testing', lastSeen: '2026-08-19T06:22:08.589Z' },
  { id: 'fleet:dev', tmuxSession: 'fleet-dev', daemonKey: 'mini:testing', lastSeen: '2026-09-18T07:57:15.149Z' },
]

test('a reused session name counts as one awake agent, not one per binding that ever held it', () => {
  const awake = awakeLocalAgentBindings({
    processBindings: DEV_SEAT,
    sessionNames: ['fleet-dev'],
    daemonKey: 'mini:testing',
  })
  assert.equal(awake.length, 1)
  assert.equal(awake[0].id, 'fleet:dev', 'the current occupant is the most recently seen binding')
})

test('bindings are counted whatever order they arrive in', () => {
  const reversed = [...DEV_SEAT].reverse()
  const awake = awakeLocalAgentBindings({
    processBindings: reversed,
    sessionNames: ['fleet-dev'],
    daemonKey: 'mini:testing',
  })
  assert.equal(awake.length, 1)
  assert.equal(awake[0].id, 'fleet:dev')
})

test('a binding whose session is not running is not awake', () => {
  assert.deepEqual(awakeLocalAgentBindings({
    processBindings: DEV_SEAT,
    sessionNames: [],
    daemonKey: 'mini:testing',
  }), [])
  assert.equal(countAwakeLocalAgents({ sessionNames: [] }), 0)
})

test('another daemon on the same ledger does not occupy this box', () => {
  const awake = awakeLocalAgentBindings({
    processBindings: [
      { id: 'fleet:a', tmuxSession: 'fleet-a', daemonKey: 'mini:testing', lastSeen: '2026-09-18T00:00:00.000Z' },
      { id: 'fleet:b', tmuxSession: 'fleet-b', daemonKey: 'air:testing', lastSeen: '2026-09-18T00:00:00.000Z' },
    ],
    sessionNames: ['fleet-a', 'fleet-b'],
    daemonKey: 'mini:testing',
  })
  assert.deepEqual(awake.map(row => row.id), ['fleet:a'])
})

// Verified runtimes count whether or not they joined the ledger.
test('a verified runtime with no binding still counts against the cap', () => {
  assert.equal(countAwakeLocalAgents({
    sessionNames: ['fleet-launch-control', 'fleet-chat-lint-95', 'fleet-unjoined'],
  }), 3)
})

test('the same session named twice is one thing on the box', () => {
  assert.equal(countAwakeLocalAgents({ sessionNames: ['fleet-a', 'fleet-a', 'fleet-b'] }), 2)
})

test('a failed tmux probe refuses instead of reading as an empty box', () => {
  const awake = countAwakeLocalAgents({ sessionNames: [], probed: false })
  assert.equal(awake, null, 'an unknown count must not be reported as zero')

  const refusal = agentCapRefusal('mint', {
    cap: 50,
    awake,
    daemonKey: 'mini:testing',
    probeError: 'no server running on /tmp/tlda-tmux',
  })
  assert.match(refusal, /unknown/)
  assert.match(refusal, /no server running on \/tmp\/tlda-tmux/, 'the refusal carries what tmux said')
})

test('cap 0 refuses every launch, including on an empty box', () => {
  assert.match(agentCapRefusal('mint', { cap: 0, awake: 0 }), /cap is 0/)
})

test('no cap never refuses, however many are awake', () => {
  assert.equal(agentCapRefusal('mint', { cap: NO_CAP, awake: 500 }), null)
  assert.equal(agentCapRefusal('mint', { cap: NO_CAP, awake: null }), null)
})

test('a launch under the cap is not refused, and the boundary is at the cap', () => {
  assert.equal(agentCapRefusal('mint', { cap: 50, awake: 49 }), null)
  assert.match(agentCapRefusal('mint', { cap: 50, awake: 50 }), /50 slots occupied/)
})

test('the refusal says nothing was queued and where to start it instead', () => {
  const refusal = agentCapRefusal('mint', { cap: 42, awake: 55, daemonKey: 'mini:testing' })
  assert.match(refusal, /declined, not deferred/)
  assert.match(refusal, /Start it in the cloud instead, with `machine: "cloud"`/)
})

test('agentCap absent means no cap; a bad value is rejected rather than coerced', () => {
  assert.equal(agentCapFromConfig({}), NO_CAP)
  assert.equal(agentCapFromConfig({ agentCap: null }), NO_CAP)
  assert.equal(agentCapFromConfig({ agentCap: 0 }), 0)
  assert.throws(() => agentCapFromConfig({ agentCap: -1 }), /non-negative integer/)
  assert.throws(() => agentCapFromConfig({ agentCap: '12' }), /non-negative integer/)
  assert.throws(() => agentCapFromConfig({ agentCap: 1.5 }), /non-negative integer/)
})

// A missing CLI positional is null. `tlda agent cap` with no argument is a
// question, and answering it by writing agentCap: 0 into the live daemon.yaml
// is how this command previously capped the box to nothing.
test('a bare `agent cap` reads and never writes', () => {
  assert.deepEqual(agentCapCommandPlan(null), { action: 'read' })
  assert.deepEqual(agentCapCommandPlan(undefined), { action: 'read' })
  assert.deepEqual(agentCapCommandPlan(''), { action: 'read' })
})

test('`agent cap 0` sets a real ceiling of zero, distinct from asking', () => {
  assert.deepEqual(agentCapCommandPlan('0'), { action: 'set', cap: 0 })
  assert.deepEqual(agentCapCommandPlan(0), { action: 'set', cap: 0 })
  assert.deepEqual(agentCapCommandPlan('42'), { action: 'set', cap: 42 })
})

test('`agent cap none` removes the ceiling', () => {
  assert.deepEqual(agentCapCommandPlan('none'), { action: 'clear' })
  assert.deepEqual(agentCapCommandPlan('NONE'), { action: 'clear' })
})

test('a value that is not a count is refused rather than silently coerced', () => {
  assert.throws(() => agentCapCommandPlan('-1'), /non-negative whole number/)
  assert.throws(() => agentCapCommandPlan('1.5'), /non-negative whole number/)
  assert.throws(() => agentCapCommandPlan('lots'), /non-negative whole number/)
})

// Under `remain-on-exit` a session outlives its process: the pane goes dead and
// the name stays. On the mini this was 31 of 50 sessions at once.
test('a session whose panes are all dead is not running, and one live pane is enough', async () => {
  const { splitRunningSessions } = await import('../agent-launch/tmux.mjs')
  const { names, sessions } = splitRunningSessions([
    'fleet-launch-control\t0',
    'fleet-chief\t1',
    'fleet-new-ba\t1',
    'fleet-split\t1',
    'fleet-split\t0',
  ].join('\n'))
  assert.deepEqual(names.sort(), ['fleet-launch-control', 'fleet-split'])
  assert.equal(sessions.length, 4, 'every session is still reported as existing')
})

test('a dead-pane session does not consume a cap slot', () => {
  // `fleet-exited` still exists as a session; only `fleet-live` is running, and
  // only running sessions reach the count. On the mini this was 31 of 50.
  assert.equal(countAwakeLocalAgents({ sessionNames: ['fleet-live'] }), 1)
})

// The cap is only real if it sits on the path a process actually starts on.
test('the launch gate refuses a spawn before it does any launch work', async () => {
  const { createAgentLauncher } = await import('../agent-launch/agent-launch.mjs')
  const calls = []
  const launcher = createAgentLauncher({
    activeEnvName: 'testing',
    configDir: '/tmp/tlda-agent-cap-gate-test',
    onBeforeLaunch: () => {
      calls.push('gate')
      throw new Error('mint refused: 13 agents awake on mini:testing, cap is 13.')
    },
    loadDaemonLaunchConfig: () => ({}),
    log: { info() {}, warn() {} },
    machineId: 'test-machine',
    permissionLedger: {},
    sendMsg() {},
    getProjects: () => { calls.push('getProjects'); return [] },
    tmux() { calls.push('tmux') },
  })

  await assert.rejects(
    () => launcher.handlers.spawn({ name: 'over-the-cap', cwd: '/tmp' }),
    /cap is 13/,
  )
  assert.deepEqual(calls, ['gate'], 'nothing past the gate runs when the launch is refused')
})

test('without a gate, and with a gate that admits, the launch proceeds as before', async () => {
  const { createAgentLauncher } = await import('../agent-launch/agent-launch.mjs')
  const build = onBeforeLaunch => createAgentLauncher({
    activeEnvName: 'testing',
    configDir: '/tmp/tlda-agent-cap-gate-test',
    onBeforeLaunch,
    loadDaemonLaunchConfig: () => ({}),
    log: { info() {}, warn() {} },
    machineId: 'test-machine',
    permissionLedger: {},
    sendMsg() {},
    getProjects: () => [{ name: 'proj', sourceDir: null }],
    tmux() {},
  })

  const uncapped = await build(null).handlers.spawn({ name: 'a', project: 'proj' })
  const admitted = await build(async () => {}).handlers.spawn({ name: 'a', project: 'proj' })
  assert.deepEqual(admitted, uncapped, 'an admitting gate changes nothing about the launch')
  assert.equal(admitted.ok, false, 'and the launch still reaches its own error, not the gate’s')
})

// Bots are continuity infrastructure. The cap counts them, because they are load
// on the box, but it never refuses one -- a ceiling that can decline a bot's
// restart takes it down silently for as long as the box stays full.
test('a bot launch is recognised from either the request kind or the resolved harness', async () => {
  const { isBotLaunch } = await import('./agent-cap.mjs')
  assert.equal(isBotLaunch({ kind: 'bot' }), true, 'tlda agent mint --kind bot')
  assert.equal(isBotLaunch({ harness: 'bot' }), true, 'a wake, where the harness comes off the launch recipe')
  assert.equal(isBotLaunch({ kind: 'BOT' }), true)
  assert.equal(isBotLaunch({ kind: 'claude', harness: 'claude' }), false)
  assert.equal(isBotLaunch({}), false, 'an unmarked launch is not a bot')
  assert.equal(isBotLaunch(), false)
})

test('bots still count toward the cap, so the number describes the box', () => {
  assert.equal(countAwakeLocalAgents({
    sessionNames: ['fleet-launch-control', 'fleet-dev', 'fleet-bot-grammar_testing'],
  }), 3)
})

// The daemon decides the exemption from what the launch is, so the launcher has
// to hand the hook enough to tell. Without this the gate sees an empty object
// and every bot is treated as an ordinary agent.
test('the launch gate is told what kind of launch it is deciding about', async () => {
  const { createAgentLauncher } = await import('../agent-launch/agent-launch.mjs')
  const seen = []
  const launcher = createAgentLauncher({
    activeEnvName: 'testing',
    configDir: '/tmp/tlda-agent-cap-gate-test',
    onBeforeLaunch: launch => { seen.push(launch) },
    loadDaemonLaunchConfig: () => ({}),
    log: { info() {}, warn() {} },
    machineId: 'test-machine',
    permissionLedger: {},
    sendMsg() {},
    getProjects: () => [{ name: 'proj', sourceDir: null }],
    tmux() {},
  })
  await launcher.handlers.spawn({ name: 'grammar', kind: 'bot', project: 'proj' })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].kind, 'bot', 'the gate can see this is a bot and admit it')
  assert.equal(seen[0].name, 'grammar')
})

test('a bare shell does not consume a slot; an unjoined harness and bot do', () => {
  const state = runtimeSessionsFromProcessList([
    'bare\t0\t10', 'starting-shell\t0\t20', 'unjoined\t0\t30',
    'bot\t0\t40', 'exited\t1\t50',
  ].join('\n'), [
    '10 1 /bin/zsh',
    '20 1 /bin/zsh -lc codex --model example',
    '30 1 /bin/zsh', '31 30 /usr/local/bin/codex --model example',
    '40 1 /usr/local/bin/node /workspace/bot.mjs',
  ].join('\n'))
  assert.equal(state.probed, true)
  assert.deepEqual(state.names, ['unjoined', 'bot'])
  assert.deepEqual(state.uncertain, [])
})

test('a pane missing from ps is uncertain and the refusal names it', async () => {
  const state = runtimeSessionsFromProcessList('unknown\t0\t99\nknown\t0\t10', '10 1 codex')
  const gate = createAgentCapGate({ readCap: () => 33, probe: async () => state, daemonKey: 'example:testing' })
  await assert.rejects(gate.reserve('mint'), error => {
    assert.equal(error.code, 'cap-refused')
    assert.match(error.message, /unknown: pane process absent/)
    assert.match(error.message, /Runtime sessions: known/)
    return true
  })
})

test('simultaneous admission reserves the last slot before either process starts', async () => {
  const gate = createAgentCapGate({ readCap: () => 1, probe: async () => ({ probed: true, names: [] }) })
  const results = await Promise.allSettled([
    gate.reserve('mint', { name: 'first' }), gate.reserve('wake', { name: 'second' }),
  ])
  assert.equal(results[0].status, 'fulfilled')
  assert.equal(results[1].status, 'rejected')
  assert.match(results[1].reason.message, /In-flight launches: mint first \[session not assigned\]/)
  results[0].value.release()
  const next = await gate.reserve('wake', { name: 'after-release' })
  next.release()
})

test('a reservation becomes one observed runtime, never two occupied slots', async () => {
  let names = []
  const gate = createAgentCapGate({ readCap: () => 1, probe: async () => ({ probed: true, names }) })
  const slot = await gate.reserve('mint', { name: 'joining' })
  slot.setSession('fleet-joining')
  names = ['fleet-joining']
  await assert.rejects(gate.reserve('spawn'), error => {
    assert.match(error.message, /1 slot occupied/)
    assert.match(error.message, /Runtime sessions: fleet-joining/)
    assert.match(error.message, /In-flight launches: \(none\)/)
    return true
  })
  slot.release()
  await assert.rejects(gate.reserve('spawn'), /1 slot occupied/, 'a joined runtime still counts after reservation release')
})

test('a bot is admitted past a full cap but its in-flight launch still counts', async () => {
  const gate = createAgentCapGate({ readCap: () => 0, probe: async () => ({ probed: true, names: [] }) })
  const bot = await gate.reserve('wake', { harness: 'bot', name: 'continuity' })
  await assert.rejects(gate.reserve('mint'), /In-flight launches: wake continuity/)
  bot.release()
})

test('a bot shares the admission mutex but is admitted even when the ordinary launch fills the cap', async () => {
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const gate = createAgentCapGate({ readCap: () => 1, probe: async () => {
    started.resolve()
    await finish.promise
    return { probed: true, names: [] }
  } })
  const ordinary = gate.reserve('mint')
  await started.promise
  let bot = null
  const admitted = gate.reserve('wake', { harness: 'bot', name: 'continuity' }).then(slot => { bot = slot })
  await Promise.resolve()
  assert.equal(bot, null, 'all capped admissions use the same mutex')
  finish.resolve()
  await admitted
  const first = await ordinary
  assert.ok(bot, 'the bot is still admitted after the ordinary launch fills the cap')
  await first.release()
  await bot.release()
})

test('a failed launch releases its reservation and a changed cap is read on the next call', async () => {
  let cap = 1
  const gate = createAgentCapGate({ readCap: () => cap, probe: async () => ({ probed: true, names: [] }) })
  await assert.rejects(gate.run('wake', {}, async () => { throw new Error('launch failed') }), /launch failed/)
  await gate.run('mint', {}, async () => {})
  cap = 0
  await assert.rejects(gate.reserve('mint'), /cap is 0/)
  assert.equal(cap, 0, 'admission never changes the configured cap')
})

test('an uncapped launch does not wait for a runtime census', async () => {
  const gate = createAgentCapGate({ readCap: () => NO_CAP, probe: async () => { throw new Error('must not probe') } })
  const result = await gate.run('mint', {}, async slot => {
    assert.equal(slot, null)
    return { pending: true }
  })
  assert.equal(result.pending, true)
})

test('an older empty admission census cannot lose a reservation to a newer runtime census', async () => {
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  let names = []
  let probes = 0
  const gate = createAgentCapGate({ readCap: () => 1, probe: async () => {
    const snapshot = names.slice()
    if (++probes === 2) { started.resolve(); await finish.promise }
    return { probed: true, names: snapshot }
  } })
  const a = await gate.reserve('mint', { name: 'A' })
  a.setSession('fleet-A')
  const b = gate.reserve('mint', { name: 'B' }).then(slot => slot, error => error)
  await started.promise
  names = ['fleet-A']
  const observing = a.waitForRuntime()
  await new Promise(resolve => setImmediate(resolve))
  finish.resolve()
  const outcome = await b
  if (outcome.release) await outcome.release()
  await observing
  assert.equal(outcome.code, 'cap-refused', 'B must count A even though its own census started empty')
  await a.release()
})

test('giving up before exec releases the slot and reports the missing runtime inline', async () => {
  let clock = 0
  const stopped = []
  const gate = createAgentCapGate({
    readCap: () => 1, runtimeTimeoutMs: 10, runtimePollMs: 5,
    now: () => clock,
    sleep: async ms => { clock += ms },
    probe: async () => ({ probed: true, names: [], uncertain: [], observedAt: '2026-01-01T00:00:00Z' }),
    terminate: async ownership => { stopped.push(ownership); return { confirmedGone: true } },
  })
  await assert.rejects(gate.run('mint', { name: 'never-exec' }, async slot => {
    slot.setSession('fleet-never-exec')
    slot.markStarting('fleet-never-exec')
    slot.setPane('%42')
    return { pending: true }
  }), error => {
    assert.equal(error.code, 'launch-runtime-unobserved')
    assert.match(error.message, /gave up.*fleet-never-exec after 10ms/)
    assert.match(error.message, /Runtime sessions: \(none\)/)
    return true
  })
  assert.deepEqual(stopped, [{ session: 'fleet-never-exec', paneId: '%42' }])
  const after = await gate.reserve('wake')
  after.release()
})

for (const callbackFails of [true, false]) {
  const outcome = callbackFails ? 'a callback failure' : 'a runtime deadline'
  test(`failed probes after a verified runtime do not authorize cleanup on ${outcome}`, async () => {
    let clock = 0
    let state = runtimeSessionsFromProcessList('', '')
    const pane = 'fleet-resume\t0\t10\t%42'
    const failure = new Error('launch callback failed')
    const cleanup = []
    const gate = createAgentCapGate({
      readCap: () => 2, probe: async () => state, now: () => clock,
      runtimeTimeoutMs: 4, sleep: async ms => { clock += ms },
      terminate: async target => { cleanup.push(target); return { confirmedGone: true } },
    })
    await assert.rejects(gate.run('wake', { name: 'resume' }, async slot => {
      slot.markStarting('fleet-resume')
      slot.setPane('%42')
      state = runtimeSessionsFromProcessList(pane, '10 1 codex')
      assert.equal((await gate.census()).awake, 1)
      state = runtimeSessionsFromProcessList(pane, '')
      assert.equal((await gate.census()).probed, false)
      if (callbackFails) throw failure
      return { tmux_session: 'fleet-resume' }
    }), error => callbackFails ? error === failure : error.code === 'launch-runtime-unobserved')
    assert.deepEqual(cleanup, [])
    assert.equal(clock, callbackFails ? 0 : 4)
  })
}

test('wake reports the observed exit after a launch receipt without retrying or cleaning up the replacement', async () => {
  const facts = { mintId: 'mint', fleetId: 'fleet:resume', sessionId: 'session', joinedAt: 'joined' }
  const own = 'fleet-resume\t0\t10\t%42'
  const replacement = 'fleet-resume\t0\t11\t%43'
  const processes = '10 1 codex\n11 1 codex'
  const at = '2026-01-01T00:00:00Z'
  for (const confirmedGone of [true, false]) {
    let state = runtimeSessionsFromProcessList('', '')
    let attempts = 0
    const cleanup = []
    const cap = createAgentCapGate({
      readCap: () => 2, probe: async () => ({ ...state, observedAt: at }),
      terminate: async target => {
        cleanup.push(target)
        if (confirmedGone) state = runtimeSessionsFromProcessList(replacement, processes)
        return { confirmedGone, reason: 'cleanup could not be verified' }
      },
      sleep: async () => assert.fail('observed exit must not wait for the runtime deadline'),
    })
    const wake = createDaemonWakeCore({
      store: { resolve: () => facts },
      processAlive: async () => attempts > 0,
      sleep: async () => assert.fail('observed exit must not retry'),
      resumeSession: () => cap.run('wake', { name: 'resume' }, async slot => {
        attempts++
        slot.markStarting('fleet-resume')
        slot.setPane('%42')
        state = runtimeSessionsFromProcessList(own, processes)
        assert.equal((await cap.census()).awake, 1)
        state = runtimeSessionsFromProcessList(`fleet-resume\t1\t10\t%42\t9\t\n${replacement}`, processes)
        return { tmux_session: 'fleet-resume' }
      }),
    })
    await assert.rejects(wake({ fleet_id: facts.fleetId, wait_until_complete: true }), error => {
      assert.equal(error.code, 'launch-runtime-exited')
      assert.match(error.message, /pane %42 in fleet-resume exit \(status 9\)/)
      assert.ok(error.message.includes(at))
      assert.equal(!!error.reservationRetained, !confirmedGone)
      return true
    })
    assert.equal(attempts, 1)
    assert.deepEqual(cleanup, [{ session: 'fleet-resume', paneId: '%42', deadOnly: true }])
    assert.equal((await cap.census()).awake, confirmedGone ? 1 : 2)
  }
})

test('a replacement and an uncertain pane observation are not proof the launched pane exited', async () => {
  let state = runtimeSessionsFromProcessList('', '')
  let polls = 0
  const cap = createAgentCapGate({
    readCap: () => 3, probe: async () => state,
    sleep: async () => {
      polls++
      state = polls === 1
        ? { ...state, panesProbed: false, deadPanes: [{ session: 'fleet-resume', paneId: '%42', status: '9' }] }
        : runtimeSessionsFromProcessList('fleet-resume\t0\t10\t%42', '10 1 codex')
    },
    terminate: async () => assert.fail('a later positive observation should keep the launch'),
  })
  const result = await cap.run('wake', { name: 'resume' }, async slot => {
    slot.markStarting('fleet-resume')
    slot.setPane('%42')
    state = runtimeSessionsFromProcessList('fleet-resume\t0\t11\t%43\nfleet-resume\t1\t12\t%44\t1', '11 1 codex')
    return { tmux_session: 'fleet-resume' }
  })
  assert.equal(polls, 2)
  assert.equal(result.tmux_session, 'fleet-resume')
})

test('unverified termination retains capacity until a later census verifies that owned pane is gone', async () => {
  let clock = 0
  let state = { probed: true, names: [], uncertain: [] }
  const gate = createAgentCapGate({
    readCap: () => 1, runtimeTimeoutMs: 1, now: () => clock,
    sleep: async ms => { clock += ms }, probe: async () => state,
    terminate: async () => ({ confirmedGone: false, reason: 'tmux verification timed out' }),
  })
  await assert.rejects(gate.run('mint', { name: 'uncertain' }, async slot => {
    slot.markStarting('fleet-uncertain')
    slot.setPane('%43')
  }), error => {
    assert.equal(error.reservationRetained, true)
    assert.match(error.message, /cap reservation is retained/)
    return true
  })
  await assert.rejects(gate.reserve('mint', { name: 'B' }), error => {
    assert.match(error.message, /In-flight launches: mint uncertain/)
    assert.match(error.message, /termination unverified \(tmux verification timed out\)/)
    return true
  })
  state = { ...state, panesProbed: true, paneIds: [], sessionNames: [] }
  const after = await gate.reserve('mint', { name: 'verified-gone' })
  after.release()
})

test('the legacy spawn hook releases on an early validation return or exception', async () => {
  const { createAgentLauncher } = await import('../agent-launch/agent-launch.mjs')
  let released = 0
  let throwProjects = false
  const launcher = createAgentLauncher({
    onBeforeLaunch: () => ({ release: () => { released++ } }),
    getProjects: () => { if (throwProjects) throw new Error('project read failed'); return [] },
    configDir: '/tmp/tlda-agent-cap-gate-test',
    log: { info() {}, warn() {} },
  })
  assert.equal((await launcher.handlers.spawn({ name: 'invalid' })).ok, false)
  assert.equal(released, 1)
  throwProjects = true
  await assert.rejects(launcher.handlers.spawn({ name: 'throwing' }), /project read failed/)
  assert.equal(released, 2)
})

test('a session holding a retained reservation refuses a second launch instead of leaking another slot', async () => {
  const state = { probed: true, names: [], uncertain: [], panesProbed: true, paneIds: ['%43'], sessionNames: ['fleet-uncertain'] }
  const terminated = []
  const gate = createAgentCapGate({
    readCap: () => 3, runtimeTimeoutMs: 1, probe: async () => state,
    terminate: async ownership => { terminated.push(ownership); return { confirmedGone: false, reason: 'tmux verification timed out' } },
  })
  const launchInto = (name, session) => gate.run('wake', { name }, async slot => {
    slot.markStarting(session)
    slot.setPane('%43')
    throw new Error('harness exited during startup')
  })
  await assert.rejects(launchInto('first', 'fleet-uncertain'), error => error.reservationRetained === true)
  for (let attempt = 0; attempt < 5; attempt++) {
    await assert.rejects(launchInto(`again-${attempt}`, 'fleet-uncertain'), error => {
      assert.equal(error.code, 'launch-session-reserved')
      assert.match(error.message, /tmux session fleet-uncertain already holds a cap reservation from wake first/)
      assert.match(error.message, /termination could not be verified \(tmux verification timed out\)/)
      assert.match(error.message, /released when a census shows pane %43 gone/)
      return true
    })
  }
  assert.equal(terminated.length, 1, 'a refused launch created nothing and asks for no termination')
  // One slot is held for the one retained session; the other two remain.
  const a = await gate.reserve('mint', { name: 'a' })
  const b = await gate.reserve('mint', { name: 'b' })
  await assert.rejects(gate.reserve('mint', { name: 'c' }), error => error.code === 'cap-refused')
  await a.release()
  await b.release()
})

test('a launch the launcher declined owns nothing and frees its slot', async () => {
  const terminated = []
  const gate = createAgentCapGate({
    readCap: () => 1, runtimeTimeoutMs: 1,
    probe: async () => ({ probed: true, names: [], uncertain: [], panesProbed: true, paneIds: ['%7'], sessionNames: ['fleet-bare'] }),
    terminate: async ownership => { terminated.push(ownership); return { confirmedGone: false, reason: 'not owned' } },
  })
  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(gate.run('wake', { name: 'bare' }, async slot => {
      slot.markStarting('fleet-bare')
      slot.markNotStarted()
      throw new Error('wake declined to replace it')
    }), /wake declined to replace it/)
  }
  assert.deepEqual(terminated, [])
  const after = await gate.reserve('mint', { name: 'after' })
  await after.release()
})

// 2026-12-05T05:11Z on mini:testing: 21 runtime sessions and three in-flight
// wakes of classroom-deputy-sol made 24, and the cap refused every other launch.
test('a second launch of an agent already in flight takes no slot', async () => {
  const gate = createAgentCapGate({ readCap: () => 3, probe: async () => ({ probed: true, names: ['fleet-a'] }) })
  const first = await gate.reserve('wake', { name: 'classroom-deputy-sol' })
  for (const operation of ['wake', 'mint']) {
    await assert.rejects(gate.reserve(operation, { name: 'classroom-deputy-sol' }), error => {
      assert.equal(error.code, 'launch-agent-in-flight')
      assert.match(error.message, /wake classroom-deputy-sol is already in flight \[session not assigned\]/)
      return true
    })
  }
  assert.equal((await gate.census()).awake, 2, 'one running session plus one launch, not three')
  const other = await gate.reserve('wake', { name: 'another-agent' })
  other.release()
  await first.release()
  const again = await gate.reserve('wake', { name: 'classroom-deputy-sol' })
  again.release()
})

test('a wake refused on a full machine is not sent to the cloud, where the agent does not live', () => {
  const census = { cap: 2, awake: 2, daemonKey: 'box:test' }
  assert.match(agentCapRefusal('wake', census), /full: hibernate one of its agents first/)
  assert.doesNotMatch(agentCapRefusal('wake', census), /cloud/)
  for (const operation of ['mint', 'wake']) assert.doesNotMatch(agentCapRefusal(operation, census), /agent cap \d/)
})

test('what a person asked for starts on a full machine, and counts', async () => {
  const names = ['a', 'b']
  const gate = createAgentCapGate({ readCap: () => 2, daemonKey: 'box:test', probe: async () => ({ probed: true, names }) })
  await assert.rejects(gate.reserve('mint', { name: 'asked-by-an-agent' }), error => error.code === 'cap-refused')
  const slot = await gate.reserve('mint', { name: 'asked-by-a-person', byPerson: true })
  assert.ok(slot)
  assert.equal((await gate.census()).awake, 3)
  await assert.rejects(gate.reserve('mint', { name: 'asked-by-a-person', byPerson: true }), error => error.code === 'launch-agent-in-flight')
  await slot.release()
})

test('only the server can say that a person asked', () => {
  assert.equal(askedByPerson({ id: 'fleet:somebody', human: true }), true)
  for (const requester of [undefined, null, {}, { id: 'fleet:agent', human: false }, { id: 'fleet:agent', human: 'yes' }, { id: 'localhost', human: true }]) assert.equal(askedByPerson(requester), false)
  // A command on this machine keeps what it may do there, and can name nobody.
  const params = { name: 'x', requester: { id: 'fleet:somebody', human: true } }
  assert.deepEqual(fromThisMachine(params), { name: 'x', requester: { id: 'localhost', human: true } })
  assert.equal(askedByPerson(fromThisMachine(params).requester), false)
  const agent = { requester: { id: 'fleet:agent', human: false } }
  assert.equal(fromThisMachine(agent), agent)
})
