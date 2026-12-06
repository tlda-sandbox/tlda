// A book chapter that asks for a reading view but is not a deck render root is
// refused before rendering, naming the slides profile and its render list.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { readerRootRenderedAsPage } from './build-quarto-project.mjs'

const DECK = (title) => `---\ntitle: "${title}"\nformat:\n  tlda-labs/tlda-revealjs:\n    output-file: x.html\ntlda:\n  reader: true\n---\n\n## One\n`

function project(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-reader-root-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  return dir
}

const BOOK = `project:\n  type: tlda\nbook:\n  chapters:\n    - index.qmd\n    - part: part1.qmd\n      chapters:\n        - decks/listed-oct27.qmd\n        - chapters/many-groups.qmd\n        - decks/many-groups-slides.qmd\n    - decks/unlisted-nov03.qmd\n`
const SLIDES = `project:\n  type: default\n  render:\n    - decks/*-slides.qmd\n    - decks/listed-oct27.qmd\nformat:\n  tlda-labs/tlda-revealjs:\n    html-math-method: katex\n`

test('a book chapter missing from the slides profile is refused, naming the profile and its list', t => {
  const dir = project(t, { '_quarto.yml': BOOK, '_quarto-slides.yml': SLIDES, 'decks/unlisted-nov03.qmd': DECK('Unlisted') })
  const refusal = readerRootRenderedAsPage(dir, ['decks/unlisted-nov03.qmd'])
  assert.match(refusal, /decks\/unlisted-nov03\.qmd sets tlda\.reader: true, but this book renders it as a page/)
  assert.match(refusal, /_quarto-slides\.yml project\.render lists decks\/\*-slides\.qmd, decks\/listed-oct27\.qmd/)
})

// The profile's `*` is a name rule over the book's chapter stems, not a file
// glob: `decks/*-slides.qmd` names the deck of chapter `many-groups`.
test('a chapter the slides profile lists, by name or by its chapter name rule, is a deck: no refusal', t => {
  const dir = project(t, { '_quarto.yml': BOOK, '_quarto-slides.yml': SLIDES,
    'decks/listed-oct27.qmd': DECK('Listed'), 'chapters/many-groups.qmd': '# Many groups\n', 'decks/many-groups-slides.qmd': DECK('Named by rule') })
  assert.equal(readerRootRenderedAsPage(dir, ['decks/listed-oct27.qmd']), null)
  assert.equal(readerRootRenderedAsPage(dir, ['decks/many-groups-slides.qmd']), null)
})

test('a book with no slides profile says so', t => {
  const dir = project(t, { '_quarto.yml': BOOK, 'decks/unlisted-nov03.qmd': DECK('Unlisted') })
  assert.match(readerRootRenderedAsPage(dir, ['decks/unlisted-nov03.qmd']), /this book has no _quarto-slides\.yml/)
})

test('a standalone deck project renders by its own config: not judged', t => {
  const dir = project(t, {
    '_quarto.yml': `project:\n  type: default\n  render:\n    - decks/unlisted-nov03.qmd\nformat:\n  tlda-labs/tlda-revealjs: default\n`,
    'decks/unlisted-nov03.qmd': DECK('Standalone'),
  })
  assert.equal(readerRootRenderedAsPage(dir, ['decks/unlisted-nov03.qmd']), null)
  assert.equal(readerRootRenderedAsPage(dir, []), null)
})
