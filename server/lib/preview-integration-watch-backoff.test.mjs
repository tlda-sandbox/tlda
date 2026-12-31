import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { retainArtifact } from './build-artifacts.mjs'
import { previewWatchFailure, runPreviewIntegration } from './preview-integration.mjs'
import { createPreviewCopyReceiver } from '../routes/preview-copy.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..')
const CONFIG = join(REPO, 'config', 'deployments', 'preview-store')

function writeMinimalCourse(courseDir) {
  writeFileSync(join(courseDir, 'index.qmd'), '# Course\n')
  writeFileSync(join(courseDir, '_quarto.yml'), 'project:\n  type: book\nbook:\n  title: Course\n  chapters:\n    - index.qmd\n    - chapters/a.qmd\n')
  mkdirSync(join(courseDir, 'chapters'), { recursive: true })
  writeFileSync(join(courseDir, 'chapters', 'a.qmd'), '# Alpha\n')
  mkdirSync(join(courseDir, 'bin'), { recursive: true })
  writeFileSync(join(courseDir, 'bin', 'generate-index.py'), 'from pathlib import Path\nprint(Path(__file__).with_name("book-spec.json").read_text())\n')
  writeFileSync(join(courseDir, 'bin', 'book-spec.json'), JSON.stringify({
    version: 1,
    index: 'index.qmd',
    documents: ['index.qmd', 'chapters/a.qmd'],
    decks: [],
    assets: [],
    outputs: [
      { file: 'index.html', source: 'index.qmd' },
      { file: 'chapters/a.html', source: 'chapters/a.qmd' },
    ],
  }))
  writeFileSync(join(courseDir, 'bin', 'render-landing-page.py'), [
    'import sys',
    'from pathlib import Path',
    "args = [arg for arg in sys.argv[1:] if arg != '--cumulative']",
    'out = Path(args[1])',
    'out.mkdir(parents=True, exist_ok=True)',
    "(out / 'index.html').write_text('<html><head><title>Course</title></head><body><h1>Course</h1></body></html>', encoding='utf8')",
  ].join('\n') + '\n')
}

async function retainPage(storeRoot, project, root, title) {
  const from = mkdtempSync(join(tmpdir(), 'watch-backoff-art-'))
  const rel = root.replace(/\.qmd$/i, '.html')
  mkdirSync(dirname(join(from, rel)), { recursive: true })
  writeFileSync(join(from, rel), `<html><head><title>${title}</title></head><body><h1>${title}</h1></body></html>`)
  try {
    await retainArtifact({ project, root, branch: 'main', fromDir: from, sourceRevision: 'a'.repeat(40), storeRoot })
  } finally {
    rmSync(from, { recursive: true, force: true })
  }
}

test('the publisher sees the failed pass until a verified refresh or a return to the delivered inputs', async t => {
  const root = mkdtempSync(join(tmpdir(), 'preview-notice-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const staticDir = join(root, 'served')
  const statePath = staticDir + '.integration-state.json'
  const env = { TLDA_STATIC_DIR: staticDir }
  const base = { statePath, staticDir, projectsDir: root, courseDir: root, storeRoot: join(root, 'store'),
    spec: { documents: ['index.qmd'] }, log() {} }
  mkdirSync(join(root, 'index'))
  await retainPage(base.storeRoot, 'index', 'index.qmd', 'Course')
  assert.equal(await previewWatchFailure(env), null)
  await runPreviewIntegration({ ...base, publishPrepared: async () => ({ delivered: true, root: 'a'.repeat(64) }) })
  const { deliveredAt } = JSON.parse(readFileSync(statePath, 'utf8'))
  const watch = { ...base, selectionChangeOnly: true, watchCarry: () => 'unchanged',
    spec: { ...base.spec, indexText: 'changed' },
    publishPrepared: async () => { throw Object.assign(new Error('private/path'), { code: 'ENOSPC' }) } }
  await assert.rejects(runPreviewIntegration(watch), /private\/path/)
  const warning = await previewWatchFailure(env)
  assert.match(warning.failedAt, /^\d{4}-\d\d-\d\dT/)
  assert.deepEqual(warning, { failedAt: warning.failedAt, deliveredAt, code: 'ENOSPC' })
  assert.equal((await runPreviewIntegration(watch)).pending, true)
  assert.deepEqual(await previewWatchFailure({ TLDA_PREVIEW_STATE: statePath }), warning)
  const reverted = await runPreviewIntegration({ ...watch, spec: base.spec })
  assert.equal(reverted.reason, 'inputs unchanged')
  assert.equal(await previewWatchFailure(env), null)
  await assert.rejects(runPreviewIntegration(watch), /private\/path/)
  await runPreviewIntegration({ ...watch, watchCarry: null, selectionChangeOnly: false,
    publishPrepared: async () => ({ delivered: false, reason: 'tree unchanged', root: 'a'.repeat(64) }) })
  assert.equal(await previewWatchFailure(env), null)
})

test('a failed preview cleans its staging, waits through polls and restart, and delivers corrected reader HTML', async t => {
  const root = mkdtempSync(join(tmpdir(), 'watch-backoff-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const courseDir = join(root, 'course')
  const projectsDir = join(root, 'projects')
  const storeRoot = join(root, 'store')
  const staticDir = join(root, 'served')
  const statePath = join(root, 'served.integration-state.json')
  for (const dir of [courseDir, projectsDir, storeRoot, staticDir]) mkdirSync(dir, { recursive: true })

  writeMinimalCourse(courseDir)
  for (const project of ['index', 'a']) mkdirSync(join(projectsDir, project), { recursive: true })
  symlinkSync(courseDir, join(projectsDir, 'index', 'source'))
  await retainPage(storeRoot, 'index', 'index.qmd', 'Course')
  await retainPage(storeRoot, 'a', 'chapters/a.qmd', 'Alpha')

  // Seed an established baseline with a prior appFingerprint so replaceClient=true runs patchStagedTreeForDestination:
  writeFileSync(join(staticDir, 'app.html'), '<html><head></head><body></body></html>')
  writeFileSync(join(staticDir, 'manifest.json'), JSON.stringify({
    documents: { 'qtm285-book': { name: 'qtm285-book', title: 'Course', mainFile: 'index.qmd', format: 'qmd', pages: 2, pageFiles: ['static/index.html', 'static/book/chapters/a.html'] } },
  }))
  writeFileSync(statePath, JSON.stringify({
    rootSha256: '1'.repeat(64),
    handledInputFingerprint: '2'.repeat(64),
    handledAppFingerprint: '3'.repeat(64),
  }))

  // The reader is not in page-info. Even when it has a removable comment,
  // its unhidden library section must still stop the entire staged copy.
  const reader = join(staticDir, 'static/book/_assets/build/reader/decks/example.html')
  const extra = join(staticDir, 'examples/demo.htm')
  const vendor = join(staticDir, 'static/book/site_libs/demo.html')
  const clean = '<p>Read this</p><!--tlda-publication-head-->'
  const raw = '<!-- /main column -->' + clean + '<aside class="notes">speaker</aside><!-- /content -->'
  const bad = raw + '<section class="library">private</section>'
  for (const file of [reader, extra, vendor]) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, file === reader ? bad : raw)
  }
  writeFileSync(join(staticDir, 'page-info.json'), '[]')
  const workRoot = join(root, 'work')
  mkdirSync(workRoot)

  const secret = 'watch-backoff-secret'
  const app = express()
  app.use(createPreviewCopyReceiver({ staticDir, secret, isPeer: () => true, log: { log() {}, warn() {} } }))
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const host = `http://127.0.0.1:${server.address().port}`

  const env = {
    ...process.env,
    TMPDIR: workRoot,
    PROJECTS_DIR: projectsDir,
    TLDA_PREVIEW_ARTIFACT_STORE: storeRoot,
    TLDA_STATIC_DIR: staticDir,
    TLDA_PREVIEW_DESTINATION: CONFIG,
    TLDA_PREVIEW_HOST: host,
    TLDA_PREVIEW_COPY_SECRET: secret,
    TLDA_PREVIEW_STATE: statePath,
  }
  delete env.TLDA_PREVIEW_SOURCE_BINDINGS
  delete env.TLDA_PREVIEW_PUBLICATION_DESTINATION

  delete env.TLDA_PREVIEW_INTEGRATION_KEEP_WORKDIR
  delete env.TLDA_PREVIEW_INTEGRATION
  let stdout = ''
  let stderr = ''
  function start() {
    const child = spawn(process.execPath, [join(REPO, 'bin/preview-integration-watch.mjs'), '--interval', '5'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    t.after(() => { if (!child.killed) child.kill('SIGTERM') })
    child.stdout.on('data', b => { stdout += b })
    child.stderr.on('data', b => { stderr += b })
    return child
  }
  async function waitFor(condition) {
    for (let i = 0; !condition() && i < 900; i++) await new Promise(r => setTimeout(r, 50))
    assert.ok(condition(), `watcher output:\n${stdout}\n${stderr}`)
  }
  const state = () => JSON.parse(readFileSync(statePath, 'utf8'))
  const staging = () => readdirSync(workRoot).filter(name => name.startsWith('tlda-preview-integration-'))
  const failures = () => (stderr.match(/\[preview-integration-watch\] pass failed/g) || []).length
  const skipped = () => (stdout.match(/previous assembly failed/g) || []).length
  const first = start()
  await waitFor(() => failures() > 0)
  assert.match(stderr, /example\.html: .*unhidden \.library/)
  assert.deepEqual(staging(), [], 'released staging tree and claim before reporting failure')
  assert.equal(readFileSync(reader, 'utf8'), bad, 'the current tree was never edited')
  assert.equal(state().handledInputFingerprint, '2'.repeat(64))
  assert.match(state().failedWatchFingerprint, /^[a-f0-9]{64}$/)
  // A previous interrupted cleanup is still recoverable during the pause.
  mkdirSync(join(workRoot, 'tlda-preview-integration-1000-1.managed'))
  await waitFor(() => skipped() >= 2)
  assert.deepEqual(staging(), [])
  const closed = once(first, 'close')
  first.kill('SIGTERM')
  await closed
  const count = skipped()
  const second = start()
  await waitFor(() => skipped() > count)
  assert.equal(failures(), 1, 'an unchanged failure is not restaged, even on restart')
  assert.deepEqual(staging(), [])

  // Change only the nested, unlisted reader. Leave the removable material.
  writeFileSync(reader, raw)
  await waitFor(() => stdout.includes('[preview-integration-watch] pass: delivered'))
  const stopped = once(second, 'close')
  second.kill('SIGTERM')
  await stopped
  assert.equal(failures(), 1)
  assert.deepEqual(staging(), [])
  assert.equal(state().failedWatchFingerprint, undefined)
  assert.equal(readFileSync(reader, 'utf8'), clean)
  assert.equal(readFileSync(extra, 'utf8'), clean)
  assert.equal(readFileSync(vendor, 'utf8'), raw)
  assert.equal(existsSync(join(staticDir, 'static', 'book', 'chapters', 'a.html')), true)
})
