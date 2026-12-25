import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  DEFAULT_MIN_FREE_BYTES,
  classroomDeliveryCache,
  classroomDeliveryPath,
  classroomDeliveryStatus,
  latestPublishedRevisionForArtifact,
  resetClassroomDeliveryStatusForTests,
  startClassroomDelivery,
} from './classroom-delivery.mjs'
import { createSourceLifecycleStore } from './source-lifecycle.mjs'
import {
  handoutDeliveryPage,
  parseHandoutArchivePath,
  resolveHandoutArchive,
  resolveHandoutDerivative,
  scheduleHomeworkHandoutDelivery,
} from './handout-archive.mjs'
import { slug } from './build-artifacts.mjs'
import { withBookRenderMetadata } from './book-render-metadata.mjs'
import { filterDeliveryBookMetadata } from './classroom-delivery-worker.mjs'

const REV_A = 'a'.repeat(40)
const REV_B = 'b'.repeat(40)
const REV_REF = 'c'.repeat(40)

function makeRetainedArtifact(storeRoot, project, root, { buildId = 'build-1', sourceRevision = REV_A, referencedSources = [] } = {}) {
  const rootDir = join(storeRoot, '.build-artifacts', slug(project), 'main', slug(root))
  const buildDir = join(rootDir, buildId)
  mkdirSync(join(buildDir, 'output'), { recursive: true })
  writeFileSync(join(buildDir, 'provenance.json'), JSON.stringify({
    root,
    buildId,
    sourceRevision,
    retainedAt: '2026-12-06T00:00:00.000Z',
    referencedSources,
  }))
  writeFileSync(join(rootDir, 'selected.json'), JSON.stringify({
    buildId,
    root,
    sourceRevision,
    selectedAt: '2026-12-06T00:00:00.000Z',
  }))
}

function makeCheckedDelivery(cacheRoot, { project, root, sourceRevision, referencedSources = [], stem, bytes = Buffer.from('PK\x03\x04clean-handout') }) {
  const dir = classroomDeliveryPath({ cacheRoot, project, root, sourceRevision, referencedSources })
  const zipRel = `homework/handouts/${stem}-handout.zip`
  mkdirSync(join(dir, 'output', 'homework', 'handouts'), { recursive: true })
  writeFileSync(join(dir, 'output', zipRel), bytes)
  writeFileSync(join(dir, 'checked.json'), JSON.stringify({
    project,
    sourceRevision,
    root,
    buildTree: sourceRevision,
    buildId: 'build-1',
    checkedAt: '2026-12-06T00:01:00.000Z',
  }))
  return join(dir, 'output', zipRel)
}

test('serves the checked delivery archive for a homework master current retained build (including referencedSources)', async t => {
  resetClassroomDeliveryStatusForTests()
  const base = mkdtempSync(join(tmpdir(), 'tlda-handout-serve-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const storeRoot = join(base, 'store')
  const cacheRoot = classroomDeliveryCache(join(base, 'static-site'))
  const referencedSources = [{ project: 'qtm285-book', path: '_quarto.yml', sourceRevision: REV_REF }]
  const project = { name: 'homework-calibration', documentRoots: [{ path: 'homework/homework-calibration.qmd', format: 'qmd' }] }
  const payload = Buffer.from('PK\x03\x04checked-calibration-handout')

  makeRetainedArtifact(storeRoot, 'homework-calibration', 'homework/homework-calibration.qmd', {
    sourceRevision: REV_A,
    referencedSources,
  })
  const expectedPath = makeCheckedDelivery(cacheRoot, {
    project: 'homework-calibration',
    root: 'homework/homework-calibration.qmd',
    sourceRevision: REV_A,
    referencedSources,
    stem: 'homework-calibration',
    bytes: payload,
  })

  const outcome = await resolveHandoutArchive({
    name: 'homework-calibration',
    filePath: 'homework/handouts/homework-calibration-handout.zip',
    project,
    cacheRoot,
    storeRoot,
  })
  assert.equal(outcome.status, 200)
  assert.equal(outcome.filePath, realpathSync(expectedPath))
  assert.equal(outcome.sourceRevision, REV_A)
  assert.deepEqual(readFileSync(outcome.filePath), payload)
})

test('refuses stale cached revision with an explicit 404 state and never serves the old ZIP', async t => {
  resetClassroomDeliveryStatusForTests()
  const base = mkdtempSync(join(tmpdir(), 'tlda-handout-stale-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const storeRoot = join(base, 'store')
  const cacheRoot = classroomDeliveryCache(join(base, 'static-site'))
  const project = { name: 'homework-calibration', documentRoots: [{ path: 'homework/homework-calibration.qmd', format: 'qmd' }] }

  makeRetainedArtifact(storeRoot, 'homework-calibration', 'homework/homework-calibration.qmd', { sourceRevision: REV_B })
  makeCheckedDelivery(cacheRoot, {
    project: 'homework-calibration',
    root: 'homework/homework-calibration.qmd',
    sourceRevision: REV_A,
    stem: 'homework-calibration',
  })

  const outcome = await resolveHandoutArchive({
    name: 'homework-calibration',
    filePath: 'homework/handouts/homework-calibration-handout.zip',
    project,
    cacheRoot,
    storeRoot,
  })
  assert.equal(outcome.status, 404)
  assert.equal(outcome.state, 'stale')
  assert.match(outcome.error, new RegExp(REV_B.slice(0, 9)))
  assert.match(outcome.error, new RegExp(REV_A.slice(0, 9)))
})

test('reports pending and failed delivery states in the 404 response', async t => {
  resetClassroomDeliveryStatusForTests()
  const base = mkdtempSync(join(tmpdir(), 'tlda-handout-states-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const storeRoot = join(base, 'store')
  const cacheRoot = classroomDeliveryCache(join(base, 'static-site'))
  const project = { name: 'homework-calibration', documentRoots: [{ path: 'homework/homework-calibration.qmd', format: 'qmd' }] }
  makeRetainedArtifact(storeRoot, 'homework-calibration', 'homework/homework-calibration.qmd', { sourceRevision: REV_A })

  let releaseWorker
  const gate = new Promise(resolve => { releaseWorker = resolve })
  const job = startClassroomDelivery({
    cacheRoot,
    project: 'homework-calibration',
    root: 'homework/homework-calibration.qmd',
    sourceRevision: REV_A,
    buildId: 'build-1',
    gitDir: join(base, 'git'),
    runWorker: async () => {
      await gate
      throw new Error('leak gate rejected handout')
    },
  }, () => {})

  const pendingOutcome = await resolveHandoutArchive({
    name: 'homework-calibration',
    filePath: 'homework/handouts/homework-calibration-handout.zip',
    project,
    cacheRoot,
    storeRoot,
  })
  assert.equal(pendingOutcome.status, 404)
  assert.equal(pendingOutcome.state, 'pending')
  assert.match(pendingOutcome.error, /is being built/)

  releaseWorker()
  await assert.rejects(job, /leak gate rejected handout/)

  const failedOutcome = await resolveHandoutArchive({
    name: 'homework-calibration',
    filePath: 'homework/handouts/homework-calibration-handout.zip',
    project,
    cacheRoot,
    storeRoot,
  })
  assert.equal(failedOutcome.status, 404)
  assert.equal(failedOutcome.state, 'failed')
  assert.match(failedOutcome.error, /failed:.*leak gate rejected handout/)
})

test('refuses non-master roots and -solutions names with explicit 404 reasons', async t => {
  resetClassroomDeliveryStatusForTests()
  const base = mkdtempSync(join(tmpdir(), 'tlda-handout-neg-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const cacheRoot = classroomDeliveryCache(join(base, 'static-site'))
  const storeRoot = join(base, 'store')
  const hwProject = { name: 'homework-calibration', documentRoots: [{ path: 'homework/homework-calibration.qmd', format: 'qmd' }] }
  const chapterProject = { name: 'chapter-sampling', documentRoots: [{ path: 'chapters/chapter-sampling.qmd', format: 'qmd' }] }

  for (const bad of [
    'homework/handouts/homework-calibration-solutions.zip',
    'homework/handouts/homework-calibration-solutions.pdf',
    'homework/handouts/homework-calibration-solutions-handout.zip',
    'homework/handouts/homework-calibration-solutions-handout.pdf',
    'homework/handouts/homework-calibration.solutions.zip',
    'homework/homework-calibration-solutions.html',
    'homework/homework-calibration-solutions_files/a.js',
  ]) {
    const out = await resolveHandoutDerivative({ name: 'homework-calibration', filePath: bad, project: hwProject, cacheRoot, storeRoot })
    assert.equal(out.status, 404)
    assert.equal(out.state, 'refused-solutions')
    assert.match(out.error, /Solutions file/)
  }

  const nonMasterPath = await resolveHandoutArchive({
    name: 'homework-calibration',
    filePath: 'homework/handouts/homework-calibration.handout-handout.zip',
    project: hwProject,
    cacheRoot,
    storeRoot,
  })
  assert.equal(nonMasterPath.status, 404)
  assert.equal(nonMasterPath.state, 'non-master')

  const nonOwner = await resolveHandoutArchive({
    name: 'chapter-sampling',
    filePath: 'homework/handouts/homework-calibration-handout.zip',
    project: chapterProject,
    cacheRoot,
    storeRoot,
  })
  assert.equal(nonOwner.status, 404)
  assert.equal(nonOwner.state, 'not-owner')

  assert.equal(parseHandoutArchivePath('chapters/chapter-sampling.html'), null)
  assert.equal(parseHandoutArchivePath('assets/data.zip'), null)
})

test('post-build delivery skips under 15 GiB free and serializes runs one at a time', async t => {
  resetClassroomDeliveryStatusForTests()
  const base = mkdtempSync(join(tmpdir(), 'tlda-handout-postbuild-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const storeRoot = join(base, 'store')
  const staticDir = join(base, 'static-site')
  const cacheRoot = classroomDeliveryCache(staticDir)
  const hw1 = { name: 'homework-calibration', documentRoots: [{ path: 'homework/homework-calibration.qmd', format: 'qmd' }] }
  const hw2 = { name: 'homework-setup', documentRoots: [{ path: 'homework/homework-setup.qmd', format: 'qmd' }] }
  makeRetainedArtifact(storeRoot, 'homework-calibration', 'homework/homework-calibration.qmd', { sourceRevision: REV_A })
  makeRetainedArtifact(storeRoot, 'homework-setup', 'homework/homework-setup.qmd', { sourceRevision: REV_B })

  // 1. Low disk (< 15 GiB): skips without invoking worker and records skipped state.
  let workerCalled = false
  const lowLogs = []
  const skipped = await scheduleHomeworkHandoutDelivery('homework-calibration', REV_A, {
    staticDir,
    projectsDir: join(base, 'projects'),
    storeRoot,
    readProjectRecord: async () => hw1,
    measureFreeBytes: async () => DEFAULT_MIN_FREE_BYTES - 1,
    log: msg => lowLogs.push(msg),
    startDelivery: (req, log) => startClassroomDelivery({
      ...req,
      runWorker: async () => { workerCalled = true; return {} },
    }, log),
  })
  assert.equal(skipped.triggered, true)
  await Promise.all(skipped.started.map(s => s.promise))
  assert.equal(workerCalled, false)
  assert.equal(classroomDeliveryStatus({ cacheRoot, project: 'homework-calibration', root: 'homework/homework-calibration.qmd', sourceRevision: REV_A })?.state, 'skipped')

  const skippedRoute = await resolveHandoutArchive({
    name: 'homework-calibration',
    filePath: 'homework/handouts/homework-calibration-handout.zip',
    project: hw1,
    cacheRoot,
    storeRoot,
  })
  assert.equal(skippedRoute.status, 404)
  assert.equal(skippedRoute.state, 'skipped')
  assert.match(skippedRoute.error, /15\.0 GiB/)

  // 2. Two concurrent post-build deliveries serialize strictly one at a time,
  //    and a failure in the first does not block the second.
  let active = 0
  let maxActive = 0
  const seen = []
  const runSerialized = req => startClassroomDelivery({
    ...req,
    runWorker: async r => {
      active += 1
      maxActive = Math.max(maxActive, active)
      seen.push(r.project)
      await new Promise(resolve => setTimeout(resolve, 25))
      active -= 1
      if (r.project === 'homework-calibration') throw new Error('boom')
      return { project: r.project, root: r.root, sourceRevision: r.sourceRevision, output: join(base, 'out') }
    },
  }, () => {})

  const [r1, r2] = await Promise.all([
    scheduleHomeworkHandoutDelivery('homework-calibration', REV_A, {
      staticDir,
      projectsDir: join(base, 'projects'),
      storeRoot,
      readProjectRecord: async () => hw1,
      measureFreeBytes: async () => DEFAULT_MIN_FREE_BYTES + 1024 ** 3,
      startDelivery: runSerialized,
      log: () => {},
    }),
    scheduleHomeworkHandoutDelivery('homework-setup', REV_B, {
      staticDir,
      projectsDir: join(base, 'projects'),
      storeRoot,
      readProjectRecord: async () => hw2,
      measureFreeBytes: async () => DEFAULT_MIN_FREE_BYTES + 1024 ** 3,
      startDelivery: runSerialized,
      log: () => {},
    }),
  ])
  await Promise.all([...r1.started, ...r2.started].map(s => s.promise))
  assert.equal(maxActive, 1)
  assert.deepEqual(seen, ['homework-calibration', 'homework-setup'])
})

test('serves checked student HTML page, handout asset subtrees, and handout PDF with strict buildId and containment', async t => {
  resetClassroomDeliveryStatusForTests()
  const base = mkdtempSync(join(tmpdir(), 'tlda-handout-derivs-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const storeRoot = join(base, 'store')
  const cacheRoot = classroomDeliveryCache(join(base, 'static-site'))
  const hwProject = { name: 'homework-06', documentRoots: [{ path: 'homework/homework-06.qmd', format: 'qmd' }] }
  const chapterProject = { name: 'chapter-sampling', documentRoots: [{ path: 'chapters/chapter-sampling.qmd', format: 'qmd' }] }

  makeRetainedArtifact(storeRoot, 'homework-06', 'homework/homework-06.qmd', { buildId: 'b-hw6', sourceRevision: REV_A })
  const dir = classroomDeliveryPath({ cacheRoot, project: 'homework-06', root: 'homework/homework-06.qmd', sourceRevision: REV_A })
  mkdirSync(join(dir, 'output', 'homework', 'handouts'), { recursive: true })
  mkdirSync(join(dir, 'output', 'homework', 'homework-06.handout_files', 'figure-html'), { recursive: true })
  mkdirSync(join(dir, 'output', 'homework', 'homework-06_files', 'libs'), { recursive: true })
  mkdirSync(join(dir, 'output', 'homework', 'images'), { recursive: true })
  mkdirSync(join(dir, 'output', '_assets', 'b-hw6', 'site_libs'), { recursive: true })
  writeFileSync(join(dir, 'output', 'homework', 'homework-06.html'), '<html><body>Clean Student HW6</body></html>')
  writeFileSync(join(dir, 'output', 'homework', 'handouts', 'homework-06-handout.pdf'), '%PDF-1.4 clean')
  writeFileSync(join(dir, 'output', 'homework', 'homework-06.handout_files', 'figure-html', 'plot.svg'), '<svg/>')
  writeFileSync(join(dir, 'output', 'homework', 'homework-06_files', 'libs', 'a.js'), 'console.log(1)')
  writeFileSync(join(dir, 'output', 'homework', 'images', 'diagram.png'), 'PNG')
  writeFileSync(join(dir, 'output', '_assets', 'b-hw6', 'site_libs', 'quarto.js'), '// quarto')
  writeFileSync(join(dir, 'checked.json'), JSON.stringify({
    project: 'homework-06', sourceRevision: REV_A, root: 'homework/homework-06.qmd',
    buildTree: REV_A, buildId: 'b-hw6', checkedAt: '2026-12-06T00:01:00.000Z',
  }))

  const html = await resolveHandoutDerivative({ name: 'homework-06', filePath: 'homework/homework-06.html', project: hwProject, cacheRoot, storeRoot })
  assert.equal(html.status, 200)
  assert.equal(html.kind, 'student-page')
  assert.match(readFileSync(html.filePath, 'utf8'), /Clean Student HW6/)

  const pdf = await resolveHandoutDerivative({ name: 'homework-06', filePath: 'homework/handouts/homework-06-handout.pdf', project: hwProject, cacheRoot, storeRoot })
  assert.equal(pdf.status, 200)
  assert.equal(pdf.kind, 'handout-archive')
  assert.equal(readFileSync(pdf.filePath, 'utf8'), '%PDF-1.4 clean')

  for (const rel of [
    'homework/homework-06.handout_files/figure-html/plot.svg',
    'homework/homework-06_files/libs/a.js',
    'homework/images/diagram.png',
    '_assets/b-hw6/site_libs/quarto.js',
  ]) {
    const asset = await resolveHandoutDerivative({ name: 'homework-06', filePath: rel, project: hwProject, cacheRoot, storeRoot })
    assert.equal(asset.status, 200, `expected 200 for ${rel}`)
    assert.equal(asset.kind, 'student-asset')
  }

  // Wrong buildId under _assets/ is refused as stale.
  const wrongBuild = await resolveHandoutDerivative({ name: 'homework-06', filePath: '_assets/other-build/site_libs/quarto.js', project: hwProject, cacheRoot, storeRoot })
  assert.equal(wrongBuild.status, 404)
  assert.equal(wrongBuild.state, 'stale')

  // Path traversal out of checked.output is refused.
  const escape = await resolveHandoutDerivative({ name: 'homework-06', filePath: 'homework/homework-06.handout_files/../../../checked.json', project: hwProject, cacheRoot, storeRoot })
  assert.equal(escape.status, 404)
  assert.equal(escape.state, 'invalid-path')

  // Non-homework project _assets/ misses are untouched (returns null).
  assert.equal(await resolveHandoutDerivative({ name: 'chapter-sampling', filePath: '_assets/b-hw6/site_libs/quarto.js', project: chapterProject, cacheRoot, storeRoot }), null)
})

test('homework delivery follows newer published revision when retained authoring artifact was reused', async t => {
  resetClassroomDeliveryStatusForTests()
  const base = mkdtempSync(join(tmpdir(), 'tlda-handout-reuse-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const projectsDir = join(base, 'projects')
  const storeRoot = join(base, 'store')
  const staticDir = join(base, 'static-site')
  const cacheRoot = classroomDeliveryCache(staticDir)
  const REV_C = 'd'.repeat(40)
  const hwProject = { name: 'homework-comparing-estimators', documentRoots: [{ path: 'homework/homework-comparing-estimators.qmd', format: 'qmd' }] }

  // Retained authoring artifact stayed pinned at REV_A (unchanged QMD closure).
  makeRetainedArtifact(storeRoot, 'homework-comparing-estimators', 'homework/homework-comparing-estimators.qmd', {
    buildId: 'mxb1o3u8-1',
    sourceRevision: REV_A,
  })

  // Record lifecycle: REV_A built (seq 10), REV_B published/built reusing the
  // authoring artifact (seq 11, e.g. Tlda-Build-Tree packager update), and
  // REV_C failed/pending (seq 12) which must NOT be followed.
  const lifecycle = createSourceLifecycleStore({
    root: join(projectsDir, 'homework-comparing-estimators', '.source-lifecycle'),
    project: 'homework-comparing-estimators',
  })
  lifecycle.recordRevisionAdmission('homework-comparing-estimators', REV_A, 10, 'daemon')
  lifecycle.recordRevisionPhase('homework-comparing-estimators', REV_A, 'build', 'built', { ok: true })
  lifecycle.recordRevisionAdmission('homework-comparing-estimators', REV_B, 11, 'daemon')
  lifecycle.recordRevisionPhase('homework-comparing-estimators', REV_B, 'version', 'versioned', { ok: true })
  lifecycle.recordRevisionAdmission('homework-comparing-estimators', REV_C, 12, 'daemon')
  lifecycle.recordRevisionPhase('homework-comparing-estimators', REV_C, 'build', 'build_failed', { ok: false })

  const rows = lifecycle.listRevisionLifecycles('homework-comparing-estimators')
  assert.equal(latestPublishedRevisionForArtifact(rows, REV_A), REV_B)

  // Negative controls: pending, partial, cancelled, and failed revisions are never followed.
  const pendingRows = [
    { sourceRevision: REV_A, acceptSeq: 10, build: { state: 'built', result: { ok: true } } },
    { sourceRevision: REV_B, acceptSeq: 11, build: { state: 'pending' } },
    { sourceRevision: REV_C, acceptSeq: 12, build: { state: 'partial' } },
  ]
  assert.equal(latestPublishedRevisionForArtifact(pendingRows, REV_A), REV_A)

  // Stale REV_A cache entry is refused as stale once REV_B is published.
  const staleDir = classroomDeliveryPath({ cacheRoot, project: 'homework-comparing-estimators', root: 'homework/homework-comparing-estimators.qmd', sourceRevision: REV_A })
  mkdirSync(join(staleDir, 'output', 'homework', 'handouts'), { recursive: true })
  writeFileSync(join(staleDir, 'output', 'homework', 'handouts', 'homework-comparing-estimators-handout.zip'), 'OLD')
  writeFileSync(join(staleDir, 'checked.json'), JSON.stringify({
    project: 'homework-comparing-estimators', sourceRevision: REV_A, root: 'homework/homework-comparing-estimators.qmd',
    buildTree: REV_A, buildId: 'mxb1o3u8-1', checkedAt: '2026-12-05T18:29:00.000Z',
  }))

  const staleLookup = await resolveHandoutDerivative({
    name: 'homework-comparing-estimators',
    filePath: 'homework/handouts/homework-comparing-estimators-handout.zip',
    project: hwProject,
    cacheRoot,
    storeRoot,
    projectsDir,
  })
  assert.equal(staleLookup.status, 404)
  assert.equal(staleLookup.state, 'stale')
  assert.match(staleLookup.error, new RegExp(REV_B.slice(0, 9)))

  // Post-build hook with explicit REV_B (reused authoring build) schedules
  // classroom delivery at REV_B instead of skipping when REV_B !== REV_A.
  const startedRevs = []
  const schedExplicit = await scheduleHomeworkHandoutDelivery('homework-comparing-estimators', REV_B, {
    staticDir,
    projectsDir,
    storeRoot,
    readProjectRecord: async () => hwProject,
    measureFreeBytes: async () => DEFAULT_MIN_FREE_BYTES + 1024 ** 3,
    startDelivery: req => {
      startedRevs.push(req.sourceRevision)
      return Promise.resolve({ output: join(base, 'out') })
    },
    log: () => {},
  })
  assert.equal(schedExplicit.triggered, true)
  assert.deepEqual(startedRevs, [REV_B])

  // Backfill (sourceRevision = null) also resolves REV_B from lifecycle.
  startedRevs.length = 0
  const schedBackfill = await scheduleHomeworkHandoutDelivery('homework-comparing-estimators', null, {
    staticDir,
    projectsDir,
    storeRoot,
    readProjectRecord: async () => hwProject,
    measureFreeBytes: async () => DEFAULT_MIN_FREE_BYTES + 1024 ** 3,
    startDelivery: req => {
      startedRevs.push(req.sourceRevision)
      return Promise.resolve({ output: join(base, 'out') })
    },
    log: () => {},
  })
  assert.equal(schedBackfill.triggered, true)
  assert.deepEqual(startedRevs, [REV_B])

  // Once REV_B checked delivery exists, lookup serves 200 for REV_B.
  const freshDir = classroomDeliveryPath({ cacheRoot, project: 'homework-comparing-estimators', root: 'homework/homework-comparing-estimators.qmd', sourceRevision: REV_B })
  mkdirSync(join(freshDir, 'output', 'homework', 'handouts'), { recursive: true })
  writeFileSync(join(freshDir, 'output', 'homework', 'handouts', 'homework-comparing-estimators-handout.zip'), 'NEW-ZIP')
  writeFileSync(join(freshDir, 'checked.json'), JSON.stringify({
    project: 'homework-comparing-estimators', sourceRevision: REV_B, root: 'homework/homework-comparing-estimators.qmd',
    buildTree: REV_B, buildId: 'mxb1o3u8-1', checkedAt: '2026-12-06T08:02:30.000Z',
  }))

  const freshLookup = await resolveHandoutDerivative({
    name: 'homework-comparing-estimators',
    filePath: 'homework/handouts/homework-comparing-estimators-handout.zip',
    project: hwProject,
    cacheRoot,
    storeRoot,
    projectsDir,
  })
  assert.equal(freshLookup.status, 200)
  assert.equal(freshLookup.sourceRevision, REV_B)
  assert.equal(readFileSync(freshLookup.filePath, 'utf8'), 'NEW-ZIP')
})

test('filterDeliveryBookMetadata keeps only declared absent members for a newer build tree', async t => {
  const base = mkdtempSync(join(tmpdir(), 'tlda-delivery-meta-filter-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  mkdirSync(join(base, 'chapters'), { recursive: true })
  mkdirSync(join(base, 'homework'), { recursive: true })
  writeFileSync(join(base, '_quarto.yml'), [
    'project:',
    '  type: book',
    'book:',
    '  chapters:',
    '    - index.qmd',
    '    - chapters/present-in-newer-tree.qmd',
    '    - chapters/still-absent.qmd',
    '    - homework/homework-comparing-estimators.qmd',
    '',
  ].join('\n'))
  writeFileSync(join(base, 'chapters/present-in-newer-tree.qmd'), '# Real Chapter\n')
  writeFileSync(join(base, 'homework/homework-comparing-estimators.qmd'), '# HW5\n')

  const staleMetadata = [
    { path: 'chapters/removed-from-book.qmd', metadata: { title: 'Removed' }, heading: '# Removed' },
    { path: 'chapters/present-in-newer-tree.qmd', metadata: { title: 'Present' }, heading: '# Present' },
    { path: 'chapters/still-absent.qmd', metadata: { title: 'Absent' }, heading: '# Absent' },
    { path: 'homework/homework-comparing-estimators.qmd', metadata: { title: 'HW5' }, heading: '# HW5' },
  ]
  const declared = ['homework/homework-comparing-estimators.qmd', 'homework/homework-comparing-estimators.handout.qmd']

  // Positive control: unfiltered metadata from an older retained artifact throws in withBookRenderMetadata.
  await assert.rejects(
    () => withBookRenderMetadata(base, declared, staleMetadata, async () => {}),
    /metadata cannot replace a declared\/compiled root or an undeclared member/,
  )

  // Filtered metadata keeps only declared absent members and runs cleanly through withBookRenderMetadata.
  const filtered = filterDeliveryBookMetadata(base, declared, staleMetadata)
  assert.deepEqual(filtered.map(entry => entry.path), ['chapters/still-absent.qmd'])

  let sawStub = false
  await withBookRenderMetadata(base, declared, filtered, async () => {
    sawStub = existsSync(join(base, 'chapters/still-absent.qmd'))
  })
  assert.equal(sawStub, true)
  assert.equal(existsSync(join(base, 'chapters/still-absent.qmd')), false)
  assert.equal(readFileSync(join(base, 'chapters/present-in-newer-tree.qmd'), 'utf8'), '# Real Chapter\n')
})

test('opening a missing homework makes it once, remembers a failure per revision, and never starts for solutions', async t => {
  resetClassroomDeliveryStatusForTests()
  const base = mkdtempSync(join(tmpdir(), 'tlda-handout-on-open-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const storeRoot = join(base, 'store'), staticDir = join(base, 'static-site'), cacheRoot = classroomDeliveryCache(staticDir)
  const name = 'homework-calibration', root = `homework/${name}.qmd`
  const sibling = 'homework/homework-setup.qmd'
  const project = { name, documentRoots: [root, sibling].map(path => ({ path, format: 'qmd' })) }
  for (const item of [root, sibling]) makeRetainedArtifact(storeRoot, name, item, { sourceRevision: REV_A })
  let free = DEFAULT_MIN_FREE_BYTES + 1, work, jobs = []
  const runs = []
  const makeMissing = async opened => {
    const result = await scheduleHomeworkHandoutDelivery(name, null, {
      root: opened,
      staticDir, storeRoot, projectsDir: join(base, 'projects'), readProjectRecord: async () => project,
      measureFreeBytes: async () => free, log: () => {}, readLifecycles: async () => [],
      startDelivery: (request, log) => startClassroomDelivery({ ...request, runWorker: async r => { assert.equal(r.root, root, 'only the homework that was opened'); runs.push(r.sourceRevision); return work(r) } }, log),
    })
    jobs.push(...(result.started || []).map(s => s.promise))
  }
  const open = filePath => resolveHandoutDerivative({ name, filePath, project, cacheRoot, storeRoot, readLifecycles: async () => [], makeMissing })
  const settle = async () => { await Promise.all(jobs); jobs = [] }
  const page = `homework/${name}.html`, zip = `homework/handouts/${name}-handout.zip`

  // Never for solutions, another homework, an asset or an unrelated path.
  for (const path of [`homework/${name}-solutions.html`, `homework/handouts/${name}-solutions.zip`, 'homework/homework-other.html', `homework/${name}_files/a.css`, 'notes.html']) await open(path)
  assert.deepEqual([runs, jobs], [[], []])

  // Two readers at once, on the page and the download, share one run.
  const gate = Promise.withResolvers()
  work = async () => { await gate.promise; makeCheckedDelivery(cacheRoot, { project: name, root, sourceRevision: REV_A, stem: name }); return {} }
  const both = await Promise.all([open(page), open(zip)])
  assert.deepEqual(both.map(o => o.state), ['pending', 'pending'])
  assert.match(handoutDeliveryPage(both[0]), /Preparing this homework/)
  assert.match(handoutDeliveryPage(both[0]), /http-equiv="refresh"/)
  gate.resolve(); await settle()
  assert.deepEqual(runs, [REV_A])
  assert.equal((await open(zip)).status, 200)
  assert.equal(handoutDeliveryPage(await open(zip)), null)

  // A failure shows its own error, stays put, and is retried for a new revision only.
  makeRetainedArtifact(storeRoot, name, root, { buildId: 'build-2', sourceRevision: REV_B })
  work = async () => { throw new Error('there is no package called <lme4>') }
  assert.equal((await open(page)).state, 'pending')
  await settle()
  for (let i = 0; i < 3; i++) assert.equal((await open(page)).state, 'failed')
  assert.deepEqual(runs, [REV_A, REV_B])
  const failed = handoutDeliveryPage(await open(page))
  assert.match(failed, /there is no package called &lt;lme4&gt;/)
  assert.doesNotMatch(failed, /http-equiv="refresh"/)
  makeRetainedArtifact(storeRoot, name, root, { buildId: 'build-3', sourceRevision: REV_REF })

  // A low disk refuses without a run, and is measured again later.
  free = DEFAULT_MIN_FREE_BYTES - 1
  await open(page)
  await settle()
  assert.equal((await open(page)).state, 'skipped')
  assert.match(handoutDeliveryPage(await open(page)), /requires at least 15\.0 GiB/)
  assert.deepEqual(runs, [REV_A, REV_B])
  free = DEFAULT_MIN_FREE_BYTES + 1
  assert.equal((await open(page)).state, 'skipped')
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 61_000)
  assert.equal((await open(page)).state, 'pending')
  await settle()
  assert.deepEqual(runs, [REV_A, REV_B, REV_REF])
})
