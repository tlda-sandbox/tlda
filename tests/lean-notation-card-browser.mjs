#!/usr/bin/env node
// A Lean notation card, opened by a click on a notation in the Paper ⇄ Lean
// column, moved and resized by the reader so its Lean overflows: the wheel
// over it scrolls the card, never the paper under it, in both directions and
// past both ends of its declaration, where it stops; a click on a name
// inside it still opens that name; and a plain name clicked in the column
// opens a viewer that stays open while the pointer rests.
// Driven with a real mouse and wheel in a real browser, against a running app
// that serves its section frames from its own origin, on a TeX project whose
// Lean companion has a check record with notation uses
// (tests/fixtures/paper-lean-column/make-project.mjs, then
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

// A section of the column that shows a notation, on screen.
const sectionId = await page.evaluate(() => {
  for (const frame of document.querySelectorAll('iframe')) {
    let link = null
    try { link = frame.contentDocument?.querySelector('[data-lean-notation]') } catch { continue }
    if (link) return frame.closest('[data-shape-id]')?.getAttribute('data-shape-id') || null
  }
  return null
})
assert.ok(sectionId, `no section frame in ${project} shows a [data-lean-notation] link; ${await page.evaluate(() => document.querySelectorAll('iframe').length)} frames on the page`)
await page.evaluate(id => {
  const editor = window.__tldraw_editor__
  const shape = editor.getShape(id)
  editor.setCamera({ ...editor.getCamera(), z: 1 })
  editor.centerOnPoint({ x: shape.x + shape.props.w / 2, y: shape.y + Math.min(shape.props.h, 800) / 2 })
}, sectionId)
await sleep(2500)

// Where an element inside a frame is on the screen.
const inFrame = (frameSelector, selector) => page.evaluate(([frameSelector, selector]) => {
  for (const frame of document.querySelectorAll(frameSelector)) {
    if (frame.style.visibility === 'hidden') continue
    let element = null
    try { element = frame.contentDocument?.querySelector(selector) } catch { continue }
    if (!element) continue
    const at = frame.getBoundingClientRect()
    const scale = frame.offsetWidth ? at.width / frame.offsetWidth : 1
    const r = element.getBoundingClientRect()
    return { x: at.left + (r.left + r.width / 2) * scale, y: at.top + (r.top + r.height / 2) * scale, text: element.textContent.trim().slice(0, 60), attr: element.getAttribute('data-lean-notation') || element.getAttribute('data-lean-jump-label') }
  }
  return null
}, [frameSelector, selector])
const card = () => page.evaluate(() => {
  const viewer = document.querySelector('.annotation-viewer')
  if (!viewer) return null
  const r = viewer.getBoundingClientRect()
  // The card's own camera, as its clip draws it: scale(z) translate(x, y).
  const layer = viewer.querySelector('.tl-html-layer.tl-shapes')?.style.transform || ''
  const translate = /translate\(([-\d.e]+)px,\s*([-\d.e]+)px\)/.exec(layer)
  return { state: viewer.className, notation: viewer.querySelector('.annotation-viewer-lean-notation')?.textContent,
    box: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    clipY: translate ? Math.round(Number(translate[2])) : null }
})
// A plain name clicked in the column opens it pinned: held still, it stays.
const plain = await inFrame(`[data-shape-id="${sectionId}"] iframe`, '[data-lean-jump-label]:not([data-lean-notation])')
const plainHit = plain && await page.evaluate(({ x, y, id }) => document.elementFromPoint(x, y)?.closest('[data-shape-id]')?.getAttribute('data-shape-id') === id && !document.elementFromPoint(x, y)?.closest('.annotation-viewer'), { ...plain, id: sectionId })
if (plain && plainHit) {
  await page.mouse.click(plain.x, plain.y)
  await page.waitForSelector('.annotation-viewer', { timeout: 15_000 }).catch(() => {})
  await sleep(1200)
  const held = await card()
  check('a name clicked in the column opens pinned and stays open while the pointer rests', /annotation-viewer--pinned/.test(held?.state || ''), { clicked: plain, after1200ms: held && { state: held.state, box: held.box } })
} else check('a name clicked in the column opens pinned and stays open while the pointer rests', false, { error: `no plain Lean name of ${sectionId} under the pointer on the canvas`, plain })
// Close it again for the notation card, as a reader does.
const close = page.locator('.annotation-viewer [aria-label="Close viewer"]')
if (await close.count()) {
  await close.first().click()
  await page.waitForSelector('.annotation-viewer', { state: 'detached', timeout: 5000 }).catch(() => {})
  await sleep(500)
}

const notation = await inFrame(`[data-shape-id="${sectionId}"] iframe`, '[data-lean-notation]')
assert.ok(notation, `the notation link in ${sectionId} has no place on screen`)
await page.mouse.click(notation.x, notation.y)
await page.waitForSelector('.annotation-viewer .annotation-viewer-lean-notation', { timeout: 20_000 })
await page.waitForFunction(() => document.querySelector('.annotation-viewer')?.className.includes('annotation-viewer--pinned'), null, { timeout: 10_000 }).catch(() => {})
await sleep(2500)
const opened = await card()
check('a click on a notation opens a pinned notation card', /annotation-viewer--pinned/.test(opened?.state || '') && !!opened?.notation, { clicked: notation, card: opened })

// The reader moves the card and makes it shorter than its Lean.
const handle = async (selector, dx, dy) => {
  const box = await page.locator(`.annotation-viewer ${selector}`).boundingBox()
  assert.ok(box, `the card has no ${selector}`)
  const x = box.x + box.width / 2, y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  for (let i = 1; i <= 10; i++) { await page.mouse.move(x + dx * i / 10, y + dy * i / 10); await sleep(16) }
  await page.mouse.up()
  await sleep(500)
}
await handle('.annotation-viewer-move', -220, -60)
const moved = await card()
check('the move strip moves the card by the drag', moved && moved.box.x === opened.box.x - 220 && moved.box.y === opened.box.y - 60 && moved.box.w === opened.box.w && moved.box.h === opened.box.h, { before: opened?.box, after: moved?.box, drag: [-220, -60] })
await handle('.annotation-viewer-resize', -150, -(opened.box.h - 200))
const placed = await card()
check('the corner resizes the card and leaves it in place', placed && placed.box.x === moved.box.x && placed.box.y === moved.box.y && placed.box.w === Math.max(300, moved.box.w - 150) && placed.box.h === 200, { before: moved?.box, after: placed?.box })

// The wheel over the card's Lean: over its frame, where the Lean is drawn,
// and over the rest of the card's canvas.
const camera = () => page.evaluate(() => { const c = window.__tldraw_editor__.getCamera(); return { x: Math.round(c.x * 100) / 100, y: Math.round(c.y * 100) / 100, z: c.z } })
const points = await page.evaluate(() => {
  const viewer = document.querySelector('.annotation-viewer')
  const canvas = viewer.querySelector('.annotation-viewer-canvas').getBoundingClientRect()
  const found = {}
  for (let fy = 0.1; fy < 0.95; fy += 0.05) for (let fx = 0.1; fx < 0.95; fx += 0.1) {
    const x = canvas.x + canvas.width * fx, y = canvas.y + canvas.height * fy
    const hit = document.elementFromPoint(x, y)
    if (!hit || !hit.closest('.annotation-viewer .clip-panel')) continue
    if (hit.tagName === 'IFRAME') found.frame ??= { x, y }
    else found.other ??= { x, y, hit: hit.tagName + '.' + String(hit.className?.baseVal ?? hit.className).split(' ')[0] }
  }
  return found
})
check('the card shows its Lean in a frame under the pointer', !!points.frame, points)
const at = points.frame || { x: placed.box.x + placed.box.w / 2, y: placed.box.y + placed.box.h / 2 }
const over = 'IFRAME'
await page.mouse.move(at.x, at.y)
// What each frame sends for a wheel, and what is under the pointer.
await page.evaluate(() => {
  window.__wheelMessages = []
  window.addEventListener('message', e => {
    if (!/wheel/.test(e.data?.type || '')) return
    const frame = [...document.querySelectorAll('iframe')].find(f => f.contentWindow === e.source)
    window.__wheelMessages.push({ type: e.data.type, shapeId: e.data.shapeId, inCard: !!frame?.closest('.annotation-viewer') })
  })
})
const wheel = async (dy, times) => {
  const trace = []
  for (let i = 0; i < times; i++) {
    const sent = await page.evaluate(() => window.__wheelMessages.length)
    await page.mouse.wheel(0, dy)
    await sleep(60)
    const under = await page.evaluate(({ x, y }) => { const e = document.elementFromPoint(x, y); return e && (e.tagName === 'IFRAME' ? 'IFRAME ' + e.closest('[data-shape-id]')?.getAttribute('data-shape-id') : e.tagName + '.' + String(e.className?.baseVal ?? e.className).split(' ')[0]) }, at)
    const messages = await page.evaluate(n => window.__wheelMessages.slice(n), sent)
    trace.push({ camera: await camera(), clipY: (await card())?.clipY, under, messages })
  }
  await sleep(400)
  return trace
}
const paper0 = await camera()
const top0 = (await card()).clipY
const down = await wheel(80, 25)
const paper1 = await camera()
const top1 = (await card()).clipY
const up = await wheel(-80, 50)
const paper2 = await camera()
const top2 = (await card()).clipY
if (outDir) await page.screenshot({ path: join(outDir, 'card-top-end.png'), clip: { ...placed.box, x: placed.box.x - 10, y: placed.box.y - 10, width: placed.box.w + 20, height: placed.box.h + 20 } })
const downAgain = await wheel(80, 50)
const paper3 = await camera()
const top3 = (await card()).clipY
if (outDir) await page.screenshot({ path: join(outDir, 'card-bottom-end.png'), clip: { ...placed.box, x: placed.box.x - 10, y: placed.box.y - 10, width: placed.box.w + 20, height: placed.box.h + 20 } })
const still = (a, b) => a.x === b.x && a.y === b.y && a.z === b.z
check('wheel down scrolls the card, not the paper', still(paper0, paper1) && top1 < top0, { over, paper0, paper1, clipY: [top0, top1] })
check('wheel up past the top scrolls the card back and leaves the paper still', still(paper1, paper2) && top2 > top1, { paper1, paper2, clipY: [top1, top2], lastSteps: up.slice(-3) })
check('wheel down past the bottom leaves the paper still', still(paper2, paper3) && top3 < top2, { paper2, paper3, clipY: [top2, top3], lastSteps: downAgain.slice(-3) })

// Over the card's canvas outside its frame, too, where the frame leaves any.
if (!points.other) console.log('NOTE the frame covers the whole clip on screen: no point outside it to wheel over')
else {
  await page.mouse.move(points.other.x, points.other.y)
  // The card is at the end of its Lean here: up first, then back down.
  const p0 = await camera(), t0 = (await card()).clipY
  await wheel(-80, 10)
  const p1 = await camera(), t1 = (await card()).clipY
  await wheel(80, 30)
  const p2 = await camera(), t2 = (await card()).clipY
  check('the wheel outside the frame also scrolls the card, not the paper', still(p0, p1) && still(p1, p2) && t1 !== t0 && t2 !== t1, { over: points.other.hit, paper: [p0, p1, p2], clipY: [t0, t1, t2] })
}

// The ends: past the top the card stops with its top showing; past the bottom it stops with its bottom showing.
const settledUp = up.slice(-5).every(s => s.clipY === up.at(-1).clipY)
const settledDown = downAgain.slice(-5).every(s => s.clipY === downAgain.at(-1).clipY)
check('the card stops at both ends of its declaration', settledUp && settledDown && up.at(-1).clipY > downAgain.at(-1).clipY, { topEnd: up.slice(-5).map(s => s.clipY), bottomEnd: downAgain.slice(-5).map(s => s.clipY) })

// A click on a name inside the card opens it: back at the card's opening scroll first.
await page.mouse.move(at.x, at.y)
for (let i = 0; i < 200; i++) {
  const off = (await card()).clipY - top0
  if (Math.abs(off) < 60) break
  await page.mouse.wheel(0, off > 0 ? 50 : -50)
  await sleep(30)
}
await sleep(500)
const name = await page.evaluate(() => {
  const viewer = document.querySelector('.annotation-viewer')
  const box = viewer.querySelector('.annotation-viewer-canvas').getBoundingClientRect()
  for (const frame of viewer.querySelectorAll('iframe')) {
    if (frame.style.visibility === 'hidden') continue
    const at = frame.getBoundingClientRect()
    const scale = frame.offsetWidth ? at.width / frame.offsetWidth : 1
    let names = []
    try { names = [...frame.contentDocument.querySelectorAll('[data-lean-jump-label]')] } catch { continue }
    for (const element of names) {
      const r = element.getBoundingClientRect()
      const x = at.left + (r.left + r.width / 2) * scale, y = at.top + (r.top + r.height / 2) * scale
      if (x > box.left + 4 && x < box.right - 4 && y > box.top + 4 && y < box.bottom - 4 && document.elementFromPoint(x, y) === frame)
        return { x, y, text: element.textContent.trim().slice(0, 60), attr: element.getAttribute('data-lean-jump-label') }
    }
  }
  return null
})
const before = await page.evaluate(() => [...document.querySelectorAll('.annotation-viewer')].map(v => v.getAttribute('data-managed-surface-id') + '|' + (v.querySelector('.annotation-viewer-lean-notation')?.textContent || '')).join(','))
let after = before
if (name) {
  await page.mouse.click(name.x, name.y)
  await sleep(2500)
  after = await page.evaluate(() => [...document.querySelectorAll('.annotation-viewer')].map(v => v.getAttribute('data-managed-surface-id') + '|' + (v.querySelector('.annotation-viewer-lean-notation')?.textContent || '')).join(','))
}
check('a click on a name inside the card opens it', !!name && after !== before, { name, before, after })
if (outDir) {
  await page.screenshot({ path: join(outDir, 'notation-card.png') })
  writeFileSync(join(outDir, 'notation-card.json'), JSON.stringify({ results, down, up, downAgain, errors }, null, 1))
}
await browser.close()
const failed = results.filter(r => !r.ok).map(r => r.name)
assert.equal(failed.length, 0, `failed: ${failed.join('; ')} (${new Date().toISOString()})`)
