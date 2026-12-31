import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rollback } from '../bin/rollback.mjs'

const a = 'a'.repeat(40), b = 'b'.repeat(40)
function rehearsal({ refuse = false, failMove = false, failRecovery = false, lostReply = false } = {}) {
  const state = { server: b, daemon: b, held: false, moves: [] }
  const local = {
    lock() { assert.equal(state.held, false); state.held = true; return () => { state.held = false } },
    hold() { state.held = true },
    verify(sha) { assert.equal(state.server, sha); assert.equal(state.daemon, sha) },
    current() { return state.daemon },
    check(from, target, tip) {
      if (refuse) throw new Error('Override active')
      assert.equal(tip, b)
      assert.equal(state.daemon, from)
      assert.notEqual(target, from)
    },
    move(from, to) {
      assert.ok(state.held)
      assert.equal(state.daemon, from)
      state.moves.push(to)
      if (to === b && failRecovery) throw new Error('Recovery failed')
      state.daemon = to
      if (to === a && failMove) throw new Error('No fresh stamp')
    },
  }
  function remote(from) {
    const target = from === a ? b : a
    let decision
    return {
      read(phase) {
        if (phase === 'verified') assert.equal(state.server, target)
        return { sha: target, accepted: b }
      },
      send(reply) {
        decision = reply
        if (reply === 'switch') state.server = target
        if (reply === 'accept') local.verify(target)
      },
      abort() { if (decision !== 'accept') state.server = from },
      async finish() { if (lostReply) throw new Error('Lost reply') },
    }
  }
  return { state, run: sha => rollback(sha, local, remote) }
}
test('confirm both changes of direction under one lock without changing the tip', async () => {
  const { run, state } = rehearsal()
  assert.deepEqual(await run(b), { accepted: b, served: a })
  assert.deepEqual(await run(a), { accepted: b, served: b })
  assert.deepEqual(state, { server: b, daemon: b, held: false, moves: [a, b] })
})
test('a refused preflight leaves both in place', async () => {
  const { run, state } = rehearsal({ refuse: true })
  await assert.rejects(run(b), /Override active/)
  assert.deepEqual(state, { server: b, daemon: b, held: false, moves: [] })
})
test('a missing daemon stamp restores both, but a failed recovery keeps the lock', async () => {
  for (const failRecovery of [false, true]) {
    const { run, state } = rehearsal({ failMove: true, failRecovery })
    await assert.rejects(run(b), failRecovery ? /deploy lock held/ : /No fresh stamp/)
    assert.equal(state.held, failRecovery)
    assert.equal(state.server, b)
    assert.equal(state.daemon, failRecovery ? a : b)
  }
})
test('a lost acceptance reply does not revert just one side of a verified pair', async () => {
  const { run, state } = rehearsal({ lostReply: true })
  await assert.rejects(run(b), /Lost reply/)
  assert.deepEqual(state, { server: a, daemon: a, held: false, moves: [a] })
})
