import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createMachineRpc } from './machine-rpc.mjs'

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

test('a same-id re-send while the first is still running joins it, with persistence on', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-rpc-inflight-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sent = []
  const gate = deferred()
  let executions = 0
  const rpc = createMachineRpc({ sendMsg: message => sent.push(message), executionDbPath: join(dir, 'executions.sqlite') })
  rpc.register({
    wake: async () => {
      executions++
      await gate.promise
      return { ok: true }
    },
  })
  // The server's launch attempt ends at 60s and re-sends under the same id
  // while a slow wake is still running.
  const request = { type: 'rpc', id: 'wake-1', op: 'wake', agent_id: 'fleet:x' }
  const first = rpc.handleRpc(request)
  await new Promise(resolve => setImmediate(resolve))
  const resend = rpc.handleRpc(request)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, [], 'the re-send must not be answered before the execution settles')
  gate.resolve()
  await Promise.all([first, resend])
  assert.equal(executions, 1)
  assert.deepEqual(sent.map(reply => [reply.id, reply.result, reply.reason]), [
    ['wake-1', { ok: true }, undefined],
    ['wake-1', { ok: true }, undefined],
  ])
})

test('stopping keeps every known result and refuses what is new, also after a restart', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'tlda-shutdown-rpc-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const replies = [], handled = []
  let finish
  const gate = new Promise(resolve => { finish = resolve })
  let stopping = false
  const dispatcher = isShuttingDown => {
    const rpc = createMachineRpc({ sendMsg: reply => { replies.push(reply); return true }, log: { info() {} }, executionDbPath: join(directory, 'executions.sqlite'), isShuttingDown })
    rpc.register({
      work: async msg => { handled.push(msg.id); if (msg.wait) await gate; return 'done' },
      'send-key': async msg => { handled.push(msg.id); await gate; return 'sent' },
    })
    return rpc
  }
  const rpc = dispatcher(() => stopping)
  const completed = { type: 'rpc', id: 'before', op: 'work' }
  await rpc.handleRpc(completed)
  assert.equal(replies.at(-1).result, 'done')
  const running = { type: 'rpc', id: 'running', op: 'work', wait: true }
  const replayable = { type: 'rpc', id: 'restart-safe', op: 'send-key', key: 'C-End' }
  const first = rpc.handleRpc(running)
  const safeFirst = rpc.handleRpc(replayable)
  await new Promise(resolve => setImmediate(resolve))
  const pending = rpc.requestWithReply({ type: 'accepted-record' }, { timeoutMs: 1000 })
  const record = replies.at(-1)
  stopping = true

  const count = replies.length
  const duplicate = rpc.handleRpc(running)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(replies.length, count, 'an in-flight duplicate waits for its accepted execution')
  await rpc.handleRpc({ ...running, wait: false })
  assert.match(replies.at(-1).error, /id reused with different operation or payload/)
  await rpc.handleRpc(completed)
  assert.equal(replies.at(-1).result, 'done', 'a completed duplicate retains its result')
  await rpc.handleRpc({ type: 'rpc', id: 'after', op: 'work' })
  assert.equal(replies.at(-1).reason, 'daemon-shutting-down')
  assert.match(replies.at(-1).error, /request was not executed/)

  // A new dispatcher has no live entries, only the persisted records.
  const restarted = dispatcher(() => true)
  await restarted.handleRpc(completed)
  assert.equal(replies.at(-1).result, 'done', 'a persisted result survives')
  for (const request of [running, replayable]) {
    await restarted.handleRpc(request)
    assert.equal(replies.at(-1).reason, 'indeterminate-after-restart')
    assert.match(replies.at(-1).error, /operation was not replayed/)
  }
  rpc.handleReply({ id: record.id, result: 'accepted' })
  assert.equal(await pending, 'accepted', 'an answer to an own request still arrives')
  finish()
  await Promise.all([first, duplicate, safeFirst])
  assert.deepEqual(handled, ['before', 'running', 'restart-safe'], 'duplicates and refusals start no handler')
})
