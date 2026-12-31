import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { unzipSync } from 'fflate'
import {
  collectStudentAssetRefs,
  escapeScriptTagContent,
  normalizeStudentFrontMatterFormat,
  resolveContainedParentAssets,
  stripHomeworkSolutions,
} from '../../extensions/hw-notebook/_extensions/hw-notebook/strip-solutions.mjs'
import { renderStudentHomework } from '../../extensions/hw-notebook/_extensions/hw-notebook/render-handout.mjs'
import { handoutDocumentReferences } from './classroom-handout-references.mjs'
import { buildStandaloneZipBytes, readStandaloneHandout } from '../../packages/tlda-notebook/src/core/standalone-notebook.mjs'
import { createLocalStandaloneAdapter } from '../../packages/tlda-notebook/src/runtime/local-standalone-adapter.mjs'
import { prepareClassroomQmdDraft } from '../../packages/tlda-notebook/src/core/qmd-chunks.mjs'
import {
  extractStandInMetadata,
  parseBookMembersFromConfig,
  renderBookSubset,
  withStandInChapters,
} from '../../extensions/halfass-book/_extensions/halfass-book/render-subset.mjs'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const HW_EXTENSION_DIR = join(REPO_ROOT, 'extensions/hw-notebook/_extensions/hw-notebook')
const HALFASS_EXAMPLE_DIR = join(REPO_ROOT, 'extensions/halfass-book')
const SKIP_QUARTO = process.env.SKIP_QUARTO_RENDER_TESTS === '1'

test('stripHomeworkSolutions strips solutions, discussions, solution-only regions, and comments while preserving starters', () => {
  const master = [
    '---',
    'title: "HW Test"',
    '---',
    '',
    '<!-- author-only grading note -->',
    '',
    '```{r}',
    'x <- 1:5',
    '# hw-solution-only: begin',
    'secret_helper <- 999',
    '# hw-solution-only: end',
    '```',
    '',
    '::: {#exr-mean .callout-exercise}',
    'Compute the mean.',
    ':::',
    '',
    '::: {.callout-starter}',
    '```{r}',
    'mean(NA)',
    '```',
    ':::',
    '',
    '::: {.callout-solution}',
    'Secret prose.',
    '',
    '::: {.callout-tip}',
    'Nested div inside solution.',
    ':::',
    '',
    '```{r}',
    'mean(x)',
    '```',
    ':::',
    '',
    '::: {.discussion}',
    'Instructor-only discussion.',
    ':::',
    '',
    '::: {#exr-text .callout-exercise}',
    'Explain in words.',
    ':::',
    '',
    '::: {#sol-text .solution}',
    'Another secret answer.',
    ':::',
    '',
  ].join('\n')

  const result = stripHomeworkSolutions(master)
  assert.equal(result.answerCount, 2)
  assert.deepEqual(result.answerIds, ['ans-exr-mean', 'ans-exr-text'])
  assert.match(result.studentQmd, /::: \{#ans-exr-mean \.callout-answer \.callout-note title="Answer"\}/)
  assert.match(result.studentQmd, /mean\(NA\)/)
  assert.match(result.studentQmd, /::: \{#ans-exr-text \.callout-answer \.callout-note title="Answer"\}/)
  assert.match(result.studentQmd, /\*\(your answer here\)\*/)

  assert.doesNotMatch(result.studentQmd, /author-only grading note/)
  assert.doesNotMatch(result.studentQmd, /secret_helper/)
  assert.doesNotMatch(result.studentQmd, /Secret prose/)
  assert.doesNotMatch(result.studentQmd, /Nested div inside solution/)
  assert.doesNotMatch(result.studentQmd, /Instructor-only discussion/)
  assert.doesNotMatch(result.studentQmd, /Another secret answer/)
  assert.doesNotMatch(result.studentQmd, /callout-solution|#sol-/)
})

test('stripHomeworkSolutions fails closed on unterminated solution-only region', () => {
  const broken = [
    '```{r}',
    '# hw-solution-only: begin',
    'secret <- 1',
    '```',
  ].join('\n')
  assert.throws(() => stripHomeworkSolutions(broken), /Unterminated solution-only region/)
})

test('collectStudentAssetRefs extracts local assets, webr.resources, and root-relative includes while ignoring remote URLs and parent traversal', () => {
  const qmd = [
    '---',
    'title: "Assets"',
    'css: styles/hw.css',
    'resources:',
    '  - data/sample.csv',
    '  - ../secret.csv',
    'webr:',
    '  resources:',
    '    - signals-pilot-tones.wav',
    '---',
    '',
    '{{< include /_extensions/r-wasm/live/_knitr.qmd >}}',
    '<audio controls src="signals-pilot-tones.wav"></audio>',
    '![Figure](images/plot.svg)',
    '![Remote](https://example.org/pic.png)',
    '{{< include shared/macros.qmd >}}',
    '```{r}',
    'df <- read.csv("data/extra.csv")',
    '```',
  ].join('\n')
  const refs = collectStudentAssetRefs(qmd)
  assert.deepEqual(refs.sort(), [
    '/_extensions/r-wasm/live/_knitr.qmd',
    'data/extra.csv',
    'data/sample.csv',
    'images/plot.svg',
    'shared/macros.qmd',
    'signals-pilot-tones.wav',
    'styles/hw.css',
  ])
  assert.equal(escapeScriptTagContent('a</script>b</SCRIPT>c'), 'a<\\/script>b<\\/SCRIPT>c')
})

test('localStandaloneAdapter reports honest tab-only status when storage is denied, preserves in-memory export, and restores on normal reload', async () => {
  const baseQmd = [
    '---',
    'title: "Storage Test"',
    '---',
    '',
    '::: {#ans-exr-1 .callout-answer .callout-note title="Answer"}',
    '',
    '*(your answer here)*',
    '',
    ':::',
    '',
  ].join('\n')
  const editedQmd = baseQmd.replace('*(your answer here)*', 'My unrun in-memory edit 42.')

  // 1. Denied storage: no IndexedDB + throwing localStorage
  const throwingStorage = {
    getItem() { throw new Error('SecurityError: storage denied') },
    setItem() { throw new Error('SecurityError: storage denied') },
  }
  const deniedStatuses = []
  let downloadedBlob = null
  const deniedAdapter = createLocalStandaloneAdapter({
    editableScope: 'answers-only',
    notebookId: 'storage-denied-hw',
    indexedDbFactory: null,
    localStorageImpl: throwingStorage,
    baseFiles: [{ path: 'data/input.csv', text: 'x\n1\n2\n' }],
    fetchImpl: async () => new Response(baseQmd, { status: 200 }),
    qmdUrl: 'storage-denied-hw.qmd',
    downloadImpl: blob => { downloadedBlob = blob },
  })
  const deniedDraft = await deniedAdapter.openDraft(
    (msg, isError) => deniedStatuses.push({ msg, isError: Boolean(isError) }),
    { prepare: prepareClassroomQmdDraft },
  )
  assert.equal(
    deniedStatuses.some(s => /\bsaved\b/i.test(s.msg) && !/\bnot saved\b/i.test(s.msg)),
    false,
    `denied storage must never report Saved: ${JSON.stringify(deniedStatuses)}`,
  )
  assert.equal(deniedStatuses.at(-1)?.isError, true)
  assert.match(deniedStatuses.at(-1)?.msg || '', /only in this tab, not saved/i)

  deniedDraft.update(editedQmd)
  assert.equal(deniedStatuses.at(-1)?.msg, 'Saving locally…')
  await deniedDraft.save()
  assert.equal(deniedStatuses.at(-1)?.isError, true)
  assert.match(deniedStatuses.at(-1)?.msg || '', /only in this tab, not saved/i)

  // In-memory export (.qmd and .zip) preserves the unrun edit + baseFiles
  deniedAdapter.downloadQmd(deniedDraft.document)
  assert.ok(downloadedBlob)
  assert.match(await downloadedBlob.text(), /My unrun in-memory edit 42\./)
  const zipBytes = await deniedAdapter.buildZipBytes(deniedDraft.document)
  const unzipped = unzipSync(zipBytes)
  assert.match(Buffer.from(unzipped['storage-denied-hw/storage-denied-hw.qmd']).toString('utf8'), /My unrun in-memory edit 42\./)
  assert.equal(Buffer.from(unzipped['storage-denied-hw/data/input.csv']).toString('utf8'), 'x\n1\n2\n')
  const handout = readStandaloneHandout(zipBytes, 'storage-denied-hw')
  assert.equal(handout.length, 2)
  assert.deepEqual(readStandaloneHandout(zipBytes, 'different-assignment'), [])
  const draft = editedQmd.replace('Storage Test', 'Browser title').replace('My unrun in-memory edit 42.', 'One\ntwo')
  const filled = unzipSync(buildStandaloneZipBytes({ stem: 'storage-denied-hw', documentText: draft, handout }))
  assert.equal(new TextDecoder().decode(filled['storage-denied-hw/storage-denied-hw.qmd']),
    editedQmd.replace('My unrun in-memory edit 42.', 'One\ntwo'))
  assert.deepEqual(filled['storage-denied-hw/data/input.csv'], unzipped['storage-denied-hw/data/input.csv'])
  assert.throws(() => buildStandaloneZipBytes({
    stem: 'storage-denied-hw', documentText: draft.replace('ans-exr-1', 'ans-exr-2'), handout,
  }), /different answer boxes/)

  // 2. Normal storage reload: edits persist across a fresh adapter instance
  const backingMap = new Map()
  const workingStorage = {
    getItem: k => (backingMap.has(k) ? backingMap.get(k) : null),
    setItem: (k, v) => { backingMap.set(k, v) },
  }
  const firstStatuses = []
  const firstAdapter = createLocalStandaloneAdapter({
    editableScope: 'answers-only',
    notebookId: 'storage-ok-hw',
    indexedDbFactory: null,
    localStorageImpl: workingStorage,
    fetchImpl: async () => new Response(baseQmd, { status: 200 }),
    qmdUrl: 'storage-ok-hw.qmd',
  })
  const firstDraft = await firstAdapter.openDraft(
    (msg, isError) => firstStatuses.push({ msg, isError: Boolean(isError) }),
    { prepare: prepareClassroomQmdDraft },
  )
  assert.match(firstStatuses.at(-1)?.msg || '', /saved in this browser/i)
  firstDraft.update(editedQmd)
  await firstDraft.save()
  assert.equal(firstStatuses.at(-1)?.msg, 'Saved locally in this browser')

  const reloadStatuses = []
  const setup = ['```{r}', '#| setup: true', 'n <- 8', '```', ''].join('\n')
  const secondAdapter = createLocalStandaloneAdapter({
    editableScope: 'answers-only',
    notebookId: 'storage-ok-hw',
    indexedDbFactory: null,
    localStorageImpl: workingStorage,
    fetchImpl: async () => new Response(setup + baseQmd, { status: 200 }),
    assetPaths: ['data/sample.csv', 'style.css', '../outside.csv', 'https://example.org/data.csv'],
    rContext: JSON.stringify({ chunks: ['library(ggplot2)'] }),
    qmdUrl: 'storage-ok-hw.qmd',
  })
  const reloadedDraft = await secondAdapter.openDraft(
    (msg, isError) => reloadStatuses.push({ msg, isError: Boolean(isError) }),
    { prepare: prepareClassroomQmdDraft },
  )
  assert.equal(reloadStatuses.at(-1)?.msg, 'Restored local draft from this browser')
  assert.match(reloadedDraft.document, /My unrun in-memory edit 42\./)
  assert.deepEqual(reloadedDraft.metadata.setupChunks, ['library(ggplot2)', 'n <- 8'])
  assert.deepEqual(reloadedDraft.metadata.resources, ['data/sample.csv'])
  assert.doesNotMatch(reloadedDraft.document, /n <- 8/)
})

test('buildStandaloneZipBytes uses staged solution-free baseFiles and overlays edited QMD and linked uploads', () => {
  const wavHeader = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00])
  const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8VQAAAAASUVORK5CYII='
  const zip = buildStandaloneZipBytes({
    stem: 'signals-hw',
    documentText: 'Edited QMD ![crop](photos/exr-1-01.png)',
    libraryRows: [{ path: 'photos/exr-1-01.png', data: pngDataUrl }],
    baseFiles: [
      { path: 'signals-pilot-tones.wav', bytes: wavHeader },
      { path: '_extensions/r-wasm/live/_knitr.qmd', text: '```{r}\n# setup\n```\n' },
      { path: 'signals-hw.qmd', text: 'stale original qmd' },
      { path: 'homework.solutions.qmd', text: 'MUST NOT INCLUDE' },
      { path: '../escape.txt', text: 'MUST NOT INCLUDE' },
    ],
  })
  const entries = unzipSync(zip)
  assert.deepEqual(
    Object.keys(entries).sort(),
    [
      'signals-hw/_extensions/r-wasm/live/_knitr.qmd',
      'signals-hw/photos/exr-1-01.png',
      'signals-hw/signals-hw.qmd',
      'signals-hw/signals-pilot-tones.wav',
    ],
  )
  assert.equal(Buffer.from(entries['signals-hw/signals-hw.qmd']).toString('utf8'), 'Edited QMD ![crop](photos/exr-1-01.png)')
  assert.deepEqual(entries['signals-hw/signals-pilot-tones.wav'], wavHeader)
})

test('halfass-book parseBookMembersFromConfig handles chapters, parts, appendices, and ignores external links', () => {
  const yaml = [
    'project:',
    '  type: halfass-book',
    'book:',
    '  title: "Course"',
    '  chapters:',
    '    - index.qmd',
    '    - part: "Part 1"',
    '      chapters:',
    '        - chapters/ch1.qmd # first chapter',
    '        - slides/deck1.qmd',
    '    - part: part2.qmd',
    '      chapters:',
    '        - homework/hw1.qmd',
    '    - href: https://example.org/syllabus',
    '  appendices:',
    '    - appendix/ref.qmd',
  ].join('\n')
  assert.deepEqual(parseBookMembersFromConfig(yaml), [
    'index.qmd',
    'chapters/ch1.qmd',
    'slides/deck1.qmd',
    'part2.qmd',
    'homework/hw1.qmd',
    'appendix/ref.qmd',
  ])
})

test('halfass-book extractStandInMetadata keeps only book-index metadata and first H1, stripping body and code', () => {
  const source = [
    '---',
    'title: "Lecture 1: Overview"',
    'ready: true',
    'number-sections: false',
    'execute:',
    '  echo: false',
    'format:',
    '  revealjs:',
    '    output-file: deck1.html',
    '    theme: custom.scss',
    '---',
    '',
    '```r',
    '# Not a heading inside code fence',
    'stop("must never run in stand-in")',
    '```',
    '',
    '# Actual First Heading',
    '',
    '{{< include secret.qmd >}}',
    'Body paragraph.',
  ].join('\n')

  const extracted = extractStandInMetadata(source, 'slides/deck1.qmd')
  assert.deepEqual(extracted.metadata, {
    title: 'Lecture 1: Overview',
    ready: true,
    'number-sections': false,
    format: {
      revealjs: {
        'output-file': 'deck1.html',
      },
    },
  })
  assert.equal(extracted.heading, '# Actual First Heading')
  assert.throws(() => extractStandInMetadata('Body without title or heading.', 'bad.qmd'), /no readable title or first H1/)
})

test('halfass-book withStandInChapters cleans up stand-ins on error and refuses to overwrite existing files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'halfass-unit-'))
  try {
    await writeFile(join(dir, '_quarto.yml'), [
      'project:',
      '  type: halfass-book',
      'book:',
      '  chapters:',
      '    - index.qmd',
      '    - chapters/ch1.qmd',
      '    - chapters/ch2.qmd',
    ].join('\n'))
    await mkdir(join(dir, 'chapters'), { recursive: true })
    await writeFile(join(dir, 'chapters/ch2.qmd'), '---\ntitle: "Ch2"\n---\n# Ch2\n')

    // Refuses to overwrite existing file
    await assert.rejects(
      () => withStandInChapters(
        dir,
        ['index.qmd'],
        [{ path: 'chapters/ch2.qmd', metadata: { title: 'Overwrite' }, heading: '' }],
        async () => {},
      ),
      /refusing to overwrite existing source file/,
    )

    // Cleans up stand-ins even when render throws
    const ch1Path = join(dir, 'chapters/ch1.qmd')
    const indexPath = join(dir, 'index.qmd')
    await assert.rejects(
      () => withStandInChapters(
        dir,
        ['chapters/ch2.qmd'],
        [
          { path: 'index.qmd', metadata: { title: 'Home' }, heading: '# Home {.unnumbered}' },
          { path: 'chapters/ch1.qmd', metadata: { title: 'Ch1' }, heading: '# Ch1' },
        ],
        async () => {
          assert.equal(existsSync(indexPath), true)
          assert.equal(existsSync(ch1Path), true)
          throw new Error('simulated quarto failure')
        },
      ),
      /simulated quarto failure/,
    )
    assert.equal(existsSync(indexPath), false)
    assert.equal(existsSync(ch1Path), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hw-notebook counterfactual security test: solution-only R chunk never executes during real quarto render', { skip: SKIP_QUARTO }, async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'hw-notebook-sec-'))
  try {
    const sentinelSolution = join(workDir, 'SOLUTION_EXECUTED_SENTINEL.txt')
    const sentinelInline = join(workDir, 'INLINE_SOLUTION_EXECUTED_SENTINEL.txt')
    const sentinelCounterfactual = join(workDir, 'COUNTERFACTUAL_CHECK.txt')
    const masterPath = join(workDir, 'master-hw.qmd')
    const outDir = join(workDir, 'student-out')

    // Positive counterfactual control: prove our R sentinel write snippet actually
    // creates a file when R executes it.
    await execFileAsync('Rscript', ['-e', `writeLines("COUNTERFACTUAL_OK", ${JSON.stringify(sentinelCounterfactual)})`])
    assert.equal(existsSync(sentinelCounterfactual), true, 'counterfactual Rscript control must create its sentinel file')

    const masterQmd = [
      '---',
      'title: "Security Test Homework"',
      '---',
      '',
      '```{r}',
      'cat("STUDENT_SETUP_RAN=", 21 * 2, "\\n", sep = "")',
      '# hw-solution-only: begin',
      `writeLines("LEAKED_INLINE", ${JSON.stringify(sentinelInline)})`,
      'cat("SECRET_INLINE_TOKEN_55555\\n")',
      '# hw-solution-only: end',
      '```',
      '',
      '::: {#exr-sec .callout-exercise}',
      '## Compute a Sum',
      '',
      'Compute `1 + 1` in R.',
      ':::',
      '',
      '::: {.callout-starter}',
      '```{r}',
      '# Your starter code',
      'ans <- NA',
      '```',
      ':::',
      '',
      '::: {.callout-solution}',
      'The secret answer is 2.',
      '',
      '```{r}',
      `writeLines("LEAKED_SOLUTION", ${JSON.stringify(sentinelSolution)})`,
      'cat("SECRET_SOLUTION_TOKEN_98765\\n")',
      'plot(1:5, 1:5, main = "SECRET_SOLUTION_PLOT")',
      '```',
      ':::',
      '',
    ].join('\n')

    await writeFile(masterPath, masterQmd, 'utf8')
    const result = await renderStudentHomework({
      inputPath: masterPath,
      outputDir: outDir,
      extensionDir: HW_EXTENSION_DIR,
      runtimeAssetsDir: join(REPO_ROOT, 'dist'),
    })

    // Security assertions: NEITHER solution sentinel file may exist!
    assert.equal(existsSync(sentinelSolution), false, 'solution-only R chunk MUST NOT execute during quarto render')
    assert.equal(existsSync(sentinelInline), false, 'inline hw-solution-only R region MUST NOT execute during quarto render')

    const html = await readFile(result.htmlPath, 'utf8')
    const studentQmd = await readFile(result.qmdPath, 'utf8')

    // Positive control: non-solution setup R chunk DID execute and rendered into HTML.
    assert.match(html, /STUDENT_SETUP_RAN=42/)

    // Negative assertions: zero solution tokens, prose, or plots in HTML or QMD.
    for (const forbidden of [
      'SECRET_SOLUTION_TOKEN_98765',
      'SECRET_INLINE_TOKEN_55555',
      'SECRET_SOLUTION_PLOT',
      'The secret answer is 2',
      'callout-solution',
      'solution-header',
    ]) {
      assert.equal(html.includes(forbidden), false, `rendered student HTML must not contain ${forbidden}`)
      assert.equal(studentQmd.includes(forbidden), false, `student QMD must not contain ${forbidden}`)
    }

    // Notebook mounting hooks are present in rendered HTML.
    assert.match(html, /id="ans-exr-sec"/)
    assert.match(html, /callout-answer/)
    assert.match(html, /<script[^>]*type="application\/x-quarto-qmd"[^>]*data-hw-notebook-source/)
    assert.equal(result.answerCount, 1)
    assert.deepEqual(result.answerIds, ['ans-exr-sec'])
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
})

test('halfass-book full render emits canonical halfass-manifest.json and sparse subset render cleans up stand-ins', { skip: SKIP_QUARTO }, async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'halfass-render-'))
  try {
    // 1. Full book render (chapters + RevealJS deck + homework)
    const fullDir = join(workDir, 'full-book')
    await cp(HALFASS_EXAMPLE_DIR, fullDir, { recursive: true })
    await execFileAsync('quarto', ['render'], { cwd: fullDir, maxBuffer: 16 * 1024 * 1024 })

    const manifestPath = join(fullDir, '_book', 'halfass-manifest.json')
    assert.equal(existsSync(manifestPath), true, 'full book render must emit _book/halfass-manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))

    assert.equal(manifest.version, 1)
    assert.equal(manifest.kind, 'halfass-book')
    assert.equal(manifest.pages.length, 5)

    const byFile = new Map(manifest.pages.map(p => [p.file, p]))
    assert.equal(byFile.get('index.html')?.kind, 'page')
    assert.equal(byFile.get('index.html')?.chapterNumber, null)

    const ch1 = byFile.get('chapters/ch1-intro.html')
    assert.equal(ch1?.kind, 'chapter')
    assert.equal(ch1?.chapterNumber, '1')
    assert.equal(ch1?.title, 'Introduction to Estimation')
    assert.deepEqual(ch1?.source, { type: 'project-source', format: 'qmd', file: 'chapters/ch1-intro.qmd' })

    const ch2 = byFile.get('chapters/ch2-bootstrap.html')
    assert.equal(ch2?.kind, 'chapter')
    assert.equal(ch2?.chapterNumber, '2')
    assert.equal(ch2?.title, 'The Bootstrap')
    assert.deepEqual(ch2?.source, { type: 'project-source', format: 'qmd', file: 'chapters/ch2-bootstrap.qmd' })

    const deck = byFile.get('slides/deck1-overview.html')
    assert.equal(deck?.kind, 'deck')
    assert.equal(deck?.title, 'Lecture 1: Estimation Overview')
    assert.deepEqual(deck?.source, { type: 'project-source', format: 'qmd', file: 'slides/deck1-overview.qmd' })

    const hw = byFile.get('homework/hw1-practice.html')
    assert.equal(hw?.kind, 'homework')
    assert.equal(hw?.title, 'Homework 1: Practice')
    assert.deepEqual(hw?.source, { type: 'project-source', format: 'qmd', file: 'homework/hw1-practice.qmd' })

    // 2. Sparse single-chapter checkout: ONLY _quarto.yml, _extensions/, and chapters/ch2-bootstrap.qmd
    const sparseDir = join(workDir, 'sparse-book')
    await mkdir(join(sparseDir, 'chapters'), { recursive: true })
    await cp(join(HALFASS_EXAMPLE_DIR, '_quarto.yml'), join(sparseDir, '_quarto.yml'))
    await cp(join(HALFASS_EXAMPLE_DIR, '_extensions'), join(sparseDir, '_extensions'), { recursive: true })
    await cp(
      join(HALFASS_EXAMPLE_DIR, 'chapters/ch2-bootstrap.qmd'),
      join(sparseDir, 'chapters/ch2-bootstrap.qmd'),
    )

    // Counterfactual check: without stand-ins, plain `quarto render chapters/ch2-bootstrap.qmd` fails
    await assert.rejects(
      () => execFileAsync('quarto', ['render', 'chapters/ch2-bootstrap.qmd'], { cwd: sparseDir }),
      'sparse book render without stand-ins must fail in Quarto',
    )

    // With stand-ins: renders cleanly, preserves chapter number 2, and removes all stand-ins!
    const subsetResult = await renderBookSubset({
      projectDir: sparseDir,
      targets: ['chapters/ch2-bootstrap.qmd'],
      sourcesDir: HALFASS_EXAMPLE_DIR,
    })

    assert.equal(subsetResult.standIns.length, 4)
    const renderedCh2 = join(sparseDir, '_book', 'chapters', 'ch2-bootstrap.html')
    assert.equal(existsSync(renderedCh2), true, 'sparse chapter render must emit _book/chapters/ch2-bootstrap.html')
    const ch2Html = await readFile(renderedCh2, 'utf8')
    assert.match(ch2Html, /<span[^>]*class="[^"]*chapter-number[^"]*"[^>]*>2<\/span>/)
    assert.match(ch2Html, /The Bootstrap/)

    // Every temporary stand-in file must be cleaned up!
    for (const absent of ['index.qmd', 'chapters/ch1-intro.qmd', 'slides/deck1-overview.qmd', 'homework/hw1-practice.qmd']) {
      assert.equal(existsSync(join(sparseDir, absent)), false, `temporary stand-in ${absent} must be removed after render`)
    }
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
})

function buildMonoPcm16Wav(sampleRate = 24000, durationSeconds = 0.05) {
  const numSamples = Math.round(sampleRate * durationSeconds)
  const dataSize = numSamples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataSize, 40)
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate
    const v = Math.round(12000 * Math.cos(2 * Math.PI * 200 * t))
    buf.writeInt16LE(v, 44 + i * 2)
  }
  return new Uint8Array(buf)
}

test('hw-notebook Signals empty-folder ZIP acceptance: staged setup/knitr include + 24 kHz WAV + unrun edit + linked crop renders locally with zero solution execution', { skip: SKIP_QUARTO }, async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'hw-signals-zip-'))
  try {
    const projectDir = join(workDir, 'signals-project')
    const hwDir = join(projectDir, 'homework')
    const outDir = join(workDir, 'student-site')
    const emptyUnzipDir = join(workDir, 'empty-student-folder')
    const solutionSentinel = join(workDir, 'SIGNALS_SOLUTION_SENTINEL.txt')

    await mkdir(join(projectDir, '_extensions/r-wasm/live'), { recursive: true })
    await mkdir(hwDir, { recursive: true })
    await writeFile(join(projectDir, '_quarto.yml'), 'project:\n  type: default\n', 'utf8')

    // Real knitr passthrough include (same 32-line mechanism as r-wasm/live/_knitr.qmd)
    await writeFile(join(projectDir, '_extensions/r-wasm/live/_knitr.qmd'), [
      '```{r echo=FALSE}',
      'knitr::opts_hooks$set(include = function(options) {',
      '  if (options$engine == "webr") options$include <- TRUE',
      '  options',
      '})',
      'knitr::knit_engines$set(webr = function(options) {',
      '  knitr:::one_string(c("```{webr}", options$yaml.code, options$code, "```"))',
      '})',
      '```',
      '',
    ].join('\n'), 'utf8')

    // 24 kHz mono PCM16 WAV clip
    const wavBytes = buildMonoPcm16Wav(24000, 0.05)
    await writeFile(join(hwDir, 'signals-pilot-tones.wav'), wavBytes)
    // Extra sibling solution file that must NEVER be copied into the student bundle
    await writeFile(join(hwDir, 'homework-signals.solutions.qmd'), 'SECRET SIBLING SOLUTION FILE\n', 'utf8')

    const masterSignalsQmd = [
      '---',
      'title: "Signals"',
      'format: live-html',
      'engine: knitr',
      'resources:',
      '  - signals-pilot-tones.wav',
      'webr:',
      '  resources:',
      '    - signals-pilot-tones.wav',
      '---',
      '',
      '{{< include /_extensions/r-wasm/live/_knitr.qmd >}}',
      '',
      '```{r}',
      'bytes <- readBin("signals-pilot-tones.wav", "raw", n = file.size("signals-pilot-tones.wav"))',
      'sr <- readBin(bytes[25:28], integer(), n = 1, size = 4, endian = "little")',
      'cat("WAV_SAMPLE_RATE=", sr, "\\n", sep = "")',
      '```',
      '',
      '::: {#exr-signal-audio .callout-exercise}',
      '## What survives the delay?',
      '',
      '<audio controls preload="metadata" src="signals-pilot-tones.wav">Play clip</audio>',
      '',
      '```{webr}',
      'delay_ms = 2.5',
      '```',
      ':::',
      '',
      '::: {.callout-solution}',
      'SECRET_SIGNALS_SOLUTION_TEXT',
      '',
      '```{r}',
      `writeLines("LEAKED", ${JSON.stringify(solutionSentinel)})`,
      '```',
      ':::',
      '',
    ].join('\n')

    const masterPath = join(hwDir, 'homework-signals.qmd')
    await writeFile(masterPath, masterSignalsQmd, 'utf8')

    // 1. Render student handout with pre-render stripping + staged solution-free asset bundle
    const rendered = await renderStudentHomework({
      inputPath: masterPath,
      outputDir: outDir,
      projectRoot: projectDir,
      extensionDir: HW_EXTENSION_DIR,
      runtimeAssetsDir: join(REPO_ROOT, 'dist'),
    })

    assert.equal(existsSync(solutionSentinel), false, 'solution chunk must never execute during handout render')
    assert.equal(rendered.copiedAssets.includes('signals-pilot-tones.wav'), true)
    assert.equal(rendered.copiedAssets.includes('_extensions/r-wasm/live/_knitr.qmd'), true)
    assert.equal(rendered.copiedAssets.includes('_quarto.yml'), true)
    assert.equal(rendered.copiedAssets.some(p => /solution/i.test(p)), false)

    const renderedHtml = await readFile(rendered.htmlPath, 'utf8')
    const manifestMatch = renderedHtml.match(
      /<script[^>]*type="application\/json"[^>]*data-hw-notebook-assets[^>]*>([\s\S]*?)<\/script>/i,
    )
    assert.ok(manifestMatch, 'rendered HTML must embed data-hw-notebook-assets manifest')
    const embeddedAssets = JSON.parse(manifestMatch[1].trim())
    assert.deepEqual(embeddedAssets, rendered.copiedAssets)

    // 2. Simulate student making an unrun edit + adding a linked crop in localStandaloneAdapter
    //    and exporting a standalone ZIP backed by the staged solution-free assets!
    const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8VQAAAAASUVORK5CYII='
    const adapter = createLocalStandaloneAdapter({
    editableScope: 'answers-only',
      notebookId: 'homework-signals',
      indexedDbFactory: null,
      localStorageImpl: { getItem: () => null, setItem: () => {} },
      assetPaths: embeddedAssets,
      fetchImpl: async url => {
        const rel = String(url).replace(/^\.\//, '')
        const bytes = await readFile(join(outDir, rel))
        return new Response(bytes, { status: 200 })
      },
    })
    await adapter.addMedia('exr-signal-audio', { id: 'photo-orig', kind: 'photo', data: pngDataUrl })
    const libAfterCrop = await adapter.addMedia('exr-signal-audio', {
      id: 'photo-crop',
      kind: 'photo',
      data: pngDataUrl,
      meta: { parentId: 'photo-orig', rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 }, rotate: 0 },
    })
    const cropItem = libAfterCrop.photos.find(p => p.id === 'photo-crop')
    assert.ok(cropItem?.path)

    const editedStudentQmd = rendered.studentQmd.replace(
      '*(your answer here)*',
      `UNRUN_STUDENT_SIGNALS_EDIT: 800 Hz survives the 2.5 ms average.\n\n![Hand calculation](${cropItem.path})`,
    )
    const zipBytes = await adapter.buildZipBytes(editedStudentQmd)
    const entries = unzipSync(zipBytes)

    // 3. Unzip into a completely EMPTY folder and run real `quarto render ... --to html`
    await mkdir(emptyUnzipDir, { recursive: true })
    for (const [entryPath, data] of Object.entries(entries)) {
      assert.equal(/solution/i.test(entryPath), false, `exported ZIP must contain no solution files: ${entryPath}`)
      const dest = join(emptyUnzipDir, entryPath)
      await mkdir(dirname(dest), { recursive: true })
      await writeFile(dest, data)
    }

    const unzippedFolder = join(emptyUnzipDir, 'homework-signals')
    assert.equal(existsSync(join(unzippedFolder, 'signals-pilot-tones.wav')), true)
    assert.equal(existsSync(join(unzippedFolder, '_extensions/r-wasm/live/_knitr.qmd')), true)
    assert.equal(existsSync(join(unzippedFolder, cropItem.path)), true)
    assert.deepEqual(new Uint8Array(await readFile(join(unzippedFolder, 'signals-pilot-tones.wav'))), wavBytes)

    await execFileAsync('quarto', ['render', 'homework-signals.qmd'], {
      cwd: unzippedFolder,
      maxBuffer: 16 * 1024 * 1024,
    })

    const localHtml = await readFile(join(unzippedFolder, 'homework-signals.html'), 'utf8')
    assert.match(localHtml, /WAV_SAMPLE_RATE=24000/)
    assert.match(localHtml, /UNRUN_STUDENT_SIGNALS_EDIT: 800 Hz survives/)
    assert.match(localHtml, new RegExp(cropItem.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.equal(localHtml.includes('SECRET_SIGNALS_SOLUTION_TEXT'), false)
    assert.equal(existsSync(solutionSentinel), false, 'solution chunk must not execute during local student render')
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
})

test('normalizeStudentFrontMatterFormat preserves portable hw-notebook-html options, strips non-portable filters, and merges sibling _metadata.yml', () => {
  const multiLineMaster = [
    '---',
    'title: "Homework: Calibration"',
    'format:',
    '  hw-notebook-html:',
    '    theme: [default, "../class.scss"]',
    '    code-annotations: hover',
    '    number-depth: 0',
    '    filters:',
    '      - image-toggle',
    '      - ../_extensions/drawable-tldraw/drawable.lua',
    '    highlight-style: haddock',
    '    html-math-method:',
    '      method: katex',
    '      url: ../katex-assets/dist/',
    '    include-in-header:',
    '      - file: ../shared/course-macros.html',
    '      - text: |',
    '          <style>.note { color: red; }</style>',
    '---',
    '',
    'Body text.',
    '',
  ].join('\n')

  const normalized = normalizeStudentFrontMatterFormat(multiLineMaster)
  assert.match(normalized, /^format:\n  html:\n/m)
  assert.doesNotMatch(normalized, /hw-notebook-html/)
  assert.match(normalized, /theme: \[default, "\.\.\/class\.scss"\]/)
  assert.match(normalized, /code-annotations: hover/)
  assert.match(normalized, /highlight-style: haddock/)
  assert.match(normalized, /include-in-header:\n\s+- file: \.\.\/shared\/course-macros\.html/)
  assert.match(normalized, /html-math-method: katex/)
  assert.doesNotMatch(normalized, /\.\.\/katex-assets\/dist/)
  assert.doesNotMatch(normalized, /\bfilters\s*:/)
  assert.doesNotMatch(normalized, /image-toggle|drawable\.lua/)

  // 1-line `format: hw-notebook-html` merges portable options from sibling `_metadata.yml`
  const siblingMeta = [
    'format:',
    '  hw-notebook-html:',
    '    theme: [cosmo, "../class.scss"]',
    '    filters:',
    '      - solution-callout.lua',
    '    html-math-method:',
    '      method: katex',
    '      url: https://cdn.example.org/katex/',
    '    include-in-header:',
    '      - file: ../shared/course-macros.html',
  ].join('\n')
  const oneLineMaster = [
    '---',
    'title: "HW 2"',
    'format: hw-notebook-html',
    '---',
    '',
    'Hello.',
  ].join('\n')
  const merged = normalizeStudentFrontMatterFormat(oneLineMaster, { siblingMetadata: siblingMeta })
  assert.match(merged, /^format:\n  html:\n/m)
  assert.match(merged, /theme: \[cosmo, "\.\.\/class\.scss"\]/)
  assert.match(merged, /url: https:\/\/cdn\.example\.org\/katex\//)
  assert.match(merged, /- file: \.\.\/shared\/course-macros\.html/)
  assert.doesNotMatch(merged, /solution-callout\.lua/)
})

test('collectStudentAssetRefs parses theme SCSS/CSS (ignoring Bootswatch names) and include-in-header - file: mappings', () => {
  const qmd = [
    '---',
    'title: "Theme & Macros"',
    'format:',
    '  html:',
    '    theme: [default, cosmo, "../class.scss", "local.css"]',
    '    include-in-header:',
    '      - file: ../shared/course-macros.html',
    '      - local-head.html',
    '      - text: |',
    '          <script>window.ok = true</script>',
    '---',
    '',
    'Text.',
  ].join('\n')

  assert.deepEqual(
    collectStudentAssetRefs(qmd).sort(),
    ['local-head.html', 'local.css'],
    'default allowParentRelative=false collects local theme/header files and omits .. paths',
  )
  assert.deepEqual(
    collectStudentAssetRefs(qmd, { allowParentRelative: true }).sort(),
    ['../class.scss', '../shared/course-macros.html', 'local-head.html', 'local.css'],
    'allowParentRelative=true collects contained parent theme SCSS and - file: header entries while ignoring built-in themes and inline text blocks',
  )
  assert.deepEqual(
    handoutDocumentReferences(qmd).headers.sort(),
    ['../shared/course-macros.html', 'local-head.html'],
    'classroom-handout-references also extracts - file: include-in-header paths',
  )

  const interleavedQmd = [
    '---',
    'format:',
    '  html:',
    '    theme:',
    '      light: [cosmo, "../class.scss"]',
    '      dark: darkly',
    '    include-in-header:',
    '      - text: |',
    '          <script>const file = "not-a-header.html"</script>',
    '      - file: ../shared/course-macros.html',
    '---',
    '',
    'Text.',
  ].join('\n')
  assert.deepEqual(
    collectStudentAssetRefs(interleavedQmd, { allowParentRelative: true }).sort(),
    ['../class.scss', '../shared/course-macros.html'],
    'theme light/dark mapping and - file: after multi-line text: block are parsed cleanly',
  )
  assert.deepEqual(
    handoutDocumentReferences(interleavedQmd).headers,
    ['../shared/course-macros.html'],
    'handoutDocumentReferences extracts - file: even after a multi-line text: block',
  )
})

test('resolveContainedParentAssets rewrites contained ../ assets to _assets/... and fails closed on escapes or solutions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hw-parent-assets-'))
  const outside = await mkdtemp(join(tmpdir(), 'hw-outside-root-'))
  try {
    const projectDir = join(root, 'course')
    const hwDir = join(projectDir, 'homework')
    await mkdir(join(projectDir, 'shared'), { recursive: true })
    await mkdir(hwDir, { recursive: true })
    await writeFile(join(projectDir, '_quarto.yml'), 'project:\n  type: default\n')
    await writeFile(join(projectDir, 'class.scss'), '/*-- scss:rules --*/\n.x { color: red; }\n')
    await writeFile(join(projectDir, 'shared/course-macros.html'), '<script type="text/x-tex">\\providecommand{\\E}{\\operatorname{E}}</script>\n')
    await writeFile(join(outside, 'secret.txt'), 'OUTSIDE_SECRET\n')
    await symlink(join(outside, 'secret.txt'), join(projectDir, 'shared/symlink-escape.html'))
    await writeFile(join(projectDir, 'shared/leak.qmd'), '::: {.callout-solution}\nSECRET\n:::\n')

    const validQmd = [
      '---',
      'title: "HW"',
      'format:',
      '  html:',
      '    theme: [default, "../class.scss"]',
      '    include-in-header:',
      '      - file: ../shared/course-macros.html',
      '---',
      '',
      'Question.',
    ].join('\n')

    const res = resolveContainedParentAssets({ qmdText: validQmd, sourceDir: hwDir, projectRoot: projectDir })
    assert.deepEqual(
      res.stagedAssets.map(a => [a.originalRef, a.archiveRelPath]).sort(),
      [
        ['../class.scss', '_assets/class.scss'],
        ['../shared/course-macros.html', '_assets/shared/course-macros.html'],
      ],
    )
    assert.match(res.qmdText, /theme: \[default, "_assets\/class\.scss"\]/)
    assert.match(res.qmdText, /- file: _assets\/shared\/course-macros\.html/)
    assert.doesNotMatch(res.qmdText, /\.\.\//)

    // Counterfactual 1: lexical traversal escaping projectRoot must throw
    const lexicalEscape = validQmd.replace('../class.scss', '../../outside.scss')
    assert.throws(
      () => resolveContainedParentAssets({ qmdText: lexicalEscape, sourceDir: hwDir, projectRoot: projectDir }),
      /escapes project root/,
    )

    // Counterfactual 2: symlink inside projectRoot pointing outside must throw
    const symlinkEscape = validQmd.replace('../shared/course-macros.html', '../shared/symlink-escape.html')
    assert.throws(
      () => resolveContainedParentAssets({ qmdText: symlinkEscape, sourceDir: hwDir, projectRoot: projectDir }),
      /escapes project root/,
    )

    // Counterfactual 3: parent asset containing a solution block must throw
    const solutionLeak = `${validQmd}\n{{< include ../shared/leak.qmd >}}\n`
    assert.throws(
      () => resolveContainedParentAssets({ qmdText: solutionLeak, sourceDir: hwDir, projectRoot: projectDir }),
      /solution blocks/,
    )

    // CLI strip-solutions.mjs stages contained _assets/... beside output and merges sibling _metadata.yml
    await writeFile(join(hwDir, '_metadata.yml'), [
      'format:',
      '  hw-notebook-html:',
      '    theme: [default, "../class.scss"]',
      '    filters:',
      '      - image-toggle',
      '    include-in-header:',
      '      - file: ../shared/course-macros.html',
    ].join('\n'))
    const masterFile = join(hwDir, 'hw-cal.qmd')
    await writeFile(masterFile, [
      '---',
      'title: "HW Cal"',
      'format: hw-notebook-html',
      '---',
      '::: {#exr-1 .callout-exercise}',
      'Show $\\E[X]$.',
      ':::',
      '::: {.callout-solution}',
      'SECRET_ANSWER',
      ':::',
    ].join('\n'))
    const cliOut = join(root, 'cli-handout/hw-cal.qmd')
    await execFileAsync(process.execPath, [join(HW_EXTENSION_DIR, 'strip-solutions.mjs'), masterFile, cliOut])
    const cliQmd = await readFile(cliOut, 'utf8')
    assert.match(cliQmd, /_assets\/class\.scss/)
    assert.match(cliQmd, /_assets\/shared\/course-macros\.html/)
    assert.doesNotMatch(cliQmd, /SECRET_ANSWER|image-toggle|hw-notebook-html/)
    assert.equal(existsSync(join(root, 'cli-handout/_assets/class.scss')), true)
    assert.equal(existsSync(join(root, 'cli-handout/_assets/shared/course-macros.html')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('hw-notebook empty-folder portable render keeps custom theme SCSS and KaTeX macros with zero extensions and zero solutions', { skip: SKIP_QUARTO }, async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'hw-portable-theme-macros-'))
  try {
    const projectDir = join(workDir, 'course')
    const hwDir = join(projectDir, 'homework')
    const outDir = join(workDir, 'student-site')
    const emptyDir = join(workDir, 'empty-student-dir')

    await mkdir(join(projectDir, 'shared'), { recursive: true })
    await mkdir(hwDir, { recursive: true })
    await writeFile(join(projectDir, '_quarto.yml'), 'project:\n  type: default\n', 'utf8')
    await writeFile(
      join(projectDir, 'class.scss'),
      '/*-- scss:defaults --*/\n$body-bg: #eef4f7;\n/*-- scss:rules --*/\n.course-theme-sentinel { color: #123456; }\n',
      'utf8',
    )
    await writeFile(
      join(projectDir, 'shared/course-macros.html'),
      [
        '<script type="text/x-tex" id="course-macros-sentinel">',
        '\\providecommand{\\E}{\\operatorname{E}}',
        '\\providecommand{\\V}{\\operatorname{V}}',
        '</script>',
        '',
      ].join('\n'),
      'utf8',
    )
    await writeFile(join(hwDir, '_metadata.yml'), [
      'format:',
      '  hw-notebook-html:',
      '    theme: [default, "../class.scss"]',
      '    filters:',
      '      - nonexistent-course-filter',
      '    html-math-method:',
      '      method: katex',
      '      url: ../katex-assets/dist/',
      '    include-in-header:',
      '      - file: ../shared/course-macros.html',
      '',
    ].join('\n'), 'utf8')

    const masterPath = join(hwDir, 'hw-cal.qmd')
    await writeFile(masterPath, [
      '---',
      'title: "Homework: Calibration"',
      'format: hw-notebook-html',
      '---',
      '',
      '::: {#exr-cal .callout-exercise}',
      'Show that $\\E[\\bar{X}] = \\mu$ and $\\V(\\bar{X}) = \\sigma^2 / n$.',
      ':::',
      '',
      '::: {.callout-solution}',
      'TOP_SECRET_CALIBRATION_SOLUTION',
      ':::',
      '',
    ].join('\n'), 'utf8')

    const rendered = await renderStudentHomework({
      inputPath: masterPath,
      outputDir: outDir,
      projectRoot: projectDir,
      extensionDir: HW_EXTENSION_DIR,
    })

    assert.equal(rendered.copiedAssets.includes('_assets/class.scss'), true)
    assert.equal(rendered.copiedAssets.includes('_assets/shared/course-macros.html'), true)
    assert.equal(rendered.studentQmd.includes('TOP_SECRET_CALIBRATION_SOLUTION'), false)

    const renderedHtml = await readFile(rendered.htmlPath, 'utf8')
    assert.match(renderedHtml, /id="course-macros-sentinel"/, 'web handout HTML must include course-macros.html')
    assert.match(renderedHtml, /\\providecommand\{\\E\}/)
    assert.equal(renderedHtml.includes('TOP_SECRET_CALIBRATION_SOLUTION'), false)
    const embeddedMatch = renderedHtml.match(/<script[^>]*type=["']application\/x-quarto-qmd["'][^>]*data-hw-notebook-source[^>]*>([\s\S]*?)<\/script>/i)
    assert.ok(embeddedMatch, 'rendered web handout must embed the portable student QMD')
    assert.match(embeddedMatch[1], /^format:\n  html:\n/m, 'embedded student QMD must stay pure format: html')
    assert.doesNotMatch(embeddedMatch[1], /hw-notebook-html/, 'embedded student QMD must not require hw-notebook-html')

    // Helper: read all local stylesheet <link> hrefs referenced by an HTML file
    const readLinkedStyles = async (baseDir, htmlText) => {
      const chunks = [htmlText]
      for (const m of htmlText.matchAll(/<link\b[^>]*>/gi)) {
        const tag = m[0]
        if (!/\brel=["']stylesheet["']/i.test(tag)) continue
        const hrefMatch = tag.match(/\bhref=["']([^"']+)["']/i)
        if (!hrefMatch) continue
        const href = hrefMatch[1]
        if (/^(?:https?:)?\/\//i.test(href)) continue
        const cssPath = join(baseDir, href.split(/[?#]/)[0])
        if (existsSync(cssPath)) chunks.push(await readFile(cssPath, 'utf8'))
      }
      return chunks.join('\n')
    }
    const webStyles = await readLinkedStyles(outDir, renderedHtml)
    assert.equal(
      webStyles.includes('course-theme-sentinel') || webStyles.includes('#123456'),
      true,
      'custom class.scss theme rules must be compiled into the rendered web handout output',
    )

    // Package into a standalone ZIP and extract into a completely EMPTY folder (no _extensions/)
    const baseFiles = []
    for (const rel of rendered.copiedAssets) {
      baseFiles.push({ path: rel, bytes: new Uint8Array(await readFile(join(outDir, rel))) })
    }
    const zipBytes = buildStandaloneZipBytes({
      stem: 'hw-cal',
      documentText: rendered.studentQmd,
      baseFiles,
    })
    const entries = unzipSync(zipBytes)
    await mkdir(emptyDir, { recursive: true })
    for (const [entryPath, data] of Object.entries(entries)) {
      const dest = join(emptyDir, entryPath)
      await mkdir(dirname(dest), { recursive: true })
      await writeFile(dest, data)
    }

    const extractedDir = join(emptyDir, 'hw-cal')
    assert.equal(existsSync(join(extractedDir, '_extensions')), false, 'empty student folder must have zero Quarto extensions')
    await execFileAsync('quarto', ['render', 'hw-cal.qmd'], {
      cwd: extractedDir,
      maxBuffer: 16 * 1024 * 1024,
    })

    const localHtml = await readFile(join(extractedDir, 'hw-cal.html'), 'utf8')
    assert.match(localHtml, /id="course-macros-sentinel"/)
    assert.match(localHtml, /\\providecommand\{\\E\}/)
    assert.match(localHtml, /katex/i)
    assert.doesNotMatch(localHtml, /\.\.\/katex-assets\/dist/)
    assert.equal(localHtml.includes('TOP_SECRET_CALIBRATION_SOLUTION'), false)

    // Verify custom SCSS theme was actually compiled into the page's linked stylesheet
    const localStyles = await readLinkedStyles(extractedDir, localHtml)
    assert.equal(
      localStyles.includes('course-theme-sentinel') || localStyles.includes('#123456'),
      true,
      'custom class.scss theme rules must be compiled into the rendered empty-folder output',
    )
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
})
