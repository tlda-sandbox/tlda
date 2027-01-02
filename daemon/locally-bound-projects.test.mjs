import test from 'node:test'
import assert from 'node:assert/strict'
import { createBoundProjectRetry, loadLocallyBoundProjects } from './locally-bound-projects.mjs'

test('a failed metadata GET omits the project and warns both locally and to the server', async () => {
  const warnings = []
  const sent = []
  const loaded = await loadLocallyBoundProjects({
    boundProjectNames: () => ['good', 'sick'],
    fetchProject: async name => {
      if (name === 'sick') throw new Error('GET /api/projects/sick failed (502)')
      return { name, mainFile: 'main.tex' }
    },
    sendWarning: message => sent.push(message),
    log: { warn(value) { warnings.push(String(value)) } },
  })
  assert.deepEqual(loaded, [{ name: 'good', mainFile: 'main.tex' }])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /Linked project metadata is unavailable for sick: GET \/api\/projects\/sick failed \(502\)/)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].warning, 'linked-project-metadata-unavailable')
  assert.equal(sent[0].project, 'sick')
})

test('a hung GET times out instead of stalling the welcome', async () => {
  const warnings = []
  const loaded = await loadLocallyBoundProjects({
    boundProjectNames: () => ['hung', 'ok'],
    fetchProject: (name, { signal } = {}) => {
      if (name === 'ok') return Promise.resolve({ name })
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    },
    sendWarning: () => {},
    log: { warn(value) { warnings.push(String(value)) } },
    timeoutMs: 50,
    concurrency: 2,
  })
  assert.deepEqual(loaded, [{ name: 'ok' }])
  assert.match(warnings.join('\n'), /Linked project metadata is unavailable for hung: timed out after 50ms/)
})

test('requests run bounded and results keep binding order', async () => {
  let inflight = 0
  let peak = 0
  const loaded = await loadLocallyBoundProjects({
    boundProjectNames: () => ['a', 'b', 'c', 'd', 'e'],
    fetchProject: async name => {
      inflight += 1
      peak = Math.max(peak, inflight)
      // Resolve out of order: later names answer first.
      await new Promise(resolve => setTimeout(resolve, name < 'c' ? 30 : 5))
      inflight -= 1
      return { name }
    },
    sendWarning: () => {},
    log: { warn() {} },
    timeoutMs: 5000,
    concurrency: 2,
  })
  assert.deepEqual(loaded.map(item => item.name), ['a', 'b', 'c', 'd', 'e'])
  assert.ok(peak <= 2, `peak inflight ${peak} exceeds concurrency 2`)
  assert.equal(peak, 2)
})

test('a failed read is made again by itself, less and less often, until every project is there', async () => {
  const timers = []
  const reads = []
  const got = []
  let up = new Set()
  const retry = createBoundProjectRetry({
    log: { warn() {} },
    load: async (names, onFailure) => {
      reads.push(names)
      for (const name of names) if (!up.has(name)) onFailure(name, new Error('timed out'))
      return names.filter(name => up.has(name)).map(name => ({ name }))
    },
    onLoaded: loaded => got.push(loaded.map(project => project.name)),
    setTimer: (run, ms) => { const timer = { run, ms, live: true }; timers.push(timer); return timer },
    clearTimer: timer => { timer.live = false },
  })
  const fire = async () => { const timer = timers.at(-1); assert.ok(timer.live); timer.live = false; await timer.run(); return timer.ms }
  retry.begin(new Map([['a', new Error('timed out')], ['b', new Error('timed out')], ['gone', Object.assign(new Error('no'), { status: 404 })]]))
  assert.deepEqual(retry.missing(), ['a', 'b'])
  assert.equal(await fire(), 60_000)
  assert.deepEqual(got, [])
  up = new Set(['a'])
  assert.equal(await fire(), 120_000)
  assert.deepEqual(got, [['a']])
  assert.deepEqual(retry.missing(), ['b'])
  up = new Set(['a', 'b'])
  assert.equal(await fire(), 240_000)
  assert.deepEqual(reads, [['a', 'b'], ['a', 'b'], ['b']])
  assert.deepEqual(retry.missing(), [])
  assert.equal(timers.filter(timer => timer.live).length, 0, 'nothing waits once all are there')
})

test('a whole read while a retry is under way wins', async () => {
  let answer
  const got = []
  let run
  const retry = createBoundProjectRetry({
    log: { warn() {} }, load: () => new Promise(resolve => { answer = resolve }), onLoaded: loaded => got.push(loaded),
    setTimer: next => { run = next; return {} }, clearTimer() {},
  })
  retry.begin(new Map([['a', new Error('x')]]))
  const running = run()
  retry.begin(new Map())
  answer([{ name: 'a' }])
  await running
  assert.deepEqual(got, [])
  assert.deepEqual(retry.missing(), [])
})
