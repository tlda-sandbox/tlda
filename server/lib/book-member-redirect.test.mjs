// A `/docs/<project>/<file>` miss is redirected to the project the book says
// serves the file, by the same rule the canvas's link click uses; everything
// else stays a 404.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { bookMemberDocPath, collectionNames } from '../../shared/book-member-link.mjs'
import { bookIndexReaderLinks, bookMemberRedirect } from './book-member-redirect.mjs'
import { createDocumentManifest, writeDocumentManifest } from './document-manifest.mjs'

// The real collection shape (book-collections.mjs deriveOne): an owner, its
// members with their resolved state, and its decks.
const COURSE = {
  owner: 'qtm285-book', primary: true,
  members: [
    { item: 'index.qmd', name: 'index', state: 'no-project' },
    { item: 'chapters/chapter-sampling.qmd', name: 'chapter-sampling', state: 'linked' },
    { item: 'chapters/chapter-calibration-with-the-binomial.qmd', name: 'chapter-calibration-with-the-binomial', state: 'linked' },
    { item: 'homework/homework-calibration.qmd', name: 'homework-calibration', state: 'linked', completed: true },
    { item: 'references.qmd', name: 'references', state: 'linked' },
    { item: 'decks/chapter-many-groups-slides.qmd', name: 'chapter-many-groups-slides', state: 'linked' },
    { item: 'decks/released.qmd', name: 'released', state: 'no-project', retainedIndexSlide: 'decks/released.html' },
    { item: 'chapters/chapter-unbound.qmd', name: 'chapter-unbound', state: 'unbound' },
  ],
  decks: [{ item: 'decks/georgia-oct29.qmd', name: 'georgia-oct29', state: 'linked' }],
}
const OTHER = {
  owner: 'other-book', primary: false,
  members: [
    { item: 'chapters/chapter-sampling.qmd', name: 'other-sampling', state: 'linked' },
    { item: 'chapters/elsewhere.qmd', name: 'elsewhere', state: 'linked' },
  ],
}
const BOOKS = [OTHER, COURSE]

test('a sibling chapter, references page and completed homework go to their own projects', () => {
  const from = 'chapter-sampling'
  assert.equal(bookMemberRedirect(from, 'chapters/chapter-calibration-with-the-binomial.html', { collections: BOOKS }),
    '/docs/chapter-calibration-with-the-binomial/chapters/chapter-calibration-with-the-binomial.html')
  assert.equal(bookMemberRedirect(from, 'references.html', { collections: BOOKS }), '/docs/references/references.html')
  assert.equal(bookMemberRedirect(from, 'homework/homework-calibration.html', { collections: BOOKS }),
    '/docs/homework-calibration/homework/homework-calibration.html')
  assert.equal(bookMemberRedirect(from, 'homework/homework-calibration-solutions.html', { collections: BOOKS }),
    '/docs/homework-calibration/homework/homework-calibration-solutions.html')
})

test('a member reaches decks and their reading pages, and the index reaches decks though not linked', () => {
  assert.equal(bookMemberRedirect('index', 'decks/chapter-many-groups-slides.html', { collections: BOOKS }),
    '/docs/chapter-many-groups-slides/decks/chapter-many-groups-slides.html')
  assert.equal(bookMemberRedirect('index', 'decks/georgia-oct29.html', { collections: BOOKS }),
    '/docs/georgia-oct29/decks/georgia-oct29.html')
  assert.equal(bookMemberRedirect('chapter-sampling', 'readers/decks/chapter-many-groups-slides.html', { collections: BOOKS }),
    '/docs/chapter-many-groups-slides/readers/decks/chapter-many-groups-slides.html')
})

test('a deck\'s own reading-page miss goes to its reader companion', t => {
  const out = mkdtempSync(join(tmpdir(), 'tlda-reader-redirect-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  writeFileSync(join(out, 'reader-companion.json'), JSON.stringify({ kind: 'reader', root: 'decks/chapter-many-groups-slides.qmd',
    sourceRevision: 'a'.repeat(40), buildId: 'mxb2003u-1', file: '_assets/mxb2003u-1/reader/decks/chapter-many-groups-slides.html',
    href: '/docs/chapter-many-groups-slides/_assets/mxb2003u-1/reader/decks/chapter-many-groups-slides.html' }))
  assert.equal(bookMemberRedirect('chapter-many-groups-slides', 'readers/decks/chapter-many-groups-slides.html', { collections: BOOKS, outputRoot: out }),
    '/docs/chapter-many-groups-slides/_assets/mxb2003u-1/reader/decks/chapter-many-groups-slides.html')
  // Without a companion record there is nothing to send it to.
  mkdirSync(join(out, 'empty'))
  assert.equal(bookMemberRedirect('chapter-many-groups-slides', 'readers/decks/chapter-many-groups-slides.html', { collections: BOOKS, outputRoot: join(out, 'empty') }), null)
})

test('only the primary index links to a released archived slide deck', () => {
  // The book serves its index, and so does the project index.qmd is edited in.
  for (const from of [COURSE.owner, 'index']) {
    assert.equal(bookMemberRedirect(from, 'decks/released.html', { collections: BOOKS }),
      '/docs/released/decks/released.html')
  }
  for (const from of ['chapter-sampling', OTHER.owner]) {
    assert.equal(bookMemberRedirect(from, 'decks/released.html', { collections: BOOKS }), null)
  }
  assert.equal(bookMemberRedirect(COURSE.owner, 'readers/decks/released.html', { collections: BOOKS }), null)
})

test('the index and its reader route require the same available companion', t => {
  const out = mkdtempSync(join(tmpdir(), 'tlda-index-reader-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  const name = 'georgia-oct29'
  const root = `decks/${name}.qmd`
  const file = `decks/${name}.html`
  const reader = `_assets/build-1/reader/${file}`
  const archiveHref = 'readers/decks/released.html'
  const currentHref = `readers/${file}`
  const sourceRevision = 'a'.repeat(40)
  mkdirSync(join(out, 'decks'))
  mkdirSync(join(out, '_assets/build-1/reader/decks'), { recursive: true })
  writeFileSync(join(out, file), '<div class="reveal"></div>')
  writeDocumentManifest(out, createDocumentManifest({ format: 'qmd', documentFormat: 'slides', mainFile: root }, [
    { file, width: 1041, height: 1000, source: { file: root }, build: { buildId: 'build-1', sourceRevision } },
  ], { view: { kind: 'slides', capabilities: { presentation: true, sourceMapping: false, searchableText: true } } }))
  const marker = { kind: 'reader', root, sourceRevision, buildId: 'build-1', file: reader }
  writeFileSync(join(out, 'reader-companion.json'), JSON.stringify(marker))
  const options = { collections: BOOKS, projectOutput: project => project === name ? out : join(out, 'missing') }
  const slides = '<a href="decks/released.html">slides</a>'
  const index = `<p><a href="${archiveHref}"><em>Archived</em></a> ${slides}</p>`
    + `<p><a href="${currentHref}#start">Current</a></p>`
  assert.equal(bookIndexReaderLinks(index, COURSE.owner, options), `<p><em>Archived</em> ${slides}</p><p>Current</p>`)
  assert.equal(bookMemberRedirect(COURSE.owner, currentHref, options), null)

  writeFileSync(join(out, reader), '<main>Current reader</main>')
  const destination = `/docs/${name}/${currentHref}`
  assert.equal(bookIndexReaderLinks(index, COURSE.owner, options),
    `<p><em>Archived</em> ${slides}</p><p><a href="${destination}#start">Current</a></p>`)
  assert.equal(bookMemberRedirect(COURSE.owner, currentHref, options), destination)
  assert.equal(bookMemberRedirect('index', currentHref, options), destination)
  assert.equal(bookIndexReaderLinks(index, 'index', options), bookIndexReaderLinks(index, COURSE.owner, options))
  assert.equal(bookIndexReaderLinks(index, OTHER.owner, options), index)
  writeFileSync(join(out, 'reader-companion.json'), JSON.stringify({ ...marker, sourceRevision: 'b'.repeat(40) }))
  assert.equal(bookMemberRedirect(COURSE.owner, currentHref, options), null)
})

test('negative controls: still a 404', () => {
  // A page in no book is never sent into one.
  assert.equal(bookMemberRedirect('a-standalone-paper', 'chapters/chapter-calibration-with-the-binomial.html', { collections: BOOKS }), null)
  assert.equal(bookMemberRedirect('a-standalone-paper', 'references.html', { collections: BOOKS }), null)
  // A project of another book is resolved only in its own book.
  assert.equal(bookMemberRedirect('elsewhere', 'references.html', { collections: BOOKS }), null)
  assert.equal(bookMemberRedirect('elsewhere', 'chapters/chapter-sampling.html', { collections: BOOKS }), '/docs/other-sampling/chapters/chapter-sampling.html')
  // Not a linked member, not a page, not in the book, or the project's own path.
  assert.equal(bookMemberRedirect('chapter-sampling', 'chapters/chapter-unbound.html', { collections: BOOKS }), null)
  assert.equal(bookMemberRedirect('chapter-sampling', 'chapters/not-in-the-book.html', { collections: BOOKS }), null)
  assert.equal(bookMemberRedirect('chapter-sampling', 'chapters/chapter-calibration-with-the-binomial_files/x.js', { collections: BOOKS }), null)
  assert.equal(bookMemberRedirect('chapter-sampling', 'chapters/chapter-sampling.html', { collections: BOOKS }), null)
  assert.equal(bookMemberRedirect('chapter-sampling', 'references.html', { collections: [] }), null)
})

test('the primary book is asked first, as the canvas does', () => {
  assert.equal(bookMemberDocPath('chapters/chapter-sampling.html', BOOKS), '/docs/chapter-sampling/chapters/chapter-sampling.html')
  assert.equal(collectionNames(COURSE, 'index'), true)
  assert.equal(collectionNames(COURSE, 'qtm285-book'), true)
  assert.equal(collectionNames(COURSE, 'a-standalone-paper'), false)
})

test('handout ZIP and PDF links redirect from the index and siblings to the owning homework, never solutions', () => {
  assert.equal(bookMemberRedirect('index', 'homework/handouts/homework-calibration-handout.zip', { collections: BOOKS }),
    '/docs/homework-calibration/homework/handouts/homework-calibration-handout.zip')
  assert.equal(bookMemberRedirect('index', 'homework/handouts/homework-calibration-handout.pdf', { collections: BOOKS }),
    '/docs/homework-calibration/homework/handouts/homework-calibration-handout.pdf')
  assert.equal(bookMemberRedirect('chapter-sampling', 'homework/handouts/homework-calibration-handout.zip', { collections: BOOKS }),
    '/docs/homework-calibration/homework/handouts/homework-calibration-handout.zip')
  assert.equal(bookMemberRedirect('chapter-sampling', 'homework/handouts/homework-calibration-handout.pdf', { collections: BOOKS }),
    '/docs/homework-calibration/homework/handouts/homework-calibration-handout.pdf')
  // The owner handles its own handout derivative routes directly; never self-redirect.
  assert.equal(bookMemberRedirect('homework-calibration', 'homework/handouts/homework-calibration-handout.zip', { collections: BOOKS }), null)
  assert.equal(bookMemberRedirect('homework-calibration', 'homework/handouts/homework-calibration-handout.pdf', { collections: BOOKS }), null)
  // Solutions, non-masters, arbitrary ZIPs/PDFs, and standalone projects stay 404.
  assert.equal(bookMemberRedirect('index', 'homework/handouts/homework-calibration-solutions.zip', { collections: BOOKS }), null)
  assert.equal(bookMemberRedirect('index', 'homework/handouts/homework-calibration-solutions.pdf', { collections: BOOKS }), null)
  assert.equal(bookMemberRedirect('index', 'homework/handouts/homework-calibration-solutions-handout.zip', { collections: BOOKS }), null)
  assert.equal(bookMemberRedirect('index', 'homework/handouts/homework-calibration-solutions-handout.pdf', { collections: BOOKS }), null)
  assert.equal(bookMemberRedirect('index', 'homework/handouts/homework-calibration.handout-handout.zip', { collections: BOOKS }), null)
  assert.equal(bookMemberRedirect('index', 'homework/handouts/other.zip', { collections: BOOKS }), null)
  assert.equal(bookMemberRedirect('index', 'homework/handouts/other.pdf', { collections: BOOKS }), null)
  assert.equal(bookMemberRedirect('a-standalone-paper', 'homework/handouts/homework-calibration-handout.zip', { collections: BOOKS }), null)
  assert.equal(bookMemberRedirect('a-standalone-paper', 'homework/handouts/homework-calibration-handout.pdf', { collections: BOOKS }), null)
})
