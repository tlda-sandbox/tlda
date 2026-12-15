import assert from 'node:assert/strict'
import test from 'node:test'

import { documentEdgeButton, horizontalSpatialDocumentPoint } from '../src/spatial-document-layout.mjs'

test('a selected project document is placed horizontally to the right', () => {
  assert.deepEqual(
    horizontalSpatialDocumentPoint(
      { x: 100, y: 240, w: 800, h: 1200 },
      [{ x: 100, y: 240, w: 800, h: 1200 }],
      { w: 800, h: 1200 },
      90_000,
    ),
    { x: 90900, y: 240 },
  )
})

test('a later project document continues the horizontal row', () => {
  assert.deepEqual(
    horizontalSpatialDocumentPoint(
      { x: 100, y: 240, w: 800, h: 1200 },
      [
        { x: 100, y: 240, w: 800, h: 1200 },
        { x: 90900, y: 240, w: 800, h: 1200 },
      ],
      { w: 800, h: 1200 },
      90_000,
    ),
    { x: 181700, y: 240 },
  )
})

test('the return button follows the document centerline until the first sliver comes into view', () => {
  const documents = [{ bounds: { x: 100, y: 200, w: 800, h: 1200 } }]
  const at = (y, x = 300) => documentEdgeButton(documents, { x, y, w: 600, h: 400 }, 1.5)
  assert.deepEqual(at(-200), { x: 300, direction: 'down', cameraY: -168 })
  assert.equal(at(-199.9), null)
  assert.equal(at(640), null)
  assert.equal(at(1399.9), null)
  assert.deepEqual(at(1400, 400), { x: 150, direction: 'up', cameraY: -1032 })
  assert.equal(at(1600, 550), null)
  assert.equal(at(-400, -800), null)
})

test('returning to a paper or a shorter neighbor leaves 48 screen pixels at either end', () => {
  const paper = { bounds: { x: 0, y: 0, w: 800, h: 400_000 } }
  const notes = { bounds: { x: 90_800, y: 20, w: 600, h: 900 } }
  const viewport = { x: 0, y: -1000, w: 1600, h: 900 }
  for (const zoom of [0.5, 1, 2]) {
    const down = documentEdgeButton([paper, notes], viewport, zoom)
    assert.equal(down.direction, 'down')
    assert.equal(down.x, 400 * zoom)
    assert.equal((paper.bounds.y + down.cameraY) * zoom, 48)
    const up = documentEdgeButton([paper, notes], { ...viewport, x: 90_000, y: 950 }, zoom)
    assert.equal(up.direction, 'up')
    assert.equal(up.x, 1100 * zoom)
    assert.equal((notes.bounds.y + notes.bounds.h + up.cameraY) * zoom, viewport.h * zoom - 48)
  }
  assert.equal(documentEdgeButton([], viewport, 1), null)
})
