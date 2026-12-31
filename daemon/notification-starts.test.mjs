import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { exitedPaneOutput, listRunningSessionNames } from '../agent-launch/tmux.mjs'
import { assertCodexKickoffDelivered } from '../agent-launch/launch-result.mjs'
import { createAgentCapGate } from './agent-cap.mjs'
import { createDeferredNotificationWakes } from './deferred-notification-wakes.mjs'
import { createNotificationStarts } from './notification-starts.mjs'

test('the third exiting program pauses message starts and reports its own output once', async t => {
  if (spawnSync('tmux', ['-V']).status !== 0) return t.skip('tmux unavailable')
  const tmuxSocket = `tlda-exit-${randomUUID()}`
  const run = (...args) => execFileSync('tmux', ['-L', tmuxSocket, '-f', '/dev/null', ...args], { encoding: 'utf8' }).trim()
  t.after(() => spawnSync('tmux', ['-L', tmuxSocket, 'kill-server']))
  const id = 'fleet:throwaway'
  const session = 'throwaway'
  const paneId = run('new-session', '-d', '-P', '-F', '#{pane_id}', '-s', session, 'cat')
  run('set-option', '-t', paneId, 'remain-on-exit', 'on')
  assert.equal(await exitedPaneOutput({ session, paneId }, { tmuxSocket }), null)
  const reports = []
  const starts = createNotificationStarts({
    readExit: pane => exitedPaneOutput(pane, { tmuxSocket }), send: row => reports.push(row),
    stopping: () => false, log: () => {},
  })
  let count = 0
  async function launch(agentId, notice) {
    const created = await starts.begin(agentId, notice)
    run('respawn-pane', '-k', '-t', paneId, `echo "token=private"; echo "failed attempt ${++count}" >&2; exit 9`)
    created({ tmuxSession: session, paneId })
    for (let i = 0; i < 100 && run('display-message', '-p', '-t', paneId, '#{pane_dead}') === '0'; i++) await delay(20)
    assert.equal(run('display-message', '-p', '-t', paneId, '#{pane_dead_status}'), '9')
  }
  const sweep = async () => {
    const { names } = await listRunningSessionNames({ tmuxSocket })
    await starts.sweep(new Set(names))
  }
  const gate = createAgentCapGate({ readCap: () => null })
  const first = { sender: 'fleet:first' }
  await assert.rejects(gate.run('wake', { onRuntimeExited: () => starts.exited(id, first) }, async () => {
    await launch(id, first)
    assertCodexKickoffDelivered(false, session, { detail: { paneExited: true } })
  }), { code: 'launch-runtime-exited' })
  await launch(id, { sender: 'fleet:second' })
  await starts.exited(id, first)
  await sweep()
  assert.equal(reports.length, 0)
  let raised = true
  const queue = createDeferredNotificationWakes({
    checkPressure: () => ({ probed: true, raised }), census: () => ({ probed: true, awake: 0, cap: 1 }), wake: launch,
  })
  queue.defer(id, { reason: 'memory-pressure-held', notice: { sender: 'fleet:held' }, observedAt: new Date(1).toISOString() })
  queue.refreshIfPending(id, new Date(2).toISOString(), { sender: 'fleet:third' })
  assert.equal((await queue.serve()).heldByPressure, true)
  assert.equal(count, 2)
  raised = false
  assert.equal((await queue.serve()).served, 1)
  await Promise.all([sweep(), sweep()])
  await assert.rejects(launch(id, { sender: 'fleet:fourth' }), /paused/)
  assert.equal(count, 3)
  assert.equal(reports.length, 1)
  assert.equal(reports[0].sender, 'fleet:third')
  assert.equal(reports[0].consecutive, 3)
  assert.equal(reports[0].pane_tail, 'token=***\nfailed attempt 3')
  starts.clear(id)
  await launch(id, {})
  await sweep()
  assert.equal(count, 4)
  assert.equal(starts.paused(id), false)
})

test('login during an exit probe and a daemon shutdown both discard that observation', async () => {
  let stopping = false
  const log = []
  const starts = createNotificationStarts({ readExit: async () => 'exited', send: assert.fail, stopping: () => stopping, log: line => log.push(line) })
  const begin = async () => (await starts.begin('fleet:a', {}))({ tmuxSession: 'agent', paneId: '%1' })
  await begin()
  const pending = starts.sweep(new Set())
  starts.clear('fleet:a')
  await pending
  await begin()
  stopping = true
  await starts.sweep(new Set())
  assert.deepEqual(log, [])
})
