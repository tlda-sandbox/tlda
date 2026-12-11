import assert from 'node:assert/strict'
import test from 'node:test'
import { createCanvasClipPanelPlan } from '../packages/tldraw-wm/src/canvas-clip-panel.ts'

// A Lean declaration as a viewer frames it, and the width it opened at.
const bounds = { x: 1200, y: 30000, w: 800, h: 900 }
const opened = 650
const plan = (panelWidth, zoom) => createCanvasClipPanelPlan({
  bounds, panelWidth, viewportHeight: 1289, maxHeightFraction: 0.5, minVisibleLines: 5, lineHeightEstimate: 20, zoom,
})

test('a held scale survives a resize: the same text size, more or less of the declaration', () => {
  const zoom = opened / bounds.w
  const before = plan(opened, zoom).camera
  for (const width of [900, 500, 300]) {
    const after = plan(width, zoom).camera
    assert.equal(after.z, before.z, `width ${width}: the reading scale stays ${before.z}`)
    assert.equal(after.x, before.x, `width ${width}: the declaration's left edge stays where it was`)
  }
  // On a real paper, 650 → 900 px refitted the declaration: 0.813 → 1.125.
  assert.ok(Math.abs(plan(900, zoom).camera.z - 0.8125) < 1e-9)
})

test('without a held scale the plan still fits the bounds to the panel width', () => {
  assert.equal(plan(opened).camera.z, opened / bounds.w)
  assert.equal(plan(900).camera.z, 900 / bounds.w)
})
