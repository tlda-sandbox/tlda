import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  DEFAULT_MIN_FREE_BYTES,
  classroomDeliveryCache,
  classroomDeliveryPath,
  classroomDeliveryStatus,
  resetClassroomDeliveryStatusForTests,
  startClassroomDelivery,
} from './classroom-delivery.mjs'
import {
  parseHandoutArchivePath,
  resolveHandoutArchive,
  resolveHandoutDerivative,
  scheduleHomeworkHandoutDelivery,
} from './handout-archive.mjs'
import { slug } from './build-artifacts.mjs'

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
