import test from 'node:test'
import assert from 'node:assert/strict'
import { computeFleetHudDefaultAnchor, fleetHudAnchorForPersistence, fleetHudDeckCameraY, fleetHudMarginCameras, fleetHudMarginOffsets, translateFleetHudAnchorForDocumentWrap, translateFleetHudMarginOffsets } from '../src/overlays/fleet-hud-anchor.ts'
import { readFleetHudMarginOffsets } from '../src/overlays/fleet-hud-anchor-rule.ts'

// Measured on the deployed build at 1470x866, project rc-anchored-list-probe.
// A paper flows down, so marginAxis is 'x' and the layout rides in the side margin.
const FLOW = 'y'
const SCREEN_PAD = 24
const MARGIN_GAP = 56
const DOC_NEAR_SCREEN = 335       // document's left edge, projected to screen

// Each layout's own bounding box, and the far edge of its NEAR-margin group.
// For everything that lives in one margin those are the same number, which is
// the property this file exists to pin down.
const LAYOUTS = {
  'single-chat':  { bounds: { x: -652, y: 100, w: 616, h: 606 }, nearMarginFarEdge: -36 },
  'two-chat':     { bounds: { x: -652, y: 100, w: 616, h: 606 }, nearMarginFarEdge: -36 },
  '3-col':        { bounds: { x: -1156, y: 100, w: 1120, h: 606 }, nearMarginFarEdge: -36 },
  '2x2':          { bounds: { x: -1156, y: 100, w: 1120, h: 606 }, nearMarginFarEdge: -36 },
  'big-chat':     { bounds: { x: -1146, y: 100, w: 1110, h: 606 }, nearMarginFarEdge: -36 },
}

// both-margins is the only variant that straddles: its source editor sits past
// the document, so the bounding box's far edge (1291) is on the FAR side while
// the near margin ends at -36 like everything else.
const BOTH_MARGINS = { bounds: { x: -995, y: 100, w: 2286, h: 606 }, nearMarginFarEdge: -36 }

const anchor = (o) => computeFleetHudDefaultAnchor({
  docNearScreen: DOC_NEAR_SCREEN, flowAxis: FLOW, screenPad: SCREEN_PAD, marginGap: MARGIN_GAP, ...o,
})

test('single-margin layouts are bit-identical with and without the near-margin edge', () => {
  for (const [name, layout] of Object.entries(LAYOUTS)) {
    const before = anchor({ bounds: layout.bounds })
    const after = anchor(layout)
    assert.deepEqual(after, before, `${name} moved; the near-margin definition is wrong`)
  }
})

test('both-margins stops anchoring on its far-margin editor', () => {
  const before = anchor({ bounds: BOTH_MARGINS.bounds })
  const after = anchor(BOTH_MARGINS)
  assert.notDeepEqual(after, before, 'both-margins did not change; the fix did nothing')

  // The whole arrangement was pushed into the near margin by exactly the span
  // that lives on the far side of the document.
  const farSideSpan = (BOTH_MARGINS.bounds.x + BOTH_MARGINS.bounds.w) - BOTH_MARGINS.nearMarginFarEdge
  assert.equal(after.panOffset - before.panOffset, farSideSpan)
  assert.equal(farSideSpan, 1327)
})

test('both-margins now lands where the single-margin layouts do', () => {
  // Same near margin, same document: the near edge must be placed identically
  // no matter what the layout does on the far side.
  assert.equal(anchor(BOTH_MARGINS).panOffset, anchor(LAYOUTS['3-col']).panOffset)
})

test('omitting the near-margin edge preserves the old behaviour exactly', () => {
  const b = { x: -1156, y: 100, w: 1120, h: 606 }
  assert.equal(anchor({ bounds: b }).panOffset, DOC_NEAR_SCREEN - MARGIN_GAP - (b.x + b.w))
})

test('a paper persists document-following x without contaminating screen-fixed y', () => {
  assert.deepEqual(fleetHudAnchorForPersistence({
    flowAxis: 'y',
    baseAnchor: { panOffset: 100, cameraY: 936 },
    effectiveAnchor: { panOffset: 427, cameraY: -3262 },
  }), { panOffset: 427, cameraY: 936 })
})

test('a deck persists document-following y without contaminating screen-fixed x', () => {
  assert.deepEqual(fleetHudAnchorForPersistence({
    flowAxis: 'x',
    baseAnchor: { panOffset: 80, cameraY: 100 },
    effectiveAnchor: { panOffset: -4118, cameraY: 512 },
  }), { panOffset: 80, cameraY: 512 })
})

test('a paper document-root jump cannot move the HUD above the screen', () => {
  const base = { panOffset: 25627, cameraY: 936 }
  assert.deepEqual(translateFleetHudAnchorForDocumentWrap({
    flowAxis: 'y',
    baseAnchor: base,
    dx: 0,
    dy: 1513.4275911680796,
  }), base)
})

test('both HUD margins keep their pixel gaps as the paper zooms and Lean opens', () => {
  const edges = { left: 200, right: 900 }
  const offsets = fleetHudMarginOffsets({
    leftCamera: 0, rightPanelStart: 920, edges, paperRight: 900, defaultGap: 20, positioned: false,
  })
  const restored = readFleetHudMarginOffsets({ marginOffsets: offsets })
  for (const projected of [edges, { left: 120, right: 1040 }, { left: 120, right: 1570 }]) {
    const cameras = fleetHudMarginCameras(projected, restored)
    assert.equal(projected.left - (180 + cameras.left), 20)
    assert.equal(920 + cameras.right - projected.right, 20)
    assert.equal(885 + cameras.right - projected.right, -15, 'an inward drag may overlap the document')
  }
})

test('a legacy right group overlapping just Lean starts outside the column', () => {
  const edges = { left: 200, right: 1300 }
  const offsets = fleetHudMarginOffsets({
    leftCamera: 0, rightPanelStart: 920, edges, paperRight: 900, defaultGap: 20, positioned: true,
  })
  assert.deepEqual(fleetHudMarginCameras(edges, offsets), { left: 0, right: 400 })
})

test('wrapping around a wider document preserves both gaps at reading zoom', () => {
  const source = { left: 160, right: 800 }
  const target = { left: 160, right: 1120 }
  const moved = { left: 1000, right: 1400 }
  const offsets = translateFleetHudMarginOffsets({ left: -source.left, right: -source.right }, moved)
  const cameras = fleetHudMarginCameras(target, offsets)
  assert.equal(target.left - (140 + moved.left + cameras.left), 20)
  assert.equal(820 + moved.right + cameras.right - target.right, 20)
})

test('panels on one side keep their distance from the page at any zoom', () => {
  const offsets = fleetHudMarginOffsets({ leftCamera: 1000, leftPanelEnd: -700, rightPanelStart: Infinity,
    edges: { left: 354, right: 1154 }, paperRight: 1154, defaultGap: 54, positioned: true })
  for (const edges of [{ left: 354, right: 1154 }, { left: -200, right: 280 }, { left: 900, right: 2500 }]) {
    assert.equal(edges.left - (fleetHudMarginCameras(edges, offsets).left - 700), 54)
  }
})

test('an old bare-pixel position that would cover the page starts again beside it', () => {
  const at = leftCamera => fleetHudMarginOffsets({ leftCamera, leftPanelEnd: -700, rightPanelStart: Infinity,
    edges: { left: 354, right: 1154 }, paperRight: 1154, defaultGap: 54, positioned: true }).left
  assert.equal(at(1324), -54 + 700, 'it was 270 px over the page')
  assert.equal(at(950), 950 - 354, 'one that was clear of the page stays where it was')
})

test('a deck puts its panels back at their distance from the slides', () => {
  const place = (deckTop, savedGap) => fleetHudDeckCameraY({ cameraY: 1500, savedGap, deckTop, panelsEnd: -1000, defaultGap: 54 })
  assert.equal(place(600, 900), 1500)
  assert.equal(place(100, 900), 1000)
  assert.equal(place(100, null), 100 - 54 + 1000, 'an old position that would cover the slides starts again above them')
  assert.equal(place(600, null), 1500)
})
