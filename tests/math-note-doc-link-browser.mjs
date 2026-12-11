#!/usr/bin/env node
// A note's paper link (`[->label]`) driven with a real mouse in a real
// browser, on the fixture project of tests/fixtures/paper-lean-column/
// make-project.mjs (fixture-based: its p. 17 prints the labelled equation
// eq:sampling-variance; the note is placed on p. 43).
//
// node tests/math-note-doc-link-browser.mjs <origin> <project> [--out DIR]
//
// The reader places a note with the note tool on p. 43 and types
// `see [->eq:sampling-variance]`. Checks:
//   fresh      the link has its preview eye at once, without a reload
//   linkClick  on the unselected note, a click on the link's words opens the
//              place it names (p. 17) in a pinned card; the view does not move,
//              and the card stays when the pointer leaves
//   eyeClick   a click on the eye opens the same pinned card
//   eyeRest    with Link previews on Hover, resting on the eye opens the card
//              as a preview, and leaving the eye closes it; on Click (the
//              default) resting opens nothing. Run first: after a pinned card
//              from this link is closed, a Hover-mode preview can close itself
//              at once (seen in this sandbox; AnnotationViewer's leave timer)
// It must be run against a dev server (vite): it sets Link previews through
// the app's own preference module, as the Preferences control does.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const { chromium } = createRequire(import.meta.url)('playwright')
const args = process.argv.slice(2)
const outDir = args.includes('--out') ? args.splice(args.indexOf('--out'), 2)[1] : null
const [origin, project] = args
if (!origin || !project) {
  console.error('usage: node tests/math-note-doc-link-browser.mjs <origin> <project> [--out DIR]')
  process.exit(2)
}
if (outDir) mkdirSync(outDir, { recursive: true })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const NOTE_TEXT = 'see [->eq:sampling-variance]'

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
const page = await context.newPage()
const errors = []
page.on('pageerror', error => errors.push(error.message))
const results = {}

// The cards on screen, by state.
const cards = () => page.evaluate(() => [...document.querySelectorAll('.annotation-viewer')]
  .filter(v => { const r = v.getBoundingClientRect(); const s = getComputedStyle(v); return r.width > 0 && s.display !== 'none' && s.visibility !== 'hidden' })
  .map(v => ({ state: (v.className.match(/annotation-viewer--(\w+)/) || [])[1] || '', text: v.textContent.trim().slice(0, 60) })))
const camera = () => page.evaluate(() => { const c = window.__tldraw_editor__.getCamera(); return { x: c.x, y: c.y, z: c.z } })
const sameCamera = (a, b) => Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01 && a.z === b.z
// The note's link and eye on screen.
const linkAndEye = () => page.evaluate(text => {
  const note = [...document.querySelectorAll('.doc-link')].find(l => l.dataset.refLabel === 'eq:sampling-variance' && l.closest('.tl-shape'))
  const box = el => { if (!el) return null; const r = [...el.getClientRects()].sort((a, b) => b.width - a.width)[0]; return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 } }
  const eye = note?.previousElementSibling?.classList.contains('tlda-preview-eye') ? note.previousElementSibling : null
  return { link: box(note), eye: box(eye), text }
}, NOTE_TEXT)
const unselected = async () => {
  // Not Esc: after a pinned card is closed by its button, Esc leaves the next
  // eye preview unshown (seen in this sandbox, cause not established).
  await page.evaluate(() => { window.__tldraw_editor__.selectNone() })
  await sleep(500)
}
// A pinned card closes by its own close button, pressed with the mouse.
const closeCards = async () => {
  for (let i = 0; i < 4; i++) {
    const close = await page.evaluate(() => {
      const button = [...document.querySelectorAll('.annotation-viewer button[aria-label="Close viewer"]')].find(b => b.getBoundingClientRect().width > 0)
      const r = button?.getBoundingClientRect()
      return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })
    if (!close) break
    await page.mouse.click(close.x, close.y)
    await sleep(600)
  }
  assert.equal((await cards()).length, 0, 'a card stayed open after its close button was pressed')
}

try {
  await page.goto(`${origin}/?project=${encodeURIComponent(project)}&name=doc-link-reader`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => window.__tldraw_editor__?.getCurrentPageShapes().some(s => s.type === 'svg-page'), null, { timeout: 120_000 })
  await sleep(5000)
  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    const old = editor.getCurrentPageShapes().filter(s => s.type === 'math-note' && String(s.props.text).includes('[->eq:sampling-variance]'))
    if (old.length) editor.deleteShapes(old.map(s => s.id))
  })
  // Author: the note tool, a click on p. 43, the link typed.
  const at = await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    const p43 = editor.getCurrentPageShapes().filter(s => s.type === 'svg-page' && !s.id.includes('--parts-')).sort((a, b) => a.y - b.y)[42]
    editor.setCamera({ x: -p43.x + 60, y: -(p43.y + 300), z: 1 })
    editor.setCurrentTool('math-note')
    const s = editor.pageToViewport({ x: p43.x + 400, y: p43.y + 550 })
    const c = editor.getContainer().getBoundingClientRect()
    return { x: c.x + s.x, y: c.y + s.y }
  })
  await sleep(2500)
  await page.mouse.click(at.x, at.y)
  await sleep(1500)
  await page.keyboard.type(NOTE_TEXT)
  await sleep(400)
  await page.keyboard.press('Escape')
  await sleep(400)
  await page.keyboard.press('Escape')
  await sleep(2500)
  await unselected()

  let els = await linkAndEye()
  results.fresh = { link: els.link, eye: els.eye, pass: !!els.link && !!els.eye }

  // Resting on the eye: nothing on Click (the default), a preview on Hover.
  let restClick = null, restHover = null, leftHover = null, hoverProbe = null
  if (els.eye) {
    await page.mouse.move(els.eye.x, els.eye.y)
    await sleep(2500)
    restClick = await cards()
    await page.mouse.move(1100, 120)
    await sleep(800)
    await page.evaluate(async () => {
      const profile = await import('/src/readabilityProfile.ts')
      profile.setDeviceReadabilityOverride(profile.getCurrentReadabilityDeviceId(), 'linkPreview', 'hover')
    })
    await sleep(500)
    els = await linkAndEye()
    hoverProbe = await page.evaluate(async eye => {
      const { linkPreviewMode } = await import('/src/previewEye.ts')
      return { mode: linkPreviewMode(), under: document.elementFromPoint(eye.x, eye.y)?.className }
    }, els.eye)
    await page.mouse.move(els.eye.x, els.eye.y, { steps: 5 })
    await sleep(2500)
    restHover = await cards()
    await page.mouse.move(1100, 120)
    await sleep(1500)
    leftHover = await cards()
    await page.evaluate(async () => {
      const profile = await import('/src/readabilityProfile.ts')
      profile.setDeviceReadabilityOverride(profile.getCurrentReadabilityDeviceId(), 'linkPreview', 'click')
    })
  }
  results.eyeRest = { hoverProbe, restOnClickMode: restClick, restOnHoverMode: restHover, afterLeaving: leftHover,
    pass: !!restClick && restClick.length === 0 && !!restHover && restHover.some(c => c.state === 'hovering') && !!leftHover && leftHover.length === 0 }

  // The link's words, on the unselected note.
  const c0 = await camera()
  await page.mouse.click(els.link.x, els.link.y)
  await sleep(2000)
  const clicked = await cards()
  await page.mouse.move(1100, 120)
  await sleep(1500)
  const afterLeave = await cards()
  const c1 = await camera()
  results.linkClick = { cards: clicked, afterLeave, cameraKept: sameCamera(c0, c1),
    pass: clicked.some(c => c.state === 'pinned') && afterLeave.some(c => c.state === 'pinned') && sameCamera(c0, c1) }
  if (outDir) await page.screenshot({ path: join(outDir, 'link-click.png') })
  await closeCards()
  await unselected()

  // The eye, clicked.
  els = await linkAndEye()
  if (els.eye) {
    await page.mouse.click(els.eye.x, els.eye.y)
    await sleep(2000)
  }
  const eyeClicked = await cards()
  results.eyeClick = { eye: els.eye, cards: eyeClicked, pass: eyeClicked.some(c => c.state === 'pinned') }
  await closeCards()
  await unselected()

} catch (error) {
  results.error = { pass: false, error: String(error?.stack || error) }
}
await browser.close()
for (const [name, result] of Object.entries(results)) console.log(`${result.pass ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify({ ...result, pass: undefined })}`)
console.log(`page errors: ${JSON.stringify(errors.slice(0, 5))}`)
if (outDir) writeFileSync(join(outDir, 'results.json'), JSON.stringify({ results, errors }, null, 1))
const failed = Object.entries(results).filter(([, r]) => !r.pass).map(([n]) => n)
const missing = ['fresh', 'eyeRest', 'linkClick', 'eyeClick'].filter(n => !results[n])
assert.equal(failed.length + missing.length, 0, `failed: ${[...failed, ...missing.map(n => `${n} (not reached)`)].join(', ')} (fixture ${project} at ${origin}, ${new Date().toISOString()})`)
