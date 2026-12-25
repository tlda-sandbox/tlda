// Skip, 2026-12-15, in `dot-claude`: chats arranged while zooming ended up over
// the document. The HUD draws at the live camera whenever it renders, and the
// zoom handler runs a frame later. A redraw in between must not count the
// document's motion twice.
import assert from 'node:assert/strict'
import test from 'node:test'
import { rebaseFleetHudAnchorOnZoom } from '../src/overlays/fleet-hud-anchor.ts'
import { configureFleetHudOverlayLayer, createFleetHudWMCore, readFleetHudOverlayLayer } from '../src/wm/fleet-hud-layer.ts'

const DOCUMENT_EDGE = 0
const PANELS_END = -54

function gaps(cameras, { redraw, flowAxis = 'y' }) {
  const wm = createFleetHudWMCore()
  const across = flowAxis === 'y' ? 'x' : 'y'
  let baseCam = { x: 900, y: 900, z: 1 }
  let anchor = { panOffset: 900, cameraY: 900 }
  const draw = mainCamera => configureFleetHudOverlayLayer(wm, { ...anchor, mainCamera, baseCamera: baseCam, flowAxis })
  return cameras.map(cam => {
    if (redraw) draw(cam)
    if (cam.z !== baseCam.z) {
      anchor = rebaseFleetHudAnchorOnZoom({ flowAxis, anchor, baseCam, cam, docNear: DOCUMENT_EDGE })
      baseCam = cam
    }
    draw(cam)
    return (DOCUMENT_EDGE + cam[across]) * cam.z - PANELS_END - readFleetHudOverlayLayer(wm).camera[across]
  })
}

// Zoom out and back in about a point on screen, with a pan on the way.
let camera = { x: 900, y: 900, z: 1 }
const cameras = [0.8, 0.5, 0.5, 0.7, 1].map((z, step) => {
  const shift = 1200 / z - 1200 / camera.z + (step === 2 ? 300 : 0)
  return camera = { x: camera.x + shift, y: camera.y + shift, z }
})

for (const flowAxis of ['y', 'x']) {
  for (const redraw of [false, true]) {
    test(`zooming keeps the panels' gap (${flowAxis === 'y' ? 'paper' : 'deck'}, ${redraw ? 'with' : 'without'} a redraw)`, () => {
      for (const gap of gaps(cameras, { redraw, flowAxis })) assert.ok(Math.abs(gap - 54) < 1e-6, `gap is ${gap}`)
    })
  }
}
