// A linked deck that opts into a reading view brings that page to
// `readers/<root>.html`, where the course index links it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { retainArtifact } from './build-artifacts.mjs'
import { linkBook } from './book-link.mjs'
import { readReaderCompanion } from './reader-companion.mjs'

// A deck build as the app writes one: the slides page, and the reader
// companion's tree under `_assets/<buildId>/reader/` with its record.
function deckBuild(dir, slug, buildId, { companion = true, companionBuild = buildId } = {}) {
  const write = (path, text) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text) }
  write(`decks/${slug}.html`, `<html><head><title>${slug}</title></head><body><div class="reveal"><h2>${slug}</h2></div></body></html>`)
  const reader = `_assets/${buildId}/reader`
  write(`${reader}/decks/${slug}.html`, `<html><head><title>${slug} reading</title>`
    + `<link rel="stylesheet" href="../_assets/${buildId}/katex-assets/katex.min.css">`
    + `<script src="${slug}_files/libs/quarto.js"></script></head><body><h1>${slug}</h1><img src="${slug}_files/figure-html/plot.svg"></body></html>`)
  write(`${reader}/decks/${slug}_files/libs/quarto.js`, '// quarto')
  write(`${reader}/decks/${slug}_files/figure-html/plot.svg`, '<svg xmlns="http://www.w3.org/2000/svg"/>')
  write(`${reader}/_assets/${buildId}/katex-assets/katex.min.css`, '/* katex */')
  if (companion) {
    write('reader-companion.json', JSON.stringify({ kind: 'reader', root: `decks/${slug}.qmd`, sourceRevision: 'a'.repeat(40),
      buildId: companionBuild, file: `_assets/${companionBuild}/reader/decks/${slug}.html` }))
  }
}

async function link(t, decks) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-reader-view-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const storeRoot = join(root, 'store')
  for (const { slug, buildId, ...options } of decks) {
    const rendered = join(root, 'rendered', slug)
    deckBuild(rendered, slug, buildId, options)
    await retainArtifact({ project: slug, root: `decks/${slug}.qmd`, fromDir: rendered, sourceRevision: 'a'.repeat(40), storeRoot, buildId })
  }
  const into = join(root, 'linked'), logs = []
  const report = linkBook({ project: 'course-book', into, storeRoot, placeReaderViews: true, log: line => logs.push(line),
    items: decks.map(({ slug, buildId }) => ({ project: slug, root: `decks/${slug}.qmd`, branch: 'main', buildId })),
    declaredRoots: decks.map(({ slug }) => `decks/${slug}.qmd`),
    outputs: decks.map(({ slug }) => ({ source: `decks/${slug}.qmd`, file: `decks/${slug}.html` })) })
  return { into, report, logs }
}

const resolves = (into, page) => {
  const html = readFileSync(join(into, page), 'utf8')
  return [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1])
    .every(ref => existsSync(join(dirname(join(into, page)), ref)))
}

test('a deck\'s reading page is placed at readers/<root>.html with its references intact', async t => {
  const { into, report } = await link(t, [{ slug: 'many-groups-slides', buildId: 'build-1' }])
  assert.ok(existsSync(join(into, 'decks/many-groups-slides.html')))
  assert.ok(existsSync(join(into, 'readers/decks/many-groups-slides.html')))
  assert.ok(resolves(into, 'readers/decks/many-groups-slides.html'), 'libraries, figures and KaTeX resolve from readers/')
  assert.equal(existsSync(join(into, '_assets/build-1/reader')), false, 'moved, not copied')
  assert.deepEqual(report.pages.map(page => page.file), ['decks/many-groups-slides.html'], 'the book\'s pages are unchanged')
})

test('two decks\' reading views share readers/', async t => {
  const { into } = await link(t, [{ slug: 'one-slides', buildId: 'build-1' }, { slug: 'two-slides', buildId: 'build-2' }])
  for (const slug of ['one-slides', 'two-slides']) {
    assert.ok(resolves(into, `readers/decks/${slug}.html`), slug)
  }
})

test('without a companion record for this build, nothing is placed', async t => {
  const { into } = await link(t, [{ slug: 'plain-slides', buildId: 'build-1', companion: false },
    { slug: 'stale-slides', buildId: 'build-2', companionBuild: 'build-0' }])
  assert.equal(existsSync(join(into, 'readers')), false)
})

test('an unreadable companion record is reported, and the deck still links', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-reader-view-bad-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const rendered = join(root, 'rendered')
  deckBuild(rendered, 'bad-slides', 'build-1')
  writeFileSync(join(rendered, 'reader-companion.json'), JSON.stringify({ kind: 'reader', root: 'decks/bad-slides.qmd' }))
  const storeRoot = join(root, 'store')
  await retainArtifact({ project: 'bad-slides', root: 'decks/bad-slides.qmd', fromDir: rendered, sourceRevision: 'a'.repeat(40), storeRoot, buildId: 'build-1' })
  const logs = [], into = join(root, 'linked')
  linkBook({ project: 'course-book', into, storeRoot, placeReaderViews: true, log: line => logs.push(line),
    items: [{ project: 'bad-slides', root: 'decks/bad-slides.qmd', branch: 'main', buildId: 'build-1' }],
    declaredRoots: ['decks/bad-slides.qmd'], outputs: [{ source: 'decks/bad-slides.qmd', file: 'decks/bad-slides.html' }] })
  assert.ok(existsSync(join(into, 'decks/bad-slides.html')))
  assert.equal(existsSync(join(into, 'readers')), false)
  assert.ok(logs.some(line => /reader companion record of build build-1 is unreadable/.test(line)), logs.join('\n'))
})

// The sequence that broke every reader deck's rebuild: a deck project's own
// build links its retained pair into its output, reads the reader-companion
// record there and requires the file it names, then the next build does it
// again. Only a book assembly places the reading page; the deck's own output
// keeps the recorded `_assets/<buildId>/reader/` layout.
test('a deck project\'s own build links its pair unmoved, build after build', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-reader-own-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const storeRoot = join(root, 'store'), outputDir = join(root, 'output')
  for (const buildId of ['build-1', 'build-2']) {
    const rendered = join(root, 'rendered', buildId)
    deckBuild(rendered, 'many-groups-slides', buildId)
    await retainArtifact({ project: 'many-groups-slides', root: 'decks/many-groups-slides.qmd', fromDir: rendered,
      sourceRevision: 'a'.repeat(40), storeRoot, buildId })
    // As build-quarto-project links its own output: the full retained output, no book placement.
    linkBook({ project: 'many-groups-slides', into: outputDir, storeRoot, log: () => {},
      items: [{ project: 'many-groups-slides', root: 'decks/many-groups-slides.qmd', branch: 'main', buildId }],
      declaredRoots: ['decks/many-groups-slides.qmd'] })
    const companion = readReaderCompanion(outputDir)
    assert.equal(companion.buildId, buildId)
    assert.ok(existsSync(join(outputDir, companion.file)), `${buildId}: the recorded reader page ${companion.file} is where the record says`)
    assert.equal(existsSync(join(outputDir, 'readers')), false, `${buildId}: nothing is placed in a deck's own output`)
  }
})
