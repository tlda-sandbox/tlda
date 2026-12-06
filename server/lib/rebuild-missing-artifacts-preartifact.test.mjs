import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describeArtifactMiss, listArtifactCacheMisses, retainArtifact } from './build-artifacts.mjs'
import { BuildQueueStore } from './build-queue-store.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from './project-store.mjs'
import { createDispatcherWithOptions, rebuildMissingArtifacts } from './build-dispatch.mjs'

test('listArtifactCacheMisses reports declared Quarto roots with no retained build alongside lost selections', async t => {
  const base = mkdtempSync(join(tmpdir(), 'tlda-preartifact-list-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const storeRoot = join(base, 'store')
  const root = 'homework/homework-setup.qmd'

  // Pre-artifact project: no .build-artifacts directory at all yet.
  const initialMisses = listArtifactCacheMisses('homework-setup', 'main', storeRoot, { declaredRoots: [root] })
  assert.equal(initialMisses.length, 1)
  assert.equal(initialMisses[0].cause, 'no-retained-build')
  assert.equal(initialMisses[0].root, root)
  assert.equal(initialMisses[0].buildId, null)
  assert.match(describeArtifactMiss(initialMisses[0]), /no retained build exists/)

  // Without declaredRoots, behavior is unchanged (empty when store dir absent).
  assert.deepEqual(listArtifactCacheMisses('homework-setup', 'main', storeRoot), [])

  // Once retained, no miss is reported.
  const staged = join(base, 'staged')
  mkdirSync(staged, { recursive: true })
  writeFileSync(join(staged, 'homework-setup-solutions.html'), '<html>ok</html>')
  const retained = await retainArtifact({
    project: 'homework-setup',
    root,
    branch: 'main',
    fromDir: staged,
    sourceRevision: 'a'.repeat(40),
    storeRoot,
  })
  assert.deepEqual(listArtifactCacheMisses('homework-setup', 'main', storeRoot, { declaredRoots: [root] }), [])

  // Removing output/ reports a single output-missing miss (never duplicated).
  rmSync(join(retained.dir, 'output'), { recursive: true, force: true })
  const lost = listArtifactCacheMisses('homework-setup', 'main', storeRoot, { declaredRoots: [root] })
  assert.equal(lost.length, 1)
  assert.equal(lost[0].cause, 'output-missing')
  assert.equal(lost[0].buildId, retained.buildId)
})

test('rebuildMissingArtifacts schedules a rebuild for pre-artifact QMD projects and leaves LaTeX/retained projects alone', async t => {
  const base = mkdtempSync(join(tmpdir(), 'tlda-preartifact-rebuild-'))
  const projectsDir = join(base, 'projects')
  const storeRoot = join(base, 'store')
  const queueStore = new BuildQueueStore(':memory:')
  t.after(async () => {
    await closeProjectStore()
    queueStore.close()
    rmSync(base, { recursive: true, force: true })
  })

  await initProjectStore(projectsDir)
  createProject({
    name: 'homework-setup',
    format: 'qmd',
    documentRoots: [{ path: 'homework/homework-setup.qmd', format: 'qmd' }],
  })
  createProject({
    name: 'paper-tex',
    format: 'svg',
    documentRoots: [{ path: 'main.tex', format: 'svg' }],
  })

  const started = []
  const queue = createDispatcherWithOptions({
    start(job) {
      started.push(job)
      return { cancel() {} }
    },
  }, { store: queueStore })

  // Commit a real source revision into homework-setup's source-lifecycle git
  // and record a completed build from before `.build-artifacts` existed.
  const lifecycle = await sourceLifecycleStore('homework-setup')
  const git = await lifecycle.gitRepository()
  const rev = await git.acceptRevision({
    project: 'homework-setup',
    files: [{ path: 'homework/homework-setup.qmd', content: Buffer.from('---\ntitle: Setup\n---\n') }],
    message: 'initial setup',
  })
  const prior = queueStore.admit({
    project: 'homework-setup',
    revision: rev,
    daemonId: 'mini-testing',
    branch: 'main',
    kind: 'build',
    fractionalPriority: 0.5,
    state: 'complete',
  }).row
  lifecycle.recordRevisionAdmission('homework-setup', rev, prior.id, 'mini-testing')
  lifecycle.recordRevisionPhase('homework-setup', rev, 'build', 'built', { ok: true })

  // Negative control: a LaTeX project without .build-artifacts is NOT treated as a miss.
  const texRes = await rebuildMissingArtifacts('paper-tex', { storeRoot, queue })
  assert.equal(texRes.ok, true)
  assert.equal(texRes.scheduled, false)
  assert.equal(texRes.reason, 'no-cache-miss')

  // Pre-artifact QMD project: scheduled cleanly with cause=no-retained-build and unavailable=[].
  const hwRes = await rebuildMissingArtifacts('homework-setup', { storeRoot, queue })
  assert.equal(hwRes.ok, true, `unexpected refusal: ${JSON.stringify(hwRes)}`)
  assert.equal(hwRes.scheduled, true)
  assert.equal(hwRes.revision, rev)
  assert.equal(hwRes.misses.length, 1)
  assert.equal(hwRes.misses[0].cause, 'no-retained-build')
  assert.equal(hwRes.misses[0].root, 'homework/homework-setup.qmd')
  assert.deepEqual(hwRes.unavailable, [])

  // Once the root is retained, a subsequent check reports no-cache-miss.
  const staged = join(base, 'staged')
  mkdirSync(staged, { recursive: true })
  writeFileSync(join(staged, 'homework-setup-solutions.html'), '<html>built</html>')
  await retainArtifact({
    project: 'homework-setup',
    root: 'homework/homework-setup.qmd',
    branch: 'main',
    fromDir: staged,
    sourceRevision: rev,
    storeRoot,
  })
  const afterRes = await rebuildMissingArtifacts('homework-setup', { storeRoot, queue })
  assert.equal(afterRes.ok, true)
  assert.equal(afterRes.scheduled, false)
  assert.equal(afterRes.reason, 'no-cache-miss')
})
