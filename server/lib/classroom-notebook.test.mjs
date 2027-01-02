import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import express from 'express'
import { unzipSync, zipSync, strToU8, strFromU8 } from 'fflate'
import { loadConfigFromFile } from 'vite'
import { ClassroomStore } from './classroom-store.mjs'
import { createClassroomSubmissionFiles } from './classroom-submission-files.mjs'
import { classroomPrincipal, createClassroomRouter } from '../routes/classroom-api.mjs'
import {
  classroomAnswerChunkRanges,
  classroomImageMarkdown,
  defaultClassroomChunkInfo,
  editClassroomQmdChunk,
  extractClassroomPreambleSetup,
  insertClassroomQmdContent,
  prepareClassroomQmdDraft,
  readClassroomQmdAnswer,
  readClassroomQmdAnswerIds,
  replaceClassroomQmdAnswer,
  stripClassroomAnswerPlaceholders,
} from '../../packages/tlda-notebook/src/core/qmd-chunks.mjs'
import { classroomAttachmentLinked, classroomLinkedPaths } from '../../packages/tlda-notebook/src/core/library-links.mjs'
import { classroomImageAttributes, classroomImageCssWidth } from '../../packages/tlda-notebook/src/core/image-width.mjs'
import { classroomTableMarkdown } from '../../packages/tlda-notebook/src/core/result-table.mjs'
import {
  chooseCropOutputMime,
  clampCropRect,
  computeCropOutputGeometry,
  cropSvgMarkup,
  formatCropProvenance,
  rotateCropRectCCW,
  rotateCropRectCW,
  validateCropMeta,
  validateSafeSvgMarkup,
} from '../../packages/tlda-notebook/src/core/crop.mjs'
import {
  bytesToHex,
  computeWorkerLimit,
  explicitParallelPlan,
  explicitSequentialPlan,
  hexToBytes,
  needsFurrrPackage,
  needsFutureParallel,
  TLDA_WEBR_FUTURE_BACKEND_R,
  TLDA_WEBR_WORKER_INIT_R,
} from '../../packages/tlda-notebook/src/core/webr-parallel.mjs'
import {
  buildStandaloneZipBytes,
  createStandaloneLibraryState,
  synthesizeStandaloneQmd,
} from '../../packages/tlda-notebook/src/core/standalone-notebook.mjs'
import {
  initClassroomDraftRepo,
  listClassroomDraftFiles,
  readClassroomDraftSource,
  saveClassroomDraftSource,
} from './classroom-draft-source.mjs'
import { createClassroomDraftGit } from './classroom-draft-git.mjs'
import {
  createClassroomDraftManager,
  createClassroomDraftPageRouter,
} from './classroom-notebook-route.mjs'

const execFileAsync = promisify(execFile)

// Valid 1x1 PNG
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII='
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_B64}`
const TINY_PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n', 'latin1')
const TINY_PDF_DATA_URL = `data:application/pdf;base64,${TINY_PDF_BYTES.toString('base64')}`

function buildTestHandoutZip(folder, files) {
  const entries = {}
  for (const [name, content] of Object.entries(files)) {
    entries[`${folder}/${name}`] = typeof content === 'string' ? strToU8(content) : new Uint8Array(content)
  }
  return Buffer.from(zipSync(entries))
}

test('classroom-qmd-chunks handles all QTM 285 homework shapes cleanly', () => {
  // 1. Standard {r} + display fenced `r` starter + .callout-tip + custom prompt + #ans-q1 + spaced brace
  const mixed = [
    '---',
    'title: "Mixed QTM 285"',
    '---',
    '',
    '```{r}',
    '#| setup: true',
    'setup_val <- 42',
    '```',
    '',
    '::: { #exr-justices-calc .callout-exercise}',
    'Compute the sample.',
    '',
    '::: {.callout-tip}',
    '```r',
    '# hint only — must NOT be promoted',
    'hint_fn <- function(x) x',
    '```',
    ':::',
    ':::',
    '',
    '::: {#ans-exr-justices-calc .callout-answer .callout-note title="Template"}',
    '',
    '```r',
    'J.sample = sample(1:10) #<1>',
    '```',
    '',
    ':::',
    '',
    ':::{#exr-ratio-bias  .callout-exercise}',
    'Explain without code.',
    ':::',
    '',
    '::: {#ans-exr-ratio-bias .callout-answer .callout-note title="Template"}',
    '',
    '*(your answer here)*',
    '',
    ':::',
    '',
    '::: {.callout-exercise}',
    'Unlabeled exercise.',
    ':::',
    '',
    '::: {#ans-q1 .callout-answer .callout-note title="Template"}',
    '',
    '*(your six counts, your photo, and your answer)*',
    '',
    ':::',
  ].join('\n')

  assert.equal(defaultClassroomChunkInfo(mixed), '{r}')
  assert.deepEqual(readClassroomQmdAnswerIds(mixed), ['exr-justices-calc', 'exr-ratio-bias', 'q1'])
  assert.deepEqual(extractClassroomPreambleSetup(mixed), ['setup_val <- 42'])

  const prepared = stripClassroomAnswerPlaceholders(prepareClassroomQmdDraft(mixed))
  // Hint display `r` outside answer stays untouched
  assert.match(prepared, /```r\n# hint only/)
  // Starter display `r` inside answer is promoted to runnable `{r}` with label
  const answer1 = readClassroomQmdAnswer(prepared, 'exr-justices-calc')
  assert.match(answer1, /```\{r\}\n#\| label: cell-/)
  assert.match(answer1, /J\.sample = sample\(1:10\) #<1>/)
  const ranges1 = classroomAnswerChunkRanges(answer1, 'exr-justices-calc')
  assert.equal(ranges1.length, 1)
  assert.equal(ranges1[0].source, 'J.sample = sample(1:10) #<1>')

  // Bare *(your answer here)* is stripped
  assert.equal(readClassroomQmdAnswer(prepared, 'exr-ratio-bias').trim(), '')
  // Custom author prompt is preserved
  assert.equal(readClassroomQmdAnswer(prepared, 'q1').trim(), '*(your six counts, your photo, and your answer)*')

  // Add a new R chunk in prose-only answer uses `{r}` (not `{webr}`)
  const withChunk = editClassroomQmdChunk(prepared, 'exr-ratio-bias', { type: 'add', newId: 'cell-extra' })
  assert.match(readClassroomQmdAnswer(withChunk, 'exr-ratio-bias'), /```\{r\}\n#\| label: cell-extra/)

  // Split, merge, delete round-trip
  const splitDoc = editClassroomQmdChunk(prepared, 'exr-justices-calc', {
    type: 'split',
    id: ranges1[0].id,
    offset: 10,
    newId: 'cell-second',
  })
  const splitRanges = classroomAnswerChunkRanges(readClassroomQmdAnswer(splitDoc, 'exr-justices-calc'), 'exr-justices-calc')
  assert.equal(splitRanges.length, 2)
  assert.equal(splitRanges[0].mergeBelow, true)
  assert.equal(splitRanges[1].mergeAbove, true)

  const mergedDoc = editClassroomQmdChunk(splitDoc, 'exr-justices-calc', {
    type: 'merge',
    id: splitRanges[0].id,
    direction: 1,
  })
  assert.equal(classroomAnswerChunkRanges(readClassroomQmdAnswer(mergedDoc, 'exr-justices-calc'), 'exr-justices-calc').length, 1)

  const deletedDoc = editClassroomQmdChunk(mergedDoc, 'exr-justices-calc', {
    type: 'delete',
    id: ranges1[0].id,
  })
  assert.equal(classroomAnswerChunkRanges(readClassroomQmdAnswer(deletedDoc, 'exr-justices-calc'), 'exr-justices-calc').length, 0)
})

test('classroom-qmd-chunks handles Signals {webr} exercise chunks and preserves setup', () => {
  const signals = [
    '---',
    'title: "Signals"',
    'format: live-html',
    '---',
    '',
    '::: {#exr-signal-audio .callout-exercise}',
    'Audio prompt.',
    '',
    '```{webr}',
    '#| exercise: signal-audio-r',
    '#| setup: true',
    'sample_rate <- 24000',
    '```',
    '',
    '```{webr}',
    '#| exercise: signal-audio-r',
    '#| label: signal-audio-r',
    '#| autorun: false',
    'playback <- c(0.1, -0.1)',
    '```',
    ':::',
    '',
    '::: {#ans-exr-signal-audio .callout-answer}',
    '*(your answer here)*',
    ':::',
  ].join('\n')

  assert.equal(defaultClassroomChunkInfo(signals), '{webr}')
  const prepared = stripClassroomAnswerPlaceholders(prepareClassroomQmdDraft(signals))
  const answer = readClassroomQmdAnswer(prepared, 'exr-signal-audio')
  assert.match(answer, /#\| label: signal-audio-r/)
  assert.match(answer, /playback <- c\(0\.1, -0\.1\)/)
  // Setup stays outside the answer block
  assert.doesNotMatch(answer, /sample_rate <- 24000/)
  assert.match(prepared, /sample_rate <- 24000/)

  // Inserting a new chunk in a live-html document emits {webr}
  const added = editClassroomQmdChunk(prepared, 'exr-signal-audio', { type: 'add', newId: 'cell-live2' })
  assert.match(readClassroomQmdAnswer(added, 'exr-signal-audio'), /```\{webr\}\n#\| label: cell-live2\n#\| autorun: false/)
})

test('library link detection covers photos, plots, and PDF embeds', () => {
  const source = [
    'See ![Photo 1](photos/hw6-01.png){width=50%}',
    '<embed src="photos/hw6-01.pdf" type="application/pdf" width="100%" height="600">',
    '[direct](/api/classroom/assignments/hw6/draft/photos/hw6-02.jpg)',
  ].join('\n\n')

  const paths = classroomLinkedPaths(source, ['/api/classroom/assignments/hw6/draft'])
  assert.equal(paths.has('photos/hw6-01.png'), true)
  assert.equal(paths.has('photos/hw6-01.pdf'), true)
  assert.equal(paths.has('photos/hw6-02.jpg'), true)
  assert.equal(classroomAttachmentLinked(source, 'photos/hw6-01.pdf', '/api/classroom/assignments/hw6/draft'), true)
  assert.equal(classroomAttachmentLinked(source, 'photos/hw6-99.pdf', '/api/classroom/assignments/hw6/draft'), false)
})

test('image width attributes and result tables format cleanly', () => {
  const attrs = classroomImageAttributes('{.fig width="45%"}')
  assert.equal(attrs?.width?.value, '45%')
  assert.equal(classroomImageCssWidth('45%'), '45%')
  assert.equal(classroomImageCssWidth('0%'), '')

  const md = classroomTableMarkdown({
    headings: ['name', 'val|x'],
    rows: [['a', '1'], ['b', '2']],
    numeric: [false, true],
    dimensions: [100, 2],
  })
  assert.match(md, /\| name \| val&#124;x \|/)
  assert.match(md, /\| :--- \| ---: \|/)
  assert.match(md, /Showing 2 of 100 rows and 2 of 2 columns\./)
})

test('classroom draft API, PDF/photo Git commits, auth isolation, QR transfer, and Git HTTP sync work end-to-end', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'classroom-nb-test-'))
  try {
    const dbPath = join(tmp, 'classroom.db')
    const filesRoot = join(tmp, 'files')
    const pubDir = join(tmp, 'publication')
    mkdirSync(join(pubDir, 'static', 'book', 'homework', 'handouts'), { recursive: true })

    // Prepare two real-shape assignments:
    // 1. Ordinary {r} homework with bundled CSV asset
    const rHtml = `<!doctype html><html><body>
      <div id="exr-boot-1" class="callout callout-exercise"><p>Bootstrap prompt</p></div>
      <div id="ans-exr-boot-1" class="callout callout-answer" title="Template"><div class="callout-header"><div class="callout-title-container">Template</div></div><div class="callout-body"><p><em>(your answer here)</em></p></div></div>
    </body></html>`
    const rQmd = [
      '---',
      'title: "Homework: Bootstrap"',
      '---',
      '```{r}',
      '#| setup: true',
      'x <- 1:5',
      '```',
      '::: {#exr-boot-1 .callout-exercise}',
      'Compute mean.',
      ':::',
      '::: {#ans-exr-boot-1 .callout-answer .callout-note title="Template"}',
      '```r',
      'mean(x) #<1>',
      '```',
      ':::',
    ].join('\n')
    writeFileSync(join(pubDir, 'static', 'book', 'homework', 'homework-bootstrap.html'), rHtml)
    writeFileSync(
      join(pubDir, 'static', 'book', 'homework', 'handouts', 'homework-bootstrap-handout.zip'),
      buildTestHandoutZip('homework-bootstrap', {
        'homework-bootstrap.qmd': rQmd,
        'data.csv': 'a,b\n1,2\n',
        'shared/setup.R': 'library(tidyverse)\nlibrary(gt)\n',
      }),
    )

    // 2. HW6 zero-code-cell handwritten PDF homework
    const hw6Html = `<!doctype html><html><body>
      <div id="exr-ratio-bias" class="callout callout-exercise"><p>Handwritten proof</p></div>
      <div id="ans-exr-ratio-bias" class="callout callout-answer" title="Template"><div class="callout-header"><div class="callout-title-container">Template</div></div><div class="callout-body"><p><em>(your answer here)</em></p></div></div>
    </body></html>`
    const hw6Qmd = [
      '---',
      'title: "Homework 6"',
      '---',
      ':::{#exr-ratio-bias .callout-exercise}',
      'Write out the proof by hand.',
      ':::',
      '::: {#ans-exr-ratio-bias .callout-answer .callout-note title="Template"}',
      '*(your answer here)*',
      ':::',
    ].join('\n')
    writeFileSync(join(pubDir, 'static', 'book', 'homework', 'homework-06.html'), hw6Html)
    writeFileSync(
      join(pubDir, 'static', 'book', 'homework', 'handouts', 'homework-06-handout.zip'),
      buildTestHandoutZip('homework-06', { 'homework-06.qmd': hw6Qmd }),
    )

    // 3. Contaminated solution page (must be refused!)
    const leakedHtml = `<!doctype html><html><body><div class="callout-solution">SECRET SOLUTION</div></body></html>`
    writeFileSync(join(pubDir, 'static', 'book', 'homework', 'homework-leaked.html'), leakedHtml)

    const store = new ClassroomStore(dbPath)
    store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'Skip' })
    const aliceToken = 'alice-secret-token-123456'
    const bobToken = 'bob-secret-token-654321'
    store.upsertStudent({ id: 'qtm285:alice', courseId: 'qtm285', displayName: 'Alice', enrollmentToken: aliceToken })
    store.upsertStudent({ id: 'qtm285:bob', courseId: 'qtm285', displayName: 'Bob', enrollmentToken: bobToken })
    store.upsertAssignment({ id: 'hw-boot', courseId: 'qtm285', title: 'Bootstrap', dueAt: '2027-01-01', bookPageFile: 'homework/homework-bootstrap.html' })
    store.upsertAssignment({ id: 'hw-06', courseId: 'qtm285', title: 'HW6', dueAt: '2027-01-02', bookPageFile: 'homework/homework-06.html' })
    store.upsertAssignment({ id: 'hw-leaked', courseId: 'qtm285', title: 'Leaked', dueAt: '2027-01-03', bookPageFile: 'homework/homework-leaked.html' })

    const projectDir = name => join(filesRoot, name)
    const sourceDir = name => join(filesRoot, name, 'source')
    const submissionFiles = createClassroomSubmissionFiles(projectDir)
    const draftManager = createClassroomDraftManager({
      store,
      draftsRoot: filesRoot,
      handoutDeps: { classroomPublicationDir: pubDir },
    })

    const app = express()
    app.use(express.json({ limit: '50mb' }))
    app.use('/api/classroom', createClassroomRouter({
      store,
      submissionFiles,
      projectDir,
      sourceDir,
      draftManager,
    }))
    app.use('/classroom', createClassroomDraftPageRouter({
      store,
      draftManager,
      resolvePrincipal: classroomPrincipal,
      readerShell: () => 'the reader',
    }))
    app.use(createClassroomDraftGit({
      resolveDraft: (token, assignmentId) => draftManager.resolveGitDraftForToken(token, assignmentId),
    }))

    const server = http.createServer(app)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    const base = `http://127.0.0.1:${port}`

    try {
      // Unauthenticated request refused
      const unauth = await fetch(`${base}/api/classroom/assignments/hw-boot/draft/source`)
      assert.equal(unauth.status, 401)

      // Opening the page from outside its class, or from an earlier one, leads to joining it.
      store.upsertCourse({ id: 'fall', title: 'Fall', preferredName: 'Skip' })
      store.upsertStudent({ id: 'fall:cy', courseId: 'fall', displayName: 'Cy', enrollmentToken: 'cy-secret-token-123456' })
      app.locals.classroomReaderUrls = ['https://class.example/']
      const visit = (path, token) => fetch(`${base}/classroom/assignments/hw-boot/draft${path}`, { redirect: 'manual', headers: token ? { 'x-tlda-student-token': token } : {} })
      const joining = 'https://class.example/app.html?workspace=classroom-register&course=qtm285&homework=hw-boot'
      for (const token of [null, 'cy-secret-token-123456']) for (const path of ['', '/page/homework/homework-bootstrap.html']) {
        const answer = await visit(path, token)
        assert.deepEqual([answer.status, answer.headers.get('location')], [302, joining], `${token} ${path}`)
      }
      assert.equal((await visit('/page/homework/style.css', 'cy-secret-token-123456')).status, 403)
      assert.equal((await visit('/page/homework/style.css')).status, 401)
      // Its own student gets the reader, which puts the page on its canvas.
      assert.equal((await visit('?phone=1', aliceToken)).headers.get('location'), '/classroom/assignments/hw-boot/draft?phone=1&course=qtm285')
      const opened = await visit('?course=qtm285', aliceToken)
      assert.deepEqual([opened.status, await opened.text(), opened.headers.get('cross-origin-opener-policy')], [200, 'the reader', 'same-origin'])
      assert.equal((await visit('/page?phone=1', aliceToken)).headers.get('location'), '/classroom/assignments/hw-boot/draft/page/homework/homework-bootstrap.html?phone=1')

      // Solution-leaking page is refused by assertCleanStudentPage
      const leakedRes = await fetch(`${base}/classroom/assignments/hw-leaked/draft?course=qtm285`, {
        headers: { 'x-tlda-student-token': aliceToken },
        redirect: 'manual',
      })
      assert.equal(leakedRes.status, 500)

      // A page that was fine is looked at again once it has changed.
      const bootPage = join(pubDir, 'static', 'book', 'homework', 'homework-bootstrap.html')
      assert.equal((await visit('/page/homework/homework-bootstrap.html', aliceToken)).status, 200)
      writeFileSync(bootPage, leakedHtml)
      assert.equal((await visit('/page/homework/homework-bootstrap.html', aliceToken)).status, 500)
      writeFileSync(bootPage, rHtml)
      assert.equal((await visit('/page/homework/homework-bootstrap.html', aliceToken)).status, 200)

      // Case 1: Ordinary {r} homework — unrun edit survives reopen, stale save returns 409
      const bootSrcRes = await fetch(`${base}/api/classroom/assignments/hw-boot/draft/source`, {
        headers: { 'x-tlda-student-token': aliceToken },
      })
      assert.equal(bootSrcRes.status, 200)
      const bootSrc = await bootSrcRes.json()
      assert.equal(bootSrc.defaultFence, '{r}')
      assert.deepEqual(bootSrc.questions, ['exr-boot-1'])
      assert.deepEqual(bootSrc.resources, ['data.csv', 'shared/setup.R'])
      assert.deepEqual(bootSrc.runContext, { chunks: [{ before: 'exr-boot-1', source: 'x <- 1:5' }] })

      const editedBoot = replaceClassroomQmdAnswer(bootSrc.document, 'exr-boot-1', 'My unrun edit.\n\n```{r}\n#| label: cell-unrun\nsum(x) + 99\n```')
      const save1 = await fetch(`${base}/api/classroom/assignments/hw-boot/draft/source`, {
        method: 'PUT',
        headers: { 'x-tlda-student-token': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ document: editedBoot, revision: bootSrc.revision, changeId: crypto.randomUUID() }),
      })
      assert.equal(save1.status, 200)
      const saved1 = await save1.json()
      assert.notEqual(saved1.revision, bootSrc.revision)

      // The homework's data comes from the student's own draft; its text and anything hidden do not.
      const file = path => fetch(`${base}/api/classroom/assignments/hw-boot/draft/files/${path}`, { headers: { 'x-tlda-student-token': aliceToken } })
      assert.equal(await (await file('data.csv')).text(), 'a,b\n1,2\n')
      // The browser's R has no tidyverse bundle, in a file that the homework sources either.
      const setup = await (await file('shared/setup.R')).text()
      assert.match(setup, /library\("ggplot2"/)
      assert.doesNotMatch(setup, /tidyverse|library\("?gt/)
      for (const path of ['nothing.csv', 'homework-bootstrap.qmd', '..%2Fmeta.json', '.git/config.txt']) assert.equal((await file(path)).status, 404, path)
      assert.equal((await fetch(`${base}/api/classroom/assignments/hw-boot/draft/files/data.csv`)).status, 401)

      // An open page asks whether anything changed since the version it has.
      const since = revision => fetch(`${base}/api/classroom/assignments/hw-boot/draft/source?since=${revision}`, { headers: { 'x-tlda-student-token': aliceToken } })
      assert.equal((await since(saved1.revision)).status, 204)
      assert.equal((await since(bootSrc.revision)).status, 200)

      // Written from an older version of this draft: merged. From a version it never had: refused.
      const save = body => fetch(`${base}/api/classroom/assignments/hw-boot/draft/source`, {
        method: 'PUT',
        headers: { 'x-tlda-student-token': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ changeId: crypto.randomUUID(), ...body }),
      })
      const stale = await save({ document: `${bootSrc.document}\nmore`, revision: bootSrc.revision })
      assert.equal(stale.status, 200)
      const merged = await stale.json()
      assert.match(merged.document, /sum\(x\) \+ 99[^]*\nmore/)
      assert.deepEqual(merged.keptBoth, [])
      const unknown = await save({ document: 'text', revision: 'f'.repeat(40) })
      assert.equal(unknown.status, 409)

      // Reopen returns the saved unrun edit
      const reopened = await (await fetch(`${base}/api/classroom/assignments/hw-boot/draft/source`, {
        headers: { 'x-tlda-student-token': aliceToken },
      })).json()
      assert.match(reopened.document, /sum\(x\) \+ 99/)

      // Case 2: HW6 zero-code-cell — attach handwritten PDF + photo in unified photos/ library, commit into Git, verify cross-student isolation, meta_json, and removal guard
      const hw6Src = await (await fetch(`${base}/api/classroom/assignments/hw-06/draft/source`, {
        headers: { 'x-tlda-student-token': aliceToken },
      })).json()
      assert.deepEqual(hw6Src.questions, ['exr-ratio-bias'])

      const pdfId = crypto.randomUUID()
      const addPdfRes = await fetch(`${base}/api/classroom/assignments/hw-06/draft/questions/exr-ratio-bias/library`, {
        method: 'POST',
        headers: { 'x-tlda-student-token': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: pdfId,
          kind: 'photo',
          name: 'handwritten-proof.pdf',
          data: TINY_PDF_DATA_URL,
        }),
      })
      assert.equal(addPdfRes.status, 200)
      const hw6Lib = await addPdfRes.json()
      assert.equal(hw6Lib.photos.length, 1)
      assert.equal(hw6Lib.photos[0].kind, 'pdf')
      assert.equal(hw6Lib.photos[0].path, 'photos/ratio-bias-01.pdf')
      assert.equal(hw6Lib.photos[0].meta, null)

      const photoId = crypto.randomUUID()
      const addPhotoRes = await fetch(`${base}/api/classroom/assignments/hw-06/draft/questions/exr-ratio-bias/library`, {
        method: 'POST',
        headers: { 'x-tlda-student-token': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: photoId, kind: 'photo', data: TINY_PNG_DATA_URL }),
      })
      assert.equal(addPhotoRes.status, 200)
      const hw6Lib2 = await addPhotoRes.json()
      assert.equal(hw6Lib2.photos.length, 2)
      assert.equal(hw6Lib2.photos[1].path, 'photos/ratio-bias-02.png')

      // Crop provenance validation & round-trip:
      // 1. PDF crop missing page is rejected (422)
      const badPdfCrop = await fetch(`${base}/api/classroom/assignments/hw-06/draft/questions/exr-ratio-bias/library`, {
        method: 'POST',
        headers: { 'x-tlda-student-token': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: crypto.randomUUID(),
          kind: 'photo',
          data: TINY_PNG_DATA_URL,
          meta: { parentId: pdfId, rect: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } },
        }),
      })
      assert.equal(badPdfCrop.status, 422)

      // 2. Nonexistent parentId is rejected (422)
      const missingParent = await fetch(`${base}/api/classroom/assignments/hw-06/draft/questions/exr-ratio-bias/library`, {
        method: 'POST',
        headers: { 'x-tlda-student-token': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: crypto.randomUUID(),
          kind: 'photo',
          data: TINY_PNG_DATA_URL,
          meta: { parentId: crypto.randomUUID(), rect: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } },
        }),
      })
      assert.equal(missingParent.status, 422)

      // 3. Photo crop with page is rejected (422)
      const photoCropWithPage = await fetch(`${base}/api/classroom/assignments/hw-06/draft/questions/exr-ratio-bias/library`, {
        method: 'POST',
        headers: { 'x-tlda-student-token': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: crypto.randomUUID(),
          kind: 'photo',
          data: TINY_PNG_DATA_URL,
          meta: { parentId: photoId, page: 1, rect: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } },
        }),
      })
      assert.equal(photoCropWithPage.status, 422)

      // 4. Valid PDF page-2 crop persists meta_json + resolves parentName cleanly
      const pdfCropId = crypto.randomUUID()
      const addPdfCropRes = await fetch(`${base}/api/classroom/assignments/hw-06/draft/questions/exr-ratio-bias/library`, {
        method: 'POST',
        headers: { 'x-tlda-student-token': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: pdfCropId,
          kind: 'photo',
          data: TINY_PNG_DATA_URL,
          meta: { parentId: pdfId, page: 2, rect: { x: 0.1, y: 0.2, w: 0.5, h: 0.4 }, rotate: 90 },
        }),
      })
      assert.equal(addPdfCropRes.status, 200)
      const hw6Lib3 = await addPdfCropRes.json()
      const pdfCropItem = hw6Lib3.photos.find(item => item.id === pdfCropId)
      assert.equal(pdfCropItem.path, 'photos/ratio-bias-03.png')
      assert.equal(pdfCropItem.parentName, 'handwritten-proof.pdf')
      assert.equal(pdfCropItem.parentRemoved, false)
      assert.deepEqual(pdfCropItem.meta, {
        parentId: pdfId,
        page: 2,
        rect: { x: 0.1, y: 0.2, w: 0.5, h: 0.4 },
        rotate: 90,
      })

      // 5. Vector SVG R plot upload, CSP header, lossless SVG crop, and script rejection
      const sampleSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="504pt" height="360pt" viewBox="0 0 504 360"><rect width="504" height="360" fill="white"/></svg>'
      const svgPlotId = crypto.randomUUID()
      const addSvgRes = await fetch(`${base}/api/classroom/assignments/hw-06/draft/questions/exr-ratio-bias/library`, {
        method: 'POST',
        headers: { 'x-tlda-student-token': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: svgPlotId,
          kind: 'plot',
          data: `data:image/svg+xml;base64,${Buffer.from(sampleSvg, 'utf8').toString('base64')}`,
        }),
      })
      assert.equal(addSvgRes.status, 200)
      const svgLib = await addSvgRes.json()
      const svgPlot = svgLib.photos.find(item => item.id === svgPlotId)
      assert.equal(svgPlot.path, 'photos/ratio-bias-plot-04.svg')
      assert.equal(svgPlot.mimeType, 'image/svg+xml')
      const servedSvg = await fetch(`${base}/api/classroom/assignments/hw-06/draft/photos/ratio-bias-plot-04.svg`, {
        headers: { 'x-tlda-student-token': aliceToken },
      })
      assert.equal(servedSvg.status, 200)
      assert.match(servedSvg.headers.get('content-security-policy') || '', /sandbox/)

      const badSvgRes = await fetch(`${base}/api/classroom/assignments/hw-06/draft/questions/exr-ratio-bias/library`, {
        method: 'POST',
        headers: { 'x-tlda-student-token': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: crypto.randomUUID(),
          kind: 'plot',
          data: `data:image/svg+xml;base64,${Buffer.from('<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>', 'utf8').toString('base64')}`,
        }),
      })
      assert.equal(badSvgRes.status, 422)

      // Cropped SVG plot saved with parentId & committed in Git tree
      const croppedSvg = cropSvgMarkup(sampleSvg, { rect: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 } })
      const svgCropId = crypto.randomUUID()
      const addSvgCropRes = await fetch(`${base}/api/classroom/assignments/hw-06/draft/questions/exr-ratio-bias/library`, {
        method: 'POST',
        headers: { 'x-tlda-student-token': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: svgCropId,
          kind: 'plot',
          data: `data:image/svg+xml;base64,${Buffer.from(croppedSvg, 'utf8').toString('base64')}`,
          meta: { parentId: svgPlotId, rect: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 } },
        }),
      })
      assert.equal(addSvgCropRes.status, 200)
      const svgCropItem = (await addSvgCropRes.json()).photos.find(item => item.id === svgCropId)
      assert.equal(svgCropItem.path, 'photos/ratio-bias-plot-05.svg')
      assert.equal(svgCropItem.parentName, 'Plot 1')

      // Insert PDF embed, photo, and cropped SVG plot into HW6 answer and save
      const { document: hw6WithPdf } = insertClassroomQmdContent(hw6Src.document, 'exr-ratio-bias', {
        caret: 0,
        markdown: `<embed src="${hw6Lib.photos[0].path}" type="application/pdf" width="100%" height="600">\n\n![Photo 1](${hw6Lib2.photos[1].path})\n\n![Plot 2](${svgCropItem.path})`,
        block: true,
      })
      const saveHw6 = await fetch(`${base}/api/classroom/assignments/hw-06/draft/source`, {
        method: 'PUT',
        headers: { 'x-tlda-student-token': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ document: hw6WithPdf, revision: hw6Src.revision, changeId: crypto.randomUUID() }),
      })
      assert.equal(saveHw6.status, 200)
      const savedHw6 = await saveHw6.json()

      // Verify PDF, photo, and SVG bytes are committed in Alice's Git tree under photos/
      const aliceHw6Repo = draftManager.draftPaths('hw-06', 'qtm285:alice').repoPath
      const gitFiles = await listClassroomDraftFiles(aliceHw6Repo, savedHw6.revision)
      assert.equal(gitFiles.includes('photos/ratio-bias-01.pdf'), true)
      assert.equal(gitFiles.includes('photos/ratio-bias-02.png'), true)
      assert.equal(gitFiles.includes('photos/ratio-bias-plot-05.svg'), true)

      // Bob cannot read Alice's PDF or photo
      const bobPdf = await fetch(`${base}/api/classroom/assignments/hw-06/draft/photos/ratio-bias-01.pdf`, {
        headers: { 'x-tlda-student-token': bobToken },
      })
      assert.equal(bobPdf.status, 404)

      // Alice CAN read her PDF
      const alicePdf = await fetch(`${base}/api/classroom/assignments/hw-06/draft/photos/ratio-bias-01.pdf`, {
        headers: { 'x-tlda-student-token': aliceToken },
      })
      assert.equal(alicePdf.status, 200)
      assert.equal(Buffer.from(await alicePdf.arrayBuffer()).equals(TINY_PDF_BYTES), true)

      // Removing a linked PDF is refused with 409
      const delLinked = await fetch(`${base}/api/classroom/assignments/hw-06/draft/questions/exr-ratio-bias/library/image/${pdfId}`, {
        method: 'DELETE',
        headers: { 'x-tlda-student-token': aliceToken },
      })
      assert.equal(delLinked.status, 409)

      // Unlinking the PDF allows removal
      const hw6Unlinked = replaceClassroomQmdAnswer(hw6WithPdf, 'exr-ratio-bias', `![Photo 1](${hw6Lib2.photos[1].path})`)
      const saveHw6Unlinked = await fetch(`${base}/api/classroom/assignments/hw-06/draft/source`, {
        method: 'PUT',
        headers: { 'x-tlda-student-token': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ document: hw6Unlinked, revision: savedHw6.revision, changeId: crypto.randomUUID() }),
      })
      assert.equal(saveHw6Unlinked.status, 200)
      const delUnlinked = await fetch(`${base}/api/classroom/assignments/hw-06/draft/questions/exr-ratio-bias/library/image/${pdfId}`, {
        method: 'DELETE',
        headers: { 'x-tlda-student-token': aliceToken },
      })
      assert.equal(delUnlinked.status, 200)
      assert.equal((await delUnlinked.json()).photos[0].removed, true)

      // Single-use QR transfer flow
      const qrRes = await fetch(`${base}/api/classroom/assignments/hw-boot/draft/qr`, {
        headers: { 'x-tlda-student-token': aliceToken },
      })
      assert.equal(qrRes.status, 200)
      assert.match(await qrRes.text(), /^<svg /)

      // Mint a known transfer code and redeem via /classroom/assignments/hw-boot/draft
      const code = 'test-transfer-code-123456'
      store.createDeviceTransfer({
        studentId: 'qtm285:alice',
        courseId: 'qtm285',
        transferCode: code,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
      const redeem = await fetch(`${base}/classroom/assignments/hw-boot/draft?phone=1&course=qtm285&transfer=${code}`, {
        redirect: 'manual',
      })
      assert.equal(redeem.status, 302)
      assert.equal(redeem.headers.get('location'), '/classroom/assignments/hw-boot/draft?phone=1')
      const cookie = redeem.headers.get('set-cookie')
      assert.match(cookie || '', /tlda_classroom_token=/)
      // Replaying same transfer code fails with 409
      const replay = await fetch(`${base}/classroom/assignments/hw-boot/draft?phone=1&course=qtm285&transfer=${code}`, {
        redirect: 'manual',
      })
      assert.equal(replay.status, 409)

      // Draft page redirect + script injection works with redeemed cookie
      const pageRedirect = await fetch(`${base}/classroom/assignments/hw-boot/draft/page?phone=1`, {
        headers: { cookie: cookie.split(';')[0] },
        redirect: 'manual',
      })
      assert.equal(pageRedirect.status, 302)
      const pageRes = await fetch(`${base}${pageRedirect.headers.get('location')}`, {
        headers: { cookie: cookie.split(';')[0] },
      })
      assert.equal(pageRes.status, 200)
      assert.equal(pageRes.headers.get('cross-origin-opener-policy'), 'same-origin')
      assert.equal(pageRes.headers.get('cross-origin-embedder-policy'), 'credentialless')
      const pageHtml = await pageRes.text()
      assert.match(pageHtml, /data-assignment="hw-boot"/)
      assert.match(pageHtml, /data-api-base="\/api\/classroom\/assignments\/hw-boot\/draft"/)
      assert.match(pageHtml, /data-pdfjs-base="\/classroom\/notebook-assets\/pdfjs\/"/)

      // Git HTTP clone & push over /git/classroom/assignments/hw-boot/draft.git
      const cloneDir = join(tmp, 'alice-clone')
      const authHeader = `Authorization: Basic ${Buffer.from(`classroom:${aliceToken}`).toString('base64')}`
      await execFileAsync('git', ['-c', `http.extraHeader=${authHeader}`, 'clone', `${base}/git/classroom/assignments/hw-boot/draft.git`, cloneDir])
      const clonedQmd = join(cloneDir, 'homework-bootstrap.qmd')
      const { source: serverSource } = await readClassroomDraftSource(draftManager.draftPaths('hw-boot', 'qtm285:alice').repoPath, 'homework-bootstrap.qmd')
      assert.match(serverSource, /sum\(x\) \+ 99/)
      writeFileSync(clonedQmd, serverSource + '\n<!-- Positron edit -->\n')
      await execFileAsync('git', ['-C', cloneDir, 'config', 'user.name', 'Alice'])
      await execFileAsync('git', ['-C', cloneDir, 'config', 'user.email', 'alice@example.invalid'])
      await execFileAsync('git', ['-C', cloneDir, 'add', 'homework-bootstrap.qmd'])
      await execFileAsync('git', ['-C', cloneDir, 'commit', '-m', 'Positron edit'])
      await execFileAsync('git', ['-C', cloneDir, '-c', `http.extraHeader=${authHeader}`, 'push', 'origin', 'HEAD:refs/heads/main'])

      const afterPush = await (await fetch(`${base}/api/classroom/assignments/hw-boot/draft/source`, {
        headers: { 'x-tlda-student-token': aliceToken },
      })).json()
      assert.match(afterPush.document, /Positron edit/)
    } finally {
      server.close()
      store.close()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('classroom-notebook-bundle vite plugin emits classroom-notebook.js without overwriting dist/index.html from public/', async () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const tmp = mkdtempSync(join(tmpdir(), 'classroom-notebook-vite-'))
  try {
    const outDir = join(tmp, 'dist')
    mkdirSync(outDir, { recursive: true })
    const sentinel = '<!doctype html><script type="module" src="/assets/fresh-build-sentinel.js"></script>\n'
    writeFileSync(join(outDir, 'index.html'), sentinel)

    const loaded = await loadConfigFromFile(
      { command: 'build', mode: 'production' },
      resolve(repoRoot, 'vite.config.ts'),
      repoRoot,
    )
    assert.ok(loaded?.config, 'vite.config.ts should load for build')
    const plugins = (loaded.config.plugins || []).flat()
    const plugin = plugins.find(p => p && typeof p === 'object' && 'name' in p && p.name === 'classroom-notebook-bundle')
    assert.ok(plugin, 'classroom-notebook-bundle plugin should be registered')

    if (typeof plugin.configResolved === 'function') {
      plugin.configResolved({ root: repoRoot, build: { outDir } })
    }
    assert.equal(typeof plugin.closeBundle, 'function')
    await plugin.closeBundle()

    assert.equal(existsSync(join(outDir, 'classroom-notebook.js')), true, 'classroom-notebook.js should be emitted into resolved outDir')
    assert.equal(
      readFileSync(join(outDir, 'index.html'), 'utf8'),
      sentinel,
      'classroom-notebook-bundle must set publicDir: false so public/index.html does not overwrite built dist/index.html',
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('classroom-crop validates provenance, clamps/rotates geometry, chooses formats, and crops SVGs losslessly', () => {
  // Provenance validation
  assert.deepEqual(validateCropMeta(null), { ok: true, value: null })
  assert.deepEqual(validateCropMeta(undefined), { ok: true, value: null })
  assert.deepEqual(validateCropMeta({}), { ok: true, value: null })
  assert.equal(validateCropMeta('bad').ok, false)
  assert.equal(validateCropMeta({ parentId: 'p1', rect: { x: 0, y: 0, w: 0.5, h: 0.5 }, extra: 1 }).ok, false)
  assert.equal(validateCropMeta({ parentId: 'p1', rect: { x: -0.2, y: 0, w: 0.5, h: 0.5 } }).ok, false)
  assert.equal(validateCropMeta({ parentId: 'p1', rect: { x: 0.6, y: 0, w: 0.6, h: 0.5 } }).ok, false)
  assert.equal(validateCropMeta({ parentId: 'p1', rect: { x: 0, y: 0, w: 0, h: 0.5 } }).ok, false)
  assert.equal(validateCropMeta({ parentId: 'p1', rect: { x: 0, y: 0, w: 0.5, h: 0.5 }, rotate: 45 }).ok, false)
  assert.equal(validateCropMeta({ parentId: 'p1', page: 0, rect: { x: 0, y: 0, w: 0.5, h: 0.5 } }).ok, false)

  const valid = validateCropMeta({ parentId: 'parent-1', page: 3, rect: { x: 0.1, y: 0.2, w: 0.4, h: 0.5 }, rotate: 270 })
  assert.equal(valid.ok, true)
  assert.deepEqual(valid.value, {
    parentId: 'parent-1',
    page: 3,
    rect: { x: 0.1, y: 0.2, w: 0.4, h: 0.5 },
    rotate: 270,
  })
  assert.equal(formatCropProvenance(valid.value, 'PDF 1'), 'Crop of PDF 1 p.3')
  assert.equal(formatCropProvenance({ parentId: 'p1', rect: { x: 0, y: 0, w: 1, h: 1 } }, 'Photo 1'), 'Crop of Photo 1')

  // Clamping & 90-degree rotation round-trips
  const clamped = clampCropRect({ x: 0.9, y: -0.2, w: 0.5, h: 0.001 }, 0.05)
  assert.equal(clamped.x + clamped.w <= 1, true)
  assert.equal(clamped.y, 0)
  assert.equal(clamped.h, 0.05)

  const original = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }
  assert.deepEqual(rotateCropRectCCW(rotateCropRectCW(original)), original)
  let r = original
  for (let i = 0; i < 4; i++) r = rotateCropRectCW(r)
  assert.deepEqual(r, original)

  // Pixel crop output geometry + 2400px long-edge cap
  const geom = computeCropOutputGeometry({
    sourceWidth: 4000,
    sourceHeight: 3000,
    rect: { x: 0, y: 0, w: 1, h: 1 },
    rotate: 90,
    maxEdge: 2400,
  })
  assert.equal(geom.rotatedWidth, 3000)
  assert.equal(geom.rotatedHeight, 4000)
  assert.equal(geom.outWidth, 1800)
  assert.equal(geom.outHeight, 2400)

  // Output format rules
  assert.equal(chooseCropOutputMime({ sourceKind: 'photo', sourceMime: 'image/jpeg' }), 'image/jpeg')
  assert.equal(chooseCropOutputMime({ sourceKind: 'photo', sourceMime: 'image/webp' }), 'image/jpeg')
  assert.equal(chooseCropOutputMime({ sourceKind: 'photo', sourceMime: 'image/png' }), 'image/png')
  assert.equal(chooseCropOutputMime({ sourceKind: 'pdf', sourceMime: 'application/pdf' }), 'image/png')
  assert.equal(chooseCropOutputMime({ sourceKind: 'plot', sourceMime: 'image/png' }), 'image/png')
  assert.equal(chooseCropOutputMime({ sourceKind: 'plot', sourceMime: 'image/svg+xml' }), 'image/svg+xml')

  // Lossless SVG viewBox crop (0 deg & 90 deg) + safety check
  const svg = '<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" width="504pt" height="360pt" viewBox="0 0 504 360"><circle cx="100" cy="100" r="20"/></svg>'
  const cropped0 = cropSvgMarkup(svg, { rect: { x: 0.25, y: 0.5, w: 0.5, h: 0.25 }, rotate: 0 })
  assert.match(cropped0, /viewBox="126 180 252 90"/)
  assert.match(cropped0, /width="252pt"/)
  assert.match(cropped0, /height="90pt"/)
  const cropped90 = cropSvgMarkup(svg, { rect: { x: 0.1, y: 0.2, w: 0.5, h: 0.5 }, rotate: 90 })
  assert.match(cropped90, /viewBox="36 100\.8 180 252"/)
  assert.match(cropped90, /<g transform="translate\(360 0\) rotate\(90\) translate\(0 0\)">/)
  assert.equal(validateSafeSvgMarkup('<svg viewBox="0 0 10 10" onload="alert(1)"></svg>').ok, false)
  assert.equal(validateSafeSvgMarkup('<svg viewBox="0 0 10 10"><foreignObject/></svg>').ok, false)
  assert.equal(classroomImageMarkdown({ path: 'photos/hw3-4-plot-01.svg', name: 'Plot 1' }), '![Plot 1](photos/hw3-4-plot-01.svg)')
})

test('classroom draft page router serves PDF.js static assets safely and blocks traversal', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tlda-pdfjs-route-'))
  try {
    const pdfjsDir = join(tmp, 'pdfjs')
    mkdirSync(join(pdfjsDir, 'cmaps'), { recursive: true })
    writeFileSync(join(pdfjsDir, 'pdf.min.mjs'), 'export const ok = true\n')
    writeFileSync(join(pdfjsDir, 'cmaps', 'test.bcmap'), Buffer.from([1, 2, 3]))
    writeFileSync(join(tmp, 'secret.txt'), 'secret')

    const app = express()
    app.use('/classroom', createClassroomDraftPageRouter({
      store: {},
      draftManager: {},
      resolvePrincipal: () => null,
      pdfjsDir,
    }))
    const server = http.createServer(app)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    try {
      const mjs = await fetch(`${base}/classroom/notebook-assets/pdfjs/pdf.min.mjs`)
      assert.equal(mjs.status, 200)
      assert.match(mjs.headers.get('content-type') || '', /text\/javascript/)
      assert.equal(mjs.headers.get('cross-origin-resource-policy'), 'same-origin')
      assert.equal(await mjs.text(), 'export const ok = true\n')

      const cmap = await fetch(`${base}/classroom/notebook-assets/pdfjs/cmaps/test.bcmap`)
      assert.equal(cmap.status, 200)

      const traversal = await fetch(`${base}/classroom/notebook-assets/pdfjs/%2e%2e/secret.txt`)
      assert.equal(traversal.status, 404)

      const encodedSlash = await fetch(`${base}/classroom/notebook-assets/pdfjs/%2e%2e%2fsecret.txt`)
      assert.equal(encodedSlash.status, 404)

      const nullByte = await fetch(`${base}/classroom/notebook-assets/pdfjs/pdf.min.mjs%00.txt`)
      assert.equal(nullByte.status, 404)
    } finally {
      server.close()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('classroom-webr-parallel detects furrr/future usage, computes worker limits, and round-trips hex payloads', () => {
  // Detection ignores comments and ordinary R code
  assert.equal(needsFutureParallel('mean(sample(1:100, 100, replace = TRUE))'), false)
  assert.equal(needsFutureParallel('# future_map_dbl(1:10, ~ .x)\n1 + 1'), false)
  assert.equal(needsFutureParallel('library(furrr)\nfuture_map_dbl(1:100, ~ mean(rnorm(10)))'), true)
  assert.equal(needsFurrrPackage('future_map_dbl(1:10, ~ .x)'), true)
  assert.equal(needsFurrrPackage('future::plan(multisession)'), false)
  assert.equal(explicitSequentialPlan('plan(sequential)\nfuture_map_dbl(1:10, ~ .x)'), true)
  assert.equal(explicitSequentialPlan('future::plan(future::sequential)'), true)
  assert.equal(explicitSequentialPlan('# plan(sequential)\nfuture_map_dbl(1:10, ~ .x)'), false)
  assert.equal(explicitParallelPlan('plan(multisession)'), true)
  assert.equal(explicitParallelPlan('plan(sequential)'), false)

  // Worker limits across devices and browser isolation states
  assert.deepEqual(computeWorkerLimit({ hardwareConcurrency: 10, crossOriginIsolated: true, hasWorker: true, hasSharedArrayBuffer: true }), { max: 4, reason: '' })
  assert.deepEqual(computeWorkerLimit({ hardwareConcurrency: 4, crossOriginIsolated: true, hasWorker: true, hasSharedArrayBuffer: true }), { max: 3, reason: '' })
  assert.equal(computeWorkerLimit({ hardwareConcurrency: 2, crossOriginIsolated: true, hasWorker: true, hasSharedArrayBuffer: true }).max, 0)
  assert.equal(computeWorkerLimit({ hardwareConcurrency: 10, crossOriginIsolated: false, hasWorker: true, hasSharedArrayBuffer: false }).max, 0)
  assert.equal(computeWorkerLimit({ hardwareConcurrency: 10, crossOriginIsolated: true, hasWorker: true, hasSharedArrayBuffer: true, isPhone: true }).max, 0)
  assert.equal(computeWorkerLimit({ hardwareConcurrency: 10, crossOriginIsolated: true, hasWorker: false, hasSharedArrayBuffer: true }).max, 0)

  // Hex codec round-trip and validation
  const sample = new Uint8Array([0, 1, 15, 16, 127, 128, 254, 255])
  const encoded = bytesToHex(sample)
  assert.equal(encoded, '00010f107f80feff')
  assert.deepEqual(hexToBytes(encoded), sample)
  assert.throws(() => hexToBytes('abc'))
  assert.throws(() => hexToBytes('zz'))

  // Embedded R scripts expose expected symbols and avoid baseenv() mutation
  assert.match(TLDA_WEBR_WORKER_INIT_R, /\.tlda_worker_run/)
  assert.match(TLDA_WEBR_FUTURE_BACKEND_R, /TldaWebrWorkersFutureBackend/)
  assert.match(TLDA_WEBR_FUTURE_BACKEND_R, /options\(tlda\.webr_future = env\)/)
  assert.doesNotMatch(TLDA_WEBR_FUTURE_BACKEND_R, /assign\([^)]*baseenv\(\)/)
})

test('classroom-standalone-notebook synthesizes QMD, enforces library/crop provenance, and packages linked ZIP archives', () => {
  const qmd = synthesizeStandaloneQmd({
    title: 'Standalone HW 6',
    questions: [
      { id: 'exr-q1', starterCode: 'x <- 1:5\nmean(x)', starterFence: '{r}' },
      { id: 'exr-q2' },
    ],
  })
  assert.deepEqual(readClassroomQmdAnswerIds(qmd), ['exr-q1', 'exr-q2'])
  assert.match(readClassroomQmdAnswer(qmd, 'exr-q1'), /mean\(x\)/)

  // Standalone library state enforces provenance, SVG safety, and linked removal refusal
  const lib = createStandaloneLibraryState()
  const pdfId = crypto.randomUUID()
  const afterPdf = lib.add('exr-q2', { id: pdfId, kind: 'photo', name: 'notes.pdf', data: TINY_PDF_DATA_URL })
  assert.equal(afterPdf.photos.length, 1)
  assert.equal(afterPdf.photos[0].kind, 'pdf')
  assert.equal(afterPdf.photos[0].path, 'photos/q2-01.pdf')

  // PDF crop without page rejected; valid PDF page-2 crop resolves parentName
  assert.throws(() => lib.add('exr-q2', {
    id: crypto.randomUUID(),
    kind: 'photo',
    data: TINY_PNG_DATA_URL,
    meta: { parentId: pdfId, rect: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } },
  }), /positive page number/)

  const cropId = crypto.randomUUID()
  const afterCrop = lib.add('exr-q2', {
    id: cropId,
    kind: 'photo',
    data: TINY_PNG_DATA_URL,
    meta: { parentId: pdfId, page: 2, rect: { x: 0.1, y: 0.2, w: 0.5, h: 0.4 }, rotate: 90 },
  })
  const crop = afterCrop.photos.find(p => p.id === cropId)
  assert.equal(crop.path, 'photos/q2-02.png')
  assert.equal(crop.parentName, 'notes.pdf')
  assert.equal(crop.parentRemoved, false)

  // Unlinked photo + SVG plot + malicious SVG rejection
  const unlinkedId = crypto.randomUUID()
  lib.add('exr-q2', { id: unlinkedId, kind: 'photo', data: TINY_PNG_DATA_URL })
  const svgOk = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="50" height="50"/></svg>'
  const svgId = crypto.randomUUID()
  const afterSvg = lib.add('exr-q1', {
    id: svgId,
    kind: 'plot',
    data: `data:image/svg+xml;base64,${Buffer.from(svgOk, 'utf8').toString('base64')}`,
  })
  assert.equal(afterSvg.photos[0].path, 'photos/q1-plot-01.svg')
  assert.throws(() => lib.add('exr-q1', {
    id: crypto.randomUUID(),
    kind: 'plot',
    data: `data:image/svg+xml;base64,${Buffer.from('<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>', 'utf8').toString('base64')}`,
  }), /scripts/)

  // Linked attachment cannot be removed until unlinked
  const edited = replaceClassroomQmdAnswer(
    replaceClassroomQmdAnswer(qmd, 'exr-q1', '![Plot 1](photos/q1-plot-01.svg)'),
    'exr-q2',
    '![Crop](photos/q2-02.png)',
  )
  assert.throws(() => lib.remove('exr-q2', 'image', cropId, { source: edited }), /linked in the draft/)
  const afterRemoveUnlinked = lib.remove('exr-q2', 'image', unlinkedId, { source: edited })
  assert.equal(afterRemoveUnlinked.photos.find(p => p.id === unlinkedId).removed, true)

  // Snapshot round-trip preserves exact state
  const restored = createStandaloneLibraryState(lib.snapshot())
  assert.equal(restored.listAll().questions['exr-q2'].photos.find(p => p.id === cropId).parentName, 'notes.pdf')

  // ZIP export includes QMD + ONLY linked photos/* files (and excludes unlinked PDF/photo)
  const zipBytes = buildStandaloneZipBytes({
    stem: 'homework-standalone',
    documentText: edited,
    libraryRows: restored.snapshot(),
  })
  const unpacked = unzipSync(zipBytes)
  const names = Object.keys(unpacked).sort()
  assert.deepEqual(names, [
    'homework-standalone/homework-standalone.qmd',
    'homework-standalone/photos/q1-plot-01.svg',
    'homework-standalone/photos/q2-02.png',
  ])
  assert.equal(strFromU8(unpacked['homework-standalone/homework-standalone.qmd']), edited)
  assert.equal(strFromU8(unpacked['homework-standalone/photos/q1-plot-01.svg']), svgOk)
})
