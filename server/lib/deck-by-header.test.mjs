import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  DECK_EPHEMERAL_PROFILE,
  deckRevealFormat,
  isDeckRoot,
  quartoRootProfile,
  readDeckHeader,
  wantsReaderCompanion,
} from '../../shared/qmd-deck-roots.mjs'
import { compileQuartoRoot, deckProfileInvocation } from './build-quarto-root.mjs'

function makeProject(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-deck-header-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), content)
  }
  return dir
}

const BOOK_QML = `project:\n  type: tlda\nbook:\n  chapters:\n    - index.qmd\n    - chapters/ch1.qmd\n    - decks/candy-oct27.qmd\n`

test('readDeckHeader and isDeckRoot classify solely from root YAML front matter (no slides profile)', t => {
  const dir = makeProject(t, {
    '_quarto.yml': BOOK_QML,
    '_extensions/tlda-labs/tlda/_extension.yml': 'title: tlda\n',
    'decks/string-fmt.qmd': '---\ntitle: "S"\nformat: "tlda-labs/tlda-revealjs"\n---\n',
    'decks/obj-fmt.qmd': '---\ntitle: "O"\nformat:\n  tlda-labs/tlda-revealjs:\n    width: 1290\ntlda:\n  reader: true\n---\n',
    'decks/stock-reveal.qmd': '---\ntitle: "R"\nformat: revealjs\n---\n',
    'decks/reader-only.qmd': '---\ntitle: "RO"\ntlda:\n  reader: true\n---\n',
    'chapters/ch1.qmd': '---\ntitle: "Prose"\n---\n',
    'chapters/live.qmd': '---\ntitle: "Live"\nformat: live-html\n---\n',
    'decks/bad-reader.qmd': '---\ntitle: "Bad"\ntlda:\n  reader: "yes"\n---\n',
  })

  assert.equal(isDeckRoot(dir, 'decks/string-fmt.qmd'), true)
  assert.equal(deckRevealFormat(dir, 'decks/string-fmt.qmd'), 'tlda-labs/tlda-revealjs')

  const obj = readDeckHeader(dir, 'decks/obj-fmt.qmd')
  assert.equal(obj.isDeck, true)
  assert.equal(obj.revealFormat, 'tlda-labs/tlda-revealjs')
  assert.equal(obj.wantsReader, true)

  assert.equal(isDeckRoot(dir, 'decks/stock-reveal.qmd'), true)
  assert.equal(deckRevealFormat(dir, 'decks/stock-reveal.qmd'), 'revealjs')

  assert.equal(isDeckRoot(dir, 'decks/reader-only.qmd'), true)
  assert.equal(deckRevealFormat(dir, 'decks/reader-only.qmd'), 'tlda-labs/tlda-revealjs')
  assert.equal(quartoRootProfile(dir, 'decks/reader-only.qmd'), DECK_EPHEMERAL_PROFILE)

  assert.equal(isDeckRoot(dir, 'chapters/ch1.qmd'), false)
  assert.equal(isDeckRoot(dir, 'chapters/live.qmd'), false)
  assert.equal(quartoRootProfile(dir, 'chapters/ch1.qmd'), null)

  assert.throws(() => wantsReaderCompanion(dir, 'decks/bad-reader.qmd'), /tlda\.reader must be true or false/)
})

test('compileQuartoRoot writes and cleans up ephemeral _tlda-deck profile for a book deck without _quarto-slides.yml', async t => {
  const dir = makeProject(t, {
    '_quarto.yml': BOOK_QML,
    'decks/candy-oct27.qmd': '---\ntitle: "Candy"\nformat:\n  tlda-labs/tlda-revealjs:\n    output-file: candy-oct27.html\ntlda:\n  reader: true\n---\n\n## Slide 1\n',
  })
  const ephemeralPath = join(dir, `_quarto-${DECK_EPHEMERAL_PROFILE}.yml`)
  let seenArgs = null
  let seenProfileText = null

  const result = await compileQuartoRoot({
    projectDir: dir,
    root: 'decks/candy-oct27.qmd',
    log: () => {},
    execQuarto: async (_bin, args) => {
      seenArgs = args
      assert.equal(existsSync(ephemeralPath), true)
      seenProfileText = readFileSync(ephemeralPath, 'utf8')
      const out = join(dir, 'decks/candy-oct27.html')
      writeFileSync(out, '<html><body><div class="reveal"></div></body></html>')
      return { stdout: '', stderr: 'Output created: candy-oct27.html\n' }
    },
  })

  assert.deepEqual(seenArgs, ['render', 'decks/candy-oct27.qmd', '--profile', '_tlda-deck', '--to', 'tlda-labs/tlda-revealjs'])
  assert.match(seenProfileText, /type: default/)
  assert.match(seenProfileText, /decks\/candy-oct27\.qmd/)
  assert.equal(existsSync(ephemeralPath), false, 'ephemeral profile cleaned up after success')
  assert.equal(result.root, 'decks/candy-oct27.qmd')

  // Cleanup also holds when Quarto fails.
  await assert.rejects(
    compileQuartoRoot({
      projectDir: dir,
      root: 'decks/candy-oct27.qmd',
      log: () => {},
      execQuarto: async () => {
        assert.equal(existsSync(ephemeralPath), true)
        throw Object.assign(new Error('boom'), { code: 1, stderr: 'quarto failed' })
      },
    }),
    /quarto failed/,
  )
  assert.equal(existsSync(ephemeralPath), false, 'ephemeral profile cleaned up after failure')
})

test('standalone deck project (non-book) needs no ephemeral profile', t => {
  const dir = makeProject(t, {
    '_quarto.yml': 'project:\n  type: default\n',
    'deck.qmd': '---\ntitle: "Standalone"\nformat: revealjs\n---\n',
    'reader-only.qmd': '---\ntitle: "Reader Only"\ntlda:\n  reader: true\n---\n',
  })
  assert.deepEqual(deckProfileInvocation(dir, 'deck.qmd'), {
    isDeck: true,
    needsEphemeralProfile: false,
    args: [],
  })
  assert.deepEqual(deckProfileInvocation(dir, 'reader-only.qmd'), {
    isDeck: true,
    needsEphemeralProfile: false,
    args: ['--to', 'revealjs'],
  })
})
