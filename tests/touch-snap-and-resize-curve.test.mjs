import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import {
  DEFAULT_TOUCH_RESIZE_BREAKOUT_PX,
  DEFAULT_TOUCH_RESIZE_CURVE,
  DEFAULT_TOUCH_RESIZE_RELOCK_PX,
  createTouchResizeHysteresisState,
  evaluateTouchResizeElasticPx,
  relockTouchResizeAxis,
  resolveStickyEdgeAxis,
  stepTouchResizeHysteresis,
  syncTouchResizeAxisOnGuideSnap,
} from '../packages/tldraw-wm/src/gesture-policy.ts'
import {
  completeFleetNudgeGuides,
  fleetNudgeGuidesForFeatures,
  resolveFleetTouchResizeNudge,
} from '../src/shapes/fleet-nudge-grid.ts'
import { CW, CH, buildLookup, toCanvas } from '../src/curveEditor.ts'
import { CurveEditor } from '../src/components/CurveEditor.tsx'

function rect(id, x, y, w, h) {
  return { id, left: x, right: x + w, top: y, bottom: y + h }
}

const ALL_EDGES = new Set(['left', 'right', 'top', 'bottom'])

function buildGrid(dragged, candidates) {
  return fleetNudgeGuidesForFeatures(
    completeFleetNudgeGuides(dragged, candidates),
    ALL_EDGES,
  )
}

test('4-edge touch resize snaps both top and bottom simultaneously and lights both guides', () => {
  const neighbor = rect('neighbor', 500, 100, 300, 400) // top=100, bottom=500
  const dragged = rect('dragged', 100, 108, 300, 384) // top=108 (+8), bottom=492 (-8)
  const grid = buildGrid(dragged, [neighbor])

  const res = resolveFleetTouchResizeNudge({
    dragged,
    candidates: [neighbor],
    grid,
    threshold: 16,
  })

  assert.equal(res.y, 100)
  assert.equal(res.h, 400)
  assert.equal(res.x, 100)
  assert.equal(res.w, 300)
  assert.equal(res.snapped.top, 100)
  assert.equal(res.snapped.bottom, 500)
  assert.equal(res.snapped.left, null)
  assert.equal(res.snapped.right, null)
  const takenFeatures = res.taken.map(m => `${m.feature}:${m.line}`).sort()
  assert.deepEqual(takenFeatures, ['bottom:500', 'top:100'])
})

test('4-edge touch resize snaps left, right, top, and bottom all at once', () => {
  const above = rect('above', 200, 0, 300, 80) // left=200, right=500
  const beside = rect('beside', 600, 120, 200, 360) // top=120, bottom=480
  const dragged = rect('dragged', 206, 114, 288, 372) // left=206, right=494, top=114, bottom=486
  const candidates = [above, beside]
  const grid = buildGrid(dragged, candidates)

  const res = resolveFleetTouchResizeNudge({
    dragged,
    candidates,
    grid,
    threshold: 16,
  })

  assert.equal(res.x, 200)
  assert.equal(res.w, 300)
  assert.equal(res.y, 120)
  assert.equal(res.h, 360)
  assert.deepEqual(res.snapped, { left: 200, right: 500, top: 120, bottom: 480 })
  assert.equal(res.taken.length, 4)
})

test('already-aligned edge (delta === 0) stays snapped and highlighted while opposite edge stretches', () => {
  const neighbor = rect('neighbor', 500, 100, 300, 400) // top=100, bottom=500
  const dragged = rect('dragged', 100, 100, 300, 392) // top ALREADY 100 (delta=0), bottom=492
  const grid = buildGrid(dragged, [neighbor])

  const res = resolveFleetTouchResizeNudge({
    dragged,
    candidates: [neighbor],
    grid,
    threshold: 16,
  })

  assert.equal(res.y, 100)
  assert.equal(res.h, 400)
  assert.equal(res.snapped.top, 100)
  assert.equal(res.snapped.bottom, 500)
  assert.deepEqual(res.taken.map(m => m.feature).sort(), ['bottom', 'top'])
})

test('4-edge touch resize refuses dual snap that would crush panel below minW/minH', () => {
  const thin = rect('thin', 500, 100, 300, 52) // top=100, bottom=152 (height 52 < minH 60)
  const dragged = rect('dragged', 100, 96, 300, 64) // raw top=96, bottom=160 (h=64); top d=+4, bottom d=-8
  const grid = buildGrid(dragged, [thin])

  const res = resolveFleetTouchResizeNudge({
    dragged,
    candidates: [thin],
    grid,
    threshold: 16,
    minW: 80,
    minH: 60,
  })

  // Closer edge (top, |delta|=4) wins giving h=160-100=60; bottom is refused because 152-100=52 < 60
  assert.equal(res.snapped.top, 100)
  assert.equal(res.snapped.bottom, null)
  assert.equal(res.h, 60)
})

test('sticky snapped-edge pivot holds top pinned while bottom stretches 400px, then breaks out smoothly past threshold', () => {
  // Top pinned at y=100 with top finger anchored at page y=140
  let pin = { pinnedStart: 100, pinnedEnd: null, pinFingerMin: 140, pinFingerMax: null }

  // Hold top finger at 140 (or slight 10px wobble) while stretching bottom 400px
  const stretched = resolveStickyEdgeAxis({
    ...pin,
    rawStart: -80, // naive center-pivot would have ripped top up to -80!
    rawSize: 600,
    fingerMin: 148, // 8px wobble <= 36px breakout
    fingerMax: 680,
    breakoutPage: 36,
    minSize: 60,
  })
  assert.equal(stretched.start, 100)
  assert.equal(stretched.size, 600)
  assert.equal(stretched.pinnedStart, 100)

  // Now pull top finger upward past breakout (140 -> 90, delta 50 > 36)
  const broken = resolveStickyEdgeAxis({
    ...stretched,
    rawStart: 50,
    rawSize: 650,
    fingerMin: 90,
    fingerMax: 680,
    breakoutPage: 36,
    minSize: 60,
  })
  assert.equal(broken.pinnedStart, null)
  assert.equal(broken.start, 50)
  assert.equal(broken.size, 650)
})

test('sticky snapped-edge pivot holds bottom pinned while top stretches upward', () => {
  const res = resolveStickyEdgeAxis({
    pinnedStart: null,
    pinnedEnd: 500,
    pinFingerMin: null,
    pinFingerMax: 460,
    rawStart: 220,
    rawSize: 380,
    fingerMin: 120,
    fingerMax: 465, // 5px wobble <= 36px
    breakoutPage: 36,
    minSize: 60,
  })
  assert.equal(res.start, 120)
  assert.equal(res.size, 380)
  assert.equal(res.start + res.size, 500)
  assert.equal(res.pinnedEnd, 500)
})

test('narrow initial finger spans (sx0 = 0, 4, 8, 12, 15px) produce exact 0px cross-axis stretch and 1:1 physical vertical match', () => {
  const curveFn = buildLookup(DEFAULT_TOUCH_RESIZE_CURVE.h1, DEFAULT_TOUCH_RESIZE_CURVE.h2)

  for (const sx0 of [0, 4, 8, 12, 15]) {
    const init = createTouchResizeHysteresisState({
      spanX: sx0,
      spanY: 120,
      w: 320,
      h: 240,
      x: 100,
      y: 100,
      midPageX: 260,
      midPageY: 220,
      initialFreeAxis: 'y',
    })

    // Hold top finger still (y=160) and drag bottom finger down +150px (280 -> 430)
    // with small accidental horizontal finger wobble (+10px)
    const stepped = stepTouchResizeHysteresis({
      state: init,
      spanX: sx0 + 10,
      spanY: 270, // +150px
      midPageX: 260,
      midPageY: 295, // midpoint moved +75px
      zoom: 1,
      breakoutPx: DEFAULT_TOUCH_RESIZE_BREAKOUT_PX,
      relockPx: DEFAULT_TOUCH_RESIZE_RELOCK_PX,
      curveFn,
    })

    // Exact 0px horizontal stretch (no <8 isotropic fallback, no 1/sx0 blow-up)
    assert.equal(stepped.w, 320, `sx0=${sx0} should keep exact w=320`)
    assert.equal(stepped.x, 100, `sx0=${sx0} should keep exact x=100`)
    assert.equal(stepped.lockedX, true)
    // Exact 1:1 physical vertical match: height grows +150, top edge stays at exact 100!
    assert.equal(stepped.h, 390)
    assert.equal(stepped.y, 100)
    assert.equal(stepped.lockedY, false)
  }
})

test('1:1 physical spread scales cleanly by zoom without aspect-ratio coupling', () => {
  const curveFn = buildLookup(DEFAULT_TOUCH_RESIZE_CURVE.h1, DEFAULT_TOUCH_RESIZE_CURVE.h2)
  const init = createTouchResizeHysteresisState({
    spanX: 100,
    spanY: 2,
    w: 300,
    h: 500,
    x: 50,
    y: 80,
    midPageX: 200,
    midPageY: 330,
    initialFreeAxis: 'x',
  })

  // Spread horizontally by +100 screen px at zoom=0.5 => +200 page units
  const stepped = stepTouchResizeHysteresis({
    state: init,
    spanX: 200,
    spanY: 6, // tiny vertical wobble
    midPageX: 300, // right finger moved +200 page units, left finger stationary => mid +100
    midPageY: 330,
    zoom: 0.5,
    breakoutPx: 64,
    relockPx: 56,
    curveFn,
  })

  assert.equal(stepped.w, 500)
  assert.equal(stepped.x, 50)
  assert.equal(stepped.h, 500)
  assert.equal(stepped.y, 80)
  assert.equal(stepped.lockedY, true)
})

test('2-state per-axis hysteresis: elastic pull -> discrete break -> 1:1 free (no flapping) -> quiet-perp zero-jump re-lock -> re-break', () => {
  const curveFn = buildLookup(DEFAULT_TOUCH_RESIZE_CURVE.h1, DEFAULT_TOUCH_RESIZE_CURVE.h2)
  const breakoutPx = 64
  const relockPx = 56

  // Start with Y free and X locked
  let state = createTouchResizeHysteresisState({
    spanX: 100,
    spanY: 120,
    w: 300,
    h: 240,
    x: 100,
    y: 100,
    midPageX: 250,
    midPageY: 220,
    initialFreeAxis: 'y',
  })

  // 1. Small X wobble (20px < 45% of 64px) produces exact 0px width change
  let r = stepTouchResizeHysteresis({
    state, spanX: 120, spanY: 160, midPageX: 250, midPageY: 220, zoom: 1, breakoutPx, relockPx, curveFn,
  })
  state = r.state
  assert.equal(r.lockedX, true)
  assert.equal(r.w, 300)

  // 2. Deeper X pull (52px < 64px) enters gentle elastic give while still locked
  r = stepTouchResizeHysteresis({
    state, spanX: 152, spanY: 160, midPageX: 250, midPageY: 220, zoom: 1, breakoutPx, relockPx, curveFn,
  })
  state = r.state
  assert.equal(r.lockedX, true)
  assert.ok(r.w > 300 && r.w < 320, `expected gentle elastic give, got w=${r.w}`)

  // 3. Pull X past breakout (100 -> 170, delta +70 >= 64): discrete BREAK to 1:1!
  r = stepTouchResizeHysteresis({
    state, spanX: 170, spanY: 160, midPageX: 250, midPageY: 220, zoom: 1, breakoutPx, relockPx, curveFn,
  })
  state = r.state
  assert.equal(r.brokeOutX, true)
  assert.equal(r.lockedX, false)
  assert.equal(r.w, 370) // exact 1:1

  // 4. True hysteresis: pull X back inside breakout (100 + 30 = 130): STAYS FREE 1:1 (no snap-back!)
  r = stepTouchResizeHysteresis({
    state, spanX: 130, spanY: 160, midPageX: 250, midPageY: 220, zoom: 1, breakoutPx, relockPx, curveFn,
  })
  state = r.state
  assert.equal(r.lockedX, false)
  assert.equal(r.w, 330) // exact 1:1, NOT snapped back to 300!

  // 5. Widen X back to 380 (spanX = 180)
  r = stepTouchResizeHysteresis({
    state, spanX: 180, spanY: 160, midPageX: 250, midPageY: 220, zoom: 1, breakoutPx, relockPx, curveFn,
  })
  state = r.state
  assert.equal(r.w, 380)
  assert.equal(r.lockedX, false)

  // 6. Now hold X quiet (with realistic +/-1px jitter) while spreading Y past relockPx (56px)
  const wBeforeRelock = r.w
  let relocked = false
  let spanY = 160
  for (let i = 1; i <= 7; i++) {
    spanY += 10 // +70px total vertical spread
    const jitterX = i % 2 === 0 ? 180 : 181 // +/-1px capacitive jitter
    r = stepTouchResizeHysteresis({
      state, spanX: jitterX, spanY, midPageX: 250, midPageY: 220, zoom: 1, breakoutPx, relockPx, curveFn,
    })
    state = r.state
    if (r.relockedX) {
      relocked = true
      // Zero visual jump at exact moment of re-lock
      assert.ok(Math.abs(r.w - (wBeforeRelock + (jitterX - 180))) < 1e-6)
      break
    }
  }
  assert.equal(relocked, true, 'X should re-lock after sustained quiet vertical spread')
  assert.equal(r.lockedX, true)
  const lockedW = r.w
  const lockedSpanX = state.x.anchorSpanPx

  // 7. Subsequent small X wobble (+18px) during continued Y stretch is absorbed completely!
  r = stepTouchResizeHysteresis({
    state, spanX: lockedSpanX + 18, spanY: spanY + 40, midPageX: 250, midPageY: 220, zoom: 1, breakoutPx, relockPx, curveFn,
  })
  state = r.state
  assert.equal(r.lockedX, true)
  assert.equal(r.w, lockedW, 're-locked X should absorb small wobble completely')

  // 8. Deliberately pull X again past breakout (+68px >= 64px): unlocks smoothly into 1:1!
  r = stepTouchResizeHysteresis({
    state, spanX: lockedSpanX + 68, spanY: spanY + 40, midPageX: 250, midPageY: 220, zoom: 1, breakoutPx, relockPx, curveFn,
  })
  assert.equal(r.brokeOutX, true)
  assert.equal(r.lockedX, false)
  assert.equal(r.w, lockedW + 68)
})

test('steady diagonal stretch does not falsely re-lock either axis', () => {
  const curveFn = buildLookup(DEFAULT_TOUCH_RESIZE_CURVE.h1, DEFAULT_TOUCH_RESIZE_CURVE.h2)
  let state = createTouchResizeHysteresisState({
    spanX: 100, spanY: 100, w: 300, h: 300, x: 50, y: 50, midPageX: 200, midPageY: 200, initialFreeAxis: 'y',
  })
  // Break X free first
  let r = stepTouchResizeHysteresis({
    state, spanX: 170, spanY: 170, midPageX: 200, midPageY: 200, zoom: 1, breakoutPx: 64, relockPx: 56, curveFn,
  })
  state = r.state
  assert.equal(r.lockedX, false)
  assert.equal(r.lockedY, false)

  // Continue steady 20-degree diagonal (+3px X, +9px Y per frame for 12 frames)
  for (let i = 1; i <= 12; i++) {
    r = stepTouchResizeHysteresis({
      state,
      spanX: 170 + i * 3,
      spanY: 170 + i * 9,
      midPageX: 200,
      midPageY: 200,
      zoom: 1,
      breakoutPx: 64,
      relockPx: 56,
      curveFn,
    })
    state = r.state
    assert.equal(r.lockedX, false, `X should stay free on diagonal frame ${i}`)
    assert.equal(r.lockedY, false, `Y should stay free on diagonal frame ${i}`)
  }
})

test('guide-snap re-lock seats axis at snapped geometry with zero jump and absorbs off-axis wobble', () => {
  const curveFn = buildLookup(DEFAULT_TOUCH_RESIZE_CURVE.h1, DEFAULT_TOUCH_RESIZE_CURVE.h2)
  let state = createTouchResizeHysteresisState({
    spanX: 100, spanY: 100, w: 300, h: 240, x: 100, y: 100, midPageX: 250, midPageY: 220, initialFreeAxis: 'x',
  })
  // Widen X to 400
  let r = stepTouchResizeHysteresis({
    state, spanX: 200, spanY: 100, midPageX: 300, midPageY: 220, zoom: 1, breakoutPx: 64, relockPx: 56, curveFn,
  })
  state = r.state
  assert.equal(r.w, 400)

  // Guide snap seats X at exact snapped (x=100, w=408)
  state = {
    ...state,
    x: relockTouchResizeAxis(200, 100, 100, 408, 300),
  }

  // Subsequent small X wobble (+15px) while pulling Y stays at exact snapped w=408, x=100
  r = stepTouchResizeHysteresis({
    state, spanX: 215, spanY: 180, midPageX: 300, midPageY: 220, zoom: 1, breakoutPx: 64, relockPx: 56, curveFn,
  })
  assert.equal(r.lockedX, true)
  assert.equal(r.w, 408)
  assert.equal(r.x, 100)
})

test('single-edge snap keeps axis 1:1 free while stretching opposite edge, then locks when both top and bottom match', () => {
  const curveFn = buildLookup(DEFAULT_TOUCH_RESIZE_CURVE.h1, DEFAULT_TOUCH_RESIZE_CURVE.h2)
  // Stretching Y freely (lockedY=false)
  let state = createTouchResizeHysteresisState({
    spanX: 80, spanY: 120, w: 300, h: 200, x: 100, y: 106, midPageX: 250, midPageY: 206, initialFreeAxis: 'y',
  })

  // Step 1: top snaps to 100 (bottom not snapped yet; resolved y=100, h=206)
  state = {
    ...state,
    y: syncTouchResizeAxisOnGuideSnap({
      axis: state.y,
      prevStartSnapped: null,
      prevEndSnapped: null,
      startSnapped: 100,
      endSnapped: null,
      spanPx: 120,
      perpSpanPx: 80,
      resolvedStartPage: 100,
      resolvedSizePage: 206,
      midPage: 206,
    }),
  }
  assert.equal(state.y.locked, false, 'single-edge top snap must NOT lock Y into breakout deadzone')

  // Step 2: keep pulling bottom finger down by +20px (well below 64px breakout!) —
  // must stretch 1:1 immediately with zero deadzone and zero step!
  let r = stepTouchResizeHysteresis({
    state, spanX: 80, spanY: 140, midPageX: 250, midPageY: 216, zoom: 1, breakoutPx: 64, relockPx: 56, curveFn,
  })
  state = r.state
  assert.equal(r.lockedY, false)
  assert.equal(r.y, 100)
  assert.equal(r.h, 226) // exact 206 + 20, zero deadzone!

  // Step 3: pull further until bottom matches neighbor bottom at 500 (y=100, h=400, BOTH edges snapped)
  r = stepTouchResizeHysteresis({
    state, spanX: 80, spanY: 314, midPageX: 250, midPageY: 303, zoom: 1, breakoutPx: 64, relockPx: 56, curveFn,
  })
  state = {
    ...r.state,
    y: syncTouchResizeAxisOnGuideSnap({
      axis: r.state.y,
      prevStartSnapped: 100,
      prevEndSnapped: null,
      startSnapped: 100,
      endSnapped: 500,
      spanPx: 314,
      perpSpanPx: 80,
      resolvedStartPage: 100,
      resolvedSizePage: 400,
      midPage: 303,
    }),
  }
  assert.equal(state.y.locked, true, 'dual top+bottom snap must lock Y rock-solid')

  // Step 4: small +15px Y wobble after dual snap is absorbed completely
  r = stepTouchResizeHysteresis({
    state, spanX: 80, spanY: 329, midPageX: 250, midPageY: 303, zoom: 1, breakoutPx: 64, relockPx: 56, curveFn,
  })
  assert.equal(r.lockedY, true)
  assert.equal(r.h, 400)
})

test('evaluateTouchResizeElasticPx clamps non-finite/out-of-range outputs cleanly', () => {
  assert.equal(evaluateTouchResizeElasticPx(0, 64, () => 0.5), 0)
  assert.equal(evaluateTouchResizeElasticPx(32, 64, () => -0.5), 0)
  assert.equal(evaluateTouchResizeElasticPx(32, 64, () => 1.8), 64)
  assert.equal(evaluateTouchResizeElasticPx(-32, 64, () => 0.25), -16)
})

test('CurveEditor handles touch PointerEvents and syncs external value resets', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  const prev = {
    React: globalThis.React,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Event: globalThis.Event,
    PointerEvent: globalThis.PointerEvent,
  }
  // JSDOM lacks PointerEvent by default; provide a lightweight MouseEvent-derived shim.
  class FakePointerEvent extends dom.window.MouseEvent {
    constructor(type, init = {}) {
      super(type, init)
      this.pointerId = init.pointerId ?? 1
      this.pointerType = init.pointerType ?? 'touch'
    }
  }
  Object.assign(globalThis, {
    React,
    IS_REACT_ACT_ENVIRONMENT: true,
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    PointerEvent: FakePointerEvent,
  })
  // Stub 2D canvas context in JSDOM
  dom.window.HTMLCanvasElement.prototype.getContext = () => ({
    clearRect() {},
    fillRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    arc() {},
    fill() {},
    setLineDash() {},
    fillText() {},
  })

  try {
    const container = dom.window.document.getElementById('root')
    const root = createRoot(container)
    const changes = []
    const initial = { h1: { x: 0.45, y: 0 }, h2: { x: 0.85, y: 0.15 } }
    const opts = { yMin: 0, yMax: 1, clampY: true }

    await act(async () => {
      root.render(React.createElement(CurveEditor, {
        value: initial,
        onChange: h => changes.push(h),
        yMin: 0,
        yMax: 1,
        clampY: true,
        ariaLabel: 'Touch resize elastic curve',
      }))
    })

    const canvas = container.querySelector('canvas[aria-label="Touch resize elastic curve"]')
    assert.ok(canvas)
    assert.equal(canvas.style.touchAction, 'none')
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: CW, height: CH, right: CW, bottom: CH })

    const [h1x, h1y] = toCanvas(initial.h1.x, initial.h1.y, opts)
    const [targetX, targetY] = toCanvas(0.25, 0.5, opts)

    await act(async () => {
      canvas.dispatchEvent(new FakePointerEvent('pointerdown', {
        bubbles: true, cancelable: true, clientX: h1x, clientY: h1y, pointerId: 7, pointerType: 'touch',
      }))
      canvas.dispatchEvent(new FakePointerEvent('pointermove', {
        bubbles: true, cancelable: true, clientX: targetX, clientY: targetY, pointerId: 7, pointerType: 'touch',
      }))
      canvas.dispatchEvent(new FakePointerEvent('pointerup', {
        bubbles: true, cancelable: true, clientX: targetX, clientY: targetY, pointerId: 7, pointerType: 'touch',
      }))
    })

    assert.ok(changes.length >= 1, 'touch pointer drag should invoke onChange')
    const latest = changes[changes.length - 1]
    assert.ok(Math.abs(latest.h1.x - 0.25) < 0.03, `expected h1.x ~0.25, got ${latest.h1.x}`)
    assert.ok(Math.abs(latest.h1.y - 0.5) < 0.05, `expected h1.y ~0.5, got ${latest.h1.y}`)

    // Parent commits dragged value, then Reset prop syncs data attributes back to initial
    await act(async () => {
      root.render(React.createElement(CurveEditor, {
        value: latest,
        onChange: h => changes.push(h),
        yMin: 0,
        yMax: 1,
        clampY: true,
        ariaLabel: 'Touch resize elastic curve',
      }))
    })
    await act(async () => {
      root.render(React.createElement(CurveEditor, {
        value: { h1: { x: 0.45, y: 0 }, h2: { x: 0.85, y: 0.15 } },
        onChange: h => changes.push(h),
        yMin: 0,
        yMax: 1,
        clampY: true,
        ariaLabel: 'Touch resize elastic curve',
      }))
    })
    assert.equal(canvas.getAttribute('data-curve-h1'), '0.450,0.000')

    await act(async () => { root.unmount() })
  } finally {
    Object.assign(globalThis, prev)
    dom.window.close()
  }
})
