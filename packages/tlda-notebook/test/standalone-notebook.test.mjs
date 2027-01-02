import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { unzipSync, strFromU8 } from 'fflate'
import {
  computeNotebookUpstreamHashes,
  editNotebookDocumentChunk,
  fingerprintChunkSource,
  insertNotebookDocumentContent,
  notebookDocumentChunkRanges,
  notebookSetupChunkRanges,
  parseChunkEngine,
  parseChunkSavedOptions,
  readNotebookDocumentBody,
  readNotebookDocumentChunks,
  replaceNotebookDocumentBody,
  splitQmdFrontmatter,
} from '../src/core/qmd-chunks.mjs'
import {
  buildStandaloneZipBytes,
  decodeEmbeddedQmdText,
  evaluateSavedOutputProvenance,
  isTldaWorkspaceIframe,
  normalizeStorageScopePath,
  resolveStandaloneStorageKey,
  safeQmdFilename,
} from '../src/core/standalone-notebook.mjs'
import { createLocalStandaloneAdapter } from '../src/runtime/local-standalone-adapter.mjs'

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function walkFiles(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walkFiles(full))
    else out.push(full)
  }
  return out
}

test('packages/tlda-notebook has zero imports from tlda app src/ or server/', () => {
  const srcFiles = walkFiles(join(PKG_ROOT, 'src')).filter(f => /\.(?:m?js|ts)$/.test(f))
  assert.ok(srcFiles.length >= 15, 'expected core + runtime modules in packages/tlda-notebook/src')
  for (const file of srcFiles) {
    const text = readFileSync(file, 'utf8')
    assert.doesNotMatch(text, /from\s+['"][^'"]*(?:\/server\/|\/src\/classroom\/|deckRSession|renderMarkdownMath|katexMacros|library-capture|tldraw)/, `unexpected app/server import in ${file}`)
  }
})

test('document-scope QMD chunk editing works on ordinary .qmd without #ans-* wrappers', () => {
  const doc = [
    '---',
    'title: "Ordinary Research Note"',
    'format: tlda-notebook-html',
    '---',
    '',
    'Let $\\mu = \\mathbb{E}[X]$ be the population mean.',
    '',
    '```{julia}',
    '#| label: sim-phase',
    '#| eval: false',
    '#| saved-data:',
    '#|   - results/phase_grid.csv',
    '#|   - figures/blackboard-R.csv',
    '#| saved-output: figures/sim-summary.svg',
    '#| saved-provenance: "Julia 1.13 + Balancing.jl"',
    'grid = run_phase_grid(seed = 59)',
    '```',
    '',
    '```{r}',
    '#| label: plot-main',
    'df <- read.csv("results/phase_grid.csv")',
    'mean(df$x)',
    '```',
    '',
    'Closing discussion.',
    '',
  ].join('\n')

  const { frontmatter, body } = splitQmdFrontmatter(doc)
  assert.match(frontmatter, /^---\ntitle: "Ordinary Research Note"/)
  assert.equal(frontmatter + body, doc)

  const chunks = readNotebookDocumentChunks(doc)
  assert.equal(chunks.length, 2)
  assert.equal(chunks[0].id, 'sim-phase')
  assert.equal(chunks[0].engine, 'julia')
  assert.equal(chunks[0].runnableInBrowser, false)
  assert.deepEqual(chunks[0].savedData, ['results/phase_grid.csv', 'figures/blackboard-R.csv'])
  assert.equal(chunks[0].savedOutput, 'figures/sim-summary.svg')
  assert.equal(chunks[0].savedProvenance, 'Julia 1.13 + Balancing.jl')

  assert.equal(chunks[1].id, 'plot-main')
  assert.equal(chunks[1].engine, 'r')
  assert.equal(chunks[1].runnableInBrowser, true)

  // Edit prose without losing frontmatter or code chunks
  const editedBody = readNotebookDocumentBody(doc).replace('Closing discussion.', 'Updated conclusion with $n = 42$.')
  const afterProse = replaceNotebookDocumentBody(doc, editedBody)
  assert.match(afterProse, /^---\ntitle: "Ordinary Research Note"/)
  assert.match(afterProse, /Updated conclusion with \$n = 42\$\./)
  assert.match(afterProse, /grid = run_phase_grid\(seed = 59\)/)

  // Edit unsupported {julia} chunk source cleanly without clobbering #| saved-* options
  const afterJuliaEdit = editNotebookDocumentChunk(afterProse, {
    type: 'source',
    id: 'sim-phase',
    source: 'grid = run_phase_grid(seed = 60)',
  })
  assert.match(afterJuliaEdit, /#\| saved-output: figures\/sim-summary\.svg/)
  assert.match(afterJuliaEdit, /grid = run_phase_grid\(seed = 60\)/)

  // Insert an unanticipated brand-new {r} cell at the end of the document
  const withNewR = editNotebookDocumentChunk(afterJuliaEdit, {
    type: 'add',
    newId: 'cell-extra-check',
    source: 'sd(df$x)',
  })
  const ranges = notebookDocumentChunkRanges(readNotebookDocumentBody(withNewR))
  assert.equal(ranges.length, 3)
  assert.equal(ranges[2].id, 'cell-extra-check')
  assert.equal(ranges[2].runnableInBrowser, true)
  assert.equal(ranges[2].source, 'sd(df$x)')

  // Insert Markdown image into document body
  const inserted = insertNotebookDocumentContent(withNewR, {
    caret: readNotebookDocumentBody(withNewR).length,
    markdown: '![Plot 1](photos/document-plot-01.svg)',
    block: true,
  })
  assert.match(inserted.document, /!\[Plot 1\]\(photos\/document-plot-01\.svg\)/)
})

test('ordinary prose-only .qmd with zero initial R chunks supports adding an R cell', () => {
  const proseOnly = '---\ntitle: "Notes"\nformat: html\n---\n\nJust prose and $\\alpha + \\beta$.\n'
  assert.equal(readNotebookDocumentChunks(proseOnly).length, 0)
  const added = editNotebookDocumentChunk(proseOnly, {
    type: 'add',
    newId: 'cell-first-r',
    source: '1 + 1',
  })
  assert.match(added, /^---\ntitle: "Notes"/)
  assert.match(added, /```\{r\}\n#\| label: cell-first-r\n1 \+ 1\n```/)
})

test('parseChunkEngine and parseChunkSavedOptions handle diverse chunk headers including knitr-safe {.julia}', () => {
  assert.deepEqual(parseChunkEngine('{r, fig.width=6}'), { engine: 'r', executable: true, runnableInBrowser: true, webr: false, dotted: false })
  assert.deepEqual(parseChunkEngine('{webr}'), { engine: 'webr', executable: true, runnableInBrowser: true, webr: true, dotted: false })
  assert.deepEqual(parseChunkEngine('{julia}'), { engine: 'julia', executable: true, runnableInBrowser: false, webr: false, dotted: false })
  assert.deepEqual(parseChunkEngine('{.julia #sim-phase}'), { engine: 'julia', executable: false, runnableInBrowser: false, webr: false, dotted: true })
  assert.deepEqual(parseChunkEngine('julia'), { engine: 'julia', executable: false, runnableInBrowser: false, webr: false, dotted: false })

  const knitrSafeDoc = [
    '---',
    'title: "Forkable"',
    '---',
    '',
    '```{.julia}',
    '#| label: sim-phase',
    '#| saved-data: [results/a.csv]',
    '#| saved-output: figures/out.svg',
    '#| saved-provenance: "Julia 1.13"',
    'seed = 59',
    '```',
  ].join('\n')
  const chunks = readNotebookDocumentChunks(knitrSafeDoc)
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].id, 'sim-phase')
  assert.equal(chunks[0].engine, 'julia')
  assert.equal(chunks[0].runnableInBrowser, false)
  assert.deepEqual(chunks[0].savedData, ['results/a.csv'])
  assert.equal(chunks[0].savedOutput, 'figures/out.svg')
  const edited = editNotebookDocumentChunk(knitrSafeDoc, { type: 'source', id: 'sim-phase', source: 'seed = 60' })
  assert.match(edited, /```\{\.julia\}/)
  assert.match(edited, /seed = 60/)

  const parsed = parseChunkSavedOptions([
    '#| saved-data: [results/a.csv, "results/b.csv"]',
    '#| saved-output: "figures/out.svg"',
    '#| saved-source: "Julia 1.13"',
  ])
  assert.deepEqual(parsed, {
    savedData: ['results/a.csv', 'results/b.csv'],
    savedOutput: 'figures/out.svg',
    savedProvenance: 'Julia 1.13',
  })
})

test('storage key scoping isolates sibling forks on the same origin even with matching notebookId', () => {
  assert.equal(normalizeStorageScopePath('https://user.github.io/repo-a/index.html'), '/repo-a/')
  assert.equal(normalizeStorageScopePath('https://user.github.io/repo-a/'), '/repo-a/')

  const forkASlash = resolveStandaloneStorageKey({ href: 'https://user.github.io/repo-a/', notebookId: 'phase' })
  const forkAIndex = resolveStandaloneStorageKey({ href: 'https://user.github.io/repo-a/index.html', notebookId: 'phase' })
  const forkBIndex = resolveStandaloneStorageKey({ href: 'https://user.github.io/repo-b/index.html', notebookId: 'phase' })
  const siblingPage = resolveStandaloneStorageKey({ href: 'https://user.github.io/repo-a/appendix.html', notebookId: 'phase' })

  assert.equal(forkASlash, forkAIndex, '/repo-a/ and /repo-a/index.html should share one draft key')
  assert.notEqual(forkAIndex, forkBIndex, 'sibling forks on same origin must never collide even with same notebookId')
  assert.notEqual(forkAIndex, siblingPage, 'distinct pages in the same directory must not collide')
})

test('decodeEmbeddedQmdText, safeQmdFilename, and ZIP export preserve basename and block WASM', () => {
  assert.equal(decodeEmbeddedQmdText('\n---\ntitle: "A"\n---\nBody'), '---\ntitle: "A"\n---\nBody')
  assert.equal(decodeEmbeddedQmdText('---\ntitle: "A"\n---\n<\\/script>'), '---\ntitle: "A"\n---\n</script>')
  assert.equal(safeQmdFilename('index.qmd'), 'index.qmd')
  assert.equal(safeQmdFilename('../evil.qmd', 'analysis'), 'analysis.qmd')

  const zipBytes = buildStandaloneZipBytes({
    stem: 'phase-fork',
    qmdFilename: 'index.qmd',
    documentText: '---\ntitle: "Phase"\n---\nHello\n',
    baseFiles: [
      { path: 'results/summary.csv', text: 'x,y\n1,2\n' },
      { path: 'webr/R.wasm', text: 'FAKE_WASM' },
      { path: 'pdfjs/pdf.min.mjs', text: 'FAKE_PDFJS' },
    ],
    excludeSolutions: false,
  })
  const entries = unzipSync(zipBytes)
  assert.deepEqual(Object.keys(entries).sort(), [
    'phase-fork/index.qmd',
    'phase-fork/results/summary.csv',
  ])
  assert.equal(strFromU8(entries['phase-fork/index.qmd']), '---\ntitle: "Phase"\n---\nHello\n')
})

test('evaluateSavedOutputProvenance distinguishes fresh, self-edited stale, and upstream-edited stale', () => {
  const fresh = evaluateSavedOutputProvenance({
    savedSource: 'x = 1\n',
    currentSource: 'x = 1',
    savedUpstreamHash: fingerprintChunkSource('a'),
    currentUpstreamHash: fingerprintChunkSource('a'),
    provenance: 'Julia 1.13',
    engine: 'julia',
    dataFiles: ['results/out.csv'],
  })
  assert.equal(fresh.stale, false)
  assert.match(fresh.summary, /Saved output from Julia 1\.13/)

  const editedSelf = evaluateSavedOutputProvenance({
    savedSource: 'x = 1',
    currentSource: 'x = 2',
    savedUpstreamHash: fingerprintChunkSource('a'),
    currentUpstreamHash: fingerprintChunkSource('a'),
    provenance: 'Julia 1.13',
    engine: 'julia',
  })
  assert.equal(editedSelf.stale, true)
  assert.equal(editedSelf.sourceChanged, true)
  assert.match(editedSelf.summary, /Stale saved output/)
  assert.match(editedSelf.summary, /your edits are preserved/)

  const editedUpstream = evaluateSavedOutputProvenance({
    savedSource: 'x = 1',
    currentSource: 'x = 1',
    savedUpstreamHash: fingerprintChunkSource('a'),
    currentUpstreamHash: fingerprintChunkSource('b'),
    provenance: 'Julia 1.13',
    engine: 'julia',
  })
  assert.equal(editedUpstream.stale, true)
  assert.equal(editedUpstream.upstreamChanged, true)
})

test('computeNotebookUpstreamHashes includes setup chunks consistently and notebookSetupChunkRanges locates them', () => {
  const qmd = [
    '---',
    'title: "Phase"',
    '---',
    '',
    '```{r}',
    '#| label: device-adapter',
    '#| setup: true',
    '#| include: false',
    'source("figures/device-native.R")',
    '```',
    '',
    '```{.julia #julia-draw59-ordinary saved-data="results/one-draw-ordinary.csv"}',
    'x = 1',
    '```',
    '',
  ].join('\n')

  const body = readNotebookDocumentBody(qmd)
  const fromFull = computeNotebookUpstreamHashes(qmd)
  const fromBody = computeNotebookUpstreamHashes(body)
  assert.equal(fromBody.get('julia-draw59-ordinary'), fromFull.get('julia-draw59-ordinary'))

  const editedSetup = qmd.replace('device-native.R', 'device-alt.R')
  assert.notEqual(
    computeNotebookUpstreamHashes(readNotebookDocumentBody(editedSetup)).get('julia-draw59-ordinary'),
    fromFull.get('julia-draw59-ordinary'),
  )

  const setups = notebookSetupChunkRanges(body)
  assert.equal(setups.length, 1)
  assert.equal(setups[0].label, 'device-adapter')
  assert.equal(setups[0].includeFalse, true)
})

test('localStandaloneAdapter isolates sibling forks in storage and preserves source basename on export', async () => {
  const storeMap = new Map()
  const localStorageStub = {
    getItem: k => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, v),
    removeItem: k => storeMap.delete(k),
  }
  const initialQmd = '---\ntitle: "My Analysis"\n---\n\nInitial prose.\n'
  const fetchStub = async url => {
    if (String(url).endsWith('index.qmd')) return { ok: true, text: async () => initialQmd }
    if (String(url).endsWith('data.csv')) return { ok: true, arrayBuffer: async () => new TextEncoder().encode('x\n1\n').buffer }
    return { ok: false, status: 404 }
  }

  const adapterA = createLocalStandaloneAdapter({
    notebookId: 'shared-slug',
    qmdUrl: 'index.qmd',
    qmdFilename: 'index.qmd',
    assetPaths: ['data.csv'],
    editableScope: 'document',
    locationHref: 'https://alice.github.io/fork-a/index.html',
    locationPathname: '/fork-a/index.html',
    indexedDbFactory: null,
    localStorageImpl: localStorageStub,
    fetchImpl: fetchStub,
  })
  const adapterB = createLocalStandaloneAdapter({
    notebookId: 'shared-slug',
    qmdUrl: 'index.qmd',
    qmdFilename: 'index.qmd',
    assetPaths: ['data.csv'],
    editableScope: 'document',
    locationHref: 'https://alice.github.io/fork-b/index.html',
    locationPathname: '/fork-b/index.html',
    indexedDbFactory: null,
    localStorageImpl: localStorageStub,
    fetchImpl: fetchStub,
  })

  assert.notEqual(adapterA.storageKey, adapterB.storageKey)
  assert.equal(adapterA.qmdFilename, 'index.qmd')

  const draftA = await adapterA.openDraft(() => {})
  draftA.update(initialQmd.replace('Initial prose.', 'Fork A edited prose.'))
  await draftA.save()

  const draftB = await adapterB.openDraft(() => {})
  assert.equal(draftB.restoredFromStorage, false)
  assert.match(draftB.document, /Initial prose\./)
  assert.doesNotMatch(draftB.document, /Fork A edited prose/)

  const zipBytes = await adapterA.buildZipBytes(draftA.document)
  const unpacked = unzipSync(zipBytes)
  assert.ok(Object.keys(unpacked).some(k => k.endsWith('/index.qmd')))
  assert.ok(Object.keys(unpacked).some(k => k.endsWith('/data.csv')))
})

test('isTldaWorkspaceIframe suppresses TLDA authoring iframes while allowing ClassroomApp overlay iframes', () => {
  // Standalone static page
  assert.equal(isTldaWorkspaceIframe({ location: { search: '' }, parent: null }), false)

  // TLDA authoring workspace iframe with ?_tldaShape=...
  const authorParent = { __tldraw_editor__: { id: 'ed' }, document: { getElementById: () => null } }
  assert.equal(isTldaWorkspaceIframe({ location: { search: '?_tldaShape=shape:doc-1' }, parent: authorParent }), true)

  // TLDA authoring workspace iframe without query param but with parent.__tldraw_editor__
  assert.equal(isTldaWorkspaceIframe({ location: { search: '' }, parent: authorParent }), true)

  // ClassroomApp in-canvas homework iframe has ?_tldaShape=... AND #classroom-notebook-overlay-host
  const classroomParent = {
    __tldraw_editor__: null,
    document: { getElementById: id => (id === 'classroom-notebook-overlay-host' ? {} : null) },
  }
  assert.equal(isTldaWorkspaceIframe({ location: { search: '?_tldaShape=shape:hw-1' }, parent: classroomParent }), false)
})
