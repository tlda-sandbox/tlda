#!/usr/bin/env node
// A name in a Paper ⇄ Lean result whose definition is folded in the result's
// local preamble, just above it: clicking it opens a viewer on the
// definition without moving the result the reader is reading, on any frame
// (the first one after the click included), while the viewer is open and
// after it closes; and the fold the viewer opened is closed again after.
// Driven with a real mouse in a real browser, against a running app that
// serves its section frames from its own origin, on the fixture
// tests/fixtures/paper-lean-column/make-project.mjs (supplement Theorem 3
// alone uses `sThreeOnly`), with its check records written by
// scripts/lean-check.mjs.
//
// node tests/lean-preamble-fold-browser.mjs <origin> <project> [--out DIR]
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'

const args = process.argv.slice(2)
const outDir = args.includes('--out') ? args.splice(args.indexOf('--out'), 2)[1] : null
const [origin, project] = args
if (!origin || !project) {
  console.error('usage: node tests/lean-preamble-fold-browser.mjs <origin> <project> [--out DIR]')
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
await page.goto(`${origin}/?project=${encodeURIComponent(project)}&name=preamble-fold-tester`, { waitUntil: 'domcontentloaded' })
await page.waitForFunction(() => !!window.__tldraw_editor__ && document.querySelectorAll('iframe').length > 5, null, { timeout: 120_000 })
await sleep(6000)

// The section holding a result with a local preamble, on screen at the result.
const found = await page.evaluate(() => {
  for (const frame of document.querySelectorAll('iframe')) {
    if (frame.closest('.annotation-viewer')) continue
    let fold = null
    try { fold = frame.contentDocument?.querySelector('details.lean-preamble') } catch { continue }
    if (!fold || fold.open) continue
    // The result the fold sits above, and a name in it the fold defines.
    let block = fold.nextElementSibling
    while (block && !block.querySelector('[data-lean-label]') && !block.matches('[data-lean-label]')) block = block.nextElementSibling
    const anchor = block?.matches('[data-lean-label]') ? block : block?.querySelector('[data-lean-label]')
    // A name in the result that the fold defines.
    const defined = new Set([...fold.querySelectorAll('[data-lean-label]')].map(e => e.dataset.leanLabel))
    const name = [...(block?.querySelectorAll('[data-lean-jump-label]') || [])].find(link => defined.has(link.dataset.leanJumpLabel))
    return { sectionId: frame.closest('[data-shape-id]')?.getAttribute('data-shape-id'), label: anchor?.dataset.leanLabel, name: name?.dataset.leanJumpLabel, summary: fold.querySelector('summary')?.textContent, defined: [...defined] }
  }
  return null
})
assert.ok(found?.sectionId && found.label && found.name, `no closed local preamble fold with a result and a name it defines below it: ${JSON.stringify(found)}`)
await page.evaluate(({ sectionId, label }) => {
  const editor = window.__tldraw_editor__
  const shape = editor.getShape(sectionId)
  const frame = document.querySelector(`[data-shape-id="${sectionId}"] iframe`)
  const anchor = frame.contentDocument.querySelector(`[data-lean-label="${label}"]`)
  const scale = shape.props.w / frame.offsetWidth
  editor.setCamera({ ...editor.getCamera(), z: 1 })
  editor.centerOnPoint({ x: shape.x + shape.props.w / 2, y: shape.y + (anchor.getBoundingClientRect().top + 120) * scale })
}, found)
await sleep(2500)

// Every animation frame: where the reader's result is on screen, and the fold.
await page.evaluate(({ sectionId, label }) => {
  const t0 = performance.now()
  const samples = window.__foldSamples = []
  const tick = () => {
    const frame = [...document.querySelectorAll(`[data-shape-id="${sectionId}"] iframe`)].find(f => !f.closest('.annotation-viewer') && f.style.visibility !== 'hidden')
    const doc = frame?.contentDocument
    const anchor = doc?.querySelector(`[data-lean-label="${label}"]`)
    if (frame && anchor) {
      const at = frame.getBoundingClientRect()
      const scale = frame.offsetWidth ? at.height / frame.offsetHeight : 1
      samples.push({ t: Math.round(performance.now() - t0), y: Math.round((at.top + anchor.getBoundingClientRect().top * scale) * 10) / 10, foldOpen: !!doc.querySelector('details.lean-preamble')?.open, viewer: !!document.querySelector('.annotation-viewer') })
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  window.__foldNow = () => Math.round(performance.now() - t0)
}, found)
await sleep(500)

const link = await page.evaluate(({ sectionId, name }) => {
  const frame = [...document.querySelectorAll(`[data-shape-id="${sectionId}"] iframe`)].find(f => !f.closest('.annotation-viewer'))
  const element = frame.contentDocument.querySelector(`[data-lean-jump-label="${name}"]`)
  const at = frame.getBoundingClientRect()
  const scale = frame.offsetWidth ? at.width / frame.offsetWidth : 1
  const r = element.getBoundingClientRect()
  const x = at.left + (r.left + r.width / 2) * scale, y = at.top + (r.top + r.height / 2) * scale
  return { x, y, hit: document.elementFromPoint(x, y) === frame, text: element.textContent.trim() }
}, found)
assert.ok(link.hit, `the name ${found.name} is not under the pointer on the canvas: ${JSON.stringify(link)}`)
const clickedAt = await page.evaluate(() => window.__foldNow())
await page.mouse.click(link.x, link.y)
await page.waitForSelector('.annotation-viewer', { timeout: 20_000 }).catch(() => {})
await sleep(2500)
const viewer = await page.evaluate(() => {
  const v = document.querySelector('.annotation-viewer')
  return v && { state: v.className, surface: v.getAttribute('data-managed-surface-id') }
})
const closedAt = await page.evaluate(() => window.__foldNow())
await page.locator('.annotation-viewer [aria-label="Close viewer"]').first().click().catch(() => {})
await page.waitForSelector('.annotation-viewer', { state: 'detached', timeout: 5000 }).catch(() => {})
await sleep(2500)
const samples = await page.evaluate(() => window.__foldSamples)
const before = samples.filter(s => s.t < clickedAt)
const y0 = before.at(-1)?.y
const firstAfter = samples.find(s => s.t > clickedAt + 5)
const whileOpen = samples.filter(s => s.t > clickedAt && s.t <= closedAt)
const afterClose = samples.filter(s => s.t > closedAt)
const off = list => list.reduce((most, s) => Math.max(most, Math.abs(s.y - y0)), 0)
check('a click on a name defined in the fold opens a viewer on it', !!viewer && /annotation-viewer--pinned/.test(viewer.state) && new RegExp(found.name.split('.').pop()).test(viewer.surface), { clicked: link, viewer })
check('the fold opened while the viewer was open', whileOpen.some(s => s.foldOpen), { foldOpenFrames: whileOpen.filter(s => s.foldOpen).length, frames: whileOpen.length })
check("the reader's result does not move on the first frame after the click", firstAfter && Math.abs(firstAfter.y - y0) <= 1, { y0, firstAfter })
check("the reader's result does not move while the viewer is open", whileOpen.length > 0 && off(whileOpen) <= 1, { y0, mostOff: off(whileOpen), frames: whileOpen.length, firstOff: whileOpen.find(s => Math.abs(s.y - y0) > 1) })
check("the reader's result does not move when the viewer closes", afterClose.length > 0 && off(afterClose) <= 1, { y0, mostOff: off(afterClose), frames: afterClose.length, firstOff: afterClose.find(s => Math.abs(s.y - y0) > 1) })
check('the fold is closed again after the viewer closes', afterClose.length > 0 && !afterClose.at(-1).foldOpen, { lastSample: afterClose.at(-1) })

if (outDir) writeFileSync(join(outDir, 'lean-preamble-fold.json'), JSON.stringify({ found, link, viewer, clickedAt, closedAt, results, samples, errors }, null, 1))
await browser.close()
const failed = results.filter(r => !r.ok).map(r => r.name)
assert.equal(failed.length, 0, `failed: ${failed.join('; ')} (${new Date().toISOString()})`)
