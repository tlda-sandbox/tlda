import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { listRuntimeSessionNames, terminateOwnedTmuxPane } from './tmux.mjs'

test('termination kills only the created pane and verifies absence while preserving sibling panes', async () => {
  let rows = '%11\tfleet-owned\n%12\tfleet-owned\n%20\tfleet-other\n'
  const killed = []
  const result = await terminateOwnedTmuxPane({ session: 'fleet-owned', paneId: '%11' }, {
    tmuxSocket: 'unused',
    tmuxExec: async (_socket, operation, ...args) => {
      if (operation === 'list-panes') return { stdout: rows }
      assert.equal(operation, 'kill-pane')
      killed.push(args)
      rows = rows.replace('%11\tfleet-owned\n', '')
      return { stdout: '' }
    },
  })
  assert.equal(result.confirmedGone, true)
  assert.deepEqual(killed, [['-t', '%11']])
  assert.equal(rows, '%12\tfleet-owned\n%20\tfleet-other\n')
})

test('kill-pane success is insufficient when the follow-up still sees the pane', async () => {
  const result = await terminateOwnedTmuxPane({ session: 'fleet-owned', paneId: '%11' }, {
    tmuxExec: async (_socket, operation) => ({ stdout: operation === 'list-panes' ? '%11\tfleet-owned\n' : '' }),
  })
  assert.equal(result.confirmedGone, false)
  assert.match(result.reason, /remains after kill-pane/)
})

test('an ownership mismatch or failed probe never authorizes killing another pane', async () => {
  const mismatch = await terminateOwnedTmuxPane({ session: 'fleet-owned', paneId: '%11' }, {
    tmuxExec: async (_socket, operation) => {
      assert.equal(operation, 'list-panes')
      return { stdout: '%11\tfleet-other\n' }
    },
  })
  assert.equal(mismatch.confirmedGone, false)
  const unknown = await terminateOwnedTmuxPane({ session: 'fleet-owned', paneId: '%11' }, {
    tmuxExec: async () => { throw new Error('tmux timed out') },
  })
  assert.equal(unknown.confirmedGone, false)
  assert.match(unknown.reason, /timed out/)
})

test('dead-only cleanup preserves live panes and removes the positively dead pane on isolated tmux', async t => {
  if (spawnSync('tmux', ['-V']).status !== 0) return t.skip('tmux is not installed')
  const tmuxSocket = `tlda-owned-pane-${randomUUID()}`
  const session = 'owned-pane-control'
  const run = (...args) => {
    const result = spawnSync('tmux', ['-L', tmuxSocket, '-f', '/dev/null', ...args], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  t.after(() => spawnSync('tmux', ['-L', tmuxSocket, 'kill-server']))
  const paneId = run('new-session', '-d', '-P', '-F', '#{pane_id}', '-s', session, 'sleep 15')
  run('set-option', '-t', session, 'remain-on-exit', 'on')
  const sibling = run('split-window', '-d', '-P', '-F', '#{pane_id}', '-t', paneId, 'sleep 15')
  const cleanup = () => terminateOwnedTmuxPane({ session, paneId, deadOnly: true }, { tmuxSocket })
  const observeExit = async () => {
    run('respawn-pane', '-k', '-t', paneId, 'exit 9')
    for (let attempt = 0; attempt < 20 && run('display-message', '-p', '-t', paneId, '#{pane_dead}') === '0'; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.deepEqual((await listRuntimeSessionNames({ tmuxSocket })).deadPanes, [{ session, paneId, status: '9', signal: null }])
  }
  await observeExit()
  const deadPid = run('display-message', '-p', '-t', paneId, '#{pane_pid}')
  run('respawn-pane', '-t', paneId, 'sleep 15')
  const replacementPid = run('display-message', '-p', '-t', paneId, '#{pane_pid}')
  assert.notEqual(replacementPid, deadPid)
  assert.equal((await cleanup()).confirmedGone, false)
  assert.equal(run('display-message', '-p', '-t', paneId, '#{pane_dead} #{pane_pid}'), `0 ${replacementPid}`)
  await observeExit()
  assert.equal((await cleanup()).confirmedGone, true)
  assert.equal(run('list-panes', '-a', '-F', '#{pane_id}'), sibling)
})
