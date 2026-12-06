// A `/docs/<project>/<file>` miss is redirected to the project the book says
// serves the file, by the same rule the canvas's link click uses; everything
// else stays a 404.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { bookMemberDocPath, collectionNames } from '../../shared/book-member-link.mjs'
import { bookMemberRedirect } from './book-member-redirect.mjs'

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

test('the index, a member the book names though not linked, reaches decks and their reading pages', () => {
  assert.equal(bookMemberRedirect('index', 'decks/chapter-many-groups-slides.html', { collections: BOOKS }),
    '/docs/chapter-many-groups-slides/decks/chapter-many-groups-slides.html')
  assert.equal(bookMemberRedirect('index', 'decks/georgia-oct29.html', { collections: BOOKS }),
    '/docs/georgia-oct29/decks/georgia-oct29.html')
  assert.equal(bookMemberRedirect('index', 'readers/decks/chapter-many-groups-slides.html', { collections: BOOKS }),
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
