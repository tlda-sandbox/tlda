import assert from 'node:assert/strict'
import test from 'node:test'

import { createBuildQueue } from './build-queue.mjs'

function harness({ slots = 1, draws = [0.5], heads = {}, ancestors = {}, relayMessage = () => {}, exitOnCancel = true, getIsViewed } = {}) {
  const started = []
  const dispositions = [], rebase = []
  const signals = []
  let drawIndex = 0
  const queue = createBuildQueue({
    transport: {
      start(job, handlers) {
        const run = { job, handlers, cancelled: false }
        started.push(run)
        return { cancel(reason) {
          run.cancelled = true
          run.reason = reason
          signals.push(job.sourceRevision)
          if (exitOnCancel) void handlers.onExit(null)
        } }
      },
    },
    getProjectsDir: () => '/projects',
    getIsViewed,
    relayMessage,
    onRebaseRequired: job => rebase.push(job.sourceRevision),
    recordDisposition(job, state, result) { dispositions.push({ revision: job.sourceRevision, state, result }) },
    getCurrentHead: async name => heads[name] ?? null,
    isAncestor: async (a, b, name) => Object.prototype.hasOwnProperty.call(ancestors, `${a}>${b}`)
      ? ancestors[`${a}>${b}`] === true
      : a === b || a === heads[name],
    random() { return draws[drawIndex++] },
  }, { maxConcurrency: slots })
  const submit = (revision, daemonId, branch = 'main', extra = {}) =>
    queue.admitBuild('paper', { revision, daemonId, branch, ...extra })
  async function flush() { await new Promise(resolve => setImmediate(resolve)) }
  async function finishAll() {
    const finished = new Set()
    for (;;) {
      await flush()
      const run = started.find(item => !finished.has(item))
      if (!run) {
        if (queue.inspect().pending.length === 0 && queue.inspect().running.length === 0) return
        continue
      }
      finished.add(run)
      await run.handlers.onExit(0)
    }
  }
  return { queue, submit, started, dispositions, rebase, signals, flush, finishAll, drawsUsed: () => drawIndex }
}

test('queue inspection and project status never load the full submission history', () => {
  const { queue } = harness()
  const { store } = queue
  try {
    const add = (project, revision, state, kind = 'build') => store.admit({
      project, revision, state, kind, daemonId: 'local', branch: 'main', fractionalPriority: 0.5,
    })
    add('old', 'a', 'complete')
    add('paper', 'b', 'pending')
    add('deck', 'c', 'running', 'preview')
    const list = store.list.bind(store)
    store.list = (state, project) => {
      assert.ok(state || project, 'unrestricted build_submissions read')
      return list(state, project)
    }
    const snapshot = queue.inspect()
    assert.deepEqual(snapshot.pending.map(job => job.name), ['paper'])
    assert.deepEqual(snapshot.running.map(job => job.name), ['deck'])
    assert.equal(queue.isBuilding('old'), false)
    assert.equal(queue.isBuilding('paper'), true)
    assert.equal(queue.isBuilding('deck'), true)
    assert.equal(queue.isBuildKindPending('deck'), false)
    assert.equal(queue.isBuildKindPending('deck', 'preview'), true)
    assert.equal(queue.isBuildKindPending('paper'), true)
  } finally {
    store.close()
  }
})

test('one project publication lock does not block another project admission', async () => {
  let releaseSurvival
  const survivalHeld = new Promise(resolve => { releaseSurvival = resolve })
  const queue = createBuildQueue({
    transport: { start() { return { cancel() {} } } },
    getProjectsDir: () => '/projects',
    serializeProject: async (project, operation) => {
      if (project === 'survival') await survivalHeld
      return operation()
    },
  }, { maxConcurrency: 2 })

  const blocked = queue.admitBuild('survival', { revision: 'survival-revision', daemonId: 'mini:testing' })
  await new Promise(resolve => setImmediate(resolve))
  const admitted = await Promise.race([
    queue.admitBuild('survival-response', { revision: 'response-revision', daemonId: 'mini:testing' }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('independent admission blocked')), 100)),
  ])
  assert.equal(admitted.project, 'survival-response')
  releaseSurvival()
  await blocked
})

test('duplicate pending admission acknowledges immediately and keeps admission bookkeeping', async () => {
  let holdPublication = false
  let releasePublication
  const publicationHeld = new Promise(resolve => { releasePublication = resolve })
  const admissions = []
  const started = []
  const queue = createBuildQueue({
    transport: {
      start(job) {
        started.push(job)
        return { cancel() {} }
      },
    },
    getProjectsDir: () => '/projects',
    recordAdmission(job) { admissions.push(job.sourceRevision) },
    serializeProject: async (_project, operation) => {
      if (holdPublication) await publicationHeld
      return operation()
    },
  })

  // This is the state recovered from durable storage before drain has started
  // it: the exact duplicate-admission case must acknowledge first and then
  // nudge this pending row into the free worker slot.
  const first = queue.store.admit({
    project: 'paper',
    revision: 'same-revision',
    daemonId: 'mini:testing',
    branch: 'main',
    fractionalPriority: 0.5,
  }).row
  assert.equal(first.state, 'pending')
  assert.equal(started.length, 0)
  holdPublication = true
  const duplicate = await Promise.race([
    queue.admitBuild('paper', { revision: 'same-revision', daemonId: 'mini:testing' }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('duplicate admission waited for publication')), 100)),
  ])

  assert.equal(duplicate.id, first.id)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(admissions, ['same-revision'])
  assert.equal(started.length, 1)
  assert.equal(started[0].sourceRevision, 'same-revision')
  releasePublication()
})

test('priority is sampled once and integer ring positions dominate stored draws', async () => {
  const h = harness({ slots: 1, draws: [0.01, 0.99, 0.2], heads: { paper: 'head' } })
  await h.submit('a1', 'a')
  await h.flush()
  await h.submit('b1', 'b')
  await h.submit('a2', 'a')
  await h.flush()
  assert.equal(h.drawsUsed(), 3)
  const queued = h.queue.inspect().pending
  const b = queued.find(job => job.sourceRevision === 'b1')
  const a = queued.find(job => job.sourceRevision === 'a2')
  assert.ok(a.integerPriority > b.integerPriority)
  assert.ok(a.priority > b.priority)
  const saved = queued.map(job => [job.sourceRevision, job.priority])
  await h.started[0].handlers.onExit(0)
  await h.flush()
  assert.equal(h.drawsUsed(), 3)
  for (const [revision, priority] of saved) {
    const job = [...h.queue.inspect().pending, ...h.queue.inspect().running].find(item => item.sourceRevision === revision)
    if (job) assert.equal(job.priority, priority)
  }
  await h.finishAll()
})

test('equal integer positions are ordered by their independently stored draws', async () => {
  const h = harness({ slots: 1, draws: [0.1, 0.2, 0.8], heads: { paper: 'head' } })
  await h.submit('blocker', 'other')
  await h.flush()
  await h.submit('low', 'a')
  await h.submit('high', 'a')
  await h.flush()
  const [lowJob, highJob] = ['low', 'high'].map(revision => h.queue.inspect().pending.find(job => job.sourceRevision === revision))
  assert.equal(lowJob.integerPriority, highJob.integerPriority)
  assert.ok(highJob.priority > lowJob.priority)
  await h.started[0].handlers.onExit(0)
  await h.flush()
  assert.equal(h.started[1].job.sourceRevision, 'high')
  await h.finishAll()
})

test('submission does not rotate; start rotates only future submissions', async () => {
  const h = harness({ slots: 1, draws: [0.1, 0.2, 0.3, 0.4], heads: { paper: 'head' } })
  await h.submit('blocker', 'blocker')
  await h.flush()
  await h.submit('a1', 'a')
  await h.submit('b1', 'b')
  await h.flush()
  const a1Priority = h.queue.inspect().pending.find(j => j.sourceRevision === 'a1').priority
  await h.started[0].handlers.onExit(0)
  await h.flush()
  assert.equal(h.started[1].job.sourceRevision, 'a1')
  await h.submit('a2', 'a')
  await h.flush()
  assert.ok(h.queue.inspect().pending.find(j => j.sourceRevision === 'b1').integerPriority > h.queue.inspect().pending.find(j => j.sourceRevision === 'a2').integerPriority)
  assert.equal(h.started[1].job.priority, a1Priority)
  await h.finishAll()
})

test('pending descendant thins ancestor without starting or signalling it', async () => {
  const h = harness({ slots: 1, draws: [0.1, 0.2, 0.3], heads: { paper: 'head' }, ancestors: { 'old>new': true } })
  await h.submit('blocker', 'other')
  await h.flush()
  await h.submit('old', 'a')
  await h.submit('new', 'a')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(h.started.map(x => x.job.sourceRevision), ['blocker'])
  assert.deepEqual(h.signals, [])
  assert.equal(h.queue.inspect().pending.some(j => j.sourceRevision === 'old'), false)
  assert.equal(h.dispositions.find(x => x.revision === 'old').result.thinned, true)
  await h.finishAll()
})

test('a single slot keeps building through later edits', async () => {
  const h = harness({ slots: 1, draws: [0.1, 0.9], heads: { paper: 'head' }, ancestors: { 'old>new': true } })
  await h.submit('old', 'a')
  await h.flush()
  await h.submit('new', 'a')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.started[0].cancelled, false)
  assert.deepEqual(h.signals, [])
  await h.finishAll()
})

function twoSlots(options = {}) {
  const line = ['a', 'b', 'c', 'd', 'e']
  const ancestors = {}
  for (const [i, revision] of line.entries()) {
    for (const later of line.slice(i + 1)) ancestors[`${revision}>${later}`] = true
  }
  return harness({ slots: 2, exitOnCancel: false, draws: line.map(() => 0.5), ancestors, ...options })
}

test('one slot makes progress while repeated edits replace only the younger build on exit', async () => {
  const h = twoSlots()
  for (const revision of ['a', 'b', 'c', 'd']) await h.submit(revision, 'writer')
  assert.deepEqual(h.signals, ['b'])
  assert.equal(h.started[1].reason, 'superseded')
  assert.equal(h.queue.store.get('paper', 'b').state, 'running')
  assert.deepEqual(h.started.map(run => run.job.sourceRevision), ['a', 'b'])
  assert.deepEqual(h.queue.inspect().pending.map(job => job.sourceRevision), ['d'])
  await h.started[1].handlers.onExit(null, 'SIGTERM')
  assert.equal(h.queue.store.get('paper', 'b').terminal_reason, 'superseded')
  assert.equal(h.dispositions.find(item => item.revision === 'b').result.by, 'c')
  assert.equal(h.started[2].job.sourceRevision, 'd')
  await h.submit('e', 'writer')
  assert.deepEqual(h.signals, ['b', 'd'])
  await h.started[2].handlers.onExit(null, 'SIGTERM')
  assert.equal(h.started[3].job.sourceRevision, 'e')
  await h.finishAll()
  assert.equal(h.queue.store.get('paper', 'a').state, 'complete')
})

test('a merge of divergent builds or another branch cannot displace a build', async () => {
  for (const [options, branch] of [
    [{ ancestors: { 'a>c': true, 'b>c': true } }, 'main'],
    [{ ancestors: { 'a>b': true, 'a>c': true } }, 'main'],
    [{}, 'other'],
  ]) {
    const h = twoSlots(options)
    await h.submit('a', 'writer')
    await h.submit('b', 'writer')
    await h.submit('c', 'writer', branch)
    assert.deepEqual(h.signals, [])
    await h.finishAll()
  }
})

test('a descendant cannot displace a build when a viewed project is next', async () => {
  const h = twoSlots({ getIsViewed: name => name === 'book' })
  await h.submit('a', 'writer')
  await h.submit('b', 'writer')
  await h.queue.admitBuild('book', { revision: 'x', daemonId: 'other' })
  await h.submit('c', 'writer')
  assert.deepEqual(h.signals, [])
  await h.started[0].handlers.onExit(0)
  assert.equal(h.started[2].job.name, 'book')
  await h.finishAll()
})

test('a publish already received protects its staging through the worker exit', async () => {
  const h = twoSlots({ relayMessage: () => ({ published: true }) })
  await h.submit('a', 'writer')
  await h.submit('b', 'writer')
  h.started[1].handlers.onMessage({ t: 'rpc', m: 'publishBuildInstance', id: 1 })
  await h.submit('c', 'writer')
  assert.deepEqual(h.signals, [])
  await h.finishAll()
})

test('a superseded build cannot publish between the cancel request and exit', async () => {
  const relayed = []
  const h = twoSlots({ relayMessage: (_, message) => relayed.push(message.m) })
  for (const revision of ['a', 'b', 'c']) await h.submit(revision, 'writer')
  const replies = []
  for (const m of ['publishBuildInstance', 'publishBuildDiagnostics', 'recordBuildResult']) {
    h.started[1].handlers.onMessage({ t: 'rpc', m, id: replies.length }, { send: reply => replies.push(reply) })
  }
  await h.flush()
  assert.deepEqual(relayed, [])
  assert.deepEqual(replies.map(reply => reply.ok), [false, false, false])
  await h.finishAll()
})

test('published head kills pending and running work that needs a rebase', async () => {
  const h = harness({ slots: 1, draws: [0.1, 0.2], heads: { paper: 'old-head' } })
  await h.submit('r1', 'a')
  await h.flush()
  await h.submit('r2', 'b')
  await h.queue.publishedHeadChanged('paper', 'new-head')
  assert.deepEqual(h.signals, ['r1'])
  assert.deepEqual(h.dispositions.map(x => [x.revision, x.state]).sort(), [['r1', 'killed'], ['r2', 'killed']])
  assert.equal(h.dispositions.find(x => x.revision === 'r1').result.reason, 'needs-rebase')
  assert.deepEqual(h.rebase, ['r2'], 'only the row that never started asks its daemon to resubmit')
})

test('a failed ancestor releases its slot and a surviving descendant starts', async () => {
  const h = harness({ slots: 1, draws: [0.1, 0.2], heads: { paper: 'head' }, ancestors: { 'old>new': true } })
  await h.submit('old', 'a')
  await h.flush()
  await h.submit('new', 'a')
  h.started[0].handlers.onMessage({ t: 'done', ok: false, error: 'expected failure' })
  await h.started[0].handlers.onExit(1)
  await h.flush()
  assert.equal(h.started[1].job.sourceRevision, 'new')
  await h.started[1].handlers.onExit(0)
  assert.equal(h.dispositions.find(item => item.revision === 'old').state, 'failed')
})

// The diagnostics-publication acknowledgment rides the failure result to
// settle, which uses it — not log text — to decide whether this attempt's
// published log already stands. Absent on older workers, which keep the
// overwrite fallback.
test('a failed done carries its diagnostics acknowledgment to the disposition', async () => {
  const h = harness({ slots: 1, draws: [0.1], heads: { paper: 'head' } })
  await h.submit('r1', 'a')
  await h.flush()
  h.started[0].handlers.onMessage({
    t: 'done', ok: false, error: 'render failed', errorStack: 'Error: render failed\n at x',
    diagnostics: { wrote: 'build.log' },
  })
  await h.started[0].handlers.onExit(1)
  await h.flush()
  const settled = h.dispositions.find(item => item.revision === 'r1')
  assert.equal(settled.state, 'failed')
  assert.deepEqual(settled.result.diagnostics, { wrote: 'build.log' })
})

test('a failed done without an acknowledgment settles without one', async () => {
  const h = harness({ slots: 1, draws: [0.1], heads: { paper: 'head' } })
  await h.submit('r1', 'a')
  await h.flush()
  h.started[0].handlers.onMessage({ t: 'done', ok: false, error: 'expected failure' })
  await h.started[0].handlers.onExit(1)
  await h.flush()
  const settled = h.dispositions.find(item => item.revision === 'r1')
  assert.equal(settled.state, 'failed')
  assert.equal(settled.result.diagnostics ?? null, null)
})

test('B running descendants plus newest pending bound one edit line at B+1', async () => {
  const ancestors = {}
  for (let i = 0; i < 20; i++) for (let j = i + 1; j < 20; j++) ancestors[`r${i}>r${j}`] = true
  const h = harness({ slots: 3, draws: Array.from({ length: 20 }, (_, i) => i / 20), heads: { paper: 'head' }, ancestors })
  for (let i = 0; i < 20; i++) await h.submit(`r${i}`, 'a')
  await h.flush()
  assert.equal(h.queue.inspect().running.length, 3)
  assert.equal(h.queue.inspect().pending.length, 1)
  await h.finishAll()
})

test('a pending descendant of the published head survives kill-then-thin', async () => {
  const h = harness({
    slots: 1,
    draws: [0.1, 0.2],
    heads: { paper: 'old-head' },
    ancestors: { 'published>running': true, 'published>pending': true },
  })
  await h.submit('running', 'a')
  await h.flush()
  await h.submit('pending', 'b')
  await h.queue.publishedHeadChanged('paper', 'published')
  assert.equal(h.started[0].cancelled, false)
  assert.equal(h.queue.inspect().pending.some(job => job.sourceRevision === 'pending'), true)
  await h.finishAll()
})

test('drain refuses a pending job that stopped being a descendant without starting it', async () => {
  const heads = { paper: 'base' }
  const h = harness({
    slots: 1,
    draws: [0.1, 0.2],
    heads,
    ancestors: { 'base>stale': true, 'moved>stale': false },
  })
  await h.submit('blocker', 'other')
  await h.flush()
  await h.submit('stale', 'a')
  await h.flush()
  assert.equal(h.queue.inspect().pending.some(job => job.sourceRevision === 'stale'), true)
  // The head moved without the queue being told: the crash window between a
  // head advance and its notification, or a restart re-queueing a running row.
  heads.paper = 'moved'
  await h.started[0].handlers.onExit(0)
  await h.flush()
  assert.deepEqual(h.started.map(x => x.job.sourceRevision), ['blocker'])
  const row = h.queue.store.get('paper', 'stale')
  assert.equal(row.state, 'killed')
  assert.equal(row.terminal_reason, 'needs-rebase')
  const disposition = h.dispositions.find(x => x.revision === 'stale')
  assert.equal(disposition.state, 'killed')
  assert.equal(disposition.result.reason, 'needs-rebase')
  await h.finishAll()
})

test('an admission-time refusal is its killed row: nothing starts and nothing else is recorded', async () => {
  // The status reads the refusal from this row (projectRevisionStatus); a
  // second record of it existed only to keep the revision from reading building.
  const h = harness({ slots: 1, draws: [0.1], heads: { paper: 'head' }, ancestors: { 'head>stale': false } })
  const row = await h.submit('stale', 'a')
  await h.flush()
  assert.equal(row.state, 'killed')
  assert.equal(row.terminal_reason, 'needs-rebase')
  assert.equal(h.started.length, 0)
  assert.equal(h.dispositions.find(x => x.revision === 'stale'), undefined)
  await h.finishAll()
})

test('a build whose executor closed the connection runs again once, then fails', async () => {
  const h = harness({ slots: 1, draws: [0.1], heads: { paper: 'head' } })
  const lost = 'remote build executor closed the connection for paper before the build finished'
  await h.submit('r1', 'a')
  await h.flush()
  await h.started[0].handlers.onExit(1, null, lost, { executorLost: true })
  await h.flush()
  assert.equal(h.started.length, 2)
  assert.equal(h.started[1].job.sourceRevision, 'r1')
  assert.deepEqual(h.dispositions, [])

  await h.started[1].handlers.onExit(1, null, lost, { executorLost: true })
  await h.flush()
  assert.equal(h.started.length, 2)
  const settled = h.dispositions.find(item => item.revision === 'r1')
  assert.equal(settled.state, 'failed')
  assert.match(settled.result.error, /closed the connection/)
})

test('a worker failure is not run again because its connection also closed', async () => {
  const h = harness({ slots: 1, draws: [0.1], heads: { paper: 'head' } })
  await h.submit('r1', 'a')
  await h.flush()
  h.started[0].handlers.onMessage({ t: 'done', ok: false, error: 'render failed' })
  await h.started[0].handlers.onExit(1, null, '', { executorLost: true, retryOnDefaultExecutor: true })
  await h.flush()
  assert.equal(h.started.length, 1)
  assert.equal(h.dispositions.find(item => item.revision === 'r1').state, 'failed')
})

test('loss of the book executor marks exactly one retry for the default transport', async () => {
  const h = harness()
  await h.submit('r1', 'a')
  await h.started[0].handlers.onExit(1, null, 'allocation ended', { executorLost: true, retryOnDefaultExecutor: true })
  assert.equal(h.started.length, 2)
  assert.equal(h.started[1].job.retryOnDefaultExecutor, true)
  assert.equal(h.started[1].job.sourceRevision, 'r1')
  await h.started[1].handlers.onExit(1, null, 'default executor also stopped', { executorLost: true })
  assert.equal(h.started.length, 2)
  assert.equal(h.dispositions[0].state, 'failed')
})

test('loss of the book executor after publication does not run the revision again', async () => {
  const h = harness({ relayMessage: async () => ({ published: true }) })
  await h.submit('r1', 'a')
  h.started[0].handlers.onMessage({ t: 'rpc', m: 'publishBuildInstance', id: 1 })
  await h.started[0].handlers.onExit(1, null, 'allocation ended', { executorLost: true, retryOnDefaultExecutor: true })
  assert.equal(h.started.length, 1)
  assert.equal(h.dispositions[0].state, 'complete')
})

test('loss of the book executor preserves failure after the publication boundary', async () => {
  for (const [publication, renderError, expected] of [
    [{ published: false, refused: true, reason: 'staged tree too thin' }, null, 'publish refused: staged tree too thin'],
    [{ published: true }, 'render failed', 'render failed'],
  ]) {
    const h = harness({ relayMessage: async () => publication })
    await h.submit('r1', 'a')
    h.started[0].handlers.onMessage({ t: 'rpc', m: 'publishBuildInstance', id: 1, a: ['a', 'r1', 1, '/stage', [], null, renderError] })
    await h.started[0].handlers.onExit(1, null, 'allocation ended', { executorLost: true, retryOnDefaultExecutor: true })
    assert.equal(h.started.length, 1)
    assert.equal(h.dispositions[0].state, 'failed')
    assert.equal(h.dispositions[0].result.error, expected)
  }
})
