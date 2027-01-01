import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { comparePrintedPages, documentWords, levelPlaces, pageWords } from '../server/lib/printed-words.mjs'

// A made-up font of one rectangle: every letter is half an em wide.
const font = readFileSync(new URL('./fixtures/history-test-advance.woff2', import.meta.url)).toString('base64')
const SIZES = { f1: 10, f2: 8, f3: 5 }

/** A page from rows of words, set 60 units wide at most, as TeX would order them. */
function page(rows) {
  const runs = rows.flatMap(([x, y, text, type = 'f1']) => {
    let at = x
    return text.split(' ').map(word => { const run = `<text class="${type}" x="${at}" y="${y}">${word}</text>`; at += (word.length + 0.5) * SIZES[type] / 2; return run })
  })
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-72 -72 612 792"><style>
@font-face{font-family:Probe;src:url(data:application/x-font-woff2;base64,${font}) format('woff2');}
text.f1 {font-family:Probe;font-size:10px}text.f2 {font-family:Probe;font-size:8px}text.f3 {font-family:Probe;font-size:5px}</style><g id="page">${runs.join('')}</g></svg>`
}
const build = (...pages) => pages.map((rows, i) => Array.isArray(rows) ? { ...pageWords(page(rows)), number: i + 1 } : { number: i + 1, ...rows })
/** Each mark as its page and the words it covers. */
function marked(pages, side) {
  return side.marks.map(({ page, x, w, y }) => {
    const { left, top, width, height, words } = pages[page - 1], from = left + x * width, to = from + w * width
    return `${page}: ${words.filter(word => !word.figure && Math.abs(word.y - (top + y * height)) < 1 && word.x > from - 0.01 && word.end < to + 0.01).map(word => word.text).join(' ')}`
  })
}
const compare = (old, current) => { const result = comparePrintedPages(old, current); return { old: marked(old, result.historical), current: marked(current, result.current), result } }

test('changed words are marked on the side they are on, one stroke to a line', () => {
  assert.deepEqual((({ old, current }) => ({ old, current }))(compare(
    build([[0, 0, 'the north bed gets sun'], [0, 12, 'until noon']]),
    build([[0, 0, 'the south beds get sun'], [0, 12, 'until noon']]),
  )), { old: ['1: north bed gets'], current: ['1: south beds get'] })
})

test('an unchanged word between two changes is left alone', () => {
  const { old, current } = compare(build([[0, 0, 'dig a bed']]), build([[0, 0, 'fill a cart']]))
  assert.deepEqual([old, current], [['1: dig', '1: bed'], ['1: fill', '1: cart']])
})

test('the same words set on other lines and other pages are not a change', () => {
  const { old, current } = compare(
    build([[0, 0, 'turn the compost be-'], [0, 12, 'fore the weekend and wa-']], [[0, 0, 'ter it well']]),
    build([[0, 0, 'turn the compost before the'], [0, 12, 'weekend and']], [[0, 0, 'water it well']]),
  )
  assert.deepEqual([old, current], [[], []])
})

test('a hyphen the author typed matches whether or not the line broke there', () => {
  const { old, current } = compare(build([[0, 0, 'a well-kept bed']]), build([[0, 0, 'a well-'], [0, 12, 'kept bed']]))
  assert.deepEqual([old, current], [[], []])
})

test('a changed word split across pages is marked on both', () => {
  const { current } = compare(build([[0, 0, 'some mulch here']]), build([[0, 0, 'some com-']], [[0, 0, 'post here']]))
  assert.deepEqual(current, ['1: com-', '2: post'])
})

test('line numbers, page numbers and running heads are not text', () => {
  const lines = (from, words, number) => [[0, -40, `Garden notes ${number}`], ...words.flatMap((line, i) => [[0, i * 12, line], ...((from + i) % 5 ? [] : [[-30, i * 12, String(from + i)]])]), [60, 600, String(number)]]
  const text = ['the north bed gets sun', 'until noon and the south', 'bed gets it after that so', 'we moved the taller pots', 'to the wall and left the', 'smaller ones by the gate',
    'where nobody walks except', 'on market days when carts', 'come through with straw', 'for the hens and a sack', 'of grit that lasts them', 'most of a dry summer']
  const { old, current } = compare(
    build(lines(1, text.slice(0, 6), 1), lines(7, text.slice(6), 2)),
    build(lines(1, text.slice(0, 4), 1), lines(5, text.slice(4, 9), 2), lines(10, text.slice(9), 3)),
  )
  assert.deepEqual([old, current], [[], []])
})

test('line numbers between two columns are not text, and a numbered table is', () => {
  const left = ['the north bed gets sun', 'until noon and the south', 'bed gets it after that so', 'we moved the taller pots'], right = ['to the wall and left the', 'smaller ones by the gate', 'where nobody walks except', 'on market days when carts']
  const columns = (shift, last = '3') => [
    ...left.flatMap((line, i) => [[-20, i * 12, String(shift + i), 'f3'], [0, i * 12, line]]),
    ...right.flatMap((line, i) => [[185, i * 12, String(shift + 4 + i), 'f3'], [200, i * 12, line]]),
    ...['1', '2', last].map((number, i) => [240, 100 + i * 12, `bed ${number}`]),
  ]
  const { old, current } = compare(build(columns(1)), build(columns(11, '4')))
  assert.deepEqual([old, current], [['1: 3'], ['1: 4']])
})

test('the last line of a footnote is text, even where every page ends the same way', () => {
  const note = [[0, 500, 'counted by hand before and after the thun-', 'f2'], [0, 510, 'derstorm.', 'f2'], [60, 560, '1']]
  const { old, current } = compare(build([[0, 0, 'beans on monday'], ...note], [[0, 0, 'peas on friday'], ...note]), build([[0, 0, 'beans on monday'], [0, 500, 'counted by hand before and after the thunderstorm.', 'f2'], [60, 560, '1']], [[0, 0, 'peas on friday'], ...note]))
  assert.deepEqual([old, current], [[], []])
})

test('a number inside the text is still compared', () => {
  const { old, current } = compare(build([[0, 0, 'we planted 12 rows of beans']]), build([[0, 0, 'we planted 15 rows of beans']]))
  assert.deepEqual([old, current], [['1: 12'], ['1: 15']])
})

test('a footnote that lands elsewhere in the text is not a change', () => {
  const note = [0, 500, 'measured with the old gauge', 'f2']
  const { old, current } = compare(
    build([[0, 0, 'rain fell on monday and'], note], [[0, 0, 'again on friday morning']]),
    build([[0, 0, 'rain fell on monday and again'], [0, 12, 'on friday'], note], [[0, 0, 'morning']]),
  )
  assert.deepEqual([old, current], [[], []])
})

test('a table that floats to another page is compared with itself', () => {
  const table = value => [[0, 300, 'Table 1. Rows planted in spring'], [0, 312, `beans 12 peas ${value} squash 4 kale 9`]]
  const text = ['one bed is dug over', 'two beds are resting now', 'three beds are full of beans']
  const { old, current } = compare(
    build([[0, 0, text[0]], ...table(7)], [[0, 0, text[1]], [0, 12, text[2]]]),
    build([[0, 0, text[0]], [0, 12, text[1]]], [...table(8), [0, 400, text[2]]]),
  )
  assert.deepEqual([old, current], [['1: 7'], ['2: 8']])
})

test('a superscript stays with its word, and looser spacing is not a change', () => {
  const formula = gap => ({ ...pageWords(page([]).replace('</g></svg>', `<text class="f1" x="0" y="0">x</text><text class="f2" x="5" y="-4">2</text><text class="f1" x="${9 + gap}" y="0">=</text><text class="f1" x="${14 + 2 * gap}" y="0">y</text></g></svg>`)), number: 1 })
  assert.deepEqual(documentWords([formula(3)]).body.map(word => word.text), ['x2', '=', 'y'])
  const { old, current } = compare([formula(3)], [formula(1)])
  assert.deepEqual([old, current], [[], []])
})

test('an unreadable page is named, and nothing opposite it is called new', () => {
  const first = [[0, 0, 'rain on monday']], last = [[0, 0, 'sun on friday']]
  const { old, current, result } = compare(
    build(first, { error: 'invalid SVG markup' }, last),
    build(first, [[0, 0, 'wind all through wednesday']], [[0, 0, 'sun on saturday']]),
  )
  assert.deepEqual([old, current], [['3: friday'], ['3: saturday']])
  assert.deepEqual(result.historical.unreadable, [{ page: 2, reason: 'invalid SVG markup' }])
})

test('a figure is new or changed as a whole, wherever it sits', () => {
  const figure = (label, at) => page([[0, 0, 'see the plan']]).replace('</g></svg>', `<g transform="translate(${at},9)"><text x="1" y="2">${label}</text></g></g></svg>`)
  const pages = (...svgs) => svgs.map((svg, i) => ({ ...pageWords(svg), number: i + 1 }))
  const plain = page([[0, 0, 'and more']])
  const moved = comparePrintedPages(pages(figure('beds', 5), plain), pages(plain, figure('beds', 50)))
  assert.deepEqual([moved.historical.figures, moved.current.figures], [[], []])
  const changed = comparePrintedPages(pages(figure('beds', 5)), pages(figure('paths', 5)))
  assert.deepEqual([changed.historical.figures, changed.current.figures], [[], [1]], 'one drawn again is named once, where it is now')
  const went = comparePrintedPages(pages(figure('beds', 5), figure('paths', 5)), pages(figure('beds', 5), plain))
  assert.deepEqual([went.historical.figures, went.current.figures], [[2], []])
  const added = comparePrintedPages(pages(figure('beds', 5)), pages(plain, figure('paths', 5), figure('beds', 5)))
  assert.deepEqual([added.historical.figures, added.current.figures], [[], [2]])
})

test('a rewritten document costs little', () => {
  const words = side => [{ left: -72, top: -72, width: 612, height: 792, number: 1, words: Array.from({ length: 40_000 }, (_, i) => ({ text: i % 9 ? `${side}${i}` : 'the', x: 10 * (i % 40), end: 10 * (i % 40) + 8, y: 12 * Math.floor(i / 40), size: 10 })) }]
  const started = performance.now()
  assert.ok(comparePrintedPages(words('a'), words('b')).current.marks.length > 1000)
  assert.ok(performance.now() - started < 10_000)
})

test('changes are counted by the sentence, and words taken out are counted where they stood', () => {
  const count = (old, current) => comparePrintedPages(build(...old), build(...current)).changes.map(({ page, y }) => [page, Math.round(y * 792) - 72])
  const was = [[0, 10, 'One two three four. Five six'], [0, 22, 'seven eight. Nine ten.']]
  // Two words of the first sentence, and one of the second on its second line.
  assert.deepEqual(count([was], [[[0, 10, 'Uno two tres four. Five six'], [0, 22, 'siete eight. Nine ten.']]]), [[1, 10], [1, 22]])
  assert.deepEqual(count([was], [[[0, 10, 'One two three four. Five six'], [0, 22, 'eight. Nine ten.']]]), [[1, 22]])
  assert.deepEqual(count([was], [was]), [])
})

// A line of ten words that is on no other line.
const line = (name, y) => [0, y, Array.from({ length: 10 }, (_, i) => `${name}${'abcdefghij'[i]}`).join(' ')]
const at = (page, y) => ({ page, y: (y + 72) / 792 })
const near = (found, wanted) => {
  assert.deepEqual([found.page, found.old.page], [wanted.page, wanted.old.page])
  assert.ok(Math.abs(found.y - wanted.y) < 1e-6 && Math.abs(found.old.y - wanted.old.y) < 1e-6, JSON.stringify([found, wanted]))
}

test('a line that moved to another page is level with where it was', () => {
  const old = build([line('ash', 0), line('elm', 300)], [line('oak', 0)])
  const current = build([line('new', 0)], [line('ash', 0), line('elm', 300)], [line('oak', 0)])
  near(levelPlaces(old, current, at(2, 310)), { ...at(2, 300), old: at(1, 300) })
})

test('a passage that was not there is level with where it would have been', () => {
  const old = build([line('ash', 0), line('elm', 20)])
  const current = build([line('ash', 0), ...[100, 200, 300, 400].map(y => line(`new${y}`, y)), line('elm', 600)])
  near(levelPlaces(old, current, at(1, 280)), { ...at(1, 280), old: at(1, 20) })
})

test('past the end of the old text, its end is level', () => {
  const old = build([line('ash', 0), line('elm', 20)])
  const current = build([line('ash', 0), line('elm', 20)], [line('new', 0)], [line('newer', 0)])
  near(levelPlaces(old, current, at(3, 0)), { ...at(3, 0), old: at(1, 20) })
  assert.equal(levelPlaces(old, current, at(3, 0), 0.5), null)
})

test('two documents with nothing in common have no level place', () => {
  assert.equal(levelPlaces(build([line('ash', 0)]), build([line('new', 0)]), at(1, 0)), null)
})
