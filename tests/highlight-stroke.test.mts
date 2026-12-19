import assert from 'node:assert/strict'
import test from 'node:test'
import { sustainedLine } from '../src/highlightStroke.ts'

test('a brief graze above the intended line does not change the reading, in either direction', () => {
  for (const scale of [0.5, 1, 2]) {
    const lines = [10, 23].map(y => ({ x: 0, y: y * scale, width: 100 * scale, fontSize: 10 * scale }))
    const path = [[0, 20], [40, 20], [43, 8], [44, 8], [47, 20], [95, 19]]
      .map(([x, y]) => ({ x: x * scale, y: y * scale }))
    assert.equal(sustainedLine(path, lines)?.baseline, 23 * scale)
    assert.equal(sustainedLine(path.reverse(), lines)?.baseline, 23 * scale)
  }
})

test('deliberate horizontal travel on two lines and short taps keep the original lookup', () => {
  const lines = [10, 23].map(y => ({ x: 0, y, width: 100, fontSize: 10 }))
  assert.equal(sustainedLine([{ x: 0, y: 7 }, { x: 20, y: 7 }, { x: 21, y: 20 }, { x: 160, y: 20 }], lines), undefined)
  assert.equal(sustainedLine([{ x: 0, y: 7 }, { x: 3, y: 7 }], lines), undefined)
})
