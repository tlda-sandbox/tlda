// Deck-by-header: a root with tlda.reader: true is rendered as a Reveal deck
// and its reading view even with no slides profile. Only an explicit
// non-Reveal format (such as live-html or pdf) paired with tlda.reader: true
// is refused up front.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { readerRootRenderedAsPage } from './build-quarto-project.mjs'

const REVEAL_DECK = title => `---\ntitle: "${title}"\nformat:\n  tlda-labs/tlda-revealjs:\n    output-file: x.html\ntlda:\n  reader: true\n---\n\n## One\n`
const READER_ONLY_DECK = title => `---\ntitle: "${title}"\ntlda:\n  reader: true\n---\n\n## One\n`
const CONFLICTING_PAGE = title => `---\ntitle: "${title}"\nformat: live-html\ntlda:\n  reader: true\n---\n\n# One\n`

function project(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-reader-root-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  return dir
}

const BOOK = `project:\n  type: tlda\nbook:\n  chapters:\n    - index.qmd\n    - decks/candy-oct27.qmd\n    - decks/reader-only.qmd\n    - chapters/conflicting.qmd\n`

test('a book deck with a Reveal format or tlda.reader: true needs no slides profile', t => {
  const dir = project(t, {
    '_quarto.yml': BOOK,
    'decks/candy-oct27.qmd': REVEAL_DECK('Candy'),
    'decks/reader-only.qmd': READER_ONLY_DECK('Reader Only'),
  })
  assert.equal(readerRootRenderedAsPage(dir, ['decks/candy-oct27.qmd']), null)
  assert.equal(readerRootRenderedAsPage(dir, ['decks/reader-only.qmd']), null)
})

test('tlda.reader: true paired with an explicit non-Reveal format is refused up front', t => {
  const dir = project(t, {
    '_quarto.yml': BOOK,
    'chapters/conflicting.qmd': CONFLICTING_PAGE('Conflicting'),
  })
  const refusal = readerRootRenderedAsPage(dir, ['chapters/conflicting.qmd'])
  assert.match(refusal, /chapters\/conflicting\.qmd sets tlda\.reader: true, but explicitly declares non-Reveal format live-html/)
})

test('a multi-format header containing a Reveal format is allowed, and empty readerRoots returns null', t => {
  const dir = project(t, {
    '_quarto.yml': BOOK,
    'decks/multi.qmd': `---\ntitle: "Multi"\nformat:\n  tlda-labs/tlda-revealjs: default\n  live-html: default\ntlda:\n  reader: true\n---\n`,
  })
  assert.equal(readerRootRenderedAsPage(dir, ['decks/multi.qmd']), null)
  assert.equal(readerRootRenderedAsPage(dir, []), null)
})
