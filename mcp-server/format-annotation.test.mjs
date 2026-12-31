import assert from 'node:assert/strict'
import test from 'node:test'

import { b64Vecs } from '@tldraw/tlschema'
import { classifyGesture, formatNote, formatDrawnAnnotation, getDrawShapeBBox, markedWords, resolveHighlightMeta } from './format-annotation.mjs'

test('plain note renders without choice lines', () => {
  const out = formatNote({ color: 'orange', sortLine: 5, text: 'hello' })
  assert.equal(out, '[note] orange L5\n  "hello"')
})

test('unselected choices list without a selected line', () => {
  const out = formatNote({
    color: 'orange', sortLine: 5, text: 'pick one',
    choices: ['alpha', 'beta'], selectedChoice: -1,
  })
  assert.equal(out, '[note] orange L5\n  "pick one"\n  choices: alpha | beta')
})

test('selected choice shows the chosen text', () => {
  const out = formatNote({
    color: 'orange', sortLine: 5, text: 'pick one',
    choices: ['alpha', 'beta'], selectedChoice: 1,
  })
  assert.equal(out, '[note] orange L5\n  "pick one"\n  choices: alpha | beta\n  selected: beta')
})

test('missing or out-of-range selection shows no selected line', () => {
  for (const selectedChoice of [undefined, null, -1, 2, 99, 0.5, '1', NaN]) {
    const out = formatNote({
      color: 'orange', sortLine: 5, text: 'pick one',
      choices: ['alpha', 'beta'], selectedChoice,
    })
    assert.equal(out, '[note] orange L5\n  "pick one"\n  choices: alpha | beta')
  }
})

test('reading choices preserves author text, document links, and the note object', () => {
  const text = 'Keep **these words**, $x^2$, and [the passage](/docs/reading/chapter.html#L42).\nSecond line.'
  const note = Object.freeze({
    color: 'orange', sortLine: 42, file: 'chapter.md', text,
    choices: Object.freeze(['Keep $x^2$', 'Read [the passage](/docs/reading/chapter.html#L42)']),
    selectedChoice: 0,
  })
  assert.equal(formatNote(note), `[note] orange L42 chapter.md\n  "${text}"\n  choices: Keep $x^2$ | Read [the passage](/docs/reading/chapter.html#L42)\n  selected: Keep $x^2$`)
  assert.equal(note.text, text)
  assert.equal(note.selectedChoice, 0)
})

test('empty choices leave existing page-only note output unchanged', () => {
  assert.equal(formatNote({ page: 2, text: 'unchanged', choices: [], selectedChoice: 0 }), '[note] yellow p2\n  "unchanged"')
})

const pen = (points, dim, meta = {}) => ({ type: 'draw', x: 100, y: 200, meta, props: { segments: [{ type: 'free', path: b64Vecs.encodePoints(points.map(([x, y]) => ({ x, y, z: 0.5 })), dim), ...(dim && { dim }) }] } })
const line = [[0, 0], [60, 1], [120, 1], [250, 2]]

test('a stroke drawn without pressure is where it was drawn', () => {
  for (const dim of [undefined, 2, 3]) {
    assert.deepEqual(getDrawShapeBBox(pen(line, dim)), { minX: 100, minY: 200, maxX: 350, maxY: 202 }, `dim ${dim}`)
  }
})

test('a line tied to words is an underline or a strikethrough by its height beside them', () => {
  const gesture = top => { const shape = pen(line, 2, { anchoredRects: [{ x: 100, y: top, w: 250, h: 20 }] }); return classifyGesture(getDrawShapeBBox(shape), shape) }
  assert.equal(gesture(182), 'underline')
  assert.equal(gesture(191), 'strikethrough')
})

test('a ring around a phrase is a circle, however wide', () => {
  const ring = pen([[0, 10], [45, 0], [90, 12], [45, 28], [2, 14]], 2)
  assert.equal(classifyGesture(getDrawShapeBBox(ring), ring), 'circle')
})

test('a highlight whose words are not in the source line is told as printed, not as the whole line', () => {
  const content = 'as we show in Appendix~\\ref{sec:beds}. The beds are long.'
  const sourceLines = [{ anchored: true, file: 'a.tex', line: 3, content, highlighted: true, approximate: true }]
  assert.equal(resolveHighlightMeta({ highlightText: 'in Appendix F', sourceLines }).highlightedText, `⟦in Appendix F⟧ as printed, in:\n  ${content}`)
  sourceLines[0].hlStart = 0; sourceLines[0].hlEnd = 5
  assert.match(resolveHighlightMeta({ highlightText: 'as we', sourceLines }).highlightedText, /^⟦as we⟧ show/)
})

test('a pen line tells the words it is under, and other pen marks that there are none for sure', () => {
  const sourceLines = [{ anchored: true, file: 'a.tex', line: 3, content: 'The north bed dried out first.', highlighted: true, hlStart: 4, hlEnd: 13, approximate: true }]
  const words = markedWords(pen(line, 2, { anchoredRects: [{ x: 100, y: 182, w: 250, h: 20 }], highlightText: 'north bed', sourceLines }))
  assert.equal(formatDrawnAnnotation({ annotationType: 'draw', color: 'red', gesture: 'underline', sortLine: 3, words }), '[pen] red underline L3\n  The ⟦north bed⟧ dried out first.')
  assert.equal(markedWords(pen(line, 2)), null)
  assert.match(formatDrawnAnnotation({ annotationType: 'draw', color: 'red', gesture: 'circle', words: null }), /not clearly on particular words/)
})
