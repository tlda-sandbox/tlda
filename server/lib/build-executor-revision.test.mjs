import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import test from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { EXECUTOR_PROTOCOL_VERSION, requireMatchingExecutorRevision } from './build-executor-protocol.mjs'
import { createRemoteTransport } from './build-transport.mjs'

test('remote builds require the executor to run the server revision', () => {
  assert.doesNotThrow(() => requireMatchingExecutorRevision('b5704f3c6', 'b5704f3c6'))
  assert.throws(
    () => requireMatchingExecutorRevision('b5704f3c6', 'a877ada2bc'),
    /executor revision a877ada2bc does not match server revision b5704f3c6/,
  )
  assert.throws(
    () => requireMatchingExecutorRevision('b5704f3c6', null),
    /did not report a revision/,
  )
})

test('remote transport refuses a stale executor before opening the build socket', async () => {
  let connected = false
  const exited = new Promise(resolve => {
    createRemoteTransport({
      executorUrl: 'ws://executor.example:7711',
      token: 'secret',
      stagingRoot: join(tmpdir(), `tlda-revision-staging-${process.pid}`),
      expectedRevision: 'b5704f3c6',
      // No retry here: this test asserts refusal, not the retry loop (which
      // would otherwise spend the whole health budget re-probing a stale host).
      healthRetryBudgetMs: 0,
      readProject: async () => ({ name: 'course', format: 'qmd' }),
      publishedHead: async () => 'published-revision',
      fetchImpl: async url => {
        assert.equal(url, 'http://executor.example:7711/health')
        return new Response(JSON.stringify({ ok: true, protocol: 1, revision: 'a877ada2bc' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
      connect: () => { connected = true; throw new Error('socket must not open') },
    }).start(
      { name: 'course', kind: 'build', sourceRevision: 'source-revision', acceptSeq: 1 },
      {
        onMessage() {},
        onError() {},
        onExit: (code, signal, output) => resolve({ code, signal, output }),
      },
    )
  })

  const result = await exited
  assert.equal(connected, false)
  assert.equal(result.code, 1)
  assert.match(result.output, /executor revision a877ada2bc does not match server revision b5704f3c6/)
})

test('down and stale book executors request the default executor without entering the normal retry backoff', async () => {
  for (const unavailable of [
    async () => { throw new Error('connection refused') },
    async () => Response.json({ ok: true, protocol: 3, revision: 'stale', rsync: { port: 7712 } }),
  ]) {
    let probes = 0
    let connected = false
    const result = await new Promise(resolve => {
      const transport = createRemoteTransport({
        executorUrl: 'ws://127.0.0.1:7711',
        stagingRoot: join(tmpdir(), `tlda-book-offload-health-${process.pid}`),
        expectedRevision: 'current',
        fallbackOnUnavailable: true,
        readProject: async () => ({ name: 'course' }),
        fetchImpl: (url, options) => { probes++; assert.ok(options.signal); return unavailable(url) },
        connect: () => { connected = true; throw new Error('must not connect') },
      })
      transport.start({ name: 'course' }, {
        onMessage() {},
        onError() {},
        onExit: (code, _signal, output, exit) => resolve({ code, output, exit }),
      })
    })
    assert.equal(probes, 1)
    assert.equal(connected, false)
    assert.equal(result.code, 1)
    assert.match(result.output, /unavailable/)
    assert.deepEqual(result.exit, { executorLost: true, retryOnDefaultExecutor: true })
  }
})

test('a ready book executor requests the default executor if its build socket closes', async t => {
  const stagingRoot = await mkdtemp(join(tmpdir(), 'tlda-book-offload-stage-'))
  t.after(() => rm(stagingRoot, { recursive: true, force: true }))
  const socket = new EventEmitter()
  const result = await new Promise(resolve => {
    createRemoteTransport({
      executorUrl: 'ws://127.0.0.1:7711',
      stagingRoot,
      expectedRevision: 'current',
      fallbackOnUnavailable: true,
      readProject: async () => ({ name: 'course' }),
      fetchImpl: async () => Response.json({
        ok: true, protocol: EXECUTOR_PROTOCOL_VERSION, revision: 'current', rsync: { port: 7712 },
      }),
      connect: () => {
        queueMicrotask(() => socket.emit('close'))
        return socket
      },
    }).start({ name: 'course' }, {
      onMessage() {},
      onError() {},
      onExit: (code, _signal, output, exit) => resolve({ code, output, exit }),
    })
  })
  assert.equal(result.code, 1)
  assert.match(result.output, /closed the connection/)
  assert.deepEqual(result.exit, { executorLost: true, retryOnDefaultExecutor: true })
})
