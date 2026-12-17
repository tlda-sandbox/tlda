#!/usr/bin/env node
// A viewer opened on a Lean declaration from the Paper ⇄ Lean column, by a
// notation (a notation card) or by a name: moved and resized by the reader,
// it keeps its reading scale, and the wheel over it scrolls the viewer, never
// the paper under it, past both ends of the declaration.
// A click on a name inside it opens that name, and a name
// clicked in the column opens a viewer that stays open while the pointer rests.
// Driven with a real mouse and wheel in a real browser, against a running app
// that serves its section frames from its own origin, on a TeX project whose
// Lean companion has a check record with notation uses and a long definition
// behind a notation (tests/fixtures/paper-lean-column/make-project.mjs, then
// `node scripts/lean-check.mjs checks/main/claims.lean` in the checkout).
//
// node tests/lean-notation-card-browser.mjs <origin> <project> [--out DIR]
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'

const args = process.argv.slice(2)
const outDir = args.includes('--out') ? args.splice(args.indexOf('--out'), 2)[1] : null
const [origin, project] = args
if (!origin || !project) {
  console.error('usage: node tests/lean-notation-card-browser.mjs <origin> <project> [--out DIR]')
  process.exit(2)
}
if (outDir) mkdirSync(outDir, { recursive: true })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
const traces = {}
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`)
}

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
await context.addInitScript(key => { try { localStorage.setItem(key, JSON.stringify({ dx: 0, dy: 0 })) } catch { /* no storage: the column starts unmoved anyway */ } }, `tlda-paper-lean-offset:${project}`)
const page = await context.newPage()
const errors = []
page.on('pageerror', error => errors.push(error.message))
// An isolated test identity on a sandbox server.
await page.goto(`${origin}/?project=${encodeURIComponent(project)}&name=notation-card-tester`, { waitUntil: 'domcontentloaded' })
await page.waitForFunction(() => !!window.__tldraw_editor__ && document.querySelectorAll('iframe').length > 5, null, { timeout: 120_000 })
await sleep(6000)
await page.evaluate(() => {
  window.__wheelMessages = []
  window.addEventListener('message', e => {
    if (!/wheel/.test(e.data?.type || '')) return
    const frame = [...document.querySelectorAll('iframe')].find(f => f.contentWindow === e.source)
    window.__wheelMessages.push({ type: e.data.type, shapeId: e.data.shapeId, inViewer: !!frame?.closest('.annotation-viewer') })
  })
})

// A section of the column on screen that shows `selector`.
async function showSection(selector) {
  const sectionId = await page.evaluate(selector => {
    for (const frame of document.querySelectorAll('iframe')) {
      if (frame.closest('.annotation-viewer')) continue
      let link = null
      try { link = frame.contentDocument?.querySelector(selector) } catch { continue }
      if (link) return frame.closest('[data-shape-id]')?.getAttribute('data-shape-id') || null
    }
    return null
  }, selector)
  assert.ok(sectionId, `no section frame in ${project} shows ${selector}; ${await page.evaluate(() => document.querySelectorAll('iframe').length)} frames on the page`)
  await page.evaluate(id => {
    const editor = window.__tldraw_editor__
    const shape = editor.getShape(id)
    editor.setCamera({ ...editor.getCamera(), z: 1 })
    editor.centerOnPoint({ x: shape.x + shape.props.w / 2, y: shape.y + Math.min(shape.props.h, 800) / 2 })
  }, sectionId)
  await sleep(2500)
  return sectionId
}

// Where an element inside a section's frame on the canvas is on the screen,
// if that is where the pointer would land.
const inSection = (sectionId, selector) => page.evaluate(([sectionId, selector]) => {
  for (const frame of document.querySelectorAll(`[data-shape-id="${sectionId}"] iframe`)) {
    if (frame.style.visibility === 'hidden' || frame.closest('.annotation-viewer')) continue
    let element = null
    try { element = frame.contentDocument?.querySelector(selector) } catch { continue }
    if (!element) continue
    const at = frame.getBoundingClientRect()
    const scale = frame.offsetWidth ? at.width / frame.offsetWidth : 1
    const r = element.getBoundingClientRect()
    const x = at.left + (r.left + r.width / 2) * scale, y = at.top + (r.top + r.height / 2) * scale
    const hit = document.elementFromPoint(x, y)
    if (hit !== frame) return { blocked: hit && (hit.tagName + '.' + String(hit.className?.baseVal ?? hit.className).split(' ')[0]), x, y }
    return { x, y, text: element.textContent.trim().slice(0, 60), attr: element.getAttribute('data-lean-notation') || element.getAttribute('data-lean-jump-label') }
  }
  return null
}, [sectionId, selector])

const viewer = () => page.evaluate(() => {
  const element = document.querySelector('.annotation-viewer')
  if (!element) return null
  const r = element.getBoundingClientRect()
  // The viewer's own camera, as its clip draws it: scale(z) translate(x, y).
  const layer = element.querySelector('.tl-html-layer.tl-shapes')?.style.transform || ''
  const transform = /scale\(([-\d.e]+)\)\s*translate\(([-\d.e]+)px,\s*([-\d.e]+)px\)/.exec(layer)
  return { state: element.className, surface: element.getAttribute('data-managed-surface-id'),
    notation: element.querySelector('.annotation-viewer-lean-notation')?.textContent,
    box: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    scale: transform ? Math.round(Number(transform[1]) * 1000) / 1000 : null,
    clipX: transform ? Math.round(Number(transform[2])) : null,
    clipY: transform ? Math.round(Number(transform[3])) : null }
})
const camera = () => page.evaluate(() => { const c = window.__tldraw_editor__.getCamera(); return { x: Math.round(c.x * 100) / 100, y: Math.round(c.y * 100) / 100, z: c.z } })
const still = (a, b) => a.x === b.x && a.y === b.y && a.z === b.z
async function closeViewer() {
  const close = page.locator('.annotation-viewer [aria-label="Close viewer"]')
  if (!await close.count()) return
  await close.first().click()
  await page.waitForSelector('.annotation-viewer', { state: 'detached', timeout: 5000 }).catch(() => {})
  await sleep(500)
}
const handle = async (selector, dx, dy) => {
  const box = await page.locator(`.annotation-viewer ${selector}`).boundingBox()
  assert.ok(box, `the viewer has no ${selector}`)
  const x = box.x + box.width / 2, y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  for (let i = 1; i <= 10; i++) { await page.mouse.move(x + dx * i / 10, y + dy * i / 10); await sleep(16) }
  await page.mouse.up()
  await sleep(600)
}

// Open a declaration viewer by clicking `selector` in the column, then read it
// as a reader does: move it, make it smaller than its Lean, wheel through it.
async function read(kind, selector) {
  const sectionId = await showSection(selector)
  const link = await inSection(sectionId, selector)
  assert.ok(link && !link.blocked, `${kind}: ${selector} in ${sectionId} is not under the pointer: ${JSON.stringify(link)}`)
  await page.mouse.click(link.x, link.y)
  await page.waitForSelector('.annotation-viewer', { timeout: 20_000 })
  await sleep(2500)
  const opened = await viewer()
  check(`${kind}: a click opens a pinned viewer`, /annotation-viewer--pinned/.test(opened?.state || ''), { clicked: link, viewer: opened })

  await handle('.annotation-viewer-move', -220, -60)
  const moved = await viewer()
  check(`${kind}: the move strip moves the viewer by the drag`, moved && moved.box.x === opened.box.x - 220 && moved.box.y === opened.box.y - 60 && moved.box.w === opened.box.w && moved.box.h === opened.box.h, { before: opened?.box, after: moved?.box, drag: [-220, -60] })
  await handle('.annotation-viewer-resize', -150, -(opened.box.h - 200))
  const placed = await viewer()
  check(`${kind}: the corner resizes the viewer and leaves it in place`, placed && placed.box.x === moved.box.x && placed.box.y === moved.box.y && placed.box.w === Math.max(300, moved.box.w - 150) && Math.abs(placed.box.h - 200) <= 2, { before: moved?.box, after: placed?.box })
  check(`${kind}: a resize keeps the reading scale`, placed?.scale != null && placed.scale === opened.scale, { opened: opened?.scale, resized: placed?.scale })

  // The wheel over the viewer's Lean: its frame, or the pan cover over it
  // where the viewer keeps one (a name viewer; a notation card has none, so
  // its names can be clicked).
  const at = await page.evaluate(() => {
    const element = document.querySelector('.annotation-viewer')
    const canvas = element.querySelector('.annotation-viewer-canvas').getBoundingClientRect()
    for (let fy = 0.1; fy < 0.95; fy += 0.05) for (let fx = 0.1; fx < 0.95; fx += 0.1) {
      const x = canvas.x + canvas.width * fx, y = canvas.y + canvas.height * fy
      const hit = document.elementFromPoint(x, y)
      if ((hit?.tagName === 'IFRAME' || hit?.classList.contains('clip-panel-wheel-capture')) && hit.closest('.annotation-viewer .clip-panel')) return { x, y, over: hit.tagName === 'IFRAME' ? 'frame' : 'cover' }
    }
    return null
  })
  check(`${kind}: the viewer's Lean is under the pointer`, !!at, { at })
  const point = at || { x: placed.box.x + placed.box.w / 2, y: placed.box.y + placed.box.h / 2 }
  await page.mouse.move(point.x, point.y)
  const wheel = async (dy, times) => {
    const trace = []
    for (let i = 0; i < times; i++) {
      const sent = await page.evaluate(() => window.__wheelMessages.length)
      await page.mouse.wheel(0, dy)
      await sleep(60)
      const under = await page.evaluate(({ x, y }) => { const e = document.elementFromPoint(x, y); return e && (e.tagName === 'IFRAME' ? 'IFRAME ' + e.closest('[data-shape-id]')?.getAttribute('data-shape-id') : e.tagName + '.' + String(e.className?.baseVal ?? e.className).split(' ')[0]) }, point)
      trace.push({ camera: await camera(), clipY: (await viewer())?.clipY, under, messages: await page.evaluate(n => window.__wheelMessages.slice(n), sent) })
    }
    await sleep(400)
    return trace
  }
  const paper0 = await camera(), y0 = (await viewer()).clipY
  const x0 = (await viewer()).clipX
  const cdp = await context.newCDPSession(page)
  const toggle = async x => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, x, y: point.y, button: 'back',
        buttons: type === 'mousePressed' ? 8 : 0, clickCount: 1 })
    }
  }
  await toggle(point.x)
  await page.waitForSelector('body.tlda-pan-mode')
  const x = point.x + (point.x < placed.box.x + placed.box.w / 2 ? 60 : -60)
  await page.mouse.move(x, point.y, { steps: 5 })
  await sleep(200)
  const x1 = (await viewer()).clipX
  await toggle(x)
  await page.waitForSelector('body.tlda-pan-mode', { state: 'detached' })
  await cdp.detach()
  check(`${kind}: side-button pan moves only the viewer`, (x1 - x0) * (x - point.x) > 0 && still(paper0, await camera()), { x0, x1 })
  await page.locator('.annotation-viewer [aria-label="Recenter"]').click()
  await sleep(300)
  check(`${kind}: Recenter restores the opening position`, (await viewer()).clipX === x0 && (await viewer()).clipY === y0, { x0, y0 })
  await page.mouse.move(point.x, point.y)
  const down = await wheel(80, 25)
  const paper1 = await camera(), y1 = (await viewer()).clipY
  // 3,000 px up and 7,200 px down: well past either end of a declaration.
  const up = await wheel(-100, 30)
  const paper2 = await camera(), y2 = (await viewer()).clipY
  const downAgain = await wheel(120, 60)
  const paper3 = await camera(), y3 = (await viewer()).clipY
  traces[kind] = { down, up, downAgain }
  check(`${kind}: wheel down scrolls the viewer, not the paper`, still(paper0, paper1) && y1 < y0, { paper: [paper0, paper1], clipY: [y0, y1] })
  check(`${kind}: wheel up past the top scrolls the viewer back and leaves the paper still`, still(paper1, paper2) && y2 > y1, { paper: [paper1, paper2], clipY: [y1, y2] })
  check(`${kind}: wheel down past the bottom leaves the paper still`, still(paper2, paper3) && y3 < y2, { paper: [paper2, paper3], clipY: [y2, y3] })
  const travel = trace => trace.at(-1).clipY - trace.at(-5).clipY
  check(`${kind}: the viewer keeps moving past both ends of the declaration`, travel(up) > 0 && travel(downAgain) < 0, { up: travel(up), down: travel(downAgain) })
  if (outDir) await page.screenshot({ path: join(outDir, `${kind.replace(/\W+/g, '-')}-bottom-end.png`), clip: { x: placed.box.x - 10, y: placed.box.y - 10, width: placed.box.w + 20, height: placed.box.h + 20 } })
  return { sectionId, point, y0 }
}

// A name clicked in the column opens pinned: held still, it stays.
{
  const sectionId = await showSection('[data-lean-jump-label]:not([data-lean-notation])')
  const plain = await inSection(sectionId, '[data-lean-jump-label]:not([data-lean-notation])')
  if (plain && !plain.blocked) {
    await page.mouse.click(plain.x, plain.y)
    await page.waitForSelector('.annotation-viewer', { timeout: 15_000 }).catch(() => {})
    await sleep(1200)
    const held = await viewer()
    check('a name clicked in the column opens pinned and stays open while the pointer rests', /annotation-viewer--pinned/.test(held?.state || ''), { clicked: plain, after1200ms: held && { state: held.state, box: held.box } })
  } else check('a name clicked in the column opens pinned and stays open while the pointer rests', false, { error: `no plain Lean name of ${sectionId} under the pointer on the canvas`, plain })
  await closeViewer()
}

// A notation card: μ̃, which stands for the long definition `tilde`.
const card = await read('notation card', '[data-lean-notation^="μ̃"]')
// A click on a name inside the card opens it: back at the card's opening scroll first.
await page.mouse.move(card.point.x, card.point.y)
for (let i = 0; i < 200; i++) {
  const off = (await viewer()).clipY - card.y0
  if (Math.abs(off) < 60) break
  await page.mouse.wheel(0, off > 0 ? 50 : -50)
  await sleep(30)
}
await sleep(500)
const name = await page.evaluate(() => {
  const element = document.querySelector('.annotation-viewer')
  const box = element.querySelector('.annotation-viewer-canvas').getBoundingClientRect()
  for (const frame of element.querySelectorAll('iframe')) {
    if (frame.style.visibility === 'hidden') continue
    const at = frame.getBoundingClientRect()
    const scale = frame.offsetWidth ? at.width / frame.offsetWidth : 1
    let names = []
    try { names = [...frame.contentDocument.querySelectorAll('[data-lean-jump-label]')] } catch { continue }
    for (const link of names) {
      const r = link.getBoundingClientRect()
      const x = at.left + (r.left + r.width / 2) * scale, y = at.top + (r.top + r.height / 2) * scale
      if (x > box.left + 4 && x < box.right - 4 && y > box.top + 4 && y < box.bottom - 4 && document.elementFromPoint(x, y) === frame)
        return { x, y, text: link.textContent.trim().slice(0, 60), attr: link.getAttribute('data-lean-jump-label') }
    }
  }
  return null
})
const before = (await viewer())?.surface
if (name) { await page.mouse.click(name.x, name.y); await sleep(2500) }
const after = await viewer()
check('a click on a name inside the card opens it, pinned', !!name && after?.surface !== before && /annotation-viewer--pinned/.test(after?.state || ''), { name, before, after: after && { surface: after.surface, state: after.state } })
await closeViewer()

// A name viewer: the same definition, opened by its name.
await read('name viewer', '[data-lean-jump-label$=".tilde"]:not([data-lean-notation])')

if (outDir) writeFileSync(join(outDir, 'lean-declaration-viewer.json'), JSON.stringify({ results, traces, errors }, null, 1))
await browser.close()
const failed = results.filter(r => !r.ok).map(r => r.name)
assert.equal(failed.length, 0, `failed: ${failed.join('; ')} (${new Date().toISOString()})`)
