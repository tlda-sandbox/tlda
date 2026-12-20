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
