import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { createLeanBuilds, submitLeanCheck } from './lean-build.mjs'
import { createLeanBuildRequest } from '../server/lib/lean-build.mjs'

const project = 'paper', file = 'checks/Reading.lean', sourceRevision = 'a'.repeat(40)
const args = { project, file, sourceRevision }
const binding = { project, daemonKey: 'machine', bindingId: 'linked' }

test('failed or mismatched replies cannot be published and a proposal alone cannot establish acceptance', async () => {
  const digest = 'b'.repeat(64), companion = 'Reading.lean', revision = 'c'.repeat(40)
  const libraries = { Example: 'd'.repeat(40) }
  const reply = { version: 1, toolchain: 'lean', file: companion, revision: sourceRevision, sha256: digest,
    ok: true, endpoints: [{ label: 'example', name: 'example', statement: 'True' }] }
  const submit = (changes, api) => submitLeanCheck({ ...args, requester: 'fleet:reader' },
    { companion, libraries, digest, text: JSON.stringify({ ...reply, ...changes }) }, api)
  const unexpected = () => assert.fail('attempted source write')
  await assert.rejects(submit({ ok: false, error: 'check failure' }, unexpected), /check failure/)
  await assert.rejects(submit({ revision }, unexpected), /does not match/)
  await assert.rejects(submit({ sha256: 'a'.repeat(64) }, unexpected), /does not match/)
  await assert.rejects(submit({}, async () => { throw new Error('stale base') }), /stale base/)
  let saved, differing = true
  const api = async (method, route, payload) => {
    if (method === 'POST') {
      assert.equal(payload.expectedRevision, sourceRevision)
      assert.equal(payload.editedBy, 'fleet:reader')
      assert.equal(payload.files[0].path, file + '.lean-check.json')
      saved = JSON.parse(payload.files[0].content)
      assert.deepEqual(saved.pathDependencyRevisions, libraries)
      return { ok: true, status: 'submitted', revision }
    }
    if (route.endsWith('/source-head')) return { revision }
    assert.ok(route.endsWith('?revision=' + revision))
    return differing ? reply : saved
  }
  await assert.rejects(submit({}, api), /differs from the submitted check/)
  differing = false
  assert.equal((await submit({}, api)).state, 'accepted')
})

test('companion lookup uses accepted source even without a unique build machine', async () => {
  for (const bindings of [[], [binding, binding]]) {
    const request = createLeanBuildRequest({
      bindingsFor: () => bindings,
      repository: async () => ({ head: () => sourceRevision, readManifest: () => [{ path: file }] }),
      send: () => assert.fail('unexpected dispatch'),
    })
    assert.deepEqual(await request({ project, file }, 'actor'), { state: 'source', ...args })
    await assert.rejects(request({ project, file: 'missing.lean' }, 'actor'), /absent/)
    await assert.rejects(request(args, 'actor'), /unambiguous/)
    await assert.rejects(request({ project, job: '1'.repeat(36) }, 'actor'), /unambiguous/)
  }
})

test('only the pinned project and accepted inputs reach the bound checkout', async () => {
  const calls = []
  let bindings = [binding]
  const request = createLeanBuildRequest({
    bindingsFor: () => bindings,
    repository: async () => ({ head: () => sourceRevision, readManifest: () => [{ path: file }, { path: 'notes.txt' }] }),
    send: (...params) => calls.push(params),
  })
  assert.deepEqual(await request({ project, file }, 'actor'), { state: 'source', ...args })
  assert.equal(calls.length, 0)
  for (const invalid of [{ sourceRevision: null }, { sourceRevision: 'b'.repeat(40) }, { file: '../Main.lean' }, { file: 'missing.lean' }, { command: 'other' }]) {
    await assert.rejects(request({ ...args, ...invalid }, 'actor'))
  }
  await request(args, 'actor')
  assert.deepEqual(calls, [['machine', 'lean-build', { ...args, bindingId: 'linked', requester: 'actor', inputs: [{ path: file }] }]])
  bindings = [binding, binding]
  await assert.rejects(request(args, 'actor'), /unambiguous/)
  assert.equal(calls.length, 1)
})

test('overlapping requests serialize through return and one failure releases the next build', async () => {
  const sourceSync = { getSourceDir: () => '/checkout', bindingRecords: () => [binding] }
  const request = { ...args, requester: 'actor', bindingId: 'linked' }
  assert.throws(() => createLeanBuilds({ sourceSync, projects: '' }).start(request), /no Lean build permission/)
  const gate = Promise.withResolvers()
  const starts = []
  const builds = createLeanBuilds({ sourceSync, projects: project, run: async req => {
    starts.push(req.file)
    if (req.file === file) await gate.promise
    return { state: 'accepted' }
  } })
  assert.throws(() => builds.start({ ...request, sourceRevision: undefined }), /full accepted/)
  const first = builds.start(request)
  assert.equal(builds.start(request).job, first.job)
  const second = builds.start({ ...request, file: 'Another.lean' })
  const status = row => builds.status({ ...request, job: row.job })
  await setImmediate()
  assert.deepEqual(starts, [file])
  assert.equal(status(second).state, 'queued')
  assert.throws(() => builds.status({ ...request, job: first.job, requester: 'another' }), /No Lean build/)
  gate.reject(new Error('Lake failed'))
  await setImmediate()
  assert.equal(status(first).state, 'failed')
  assert.equal(status(first).error, 'Lake failed')
  assert.equal(status(second).state, 'accepted')
  assert.deepEqual(starts, [file, 'Another.lean'])
})

test('a paper on the Lean bot\'s list goes to its inbox from whoever asked, and only they can follow it', async () => {
  const sent = [], events = new Map(), agent = { last_seen: '2027-01-02T12:00:00Z', metadata: {} }
  let now = Date.parse('2027-01-02T12:00:30Z'), unread = true
  const request = createLeanBuildRequest({
    bindingsFor: () => assert.fail('no checkout is needed'), send: () => assert.fail('unexpected dispatch'),
    repository: async () => ({ head: () => sourceRevision, readManifest: () => [{ path: file }] }),
    bot: { agent: 'fleet:lean-bot', projects: [project] }, now: () => now,
    fleetStore: { getEventById: async id => events.get(id), getAgent: async () => agent, isUnreadPending: async () => unread },
    sendChat: async payload => { sent.push(payload); events.set(7, { from: payload.from, timestamp: '2027-01-02T11:59:00Z', metadata: payload.metadata }); return { event_ids: [7] } },
  })
  assert.deepEqual(await request({ project, file }, 'fleet:a'), { state: 'source', ...args })
  await assert.rejects(request(args, 'operator'), /needs the fleet ID/)
  const { job, state } = await request(args, 'fleet:a')
  assert.equal(job, '7'); assert.equal(state, 'queued')
  assert.equal(sent.length, 1); assert.equal(sent[0].to, 'fleet:lean-bot'); assert.equal(sent[0].from, 'fleet:a'); assert.deepEqual(sent[0].metadata, { lean_build: args })
  const status = (who = 'fleet:a') => request({ project, job }, who)
  assert.deepEqual(await status(), { job, ...args, state: 'queued', since: '2027-01-02T11:59:00Z' })
  await assert.rejects(status('fleet:b'), /No Lean build 7/)
  agent.metadata.lean_jobs = [{ request: 7, state: 'building' }]; assert.equal((await status()).state, 'building')
  // An old "building" is not shown once nothing has been heard.
  now += 5 * 60_000
  assert.equal((await status()).state, 'queued'); assert.match((await status()).text, /isn't running; it was last heard at 2027-01-02T12:00:00Z/)
  agent.metadata.lean_jobs = [{ request: 7, state: 'accepted', revision: 'c' }]; assert.equal((await status()).state, 'accepted')
  // Off the bot's list after a day: ended, and not waiting. One it never read still waits.
  agent.metadata.lean_jobs = []; now += 25 * 3600_000
  assert.equal((await status()).state, 'queued')
  unread = false; assert.equal((await status()).state, 'expired'); assert.match((await status()).text, /no longer lists/)
})

test('a package\'s lakefile stands for the whole package, for the Lean bot only', async () => {
  const sent = [], whole = { ...args, file: 'lib/lakefile.toml' }
  const request = projects => createLeanBuildRequest({
    bindingsFor: () => [binding], send: () => assert.fail('unexpected dispatch'),
    repository: async () => ({ head: () => sourceRevision, readManifest: () => [{ path: 'lib/lakefile.toml' }, { path: 'lib/Main.lean' }] }),
    bot: { agent: 'fleet:lean-bot', projects }, sendChat: async payload => { sent.push(payload); return { event_ids: [7] } },
  })
  await request([project])(whole, 'fleet:a')
  assert.deepEqual(sent[0].metadata.lean_build, whole)
  await assert.rejects(request(['other'])(whole, 'fleet:a'), /companion\.lean/)
  await assert.rejects(request([project])({ ...whole, file: 'lib/lean-toolchain' }, 'fleet:a'), /companion\.lean/)
})
