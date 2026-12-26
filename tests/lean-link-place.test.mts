import test from 'node:test'
import assert from 'node:assert/strict'
import { printedRight, type PrintedBox, type PrintedText } from '../src/leanReading.ts'

// A theorem as it prints: a line of ordinary text above it, then its heading,
// the rest of its first line, and an element that wraps on to a second line.
const text = (...pieces: [top: number, bottom: number, right: number][]): PrintedText => {
  const boxes: PrintedBox[] = pieces.map(([top, bottom, right]) => ({ top, bottom, right }))
  return { pieces: () => boxes, box: { top: Math.min(...boxes.map(b => b.top)), bottom: Math.max(...boxes.map(b => b.bottom)), right: Math.max(...boxes.map(b => b.right)) } }
}
const above = text([80, 90, 540])
const at = (y: number, texts: PrintedText[], scale = 1) => {
  const scaled = texts.map(t => text(...t.pieces().map(b => [b.top * scale, b.bottom * scale, b.right * scale] as [number, number, number])))
  const right = printedRight(scaled, y * scale)
  return right === null ? null : Math.round(right / scale * 10) / 10
}

test('a link follows the line just below its anchor, at any zoom', () => {
  const heading = text([102.5, 112, 300])
  for (const zoom of [0.3, 0.5, 1, 2.5, 6]) assert.equal(at(100, [above, heading], zoom), 300, `zoom ${zoom}`)
})

test('words that start lower on the line count as well', () => {
  assert.equal(at(100, [above, text([99.5, 112, 200]), text([102, 111, 430]), text([106, 112, 436])]), 436)
})

test('a link clears the whole of an element that carries on to the next line', () => {
  assert.equal(at(100, [above, text([101, 111, 200]), text([101, 111, 380], [113, 123, 526])]), 526)
})

test('the lines above and below are left out', () => {
  const below = text([113, 123, 526])
  assert.equal(at(100, [above, text([101, 111, 200]), below]), 200)
  // A tall bracket reaches into both.
  assert.equal(at(106, [above, text([97, 116, 210]), text([101, 111, 200]), below]), 210)
})

test('an anchor far from any text takes the nearest line, and a page with none has no place', () => {
  assert.equal(at(20, [above, text([101, 111, 200])]), 540)
  assert.equal(printedRight([], 20), null)
})
