import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { pageWords } from './printed-words.mjs'
import { lineHint, locatePassages, passageWords, wordKey } from './passage-boxes.mjs'

// A made-up font of one rectangle: every letter is half an em wide (as in tests/printed-words.test.mjs).
const font = readFileSync(new URL('../../tests/fixtures/history-test-advance.woff2', import.meta.url)).toString('base64')
const SIZES = { f1: 10, f2: 8, f3: 5 }

/** A page from rows of words, as TeX would order them. */
function page(rows) {
  const runs = rows.flatMap(([x, y, text, type = 'f1']) => {
    let at = x
    return text.split(' ').map(word => { const run = `<text class="${type}" x="${at}" y="${y}">${word}</text>`; at += (word.length + 0.5) * SIZES[type] / 2; return run })
  })
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-72 -72 612 792"><style>
@font-face{font-family:Probe;src:url(data:application/x-font-woff2;base64,${font}) format('woff2');}
text.f1 {font-family:Probe;font-size:10px}text.f2 {font-family:Probe;font-size:8px}text.f3 {font-family:Probe;font-size:5px}</style><g id="page">${runs.join('')}</g></svg>`
}
const build = (...pages) => pages.map((rows, i) => ({ ...pageWords(page(rows)), number: i + 1 }))

/** The words each box covers, by page. */
function covered(pages, located) {
  assert.ok(!located.error, located.error)
  return located.boxes.map(({ page, x, w, y }) => {
    const { left, top, width, height, words } = pages[page - 1], from = left + x * width, to = from + w * width
    return `${page}: ${words.filter(word => !word.figure && Math.abs(word.y - (top + y * height)) < 1 && word.x > from - 0.01 && word.end < to + 0.01).map(word => word.text).join(' ')}`
  })
}
const locate = (pages, readable, extra = {}, lookup = null) => locatePassages(pages, [{ slot_id: 's', readable, ...extra }], lookup).s

test('a passage is boxed from its first word to its last', () => {
  const pages = build([[0, 0, 'the north bed gets sun until noon']])
  assert.deepEqual(covered(pages, locate(pages, 'bed gets sun')), ['1: bed gets sun'])
})

test('a passage set over several lines has a box on each, and no more', () => {
  const pages = build([[0, 0, 'we moved the taller pots'], [0, 12, 'to the wall and left the'], [0, 24, 'smaller ones by the gate']])
  assert.deepEqual(covered(pages, locate(pages, 'taller pots to the wall and left')), ['1: taller pots', '1: to the wall and left'])
})

test('the sentences either side of a passage are left out', () => {
  const pages = build([[0, 0, 'Dig the bed. Water it'], [0, 12, 'well. Then rest a while.']])
  assert.deepEqual(covered(pages, locate(pages, 'Water it well.')), ['1: Water it', '1: well.'])
})

test('a passage starting with a common word starts there, not at the same word just before', () => {
  const pages = build([[0, 0, 'with the efficient influence'], [0, 12, 'function. The first condition'], [0, 24, 'holds when it does.']])
  assert.deepEqual(covered(pages, locate(pages, 'The first condition holds')), ['1: The first condition', '1: holds'])
})

test('a word broken at a line end is boxed on both lines', () => {
  const pages = build([[0, 0, 'please turn the com-'], [0, 12, 'post before noon']])
  assert.deepEqual(covered(pages, locate(pages, 'the compost before')), ['1: the com-', '1: post before'])
})

test('a passage continued onto the next page has boxes on both', () => {
  const pages = build([[0, 0, 'cut back the roses']], [[0, 0, 'in early spring only']])
  const found = locate(pages, 'the roses in early spring')
  assert.deepEqual(covered(pages, found), ['1: the roses', '2: in early spring'])
  assert.equal(found.page, 1)
})

test('a formula in the passage stands for the glyphs printed for it', () => {
  const pages = build([[0, 0, 'so the weight wi of site i is small here']])
  assert.deepEqual(covered(pages, locate(pages, 'the weight $w_i$ of site $i$ is small')), ['1: the weight wi of site i is small'])
})

test('emphasis and case do not keep a passage from being found', () => {
  const pages = build([[0, 0, 'as in Cafe Society we']])
  assert.deepEqual(covered(pages, locate(pages, 'as in *cafe society*')), ['1: as in Cafe Society'])
})

test('of two places that read alike, the line table picks the one the source line was set at', () => {
  const pages = build([[0, 0, 'water the beds daily'], [0, 400, 'other text']], [[0, 300, 'water the beds daily']])
  const lookup = { meta: { texFile: 'main.tex', inputFiles: ['garden.tex'] }, lines: { 'garden.tex:12': { page: 2, y: 300 + 72 } } }
  assert.deepEqual(covered(pages, locate(pages, 'water the beds daily', { file: 'sections/garden.tex', line: 12 }, lookup)), ['2: water the beds daily'])
  assert.deepEqual(covered(pages, locate(pages, 'water the beds daily', { file: 'sections/garden.tex', line: 12 })), ['1: water the beds daily'])
})

test('a line the table borrows from the paragraph before is not taken as the hint', () => {
  const lookup = { meta: { texFile: 'main.tex' }, lines: { 40: { page: 3, y: 10, borrowed: true }, 41: { page: 4, y: 396 } } }
  assert.deepEqual(lineHint(lookup, 'main.tex', 40, []), { page: 4, y: 0.5 })
})

test('a passage that is not on the pages says so', () => {
  const pages = build([[0, 0, 'the north bed gets sun']])
  assert.match(locate(pages, 'prune the apple trees in winter').error, /not among the words printed/)
  assert.match(locate(pages, '$x$').error, /no words/)
})

test('a passage whose words are not printed, a formula, is placed at its source line without boxes', () => {
  const pages = build([[0, 0, 'the north bed gets sun']], [[0, 0, 'more text']])
  const lookup = { meta: { texFile: 'main.tex' }, lines: { 7: { page: 2, y: 396 } } }
  assert.deepEqual(locate(pages, '$$x = 1$$', { file: 'main.tex', line: 7 }, lookup), { page: 2, anchorY: 0.5, boxes: [], approximate: 'The passage has no words to find on the page.' })
})

test('the box positions are fractions of the page, as Show diff marks are', () => {
  const pages = build([[0, 0, 'bed gets sun']])
  const { boxes: [box], anchorY } = locate(pages, 'gets')
  assert.ok(box.x > 0 && box.x < 1 && box.w > 0 && box.w < 1)
  assert.equal(Math.round(box.y * 792), 72)
  assert.equal(Math.round(box.h * 792), 10)
  assert.equal(anchorY, box.y - box.h)
})

test('words are compared by letters and digits only, without accents', () => {
  assert.equal(wordKey('Café,'), 'cafe')
  assert.equal(wordKey('ﬁeld'), 'field')
  assert.deepEqual(passageWords('(Okafor et al., 2019) — see $$x$$ well-kept').map(word => [word.key, word.afterFormula]),
    [['okafor', false], ['et', false], ['al', false], ['2019', false], ['see', false], ['wellkept', true]])
})

test('an edit is boxed where it cuts words, and spotted where it only adds some', () => {
  const pages = build([[0, 0, 'we moved the taller pots'], [0, 12, 'to the wall and left the'], [0, 24, 'smaller ones by the gate']])
  const readable = 'we moved the taller pots to the wall and left the smaller ones by the gate'
  const words = (edit, side) => { const found = locate(pages, readable, { edit }); return { on: covered(pages, { boxes: found[side] }), x: found[side].map(({ x, w }) => Math.round((x + w) * 612) - 72) } }
  const cut = 'we moved the pots to the wall by the gate'
  assert.deepEqual(words(cut, 'cut').on, ['1: taller', '1: and left the', '1: smaller ones'])
  assert.deepEqual(words(cut, 'spots').x, [])
  const added = 'we moved the very taller pots to the wall and left the smaller ones by the gate today'
  assert.deepEqual(words(added, 'cut').on, [])
  assert.deepEqual(words('we moved the very pots', 'spots').x, [])
  // Just after "the" on the first line, and after "gate": 5 a letter, 2.5 a space.
  assert.deepEqual(words(added, 'spots').x, [55, 110])
  assert.equal(locate(pages, readable).cut, undefined)
})

test('a formula an edit takes out is boxed by what it printed', () => {
  const pages = build([[0, 0, 'the sum Zq is small today']])
  const found = locate(pages, 'the sum $z_q$ is small today', { edit: 'the sum is small today' })
  assert.deepEqual(covered(pages, { boxes: found.cut }), ['1: Zq'])
})
