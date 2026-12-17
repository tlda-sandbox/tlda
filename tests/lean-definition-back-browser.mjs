#!/usr/bin/env node
// A Lean definition viewer steps back over the names clicked inside it: on
// the fixture's chain historyValues → common → constant
// (tests/fixtures/paper-lean-column/make-project.mjs, with its check records
// written by scripts/lean-check.mjs), a name in the column opens A, a name
// inside the viewer opens B, one inside B opens C; Back, Back returns to A,
// scrolled as it was left; Close leaves the paper and the camera where they
// were. Driven with a real mouse in a real browser, against a running app
// that serves its section frames from its own origin.
//
// node tests/lean-definition-back-browser.mjs <origin> <project> [--out DIR]
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'

const args = process.argv.slice(2)
const outDir = args.includes('--out') ? args.splice(args.indexOf('--out'), 2)[1] : null
const [origin, project] = args
if (!origin || !project) {
  console.error('usage: node tests/lean-definition-back-browser.mjs <origin> <project> [--out DIR]')
  process.exit(2)
}
if (outDir) mkdirSync(outDir, { recursive: true })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const [A, B, C] = ['lean:M.historyValues', 'lean:M.common', 'lean:M.constant']
const results = []
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`)
}

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, serviceWorkers: 'block' })
await context.addInitScript(key => { try { localStorage.setItem(key, JSON.stringify({ dx: 0, dy: 0 })) } catch { /* the column starts unmoved anyway */ } }, `tlda-paper-lean-offset:${project}`)
const page = await context.newPage()
const errors = []
page.on('pageerror', error => errors.push(error.message))
// An isolated test identity on a sandbox server.
await page.goto(`${origin}/?project=${encodeURIComponent(project)}&name=definition-back-${Date.now() % 100000}`, { waitUntil: 'domcontentloaded' })
await page.waitForFunction(() => !!window.__tldraw_editor__ && document.querySelectorAll('iframe').length > 5, null, { timeout: 120_000 })
await sleep(6000)

// The column at the first link to A.
const start = await page.evaluate(label => {
  const editor = window.__tldraw_editor__
  for (const frame of document.querySelectorAll('iframe')) {
    if (frame.closest('.annotation-viewer')) continue
    let link = null
    try { link = frame.contentDocument?.querySelector(`[data-lean-jump-label="${label}"]`) } catch { continue }
    if (!link) continue
    const shape = editor.getShape(frame.closest('[data-shape-id]')?.getAttribute('data-shape-id'))
    const y = shape.y + link.getBoundingClientRect().y * shape.props.w / (frame.offsetWidth || shape.props.w)
    editor.centerOnPoint({ x: shape.x + shape.props.w / 2, y })
    return { section: shape.id }
  }
  return null
}, A)
assert.ok(start, `no column section on ${project} links ${A}; the fixture needs its check records`)
await sleep(2500)

// A name's link on screen, in the column or inside the viewer.
const linkAt = (label, inViewer) => page.evaluate(([label, inViewer]) => {
  for (const frame of document.querySelectorAll('iframe')) {
    if (!!frame.closest('.annotation-viewer') !== inViewer) continue
    let links = []
    try { links = [...(frame.contentDocument?.querySelectorAll(`[data-lean-jump-label="${label}"]`) ?? [])] } catch { continue }
    const at = frame.getBoundingClientRect()
    const scale = at.width / (frame.offsetWidth || at.width)
    const clip = frame.closest('.annotation-viewer')?.querySelector('.annotation-viewer-canvas')?.getBoundingClientRect()
    for (const link of links) {
      const r = link.getBoundingClientRect()
      const x = at.x + (r.x + r.width / 2) * scale
      const y = at.y + (r.y + r.height / 2) * scale
      const inside = clip ? x > clip.left && x < clip.right && y > clip.top && y < clip.bottom : x > 0 && x < innerWidth && y > 0 && y < innerHeight
      if (r.width > 0 && inside) return { x, y }
    }
  }
  return null
}, [label, inViewer])

// What the viewer shows: the declaration it opened on, of the chain's three
// the one whose heading sits nearest the top of its clip at or above it (a
// viewer opens with its declaration's heading 12 px below the top, and
// scrolling moves it up), and where that heading is (its scroll).
const shown = () => page.evaluate(labels => {
  const viewer = document.querySelector('.annotation-viewer')
  if (!viewer) return null
  const clip = viewer.querySelector('.annotation-viewer-canvas').getBoundingClientRect()
  let best = null
  for (const frame of viewer.querySelectorAll('iframe')) {
    const at = frame.getBoundingClientRect()
    const scale = at.width / (frame.offsetWidth || at.width)
    for (const label of labels) {
      let anchor = null
      try { anchor = frame.contentDocument?.querySelector(`[data-lean-label="${label}"]`) } catch { continue }
      if (!anchor) continue
      const y = at.y + anchor.getBoundingClientRect().y * scale - clip.top
      if (y > 14) continue
      if (!best || y > best.headingY) best = { declaration: label, headingY: Math.round(y) }
    }
  }
  return { ...(best ?? { declaration: null, headingY: null }), left: Math.round(viewer.getBoundingClientRect().left), top: Math.round(viewer.getBoundingClientRect().top),
    back: !!viewer.querySelector('.jump-controls [aria-label="Back"]:enabled'),
    forward: !!viewer.querySelector('.jump-controls [aria-label="Forward"]:enabled') }
}, [A, B, C])
const button = label => page.evaluate(label => {
  const r = document.querySelector(`.annotation-viewer button[aria-label="${label}"]`)?.getBoundingClientRect()
  return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null
}, label)
const camera = () => page.evaluate(() => window.__tldraw_editor__.getCamera())
const offset = () => page.evaluate(key => localStorage.getItem(key), `tlda-paper-lean-offset:${project}`)
const sectionAt = () => page.evaluate(id => { const s = window.__tldraw_editor__.getShape(id); return s && { x: s.x, y: s.y } }, start.section)

const camera0 = await camera()
const offset0 = await offset()
const section0 = await sectionAt()

// A, from the column.
let at = await linkAt(A, false)
assert.ok(at, `no link to ${A} on screen in the column`)
await page.mouse.click(at.x, at.y)
await sleep(2500)
const openedA = await shown()
// A is long: the reader scrolls down it to where it uses B.
const viewerBox = await page.evaluate(() => { const r = document.querySelector('.annotation-viewer-canvas')?.getBoundingClientRect(); return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 } })
for (let i = 0; i < 20 && viewerBox && !(await linkAt(B, true)); i++) { await page.mouse.move(viewerBox.x, viewerBox.y); await page.mouse.wheel(0, 60); await sleep(250) }
await sleep(600)
const seenA = await shown()
check('A opens from the column, and scrolls', openedA?.declaration === A && seenA?.declaration === A && seenA.headingY < openedA.headingY - 50, { opened: openedA, scrolled: seenA })

// B and C, each from a name inside the viewer.
at = await linkAt(B, true)
if (at) { await page.mouse.click(at.x, at.y); await sleep(2500) }
const seenB = await shown()
check('B opens from a name inside the viewer', seenB?.declaration === B, { clickedAt: at, seen: seenB })
at = await linkAt(C, true)
if (at) { await page.mouse.click(at.x, at.y); await sleep(2500) }
const seenC = await shown()
check('C opens from a name inside B, with Back', seenC?.declaration === C && seenC.back, { clickedAt: at, seen: seenC })

// Back, Back.
let back = await button('Back')
if (back) { await page.mouse.click(back.x, back.y); await sleep(1500) }
const backB = await shown()
check('Back shows B where it was', backB?.declaration === B && backB.left === seenB?.left && backB.top === seenB?.top && Math.abs(backB.headingY - seenB.headingY) <= 1, { seen: backB, was: seenB })
back = await button('Back')
if (back) { await page.mouse.click(back.x, back.y); await sleep(1500) }
const backA = await shown()
check('Back again shows A, scrolled as it was left, with no Back', backA?.declaration === A && Math.abs(backA.headingY - seenA.headingY) <= 1 && !backA.back, { seen: backA, was: seenA })

// A returned to still scrolls under the reader's wheel.
if (viewerBox) { await page.mouse.move(viewerBox.x, viewerBox.y); await page.mouse.wheel(0, -60); await sleep(800) }
const rescrolled = await shown()
check('A, returned to, still scrolls', rescrolled?.declaration === A && rescrolled.headingY > backA.headingY, { before: backA, after: rescrolled })

const center = await button('Recenter')
if (center) { await page.mouse.click(center.x, center.y); await sleep(500) }
const centered = await shown()
check('Recenter lands on A without a new jump or loss of Forward',
  centered?.declaration === A && Math.abs(centered.headingY - openedA.headingY) <= 1 && !centered.back && centered.forward, centered)
for (const expected of [seenB, seenC]) {
  const forward = await button('Forward')
  if (forward) { await page.mouse.click(forward.x, forward.y); await sleep(1500) }
  const actual = await shown()
  check('Forward restores the definition and reading position', actual?.declaration === expected?.declaration
    && Math.abs(actual.headingY - expected.headingY) <= 1, { actual, expected })
}

// Close: the paper, the column and the camera where they were.
const close = await button('Close viewer')
if (close) { await page.mouse.click(close.x, close.y); await sleep(1500) }
const camera1 = await camera()
const section1 = await sectionAt()
check('Close leaves the paper and the camera unchanged',
  !(await shown()) && Math.abs(camera1.x - camera0.x) < 0.5 && Math.abs(camera1.y - camera0.y) < 0.5 && camera1.z === camera0.z &&
  (await offset()) === offset0 && section1.x === section0.x && section1.y === section0.y,
  { camera0, camera1, section0, section1 })

check('no page errors', errors.length === 0, errors.slice(0, 5))
if (outDir) writeFileSync(join(outDir, 'lean-definition-back.json'), JSON.stringify(results, null, 1))
await browser.close()
const failed = results.filter(r => !r.ok).map(r => r.name)
assert.equal(failed.length, 0, `failed: ${failed.join('; ')}`)
