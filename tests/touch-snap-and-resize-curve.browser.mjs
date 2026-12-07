// Run after `npx vite build` with: node --import tsx --test tests/touch-snap-and-resize-curve.browser.mjs
// Real-app Chromium tablet (hasTouch: true) verification of:
// 1. 2-finger touch move + resize snaps BOTH top and bottom edges to a neighbor
//    panel simultaneously (lighting both capture guides) while sticky snapped-edge
//    pivot prevents center-pivot drift from ripping the top edge off its guide.
// 2. Narrow vertical (sx0 = 4px) and horizontal (sy0 = 4px) 2-finger pinches
//    produce exact 0px cross-axis stretch and 1:1 physical finger tracking.
// 3. 2-state per-axis hysteresis in the real HUD: pulling locked off-axis past
//    breakout unlocks 1:1, pulling back stays free, and sustained quiet
//    perpendicular spread re-locks the axis with zero jump and absorbs wobble.
// 4. Settings -> Devices & System -> Touch resize stickiness: pointer/touch
//    CurveEditor drag, Breakout & Re-lock sliders, and Reset default.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { TLSocketRoom } from '@tldraw/sync-core'
import { syncSchema } from '../server/lib/sync-rooms.mjs'
import { CW, CH, toCanvas } from '../src/curveEditor.ts'

const actor = { id: 'fleet:skip', name: 'skip', friendly_name: 'skip', human: true }
const pm = {
  id: 'fleet:pm',
  name: 'app-pm-ix',
  friendly_name: 'app-pm-ix',
  harness: 'claude',
  runtime_status: { kind: 'ai', status: 'awake' },
}

async function openTabletTouchResizeScenario(t) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const context = await browser.newContext({
    viewport: { width: 1180, height: 820 },
    hasTouch: true,
    isMobile: true,
    colorScheme: 'light',
    userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-X910) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  })
  const page = await context.newPage()
  const room = new TLSocketRoom({ schema: syncSchema })
  t.after(async () => { await context.close(); await browser.close(); room.close() })
  page.setDefaultTimeout(10000)

  const origin = 'http://touch-resize.test'
  const endpoint = { http: origin, ws: 'ws://touch-resize.test' }
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const config = { name: 'touchresize', database: endpoint, store: endpoint, basePath: '/', pages: 'store', licenseKey: '' }
  const index = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(
    /window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>',
  )
  const entry = { name: 'touchresize', pages: 1, format: 'svg', buildStatus: 'success', mainFile: 'sample.tex', targets: [{ texBase: 'sample', pages: 1 }] }

  await page.routeWebSocket('**/*', ws => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-touchresize') {
      room.handleSocketConnect({ sessionId: 'touchresize', socket: { readyState: 1, send: d => ws.send(d), close: () => ws.close() } })
      ws.onMessage(d => room.handleSocketMessage('touchresize', String(d)))
      ws.onClose(() => room.handleSocketClose('touchresize'))
    } else if (path === '/ws/fleet') {
      ws.onMessage(raw => {
        const msg = JSON.parse(raw)
        if (!msg.id) return
        const responses = {
          login: actor,
          register: { agent: actor },
          'agents-page': { agents: [actor, pm] },
        }
        ws.send(JSON.stringify({ id: msg.id, result: responses[msg.type] || {} }))
      })
    } else {
      ws.close()
    }
  })

  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname.replace('/docs/touchresize/', '/')
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: index })
    if (path === '/api/projects') return route.fulfill({ json: { projects: [entry] } })
    if (path === '/api/projects/touchresize') return route.fulfill({ json: entry })
    if (path === '/manifest.json') return route.fulfill({ json: { documents: { touchresize: entry } } })
    if (path === '/page-info.json' || path === '/document-manifest.json') {
      return route.fulfill({ json: { source: { format: 'latex', root: 'sample.tex' }, document: { format: 'pdf' }, view: { kind: 'svg-pages' }, pages: [{ file: 'sample.svg', width: 620, height: 860 }] } })
    }
    if (path === '/sample.svg') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860"/>' })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents: [actor, pm] } })
    if (path === '/api/fleet/prefs') {
      return route.fulfill({ json: {} })
    }
    const asset = resolve(dist, '.' + path)
    if (path.startsWith('/assets/') && asset.startsWith(dist + sep)) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })

  await page.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'device-tablet')
    localStorage.setItem('fleet-hud-expanded', '1')
    localStorage.setItem('tlda-theme-family', '')
    localStorage.setItem('tlda-color-scheme', 'light')
  })

  await page.goto(origin + '/?project=touchresize&pw=1&name=skip')
  await page.waitForFunction(() => {
    try { return !!(window.__tldraw_editor__ && window.__tldaCameraRestoredAt && window.__tldraw_editor__.getViewport('wm:fleet-hud')) } catch { return false }
  })

  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    const existing = editor.getCurrentPageShapes().filter(s => s.type.startsWith('fleet-')).map(s => s.id)
    if (existing.length) editor.deleteShapes(existing)
    const hudCam = editor.getViewport('wm:fleet-hud').camera
    const baseX = -hudCam.x + 120 / hudCam.z
    const baseY = -hudCam.y + 80 / hudCam.z
    // Neighbor reference panel: tall panel whose top & bottom we will match simultaneously.
    editor.createShape({
      id: 'shape:neighbor',
      type: 'fleet-chat',
      x: baseX + 420 / hudCam.z,
      y: baseY,
      props: {
        w: 300 / hudCam.z,
        h: 440 / hudCam.z,
        deviceId: 'device-tablet',
        userId: 'fleet:skip',
        filter: [],
      },
    })
    // Target panel: starts 70px below neighbor top and shorter (220px tall).
    editor.createShape({
      id: 'shape:target',
      type: 'fleet-chat',
      x: baseX,
      y: baseY + 70 / hudCam.z,
      props: {
        w: 300 / hudCam.z,
        h: 220 / hudCam.z,
        deviceId: 'device-tablet',
        userId: 'fleet:skip',
        filter: [],
      },
    })
  })

  const targetEl = page.locator('.fleet-hud-wrap [data-shape-id="shape:target"]').first()
  await targetEl.waitFor({ state: 'visible' })
  await page.waitForTimeout(250)

  // Ensure both panels sit visibly inside the 1180x820 viewport after HUD camera settles.
  const initialBox = await targetEl.boundingBox()
  if (initialBox && (initialBox.x < 40 || initialBox.x > 600 || initialBox.y < 60 || initialBox.y > 400)) {
    await page.evaluate(({ dxScreen, dyScreen }) => {
      const editor = window.__tldraw_editor__
      const z = editor.getViewport('wm:fleet-hud')?.camera?.z || 1
      for (const id of ['shape:neighbor', 'shape:target']) {
        const s = editor.getShape(id)
        if (!s) continue
        editor.updateShape({ id: s.id, type: s.type, x: s.x + dxScreen / z, y: s.y + dyScreen / z })
      }
    }, { dxScreen: 120 - initialBox.x, dyScreen: 150 - initialBox.y })
    await page.waitForTimeout(200)
  }

  const cdp = await context.newCDPSession(page)
  return { page, context, cdp, targetEl }
}

async function readShape(page, id) {
  return page.evaluate((shapeId) => {
    const s = window.__tldraw_editor__.getShape(shapeId)
    return { x: s.x, y: s.y, w: s.props.w, h: s.props.h }
  }, id)
}

async function readHudZoom(page) {
  return page.evaluate(() => window.__tldraw_editor__.getViewport('wm:fleet-hud').camera.z || 1)
}

test('tablet 2-finger resize: dual top+bottom snapping with sticky pivot, zero cross-axis narrow-pinch drift, hysteresis re-lock, and touch CurveEditor in Settings', async (t) => {
  const { page, cdp, targetEl } = await openTabletTouchResizeScenario(t)

  const z = await readHudZoom(page)
  const neighbor = await readShape(page, 'shape:neighbor')
  const before = await readShape(page, 'shape:target')
  const rect = await targetEl.boundingBox()
  assert.ok(rect && rect.width > 100 && rect.height > 100)

  // 1. Move target up 70px to snap its TOP to neighbor's top, then hold top finger
  //    steady and pull bottom finger down 220px to snap its BOTTOM to neighbor's bottom
  //    in ONE continuous 2-finger gesture (narrow sx0 = 4px!).
  const f1x = Math.round(rect.x + rect.width / 2 - 2)
  const f2x = Math.round(rect.x + rect.width / 2 + 2) // sx0 = 4px (< 8!)
  const f1y0 = Math.round(rect.y + 45)
  const f2y0 = Math.round(rect.y + 165)

  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: f1x, y: f1y0, id: 1 }, { x: f2x, y: f2y0, id: 2 }],
  })
  // Phase A: move both fingers up 70px so target.y snaps cleanly to neighbor.y
  for (let i = 1; i <= 7; i++) {
    const dy = -i * 10
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: f1x, y: f1y0 + dy, id: 1 }, { x: f2x, y: f2y0 + dy, id: 2 }],
    })
    await page.waitForTimeout(16)
  }
  const afterMove = await readShape(page, 'shape:target')
  assert.ok(Math.abs(afterMove.y - neighbor.y) < 1 / z, `top should snap to neighbor.y (${afterMove.y} vs ${neighbor.y})`)

  // Phase B: hold top finger fixed at f1y0 - 70 and stretch bottom finger down
  // enough to cross RESIZE_LOCK_AFTER_MOVE (64px) + 220px height delta = ~284px,
  // with slight horizontal wobble (+6px) that must NOT stretch width!
  const f1yPinned = f1y0 - 70
  const f2yStart = f2y0 - 70
  for (let i = 1; i <= 18; i++) {
    const stretch = Math.round((i / 18) * 284)
    const wobbleX = i % 2 === 0 ? 4 : -2
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: f1x, y: f1yPinned, id: 1 },
        { x: f2x + wobbleX, y: f2yStart + stretch, id: 2 },
      ],
    })
    await page.waitForTimeout(16)
  }

  // While fingers are still down: verify BOTH capture guides are lit!
  const captureGuides = await page.evaluate(() => {
    const els = Array.from(document.querySelectorAll('.fleet-nudge-guide.fleet-nudge-guide--capture'))
    return els.map(el => ({
      top: el.getBoundingClientRect().top,
      width: el.getBoundingClientRect().width,
      height: el.getBoundingClientRect().height,
    }))
  })
  const horizontalCaptureGuides = captureGuides.filter(g => g.width > g.height)
  const distinctYs = [...new Set(horizontalCaptureGuides.map(g => Math.round(g.top / 4) * 4))]
  assert.ok(
    distinctYs.length >= 2,
    `expected at least 2 distinct horizontal capture guides (top + bottom), got ${JSON.stringify(captureGuides)}`,
  )

  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await page.waitForTimeout(200)

  const afterDualSnap = await readShape(page, 'shape:target')
  assert.ok(
    Math.abs(afterDualSnap.y - neighbor.y) < 1 / z,
    `sticky pivot must hold top pinned at neighbor.y (${afterDualSnap.y} vs ${neighbor.y})`,
  )
  assert.ok(
    Math.abs((afterDualSnap.y + afterDualSnap.h) - (neighbor.y + neighbor.h)) < 1 / z,
    `bottom must snap to neighbor bottom (${afterDualSnap.y + afterDualSnap.h} vs ${neighbor.y + neighbor.h})`,
  )
  assert.ok(
    Math.abs(afterDualSnap.w - before.w) < 0.5 / z,
    `narrow vertical pinch (sx0=4) must have 0px cross-axis width drift (${afterDualSnap.w} vs ${before.w})`,
  )

  // 2. Pure horizontal narrow pinch (sy0 = 4px) away from neighbor: exact 0px height drift
  //    and ~1:1 width increase, followed by breakout + mid-gesture re-lock check!
  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    const z = editor.getViewport('wm:fleet-hud')?.camera?.z || 1
    editor.deleteShapes(['shape:neighbor'])
    const target = editor.getShape('shape:target')
    editor.updateShape({
      id: 'shape:target',
      type: 'fleet-chat',
      x: target.x,
      y: target.y + 60 / z,
      props: { w: 300 / z, h: 240 / z },
    })
  })
  await page.waitForTimeout(200)
  const rect2 = await targetEl.boundingBox()
  const start2 = await readShape(page, 'shape:target')

  const hF1x = Math.round(rect2.x + 70)
  const hF2x = Math.round(rect2.x + 210)
  const hF1y = Math.round(rect2.y + rect2.height / 2 - 2)
  const hF2y = Math.round(rect2.y + rect2.height / 2 + 2) // sy0 = 4px (< 8!)

  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: hF1x, y: hF1y, id: 10 }, { x: hF2x, y: hF2y, id: 11 }],
  })
  // Spread horizontally by +120px with small vertical wobble (+8px)
  for (let i = 1; i <= 10; i++) {
    const dx = Math.round((i / 10) * 120)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: hF1x, y: hF1y, id: 10 },
        { x: hF2x + dx, y: hF2y + (i <= 5 ? i : 10 - i), id: 11 },
      ],
    })
    await page.waitForTimeout(16)
  }
  const afterHoriz = await readShape(page, 'shape:target')
  assert.ok(
    Math.abs(afterHoriz.h - start2.h) < 0.5 / z,
    `narrow horizontal pinch (sy0=4) must produce 0px vertical stretch (${afterHoriz.h} vs ${start2.h})`,
  )
  assert.ok(
    Math.abs((afterHoriz.w - start2.w) * z - 120) < 8,
    `horizontal spread should match fingers 1:1 (~120px), got ${(afterHoriz.w - start2.w) * z}`,
  )

  // Now pull Y past breakout (+90px > 64px default) to unlock Y, then hold Y quiet
  // while spreading X another +80px so Y re-locks with zero jump and absorbs +14px Y wobble!
  for (let i = 1; i <= 9; i++) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: hF1x, y: hF1y, id: 10 },
        { x: hF2x + 120, y: hF2y + i * 10, id: 11 },
      ],
    })
    await page.waitForTimeout(16)
  }
  await page.waitForTimeout(120) // allow 80ms break-out settle animation to finish
  const afterYBreak = await readShape(page, 'shape:target')
  assert.ok(
    (afterYBreak.h - start2.h) * z >= 75,
    `pulling Y past breakout should unlock Y into 1:1 tracking (dH=${(afterYBreak.h - start2.h) * z})`,
  )

  // Hold Y steady at hF2y + 90 while spreading X by +80px (> 56px re-lock travel)
  for (let i = 1; i <= 8; i++) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: hF1x, y: hF1y, id: 10 },
        { x: hF2x + 120 + i * 10, y: hF2y + 90, id: 11 },
      ],
    })
    await page.waitForTimeout(16)
  }
  const afterYRelock = await readShape(page, 'shape:target')
  // Small +14px Y wobble should now be completely absorbed by re-locked Y!
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [
      { x: hF1x, y: hF1y, id: 10 },
      { x: hF2x + 210, y: hF2y + 104, id: 11 },
    ],
  })
  await page.waitForTimeout(30)
  const afterYWobble = await readShape(page, 'shape:target')
  assert.ok(
    Math.abs(afterYWobble.h - afterYRelock.h) < 1 / z,
    `re-locked Y should absorb +14px wobble (before=${afterYRelock.h}, after=${afterYWobble.h})`,
  )
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await page.waitForTimeout(150)

  // 3. Settings -> Devices & System -> Touch resize stickiness:
  //    touch-drag CurveEditor, move sliders, capture screenshot, click Reset default.
  await page.getByRole('button', { name: 'Open table of contents' }).tap()
  await page.locator('.doc-panel-tab--gear').tap()
  const devToggle = page.locator('[aria-controls="prefs-section-devices-system"]')
  await devToggle.waitFor({ state: 'visible' })
  if (await devToggle.getAttribute('aria-expanded') === 'false') {
    await devToggle.tap()
  }
  const curveCanvas = page.locator('canvas[aria-label="Touch resize elastic curve"]')
  await curveCanvas.scrollIntoViewIfNeeded()
  await curveCanvas.waitFor({ state: 'visible' })
  await page.waitForTimeout(150)

  const subsection = curveCanvas.locator('xpath=ancestor::div[contains(@class,"prefs-subsection")]')
  if (process.env.SETTINGS_SCREENSHOT_PATH) {
    await subsection.screenshot({ path: process.env.SETTINGS_SCREENSHOT_PATH })
  }

  const h1Before = await curveCanvas.getAttribute('data-curve-h1')
  assert.equal(h1Before, '0.450,0.000')
  const cBox = await curveCanvas.boundingBox()
  assert.ok(cBox && cBox.width > 100 && cBox.height > 40)

  // Drag h1 via real CDP touch events on the canvas
  const [h1cx, h1cy] = toCanvas(0.45, 0, { yMin: 0, yMax: 1, clampY: true })
  const [tx, ty] = toCanvas(0.25, 0.45, { yMin: 0, yMax: 1, clampY: true })
  const sx = cBox.x + (h1cx / CW) * cBox.width
  const sy = cBox.y + (h1cy / CH) * cBox.height
  const ex = cBox.x + (tx / CW) * cBox.width
  const ey = cBox.y + (ty / CH) * cBox.height

  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(sx), y: Math.round(sy), id: 20 }] })
  for (let i = 1; i <= 5; i++) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: Math.round(sx + ((ex - sx) * i) / 5), y: Math.round(sy + ((ey - sy) * i) / 5), id: 20 }],
    })
    await page.waitForTimeout(16)
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await page.waitForTimeout(120)

  const h1After = await curveCanvas.getAttribute('data-curve-h1')
  assert.notEqual(h1After, h1Before, `touch drag on CurveEditor must move h1 (${h1Before} -> ${h1After})`)

  // Adjust Breakout and Re-lock sliders
  const breakoutSlider = page.locator('#prefs-touch-resize-breakout')
  const relockSlider = page.locator('#prefs-touch-resize-relock')
  await breakoutSlider.fill('96')
  await relockSlider.fill('80')
  await page.waitForTimeout(80)
  assert.equal(await breakoutSlider.inputValue(), '96')
  assert.equal(await relockSlider.inputValue(), '80')

  // Tap Reset default and confirm curve + sliders all return to defaults
  await subsection.getByRole('button', { name: 'Reset default' }).tap()
  await page.waitForTimeout(120)
  assert.equal(await curveCanvas.getAttribute('data-curve-h1'), '0.450,0.000')
  assert.equal(await curveCanvas.getAttribute('data-curve-h2'), '0.850,0.150')
  assert.equal(await breakoutSlider.inputValue(), '64')
  assert.equal(await relockSlider.inputValue(), '56')
})
