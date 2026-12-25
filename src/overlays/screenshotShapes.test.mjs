import test from 'node:test'
import assert from 'node:assert/strict'
import { screenshotShapes } from './screenshotShapes.ts'

// tldraw's Box, as far as this needs it; importing tldraw keeps the test process open.
class Box {
  constructor(x, y, w, h) { Object.assign(this, { minX: x, minY: y, maxX: x + w, maxY: y + h }) }
  collides(b) { return !(this.maxX < b.minX || this.minX > b.maxX || this.maxY < b.minY || this.minY > b.maxY) }
}

const boxes = {
  'shape:page-1': ['svg-page', new Box(0, 0, 800, 1000)],
  'shape:page-9': ['svg-page', new Box(0, 9000, 800, 1000)],
  'shape:note-9': ['text', new Box(700, 9100, 200, 50)],
  'shape:chat': ['fleet-chat', new Box(-900, 0, 400, 800)],
}
const editor = {
  getCurrentPageShapes: () => Object.entries(boxes).map(([id, [type]]) => ({ id, type })),
  getShapePageBounds: id => boxes[id][1],
}
const drawn = (area, requested = {}) => screenshotShapes(editor, area, requested).map(shape => shape.id)

test('a screenshot draws only what is in the requested area', () => {
  assert.deepEqual(drawn(boxes['shape:page-9'][1]), ['shape:page-9', 'shape:note-9'])
  assert.deepEqual(drawn(new Box(5000, 5000, 10, 10)), [])
})

test('requested shapes are drawn without the pages around them', () => {
  const everything = new Box(-1000, 0, 2000, 10000)
  assert.deepEqual(drawn(everything, { shapeTypes: ['fleet-chat'] }), ['shape:chat'])
  assert.deepEqual(drawn(everything, { shapeIds: ['shape:note-9'] }), ['shape:note-9'])
})
