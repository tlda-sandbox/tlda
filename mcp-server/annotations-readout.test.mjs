import assert from 'node:assert/strict'
import test from 'node:test'
import {
  extractRichTextPlain,
  shapePlainText,
  formatDrawnAnnotation,
  formatCropBounds,
  getArrowEndpoints,
  getFrameBBox,
  getLineBBox,
  getTextBBox,
  isHiddenSystemShape,
} from './format-annotation.mjs'

test('extractRichTextPlain and shapePlainText read tldraw 5.2 richText and preserve legacy text', () => {
  const rich = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'first line' }, { type: 'hardBreak' }, { type: 'text', text: 'second line' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'third line' }] },
    ],
  }
  assert.equal(extractRichTextPlain(rich), 'first line\nsecond line\nthird line')
  assert.equal(shapePlainText({ richText: rich }), 'first line\nsecond line\nthird line')
  assert.equal(shapePlainText({ text: 'legacy', richText: rich }), 'legacy')
  assert.equal(shapePlainText({ text: '', richText: rich }), 'first line\nsecond line\nthird line')
})

test('formatDrawnAnnotation preserves gesture, rendered, transcription, arrow endpoints, labels, and crop bounds', () => {
  const arrow = formatDrawnAnnotation({
    annotationType: 'arrow',
    color: 'blue',
    sortLine: 120,
    label: shapePlainText({ richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'check bound' }] }] } }),
    startPage: 2,
    endPage: 2,
    startLines: [{ line: 120, content: 'Assumption A' }],
    endLines: [{ line: 145, content: 'Lemma B' }],
    rendered: 'A implies B',
    crop: formatCropBounds({ minX: 100.4, minY: 200.2, maxX: 180.6, maxY: 320.7 }),
  })
  assert.match(arrow, /\[arrow\] blue L120/)
  assert.match(arrow, /label: "check bound"/)
  assert.match(arrow, /from: page 2, L120 "Assumption A"/)
  assert.match(arrow, /to: page 2, L145 "Lemma B"/)
  assert.match(arrow, /rendered: "A implies B"/)
  assert.match(arrow, /crop: \(100, 200, 80, 121\)/)

  const pen = formatDrawnAnnotation({
    annotationType: 'pen',
    color: 'red',
    gesture: 'circle',
    sortLine: 44,
    transcription: 'x_i = y_i',
    rendered: 'x_i = y_i',
    lines: [{ line: 44, content: 'define x_i = y_i' }],
    bbox: { minX: 50, minY: 60, maxX: 90, maxY: 100 },
  })
  assert.match(pen, /\[pen\] red circle L44/)
  assert.match(pen, /transcription: "x_i = y_i"/)
  assert.match(pen, /rendered: "x_i = y_i"/)
  assert.match(pen, /crop: \(50, 60, 40, 40\)/)

  const frame = formatDrawnAnnotation({
    annotationType: 'frame',
    color: 'grey',
    label: 'Lemma 2 sketch',
    page: 3,
    bbox: getFrameBBox({ x: 10, y: 20, props: { w: 300, h: 200 } }),
  })
  assert.match(frame, /\[frame\] grey p3/)
  assert.match(frame, /label: "Lemma 2 sketch"/)
  assert.match(frame, /crop: \(10, 20, 300, 200\)/)

  assert.deepEqual(getArrowEndpoints({ x: 10, y: 20, props: { start: { x: 0, y: 0 }, end: { x: 50, y: 80 } } }), {
    start: { x: 10, y: 20 },
    end: { x: 60, y: 100 },
  })
  assert.deepEqual(getLineBBox({ x: 5, y: 10, props: { handles: { a: { x: 0, y: 0 }, b: null, c: { x: 40, y: 30 } } } }), {
    minX: 5, minY: 10, maxX: 45, maxY: 40,
  })
  assert.ok(getTextBBox({ x: 0, y: 0, props: { w: 120, size: 'm', richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }] } } }).maxY > 0)
  assert.equal(isHiddenSystemShape({ id: 'shape:wm-project-layer-model', type: 'geo', meta: {} }), true)
  assert.equal(isHiddenSystemShape({ id: 'shape:other', type: 'geo', meta: { wmLayerModel: { version: 1 } } }), true)
  assert.equal(isHiddenSystemShape({ id: 'shape:fleet-hud-anchor', type: 'geo', meta: {} }), true)
  assert.equal(isHiddenSystemShape({ id: 'shape:fleet-hud-anchor--skip--dev1', type: 'geo', meta: {} }), true)
  assert.equal(isHiddenSystemShape({ id: 'shape:user1', type: 'geo', meta: {} }), false)
})
