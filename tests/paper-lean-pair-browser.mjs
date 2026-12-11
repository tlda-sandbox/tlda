#!/usr/bin/env node
// An authored pairing between a printed passage and a Lean declaration,
// followed in a real browser with a real mouse, on the fixture project of
// tests/fixtures/paper-lean-column/make-project.mjs (fixture-based: its main
// paper defines the sampling variance in an equation item on p. 17, whose
// Lean block declares `samplingVariance`, and prints it again, unlabelled,
// near the end).
//
// node tests/paper-lean-pair-browser.mjs <origin> <project> [--out DIR]
//
// The reader reads the late, unlabelled display; places a note on it with the
// note tool; types `[->lean:M.samplingVariance]`; clicks the link. Checks:
//   authored  the note's link reads "linked by <author>", with no check badge
//   aligned   the declaration line in the p. 17 section of the real column is
//             within 4 px of the passage the note is anchored to; the camera
//             and the paper did not move
//   again     after another reading action moved the column, a second click
//             brings the pairing back
//   rebuild   after a source edit is built, the declaration is still level
//             (no click), and a click keeps it so
//   keyboard  the link focused and Enter does what a press does, and does not
//             start editing the note
// and the author's pairings, `-- printed at:` lines in the fixture's Lean:
//   authorUnread  a line that is not a \ref or a file.tex:line says so
//   authorRef     "treatedMean printed at p. 17" (a \ref), its equation on
//                 screen: the declaration comes level with it, only the column moves
//   authorLine    "samplingVariance printed at p. 43" (a source line), off
//                 screen: the paper comes to the declaration, which stays where
//                 it is read; the view moves only up or down
// A rebuild is a source submission through the project's source room, as a
// linked checkout's edit is. The test must be run against a dev server (vite)
// whose /src modules the page can import: it reads the passage's place
// through the app's own anchor resolution.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const { chromium } = createRequire(import.meta.url)('playwright')
const args = process.argv.slice(2)
const outDir = args.includes('--out') ? args.splice(args.indexOf('--out'), 2)[1] : null
const [origin, project] = args
if (!origin || !project) {
  console.error('usage: node tests/paper-lean-pair-browser.mjs <origin> <project> [--out DIR]')
  process.exit(2)
}
if (outDir) mkdirSync(outDir, { recursive: true })
const LABEL = 'lean:M.samplingVariance'
const ANCHOR = 'lean-label-lean-M-samplingVariance'
const SECTION = `shape:${project}--parts-page-`
const TOLERANCE = 4
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function api(path, init) {
  const response = await fetch(`${origin}${path}`, init)
  const text = await response.text()
  if (!response.ok) throw new Error(`${init?.method || 'GET'} ${path}: HTTP ${response.status} ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : null
}

// A source edit through the project's source room: every file as it is, the
// samplingVariance body changed, so the p. 17 section is rebuilt.
async function rebuild() {
  const before = await api(`/api/projects/${project}`)
  const read = async path => (await fetch(`${origin}/api/projects/${project}/source/${encodeURIComponent(path)}`)).text()
  const files = []
  for (const path of ['main.tex', 'supplement.tex', 'checks/main/claims.lean', 'checks/supplement/claims.lean']) files.push({ path, content: await read(path) })
  const lean = files.find(f => f.path === 'checks/main/claims.lean')
  // The declaration's body, below its first line: the section is rebuilt
  // with new content, and what is above the declaration stays as it was.
  const body = /(\n  \(ys\.map \(fun y => \(y - treatedMean ys\) \^ 2\)\)\.sum \/ )(?:ys\.length|\(ys\.length\))/
  assert.ok(body.test(lean.content), 'the samplingVariance body to edit was not read back')
  lean.content = lean.content.replace(body, (whole, head) => `${head}${whole.endsWith('(ys.length)') ? 'ys.length' : '(ys.length)'}`)
  const submitted = await api(`/api/projects/${project}/source-room/files`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    // Unguarded: a project created through the API's bootstrap submission
    // refuses a guarded resubmission as unrelated to its room's baseline.
    body: JSON.stringify({ sourceManifest: files.map(f => f.path), files, editedBy: 'paper-lean-pair-browser' }),
  })
  return { from: before.sourceRevision, to: submitted.revision }
}

// Where things are on screen, from the page.
const measure = page => page.evaluate(async ([anchorId, section]) => {
  const editor = window.__tldraw_editor__
  const note = editor.getCurrentPageShapes().find(s => s.type === 'math-note' && String(s.props.text).includes('[->lean:'))
  let passage = null
  if (note?.meta?.sourceAnchor) {
    const { resolveAnnotationSourceAnchor } = await import('/src/annotationSourceAnchor.ts')
    const pages = editor.getCurrentPageShapes().filter(s => s.type === 'svg-page' && !s.id.includes('--parts-'))
      .sort((a, b) => a.y - b.y)
    const resolved = await resolveAnnotationSourceAnchor(editor, {
      name: new URLSearchParams(location.search).get('project'), format: 'svg',
      pages: pages.map(s => ({ bounds: { x: s.x, y: s.y, width: s.props.w, height: s.props.h }, width: s.props.w, height: s.props.h })),
    }, note.meta.sourceAnchor)
    if (resolved?.anchored) passage = { pageY: resolved.canvasY, screenY: editor.pageToViewport({ x: 0, y: resolved.canvasY }).y }
  }
  let statement = null
  for (const frame of document.querySelectorAll('iframe')) {
    let el = null
    try { el = frame.contentDocument?.getElementById(anchorId) } catch { continue }
    if (!el) continue
    const at = frame.getBoundingClientRect()
    const scale = at.width / (frame.offsetWidth || at.width)
    const line = (el.closest('.line') || el).getBoundingClientRect()
    const container = editor.getContainer().getBoundingClientRect()
    statement = { screenY: at.y + line.y * scale - container.y, text: (el.closest('.line') || el).textContent.trim().slice(0, 80), visible: at.width > 0 && frame.style.visibility !== 'hidden' }
  }
  const paper = Object.fromEntries(editor.getCurrentPageShapes().filter(s => s.type === 'svg-page' && !s.id.includes('--parts-')).map(s => [s.id, [s.x, s.y]]))
  const sections = editor.getCurrentPageShapes().filter(s => s.id.startsWith(section))
  return { camera: editor.getCamera(), passage, statement, paper, sectionUrls: Object.fromEntries(sections.map(s => [s.id, s.props.url])) }
}, [ANCHOR, SECTION])

// The author's pairings: a declaration's line on screen, and the place the
// paper prints what it is paired with, read the ways the app already reads
// them (a source line as a note's anchor resolves; a \ref as a doc link does).
const measureAt = (page, anchorId, place) => page.evaluate(async ([anchorId, place]) => {
  const editor = window.__tldraw_editor__
  const sheets = editor.getCurrentPageShapes().filter(s => s.type === 'svg-page' && !s.id.includes('--parts-')).sort((a, b) => a.y - b.y)
  const pages = sheets.map(s => ({ bounds: { x: s.x, y: s.y, width: s.props.w, height: s.props.h }, width: s.props.w, height: s.props.h }))
  let pageY = null
  if (place.file) {
    const { resolveAnnotationSourceAnchor } = await import('/src/annotationSourceAnchor.ts')
    const resolved = await resolveAnnotationSourceAnchor(editor, { name: new URLSearchParams(location.search).get('project'), format: 'svg', pages }, { file: place.file, line: place.line, column: 0 })
    if (resolved?.anchored) pageY = resolved.canvasY
  } else {
    const { resolveLabel } = await import('/src/sourceMap.ts')
    const { refToCanvas } = await import('/src/docLinks.ts')
    const label = resolveLabel(place.ref)
    const at = label && refToCanvas({ page: label.page, pdfY: label.yTop }, pages, 792)
    if (at) pageY = at.y
  }
  let statement = null
  for (const frame of document.querySelectorAll('iframe')) {
    let el = null
    try { el = frame.contentDocument?.getElementById(anchorId) } catch { continue }
    if (!el) continue
    const at = frame.getBoundingClientRect()
    const scale = at.width / (frame.offsetWidth || at.width)
    const line = (el.closest('.line') || el).getBoundingClientRect()
    const container = editor.getContainer().getBoundingClientRect()
    statement = { screenY: at.y + line.y * scale - container.y, text: (el.closest('.line') || el).textContent.trim().slice(0, 80) }
  }
  const paper = Object.fromEntries(sheets.map(s => [s.id, [s.x, s.y]]))
  return { camera: editor.getCamera(), passage: pageY === null ? null : { pageY, screenY: editor.pageToViewport({ x: 0, y: pageY }).y }, statement, paper }
}, [anchorId, place])

// A chip in a Paper ⇄ Lean section, by its text, pressed with the mouse.
async function clickInColumn(page, selector, text) {
  const at = await page.evaluate(([selector, text]) => {
    for (const frame of document.querySelectorAll('iframe')) {
      let el = null
      try { el = [...frame.contentDocument.querySelectorAll(selector)].find(e => e.textContent.includes(text)) } catch { continue }
      if (!el) continue
      const f = frame.getBoundingClientRect()
      const scale = f.width / (frame.offsetWidth || f.width)
      const r = el.getBoundingClientRect()
      const x = f.x + (r.x + r.width / 2) * scale, y = f.y + (r.y + r.height / 2) * scale
      if (y < 0 || y > innerHeight || x < 0 || x > innerWidth) continue
      return { x, y, text: el.textContent, title: el.title || '' }
    }
    return null
  }, [selector, text])
  if (at) { await page.mouse.click(at.x, at.y); await sleep(3000) }
  return at
}

// The column shows a section's text: for an assertion on what it says.
const columnText = (page, text) => page.evaluate(text => [...document.querySelectorAll('iframe')].some(frame => {
  try { return frame.contentDocument.body.textContent.includes(text) } catch { return false }
}), text)

const level = m => m.passage && m.statement ? Math.abs(m.passage.screenY - m.statement.screenY) : null
const sameCamera = (a, b) => Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01 && Math.abs(a.z - b.z) < 1e-6
const paperMoved = (a, b) => Object.entries(b.paper).filter(([id, [x, y]]) => !a.paper[id] || a.paper[id][0] !== x || a.paper[id][1] !== y).length

async function clickLink(page) {
  const link = await page.evaluate(() => {
    const el = [...document.querySelectorAll('.lean-pair-link')].find(e => e.getBoundingClientRect().width > 0)
    if (!el) return null
    // On the link's own words: the widest box it draws.
    const r = [...el.getClientRects()].sort((a, b) => b.width - a.width)[0]
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: el.textContent, by: el.nextElementSibling?.textContent || '', title: el.title }
  })
  if (!link) return null
  await page.mouse.click(link.x, link.y)
  await sleep(2500)
  return link
}

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
const page = await context.newPage()
const errors = []
page.on('pageerror', error => errors.push(error.message))
const results = {}
try {
  await page.goto(`${origin}/?project=${encodeURIComponent(project)}&name=pair-reader`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(section => window.__tldraw_editor__?.getCurrentPageShapes().filter(s => s.id.startsWith(section)).length > 1, SECTION, { timeout: 120_000 })
  await sleep(5000)
  // The room is kept: a note an earlier run left is removed, so this run's is the one read.
  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    const old = editor.getCurrentPageShapes().filter(s => s.type === 'math-note' && String(s.props.text).includes('[->lean:'))
    if (old.length) editor.deleteShapes(old.map(s => s.id))
  })
  await sleep(1000)

  // Read the late, unlabelled display: find it on its page by its text.
  const display = await page.evaluate(async () => {
    const editor = window.__tldraw_editor__
    const { sourceToPage } = await import('/src/sourceMap.ts')
    const tex = await (await fetch(`/api/projects/${new URLSearchParams(location.search).get('project')}/source/main.tex`)).text()
    const line = tex.split('\n').findIndex(l => l.includes('% unlabelled sampling variance display')) + 2
    const at = sourceToPage('main.tex', line) || sourceToPage('./main.tex', line)
    return { line, at }
  })
  if (!display.at) throw new Error(`the unlabelled display's line ${display.line} has no place in the source map`)
  // Put that page's display at the middle of the screen, the paper at the left.
  await page.evaluate(({ at }) => {
    const editor = window.__tldraw_editor__
    const paper = editor.getCurrentPageShapes().filter(s => s.type === 'svg-page' && !s.id.includes('--parts-')).sort((a, b) => a.y - b.y)[at.page - 1]
    const y = paper.y + at.y * paper.props.h / 792
    editor.setCamera({ x: -paper.x + 60, y: -(y - 450), z: 1 })
  }, display)
  await sleep(3000)

  // Author: the note tool, a real click on the display, the link typed.
  const clickAt = await page.evaluate(({ at }) => {
    const editor = window.__tldraw_editor__
    const paper = editor.getCurrentPageShapes().filter(s => s.type === 'svg-page' && !s.id.includes('--parts-')).sort((a, b) => a.y - b.y)[at.page - 1]
    const y = paper.y + at.y * paper.props.h / 792
    const screen = editor.pageToViewport({ x: paper.x + paper.props.w * 0.5, y })
    const container = editor.getContainer().getBoundingClientRect()
    editor.setCurrentTool('math-note')
    return { x: container.x + screen.x, y: container.y + screen.y }
  }, display)
  await page.mouse.click(clickAt.x, clickAt.y)
  await sleep(1500)
  await page.keyboard.type(`Same formula: [->${LABEL}]`)
  await sleep(500)
  await page.keyboard.press('Escape')
  await sleep(500)
  await page.keyboard.press('Escape')
  await sleep(2500)
  const authored = await page.evaluate(() => {
    const note = window.__tldraw_editor__.getCurrentPageShapes().find(s => s.type === 'math-note' && String(s.props.text).includes('[->lean:'))
    return note && { id: note.id, text: note.props.text, anchor: note.meta.sourceAnchor, authorId: note.meta.authorId, authorName: note.meta.authorName }
  })
  const before = await measure(page)
  const link = await clickLink(page)
  const after = await measure(page)
  results.authored = { note: authored, link, pass: !!authored?.anchor && !!link && /linked by/.test(link.by) && !/[✓◐✗]/.test(link.text + link.by) }
  results.aligned = { passage: after.passage, statement: after.statement, levelPx: level(after), cameraBefore: before.camera, cameraAfter: after.camera, paperMoved: paperMoved(before, after),
    pass: level(after) !== null && level(after) <= TOLERANCE && sameCamera(before.camera, after.camera) && paperMoved(before, after) === 0 }
  if (outDir) await page.screenshot({ path: join(outDir, 'aligned.png') })

  // Another reading action moves the column: a Lean citation on the paper.
  const citation = await page.evaluate(() => {
    const b = [...document.querySelectorAll('.paper-lean-citation')].filter(x => !x.closest('.fleet-docview'))
      .map(x => ({ r: x.getBoundingClientRect(), label: x.dataset.label })).find(x => x.r.y > 80 && x.r.y < 820 && x.r.x > 0 && x.r.x < 1400)
    return b && { x: b.r.x + b.r.width / 2, y: b.r.y + b.r.height / 2, label: b.label }
  })
  let moved = null
  if (citation) { await page.mouse.click(citation.x, citation.y); await sleep(2500); moved = await measure(page) }
  const camera1 = (await measure(page)).camera
  await clickLink(page)
  const again = await measure(page)
  results.again = { citation, levelAfterOtherAction: moved && level(moved), levelPx: level(again),
    pass: level(again) !== null && level(again) <= TOLERANCE && sameCamera(camera1, again.camera) }

  // A build lands: the declaration stays level without a click; a click keeps it.
  const t0 = await measure(page)
  const submitted = await rebuild()
  await page.waitForFunction(([section, urls]) => window.__tldraw_editor__.getCurrentPageShapes()
    .some(s => s.id.startsWith(section) && urls[s.id] && urls[s.id] !== s.props.url), [SECTION, t0.sectionUrls], { timeout: 180_000 })
  await sleep(6000)
  const built = await measure(page)
  await clickLink(page)
  const rebuilt = await measure(page)
  results.rebuild = { submitted, levelBeforePx: level(t0), levelAfterBuildPx: level(built), levelAfterClickPx: level(rebuilt), statement: rebuilt.statement?.text,
    cameraKept: sameCamera(t0.camera, built.camera) && sameCamera(built.camera, rebuilt.camera), paperMoved: paperMoved(t0, rebuilt),
    pass: level(built) !== null && level(built) <= TOLERANCE && level(rebuilt) !== null && level(rebuilt) <= TOLERANCE && sameCamera(t0.camera, rebuilt.camera) && paperMoved(t0, rebuilt) === 0 }
  if (outDir) await page.screenshot({ path: join(outDir, 'rebuilt.png') })

  // Keyboard: the column moved away, the note's link focused, Enter.
  const awayCitation = await page.evaluate(() => {
    const b = [...document.querySelectorAll('.paper-lean-citation')].filter(x => !x.closest('.fleet-docview'))
      .map(x => ({ r: x.getBoundingClientRect(), label: x.dataset.label })).find(x => x.r.y > 80 && x.r.y < 820 && x.r.x > 0 && x.r.x < 1400)
    return b && { x: b.r.x + b.r.width / 2, y: b.r.y + b.r.height / 2, label: b.label }
  })
  if (awayCitation) { await page.mouse.click(awayCitation.x, awayCitation.y); await sleep(2500) }
  const away = await measure(page)
  const keyCamera = away.camera
  const focused = await page.evaluate(() => {
    const el = [...document.querySelectorAll('.lean-pair-link')].find(e => e.getBoundingClientRect().width > 0)
    el?.focus()
    return document.activeElement === el
  })
  await page.keyboard.press('Enter')
  await sleep(2500)
  const keyed = await measure(page)
  const editing = await page.evaluate(() => window.__tldraw_editor__.getEditingShapeId())
  // Only a column moved away first shows that Enter brought it back.
  results.keyboard = { focused, levelAwayPx: level(away), levelPx: level(keyed), editing,
    pass: focused && level(away) !== null && level(away) > 50 && level(keyed) !== null && level(keyed) <= TOLERANCE && sameCamera(keyCamera, keyed.camera) && !editing }

  // The author's pairings, read in the column at p. 17.
  await page.evaluate(section => {
    const editor = window.__tldraw_editor__
    const p17 = editor.getCurrentPageShapes().filter(s => s.type === 'svg-page' && !s.id.includes('--parts-')).sort((a, b) => a.y - b.y)[16]
    editor.setCamera({ x: -p17.x + 60, y: -(p17.y + 250), z: 1 })
  }, SECTION)
  await sleep(3000)
  // The reader brings the column to p. 17 as one does: a Lean citation there.
  const p17citation = await page.evaluate(() => {
    const b = [...document.querySelectorAll('.paper-lean-citation')].filter(x => !x.closest('.fleet-docview'))
      .map(x => ({ r: x.getBoundingClientRect(), label: x.dataset.label })).find(x => x.r.y > 80 && x.r.y < 820 && x.r.x > 0 && x.r.x < 1400)
    return b && { x: b.r.x + b.r.width / 2, y: b.r.y + b.r.height / 2, label: b.label }
  })
  if (p17citation) await page.mouse.click(p17citation.x, p17citation.y)
  await sleep(4000)
  results.authorUnread = { shown: await columnText(page, 'not a \\ref{label} or a file.tex:line'), pass: await columnText(page, 'not a \\ref{label} or a file.tex:line') }

  // On screen: treatedMean beside its labelled equation on p. 17. Only the column moves.
  const refBefore = await measureAt(page, 'lean-label-lean-M-treatedMean', { ref: 'eq:sampling-variance' })
  const refChip = await clickInColumn(page, '[data-printed-at]', 'treatedMean printed at')
  const refAfter = await measureAt(page, 'lean-label-lean-M-treatedMean', { ref: 'eq:sampling-variance' })
  results.authorRef = { chip: refChip, levelPx: level(refAfter), passage: refAfter.passage, statement: refAfter.statement, paperMoved: paperMoved(refBefore, refAfter),
    pass: !!refChip && /linked by author|pairing, not part of Lean/.test(refChip.title) && level(refAfter) !== null && level(refAfter) <= TOLERANCE && sameCamera(refBefore.camera, refAfter.camera) && paperMoved(refBefore, refAfter) === 0 }

  // Off screen: samplingVariance beside its unlabelled reprint on p. 43, by
  // source line. The paper comes to the declaration, which stays where it was read.
  const lineBefore = await measureAt(page, 'lean-label-lean-M-samplingVariance', { file: './main.tex', line: display.line })
  const lineChip = await clickInColumn(page, '[data-printed-at]', 'samplingVariance printed at')
  const lineAfter = await measureAt(page, 'lean-label-lean-M-samplingVariance', { file: './main.tex', line: display.line })
  const stayed = lineBefore.statement && lineAfter.statement ? Math.abs(lineBefore.statement.screenY - lineAfter.statement.screenY) : null
  results.authorLine = { chip: lineChip, levelPx: level(lineAfter), declarationMovedOnScreenPx: stayed, passage: lineAfter.passage, statement: lineAfter.statement,
    cameraX: [lineBefore.camera.x, lineAfter.camera.x], zoom: [lineBefore.camera.z, lineAfter.camera.z], paperMoved: paperMoved(lineBefore, lineAfter),
    pass: !!lineChip && level(lineAfter) !== null && level(lineAfter) <= TOLERANCE && stayed !== null && stayed <= TOLERANCE &&
      lineBefore.camera.x === lineAfter.camera.x && lineBefore.camera.z === lineAfter.camera.z && paperMoved(lineBefore, lineAfter) === 0 }
  if (outDir) await page.screenshot({ path: join(outDir, 'author-line.png') })
} catch (error) {
  results.error = { pass: false, error: String(error?.stack || error) }
}
await browser.close()
for (const [name, result] of Object.entries(results)) console.log(`${result.pass ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify({ ...result, pass: undefined })}`)
console.log(`page errors: ${JSON.stringify(errors.slice(0, 5))}`)
if (outDir) writeFileSync(join(outDir, 'results.json'), JSON.stringify({ results, errors }, null, 1))
const failed = Object.entries(results).filter(([, r]) => !r.pass).map(([n]) => n)
const expected = ['authored', 'aligned', 'again', 'rebuild', 'keyboard', 'authorUnread', 'authorRef', 'authorLine'].filter(n => !results[n])
assert.equal(failed.length + expected.length, 0, `failed: ${[...failed, ...expected.map(n => `${n} (not reached)`)].join(', ')} (fixture ${project} at ${origin}, ${new Date().toISOString()})`)
