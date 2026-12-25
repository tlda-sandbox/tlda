import assert from 'node:assert/strict'
import test from 'node:test'
import { pageText } from '../scripts/synctex-page.mjs'

// One page as pdfLaTeX writes it: a header, the text and a footer in the page's
// box, all stamped with the source line reached when the page was shipped.
const page = (shipped, text) => [
  `[1,${shipped}:0,680:469,680,0`,
  `[1,${shipped}:0,-25:469,12,0`, `(1,${shipped}:0,-25:469,8,0`, `h1,${shipped}:0,-25:0,0,0`, `x1,${shipped}:460,-25`, ')', ']',
  `[1,${shipped}:0,650:469,650,0`,
  ...text.flatMap(([line, y]) => [`(1,${line}:0,${y}:469,8,2`, `x1,${line}:0,${y}`, `g1,${line}:9,${y}`, ')']),
  ']',
  `(1,${shipped}:0,680:469,8,0`, `x1,${shipped}:230,680`, ')',
  ']',
]
const heights = (lines, line) => pageText(lines).filter(record => record.line === line && record.type === 'x').map(record => record.y)

test('a line the page broke on is where its text is, not in the header or footer', () => {
  assert.deepEqual(heights(page(109, [[90, 11], [95, 300], [109, 560]]), 109), [560])
})

test('a line that begins the page keeps its place at the top', () => {
  assert.deepEqual(heights(page(109, [[109, 11], [95, 300]]), 109), [11])
  assert.deepEqual(heights(page(109, [[90, 11], [95, 300]]), 90), [11])
})

test('a line printed on the next page is not on this one', () => {
  assert.deepEqual(heights(page(109, [[90, 11], [95, 300]]), 109), [])
})

test('a page set from a single line keeps everything, with no other line to tell its text by', () => {
  assert.deepEqual(heights(page(109, [[109, 11], [109, 300]]), 109), [-25, 11, 300, 680])
})
