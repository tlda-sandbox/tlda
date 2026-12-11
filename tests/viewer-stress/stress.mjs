#!/usr/bin/env node
// Paper ⇄ Lean column stress suite. Drives the real app in Chromium against a
// TeX project whose Lean is read beside the paper (src/besidePaperRestack.ts,
// src/hooks/columnHandle.ts) and measures, per run:
//   stationary  a rebuild lands while the reader holds still: nothing on screen
//               moves, and no section's text disappears while its new version loads;
//   drag        drag the bar and release: after mouse-up the saved offset and
//               the column's position never change again;
//   rebuild-drag a rebuild lands during a drag: the drag continues, the bar is not lost;
//   marker      click a "Lean · <item>" marker on the paper: the Lean statement
//               lands level with the printed item, and the camera does not jump;
//   names       click a Lean name and notation symbols in a section: the
//               annotation viewer opens the declaration, and its Back returns;
//   panzoom     fast pans and zooms over the column: no frame longer than 200 ms;
//   two-tabs    two tabs on the project: a drag in one never moves the other's
//               column and never starts a loop.
//
// node tests/viewer-stress/stress.mjs --origin URL --project NAME [options]
//   --cases a,b,...      default: all
//   --runs N             runs per case (default 3)
//   --proxy URL          browser proxy (e.g. socks5://localhost:1055 for a tailnet origin)
//   --rebuild local:DIR  trigger rebuilds by rewriting DIR's fixture (make-paper.mjs --bump)
//   --rebuild wait       wait for rebuilds someone else triggers (up to --rebuild-wait s)
//   --rebuild-wait S     how long to wait for a rebuild to land (default 90)
//   --marker TEXT        the printed item to click, by its heading text (default: an item in view)
//   --offsets 0,small,large   starting saved offsets to run the drag cases from
//   --out DIR            results + screenshots (default ./viewer-stress-out)
//   --viewport WxH       window size (default 1600x1000); --zoom Z for the marker case (default 0.9)
//   --path 'ITEM|a>b>c'  the path case: open ITEM's section, click a, then b and c inside the viewer, then Back
//   --section N          hold the view on the Nth column section (by y) in the stationary and rebuild-drag cases
//   --label TEXT         e.g. "fixture-based" or "real copy"
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  launch, openProject, columnState, startRecorder, stopRecorder, recorderNow, visibleMovement, textGaps,
  cameraMove, heightDrops, handleGrabPoint, placeCamera, longFrames, summarizeWrites,
} from './lib.mjs'

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true'])
  return acc
}, []))
const origin = args.origin || 'http://localhost:5179'
const project = args.project || 'stress'
const RUNS = Number(args.runs || 3)
const CASES = (args.cases || 'stationary,drag,rebuild-drag,marker,names,panzoom,two-tabs').split(',')
const OUT = args.out || 'viewer-stress-out'
const REBUILD = args.rebuild || 'wait'
const REBUILD_WAIT = Number(args['rebuild-wait'] || 90) * 1000
const OFFSETS = { 0: null, small: { dx: 0, dy: 240 }, large: { dx: -1438, dy: 26450 }, 'large-up': { dx: 0, dy: -26000 } }
const offsetNames = (args.offsets || '0,small,large').split(',')
const [VW, VH] = (args.viewport || '1600x1000').split('x').map(Number)
const VIEW = { width: VW, height: VH }
const ZOOM = Number(args.zoom || 0.9)
mkdirSync(OUT, { recursive: true })
const here = dirname(fileURLToPath(import.meta.url))

const results = []
const record = (name, run, ok, data) => {
  const row = { case: name, run, ok, ...data }
  results.push(row)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} #${run} ${JSON.stringify(data).slice(0, 600)}`)
  writeFileSync(join(OUT, 'results.json'), JSON.stringify({ origin, project, label: args.label || '', commit, results }, null, 1))
}

async function buildInfo(page) {
  return page.evaluate(() => fetch('/api/build-info').then(r => r.json()).catch(e => ({ error: String(e) })))
}

let bumpCounter = 0
/** Trigger a rebuild. `claim` (1-based) is the item whose Lean grows by a line; 0 changes only the paper text. */
function triggerRebuild(claim) {
  if (!REBUILD.startsWith('local:')) return false
  const dir = REBUILD.slice('local:'.length)
  bumpCounter++
  // Alternate the bump so each rebuild really changes the section's bytes.
  const bumpArgs = claim ? ['--bump', String(bumpCounter % 2 ? claim : 0)] : []
  execFileSync('node', [join(here, 'make-paper.mjs'), dir, ...bumpArgs])
  if (!claim) execFileSync('bash', ['-c', `printf '\\n%% touch ${Date.now()}\\n' >> "${dir}/main.tex"`])
  return true
}

/** Wait until any column section's version changes; returns the recorder time it was seen, or null. */
async function waitForRebuild(page, before, timeout = REBUILD_WAIT) {
  const start = Date.now()
  const versions = new Map(before.sections.map(s => [s.id, s.url]))
  while (Date.now() - start < timeout) {
    const changed = await page.evaluate(([vs]) => {
      const ed = window.__tldraw_editor__
      const m = new Map(vs)
      return ed.getCurrentPageShapes().some(s => s.type === 'html-page' && m.has(s.id) && m.get(s.id) !== s.props.url) ||
        ed.getCurrentPageShapes().filter(s => s.type === 'html-page' && /-paper-lean\//.test(s.props.url || '')).length !== m.size
    }, [[...versions]])
    if (changed) return page.evaluate(() => window.__rec ? performance.now() - window.__rec.t0 : 0)
    await page.waitForTimeout(100)
  }
  return null
}

async function shot(page, name) {
  const path = join(OUT, `${name}.png`)
  await page.screenshot({ path }).catch(() => {})
  return path
}

/** Put a section on screen beside its page, as a reader holds it. */
async function viewSection(page, index, screenY = 150, z = 1) {
  const st = await columnState(page, project)
  const sorted = [...st.sections].sort((a, b) => a.y - b.y)
  const s = sorted[Math.min(index, sorted.length - 1)]
  await placeCamera(page, s.x, s.y, 760, screenY, z)
  await page.waitForTimeout(2500)
  return { section: s, index: sorted.indexOf(s), count: sorted.length }
}

// ---------------------------------------------------------------- cases

async function caseStationary(browser, run) {
  // Variants by where the changed section is relative to the reader's window.
  const variants = REBUILD.startsWith('local:') ? ['above', 'inview', 'below', 'paper-only'] : ['external']
  for (const variant of variants) {
    const ctx = await browser.newContext({ viewport: VIEW, ...(args.state ? { storageState: args.state } : {}) })
    const page = await openProject(ctx, origin, project, { offset: OFFSETS[offsetNames[run % offsetNames.length]] })
    const at = await viewSection(page, args.section ? Number(args.section) : 12)
    const before = await columnState(page, project)
    await startRecorder(page, project)
    await page.waitForTimeout(800)
    const claim = { above: at.index - 3, inview: at.index + 1, below: at.index + 6, 'paper-only': 0, external: 0 }[variant] + (variant === 'paper-only' || variant === 'external' ? 0 : 1)
    const tTrigger = await recorderNow(page)
    const s0 = await shot(page, `stationary-${variant}-${run}-before`)
    triggerRebuild(variant === 'paper-only' ? 0 : claim)
    const tLand = await waitForRebuild(page, before)
    let s1 = null
    if (tLand !== null) { await page.waitForTimeout(150); s1 = await shot(page, `stationary-${variant}-${run}-landing`) }
    await page.waitForTimeout(7000)
    const s2 = await shot(page, `stationary-${variant}-${run}-after`)
    const rec = await stopRecorder(page)
    const move = visibleMovement(rec.frames, tTrigger)
    const gaps = textGaps(rec.frames, tTrigger)
    const cam = cameraMove(rec.frames, tTrigger, Infinity)
    const cut = heightDrops(rec.frames, tTrigger)
    const ok = tLand !== null && move.max <= 1 && gaps.length === 0 && cut.length === 0 && cam && Math.abs(cam.dx) <= 1 && Math.abs(cam.dy) <= 1
    record('stationary', run, ok, {
      variant, offset: offsetNames[run % offsetNames.length], landedMs: tLand === null ? null : Math.round(tLand - tTrigger), changedClaim: claim,
      maxVisibleMovePx: move.max, worstMove: move.worst, textGaps: gaps.slice(0, 6), onScreenSectionsCutShort: cut.slice(0, 6), cameraMove: cam,
      writes: summarizeWrites(rec.writes, tTrigger), screenshots: [s0, s1, s2].filter(Boolean),
      heightChanges: rec.writes.filter(w => w.dh).map(w => ({ t: Math.round(w.t), id: w.id, source: w.source, h: `${w.hFrom}→${w.hTo}`, v: w.v, vBefore: w.vBefore, frames: w.frames })),
    })
    await ctx.close()
  }
}

async function dragOnce(page, { dy = 220, dx = 0, steps = 20, during = null, holdMs = 0 } = {}) {
  const grab = await handleGrabPoint(page, project)
  if (!grab) return { error: 'no handle on the canvas' }
  await page.mouse.move(grab.x, grab.y)
  const before = await columnState(page, project)
  await page.mouse.down()
  const tDown = await recorderNow(page)
  let x = grab.x, y = grab.y
  for (let i = 1; i <= steps; i++) {
    x = grab.x + (dx * i) / steps; y = grab.y + (dy * i) / steps
    await page.mouse.move(x, y)
    await page.waitForTimeout(16)
  }
  let duringResult = null
  if (during) duringResult = await during({ x, y })
  if (holdMs) await page.waitForTimeout(holdMs)
  const path = await page.evaluate(() => window.__tldraw_editor__.getPath())
  const selected = await page.evaluate(() => window.__tldraw_editor__.getSelectedShapeIds())
  await page.mouse.up()
  const tUp = await recorderNow(page)
  return { grab, before, tDown, tUp, pathAtRelease: path, selectedAtRelease: selected, pointer: { x, y }, duringResult }
}

function afterRelease(rec, tUp, graceMs = 150) {
  const after = rec.frames.filter(f => f.t > tUp + graceMs)
  const offsets = [...new Set(after.map(f => f.offset))]
  const positions = new Set(after.map(f => f.handle ? `${f.handle[0].toFixed(1)},${f.handle[1].toFixed(1)}` : 'none'))
  const sectionMoves = new Set(after.map(f => f.sections.map(s => `${s[1]},${s[2]}`).join('|')))
  const writes = rec.writes.filter(w => w.t > tUp + graceMs)
  const callers = (rec.callers || []).filter(c => c.t > tUp + graceMs)
  return { offsetsAfter: offsets, handlePositionsAfter: positions.size, sectionLayoutsAfter: sectionMoves.size, writesAfter: writes.length, writeSample: writes.slice(0, 5), writersAfter: callers.slice(0, 6) }
}

async function caseDrag(browser, run) {
  for (const name of offsetNames) {
    const ctx = await browser.newContext({ viewport: VIEW, ...(args.state ? { storageState: args.state } : {}) })
    const page = await openProject(ctx, origin, project, { offset: OFFSETS[name] })
    await viewSection(page, 6)
    const start = await columnState(page, project)
    await startRecorder(page, project)
    await page.waitForTimeout(500)
    const dy = run % 2 ? -260 : 260
    const d = await dragOnce(page, { dy, dx: run % 3 === 2 ? 900 : 0 })
    await page.waitForTimeout(10000)
    const rec = await stopRecorder(page)
    const end = await columnState(page, project)
    const s = await shot(page, `drag-${name}-${run}`)
    const a = afterRelease(rec, d.tUp)
    const z = start.camera.z
    const moved = start.offset && end.offset ? { dx: end.offset.dx - start.offset.dx, dy: end.offset.dy - start.offset.dy } : end.offset
    const expectedDy = dy / z
    const followed = moved && Math.abs(moved.dy - expectedDy) <= 4
    const stable = a.offsetsAfter.length <= 1 && a.handlePositionsAfter <= 1 && a.sectionLayoutsAfter <= 1 && a.writesAfter === 0
    record('drag', run, !d.error && followed && stable, {
      startOffsetName: name, startOffset: start.offset, endOffset: end.offset, pointerDy: dy, expectedOffsetDy: expectedDy, offsetMoved: moved,
      pathAtRelease: d.pathAtRelease, ...a, writesDuringDrag: summarizeWrites(rec.writes, d.tDown, d.tUp), error: d.error, screenshot: s,
    })
    await ctx.close()
  }
}

async function caseRebuildDrag(browser, run) {
  const ctx = await browser.newContext({ viewport: VIEW, ...(args.state ? { storageState: args.state } : {}) })
  const page = await openProject(ctx, origin, project, { offset: OFFSETS[offsetNames[run % offsetNames.length]] })
  const at = await viewSection(page, args.section ? Number(args.section) : 8)
  const start = await columnState(page, project)
  await startRecorder(page, project)
  await page.waitForTimeout(500)
  let landed = null
  const shots = []
  const d = await dragOnce(page, {
    dy: 120, steps: 8,
    during: async ({ x, y }) => {
      triggerRebuild(at.index + 1)
      const t0 = Date.now()
      let step = 0, total = 0
      const versions = new Map(start.sections.map(s => [s.id, s.url]))
      while (Date.now() - t0 < REBUILD_WAIT) {
        step++
        // Zero-mean wiggle, so the pointer stays inside the window however long the build takes.
        const dy = step % 20 < 10 ? 5 : -5
        total += dy
        await page.mouse.move(x, y + total)
        await page.waitForTimeout(100)
        if (landed === null) {
          const changed = await page.evaluate(([vs]) => { const m = new Map(vs); return window.__tldraw_editor__.getCurrentPageShapes().some(s => m.has(s.id) && m.get(s.id) !== s.props.url) }, [[...versions]])
          if (changed) { landed = await recorderNow(page); shots.push(await shot(page, `rebuild-drag-${run}-landing`)) }
        } else if (Date.now() - t0 > 0 && (await recorderNow(page)) - landed > 3000) break
      }
      // After the rebuild: a clear further drag the column must follow.
      for (let i = 1; i <= 10; i++) { total += 15; await page.mouse.move(x, y + total); await page.waitForTimeout(30) }
      return { pointerTotalAfterInitial: total }
    },
  })
  await page.waitForTimeout(5000)
  const rec = await stopRecorder(page)
  const end = await columnState(page, project)
  shots.push(await shot(page, `rebuild-drag-${run}-after`))
  const handleLost = rec.writes.filter(w => w.id.includes('paper-lean-handle') && (w.removed || w.added) && w.t >= d.tDown && w.t <= d.tUp)
  const translating = rec.frames.filter(f => f.t >= d.tDown + 200 && f.t <= d.tUp - 50)
  const leftTranslate = translating.filter(f => !/translating/.test(f.tool))
  const z = start.camera.z
  const pointerDy = 120 + (d.duringResult?.pointerTotalAfterInitial || 0)
  const moved = start.offset && end.offset ? end.offset.dy - start.offset.dy : end.offset?.dy
  const a = afterRelease(rec, d.tUp)
  // The camera and bar around any jump of the bar over 1,000 px, and the pointer path the driver sent.
  const jumps = rec.writes.filter(w => w.id.includes('paper-lean-handle') && Math.abs(w.dy || 0) + Math.abs(w.dx || 0) > 1000).slice(0, 3).map(w => ({
    t: Math.round(w.t), dx: w.dx, dy: w.dy, source: w.source, stack: w.stack,
    putsNear: (rec.puts || []).filter(p => Math.abs(p.t - w.t) < 500).map(p => ({ ...p, t: Math.round(p.t) })),
    pointerNear: (rec.pointer || []).filter(p => Math.abs(p.t - w.t) < 1500).map(p => ({ ...p, t: Math.round(p.t) })),
    movesNear: (rec.moves || []).filter(p => Math.abs(p.t - w.t) < 1500).map(p => ({ ...p, t: Math.round(p.t) })).slice(-30),
    frames: rec.frames.filter(f => Math.abs(f.t - w.t) < 250).map(f => ({ t: Math.round(f.t), cam: f.cam.map(v => Math.round(v * 1000) / 1000), handle: f.handle, tool: f.tool })),
  }))
  const ok = landed !== null && handleLost.length === 0 && leftTranslate.length === 0 && Math.abs(moved - pointerDy / z) <= 6 && a.writesAfter === 0
  record('rebuild-drag', run, ok, {
    offset: offsetNames[run % offsetNames.length], landedDuringDrag: landed !== null, handleRemovedOrAdded: handleLost.map(w => ({ t: Math.round(w.t), removed: !!w.removed, added: !!w.added, stack: w.stack })),
    framesOutOfTranslate: leftTranslate.length, firstOutOfTranslate: leftTranslate[0] && { t: Math.round(leftTranslate[0].t), tool: leftTranslate[0].tool },
    pathAtRelease: d.pathAtRelease, pointerDy, offsetDy: moved, barJumps: jumps, grab: d.grab, viewport: VIEW,
    cameraAtDown: rec.frames.find(f => f.t >= d.tDown)?.cam, cameraAtUp: rec.frames.findLast(f => f.t <= d.tUp)?.cam, expected: pointerDy / z, ...a,
    writesDuringDrag: summarizeWrites(rec.writes, d.tDown, d.tUp), screenshots: shots,
    heightChanges: rec.writes.filter(w => w.dh).map(w => ({ t: Math.round(w.t), id: w.id, source: w.source, h: `${w.hFrom}→${w.hTo}`, v: w.v, vBefore: w.vBefore, frames: w.frames })),
    tLanded: landed === null ? null : Math.round(landed), tUp: Math.round(d.tUp),
    pointerEventsDuringDrag: (rec.pointer || []).filter(p => p.t >= d.tDown - 50 && p.t <= d.tUp + 200).map(p => ({ ...p, t: Math.round(p.t) })).slice(0, 40),
    barPutsOver1000: (rec.puts || []).filter(p => Math.abs(p.dx) + Math.abs(p.dy) > 1000).map(p => ({ ...p, t: Math.round(p.t) })),
  })
  await ctx.close()
}

/** Find a column item by its heading text (or the first item of a section near index), and where its marker is. */
async function findItem(page, text, nearIndex) {
  return page.evaluate(async ([text, nearIndex]) => {
    const ed = window.__tldraw_editor__
    const sections = ed.getCurrentPageShapes().filter(s => s.type === 'html-page' && /-paper-lean\//.test(s.props.url || '')).sort((a, b) => a.y - b.y)
    const pick = text ? sections : sections.slice(nearIndex, nearIndex + 1)
    for (const s of pick) {
      const html = await fetch(s.props.url).then(r => r.text())
      const doc = new DOMParser().parseFromString(html, 'text/html')
      for (const h of doc.querySelectorAll('h3')) {
        const anchor = h.querySelector('[data-lean-label]')
        if (!anchor || anchor.dataset.leanLabel.startsWith('lean:')) continue
        if (text && !h.textContent.includes(text)) continue
        return { sectionId: s.id, label: anchor.dataset.leanLabel, title: h.textContent.trim(), x: s.x, y: s.y }
      }
    }
    return null
  }, [text || null, nearIndex])
}

/** The statement's first line in the section's frame, in screen px; the marker's centre. */
async function levels(page, sectionId, label) {
  const frameEl = page.locator(`[data-shape-id="${sectionId}"]:not(.tl-shape-background) iframe`).first()
  const marker = page.locator(`.paper-lean-citation[data-label="${label}"]`).first()
  const m = await marker.boundingBox().catch(() => null)
  const fb = await frameEl.boundingBox().catch(() => null)
  const handle = await frameEl.elementHandle().catch(() => null)
  const frame = handle && await handle.contentFrame()
  if (!frame || !fb) return { marker: m, statement: null }
  const scale = await handle.evaluate(e => e.getBoundingClientRect().width / (e.offsetWidth || 1))
  const st = await frame.evaluate(label => {
    const anchor = [...document.querySelectorAll('[data-lean-label]')].find(e => e.dataset.leanLabel === label)
    const h = anchor?.closest('h3')
    if (!h) return null
    let pre = null
    for (let s = h.nextElementSibling; s; s = s.nextElementSibling) {
      if (s.matches('h1,h2,h3,h4,details')) break
      if (s.matches('pre')) { pre = s; break }
    }
    const r = (pre || h).getBoundingClientRect()
    const line = pre?.querySelector('.line')?.getBoundingClientRect()
    return { top: r.top, lineMid: line ? (line.top + line.bottom) / 2 : r.top + 10, text: (pre || h).textContent.trim().split('\n')[0].slice(0, 80), heading: h.getBoundingClientRect().top }
  }, label)
  if (!st) return { marker: m, statement: null }
  return { marker: m, statement: { top: fb.y + st.top * scale, lineMid: fb.y + st.lineMid * scale, heading: fb.y + st.heading * scale, text: st.text } }
}

async function caseMarker(browser, run) {
  const ctx = await browser.newContext({ viewport: VIEW, ...(args.state ? { storageState: args.state } : {}) })
  const page = await openProject(ctx, origin, project, { offset: OFFSETS[offsetNames[run % offsetNames.length]] })
  const item = await findItem(page, args.marker, 4 + run * 3)
  if (!item) { record('marker', run, false, { error: `no column item ${args.marker || ''}` }); await ctx.close(); return }
  // The reader looks at the printed item's page: paper left, column right.
  const paper = await page.evaluate(id => {
    const ed = window.__tldraw_editor__
    const s = ed.getShape(id)
    const pages = ed.getCurrentPageShapes().filter(p => p.type === 'svg-page')
    const right = Math.max(...pages.map(p => p.x + (p.props.w || 0)))
    return { right }
  }, item.sectionId)
  // The printed item is near the page top of its section's paper page in the
  // fixture; for a named item we scroll until its marker is on screen.
  let m = null
  for (let i = 0; i < 40 && !m; i++) {
    await placeCamera(page, paper.right - 500, item.y + i * 250, Math.round(VIEW.width * 0.56), 300, ZOOM)
    await page.waitForTimeout(400)
    const box = await page.locator(`.paper-lean-citation[data-label="${item.label}"]`).first().boundingBox().catch(() => null)
    if (box && box.y > 120 && box.y < VIEW.height - 200) m = box
  }
  if (!m) { record('marker', run, false, { error: `marker for ${item.label} never on screen`, item }); await ctx.close(); return }
  await page.waitForTimeout(1500)
  await startRecorder(page, project)
  const before = await levels(page, item.sectionId, item.label)
  const s0 = await shot(page, `marker-${run}-before`)
  const tClick = await recorderNow(page)
  await page.mouse.click(m.x + m.width / 2, m.y + m.height / 2)
  await page.waitForTimeout(2500)
  const after = await levels(page, item.sectionId, item.label)
  const s1 = await shot(page, `marker-${run}-after`)
  const rec = await stopRecorder(page)
  const cam = cameraMove(rec.frames, tClick, Infinity)
  const markerMid = after.marker ? after.marker.y + after.marker.height / 2 : null
  const off = after.statement && markerMid !== null ? Math.round(after.statement.lineMid - markerMid) : null
  const ok = off !== null && Math.abs(off) <= 14 && cam && Math.abs(cam.dx) <= 1 && Math.abs(cam.dy) <= 1
  record('marker', run, ok, {
    item: item.title, label: item.label, offset: offsetNames[run % offsetNames.length], statementMinusMarkerPx: off, statementText: after.statement?.text,
    markerBefore: before.marker && Math.round(before.marker.y), markerAfter: after.marker && Math.round(after.marker.y), cameraMove: cam,
    statementBefore: before.statement && Math.round(before.statement.lineMid), statementAfter: after.statement && Math.round(after.statement.lineMid), screenshots: [s0, s1],
  })
  await ctx.close()
}

/** The annotation viewer as drawn: its state, size, nav buttons, and the text of what it shows. */
async function viewerState(page) {
  return page.evaluate(() => {
    const v = document.querySelector('.annotation-viewer')
    const hud = document.querySelector('.annotation-viewer-return-hud')
    if (!v && !hud) return null
    const r = v?.getBoundingClientRect()
    const shown = []
    for (const f of v ? v.querySelectorAll('iframe') : []) {
      try {
        const fr = f.getBoundingClientRect()
        const d = f.contentDocument
        // The heading nearest the top of the viewer's window onto the section.
        const vr = v.querySelector('.annotation-viewer-canvas')?.getBoundingClientRect() || r
        const scale = fr.width / (f.offsetWidth || 1)
        const hs = [...d.querySelectorAll('h3, p > strong')].map(h => ({ t: h.textContent.trim().slice(0, 60), y: fr.top + h.getBoundingClientRect().top * scale }))
          .filter(h => h.y >= vr.top - 40 && h.y <= vr.bottom)
        shown.push(...hs.slice(0, 3).map(h => h.t))
      } catch { shown.push('(frame not readable)') }
    }
    return {
      state: v ? [...v.classList].find(c => c.startsWith('annotation-viewer--')) : 'return-hud',
      box: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null,
      nav: [...document.querySelectorAll('.annotation-viewer [aria-label], .annotation-viewer-return-hud [aria-label]')].map(b => `${b.getAttribute('aria-label')}${b.disabled ? '(disabled)' : ''}`),
      shows: shown,
    }
  })
}

/** Click a link in a section's frame by its text; returns what the annotation viewer then shows. */
async function clickInSection(page, sectionId, text, attr = 'data-lean-jump-label') {
  // Bring the first such link on screen, as a reader scrolls to it.
  const where = await page.evaluate(async ([id, text, attr]) => {
    const ed = window.__tldraw_editor__
    const s = ed.getShape(id)
    const html = await fetch(s.props.url).then(r => r.text())
    return { x: s.x, y: s.y, has: new DOMParser().parseFromString(html, 'text/html').querySelectorAll(`[${attr}]`).length }
  }, [sectionId, text, attr])
  for (let i = 0; i < 3; i++) {
    const frameEl0 = page.locator(`[data-shape-id="${sectionId}"]:not(.tl-shape-background) iframe`).first()
    const h0 = await frameEl0.elementHandle({ timeout: 5000 }).catch(() => null)
    const f0 = h0 && await h0.contentFrame()
    const off = f0 && await f0.evaluate(([text, attr]) => {
      const e = [...document.querySelectorAll(`[${attr}]`)].find(e => e.textContent === text && e.getBoundingClientRect().width > 0)
      if (!e) return null
      const r = e.getBoundingClientRect()
      return { top: r.top + window.scrollY, left: r.left }
    }, [text, attr]).catch(() => null)
    if (!off) { await placeCamera(page, where.x + 200, where.y + 200, 900, 300, 1); await page.waitForTimeout(1500); continue }
    await placeCamera(page, where.x + off.left, where.y + off.top, 1000, 420, 1)
    await page.waitForTimeout(1500)
    break
  }
  const frameEl = page.locator(`[data-shape-id="${sectionId}"]:not(.tl-shape-background) iframe`).first()
  const handle = await frameEl.elementHandle()
  const frame = await handle.contentFrame()
  const fb = await frameEl.boundingBox()
  const scale = await handle.evaluate(e => e.getBoundingClientRect().width / (e.offsetWidth || 1))
  const pt = await frame.evaluate(([text, attr, vh, fy, scale]) => {
    const els = [...document.querySelectorAll(`[${attr}]`)].filter(e => e.textContent === text)
    const vis = els.find(e => { const r = e.getBoundingClientRect(); const y = fy + r.top * scale; return r.width > 0 && y > 60 && y < vh - 60 })
    if (!vis) return { found: els.length }
    const r = vis.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, jump: vis.getAttribute('data-lean-jump-label'), notation: vis.dataset.leanNotation || null }
  }, [text, attr, VIEW.height, fb.y, scale])
  if (pt.x === undefined) return { clicked: false, ...pt }
  await page.evaluate(() => { window.__surf = [] })
  await page.mouse.click(fb.x + pt.x * scale, fb.y + pt.y * scale)
  const t0 = Date.now()
  let viewer = null
  while (Date.now() - t0 < 6000) {
    viewer = await viewerState(page)
    if (viewer) break
    await page.waitForTimeout(100)
  }
  const surf = await page.evaluate(() => window.__surf || [])
  const toast = await page.evaluate(() => [...document.querySelectorAll('[role=status]')].map(e => e.textContent).filter(Boolean).slice(-2))
  return { clicked: true, jump: pt.jump, notation: pt.notation, viewer, surfaceRequests: surf, toast, ms: Date.now() - t0 }
}

async function caseNames(browser, run) {
  const ctx = await browser.newContext({ viewport: VIEW, ...(args.state ? { storageState: args.state } : {}) })
  const page = await openProject(ctx, origin, project)
  await page.evaluate(() => { window.__surf = []; window.addEventListener('wm-managed-surface-request', e => window.__surf.push(`${e.detail?.request?.kind}:${e.detail?.request?.payload?.label ?? ''}`)) })
  const names = (args.names || 'historyValues,Δ,(X),D,μ̃').split(',')
  let at = await viewSection(page, 2 + run, 60, 1)
  if (args['names-item']) {
    const item = await findItem(page, args['names-item'], 0)
    if (item) at = { section: { id: item.sectionId } }
  }
  for (const name of names) {
    const r = await clickInSection(page, at.section.id, name)
    let back = null
    const s0 = await shot(page, `names-${run}-${name.replace(/[^A-Za-z0-9]/g, '_')}-open`)
    if (r.viewer) {
      // Follow a name inside the viewer, then Back.
      const inner = await page.evaluate(() => {
        const v = document.querySelector('.annotation-viewer')
        for (const f of v ? v.querySelectorAll('iframe') : []) {
          try {
            const fr = f.getBoundingClientRect(), vr = v.getBoundingClientRect(), scale = fr.width / (f.offsetWidth || 1)
            const e = [...f.contentDocument.querySelectorAll('[data-lean-jump-label^="lean:"]')].find(e => { const y = fr.top + e.getBoundingClientRect().top * scale; return y > vr.top + 30 && y < vr.bottom - 30 && e.getBoundingClientRect().width > 0 })
            if (e) { const er = e.getBoundingClientRect(); return { x: fr.left + (er.left + er.width / 2) * scale, y: fr.top + (er.top + er.height / 2) * scale, name: e.textContent, jump: e.dataset.leanJumpLabel } }
          } catch {}
        }
        return null
      })
      if (inner) {
        await page.evaluate(() => { window.__surf = [] })
        await page.mouse.click(inner.x, inner.y)
        await page.waitForTimeout(1500)
        const second = await viewerState(page)
        const secondSurf = await page.evaluate(() => window.__surf)
        const backBtn = page.locator('.annotation-viewer [aria-label="Back"], .annotation-viewer-return-hud [aria-label="Back"]').first()
        const canBack = await backBtn.isVisible().catch(() => false)
        if (canBack) await backBtn.click()
        await page.waitForTimeout(1200)
        const third = await viewerState(page)
        back = { followed: inner.name, jump: inner.jump, after: second, surface: secondSurf, backVisible: canBack, afterBack: third, returned: !!(third && r.viewer && JSON.stringify(third.shows) === JSON.stringify(r.viewer.shows)) }
      } else back = { followed: null, note: 'no name inside the viewer on screen' }
    }
    const s = await shot(page, `names-${run}-${name.replace(/[^A-Za-z0-9]/g, '_')}`)
    const ok = r.clicked && !!r.viewer && (!back?.followed || back.returned)
    record('names', run, ok, { name, section: at.section.id, ...r, inViewer: back, screenshots: [s0, s] })
    await page.keyboard.press('Escape')
    await page.locator('[aria-label="Close viewer"]').first().click({ timeout: 1000 }).catch(() => {})
    await page.waitForTimeout(500)
  }
  await ctx.close()
}

/** Click a name inside the open viewer (really, when it is on screen; else by a synthetic click, which is reported). */
async function clickInViewer(page, text) {
  await page.evaluate(() => { window.__surf = [] })
  const hit = await page.evaluate(text => {
    const v = document.querySelector('.annotation-viewer')
    if (!v) return { error: 'no viewer open' }
    const vr = v.getBoundingClientRect()
    let offscreen = null
    for (const f of v.querySelectorAll('iframe')) {
      try {
        const fr = f.getBoundingClientRect(), scale = fr.width / (f.offsetWidth || 1)
        for (const e of f.contentDocument.querySelectorAll('[data-lean-jump-label]')) {
          if (e.textContent.trim() !== text) continue
          const er = e.getBoundingClientRect()
          const x = fr.left + (er.left + er.width / 2) * scale, y = fr.top + (er.top + er.height / 2) * scale
          if (er.width > 0 && x > vr.left && x < vr.right && y > vr.top + 20 && y < vr.bottom - 20) return { x, y, jump: e.dataset.leanJumpLabel }
          offscreen ||= e
        }
      } catch {}
    }
    if (offscreen) { offscreen.click(); return { synthetic: true, jump: offscreen.dataset.leanJumpLabel } }
    return { error: `no "${text}" link in the open viewer` }
  }, text)
  if (hit.x !== undefined) await page.mouse.click(hit.x, hit.y)
  await page.waitForTimeout(1800)
  return { ...hit, surface: await page.evaluate(() => window.__surf), viewer: await viewerState(page) }
}

/** A reader's path: an item's card, then names followed one after another, then Back to the start. */
async function casePath(browser, run) {
  const spec = args.path || 'Theorem 3.2|nominalIntervals>percentile>distribution>poissonRow'
  const [itemText, chain] = spec.split('|')
  const names = chain.split('>')
  const ctx = await browser.newContext({ viewport: VIEW, ...(args.state ? { storageState: args.state } : {}) })
  const page = await openProject(ctx, origin, project)
  await page.evaluate(() => { window.__surf = []; window.addEventListener('wm-managed-surface-request', e => window.__surf.push(`${e.detail?.request?.kind}:${e.detail?.request?.payload?.label ?? ''}`)) })
  const item = await findItem(page, itemText, 0)
  if (!item) { record('path', run, false, { error: `no column item "${itemText}"` }); await ctx.close(); return }
  const steps = []
  const classify = (name, surface) => !surface?.length ? 'dead' : surface.some(x => x.includes(name)) ? 'opens' : 'opens only another'
  const first = await clickInSection(page, item.sectionId, names[0])
  // A reader moves onto the viewer that opened, as onto a hover preview.
  if (first.viewer?.box) await page.mouse.move(first.viewer.box.x + first.viewer.box.w / 2, first.viewer.box.y + first.viewer.box.h / 2, { steps: 8 })
  await page.waitForTimeout(600)
  first.viewerAfterMoveOnto = await viewerState(page)
  steps.push({ name: names[0], from: item.title, result: classify(names[0], first.surfaceRequests), surface: first.surfaceRequests, shows: first.viewer?.shows, viewerOnOpen: first.viewer, viewerAfterMoveOnto: first.viewerAfterMoveOnto, shot: await shot(page, `path-${run}-0-${names[0].replace(/[^A-Za-z0-9]/g, '_')}`) })
  for (let i = 1; i < names.length; i++) {
    const r = await clickInViewer(page, names[i])
    steps.push({ name: names[i], result: r.error ? 'dead' : classify(names[i], r.surface), synthetic: !!r.synthetic, error: r.error, surface: r.surface, shows: r.viewer?.shows, nav: r.viewer?.nav, shot: await shot(page, `path-${run}-${i}-${names[i].replace(/[^A-Za-z0-9]/g, '_')}`) })
  }
  const backs = []
  for (let i = 0; i < names.length; i++) {
    const btn = page.locator('.annotation-viewer [aria-label="Back"], .annotation-viewer-return-hud [aria-label="Back"]').first()
    if (!(await btn.isVisible().catch(() => false))) { backs.push({ step: i, back: 'no Back control on screen', viewer: await viewerState(page) }); break }
    await btn.click()
    await page.waitForTimeout(1200)
    backs.push({ step: i, viewer: await viewerState(page) })
  }
  const backShot = await shot(page, `path-${run}-back`)
  const ok = steps.every(s => s.result === 'opens') && backs.length === names.length - 0 && !backs.some(b => b.back)
  record('path', run, ok, { item: item.title, steps, backs, backShot })
  await ctx.close()
}

/** After a drag is released: wait 1 s, then press elsewhere on the canvas and drag with the button held. The column must stay still. */
async function caseAfterRelease(browser, run) {
  const ctx = await browser.newContext({ viewport: VIEW, ...(args.state ? { storageState: args.state } : {}) })
  const page = await openProject(ctx, origin, project, { offset: OFFSETS[offsetNames[run % offsetNames.length]] })
  await viewSection(page, 6)
  await startRecorder(page, project)
  const d = await dragOnce(page, { dy: 200 })
  await page.waitForTimeout(1000)
  const mid = await columnState(page, project)
  const tSecond = await recorderNow(page)
  // A second press on empty canvas left of the paper, dragged with the button held.
  const x0 = 40, y0 = Math.round(VIEW.height * 0.5)
  await page.mouse.move(x0, y0); await page.mouse.down()
  for (let i = 1; i <= 20; i++) { await page.mouse.move(x0 + 3 * i, y0 + 12 * i); await page.waitForTimeout(16) }
  await page.mouse.up()
  await page.waitForTimeout(3000)
  const rec = await stopRecorder(page)
  const end = await columnState(page, project)
  const barWrites = rec.writes.filter(w => w.t > tSecond && w.id.includes('paper-lean-handle'))
  const sectionMoves = new Set(rec.frames.filter(f => f.t > tSecond).map(f => f.sections.map(x => `${x[1]},${x[2]}`).join('|'))).size
  const ok = JSON.stringify(mid.offset) === JSON.stringify(end.offset) && barWrites.length === 0 && sectionMoves <= 1
  record('afterrelease', run, ok, { offsetAfterFirstDrag: mid.offset, offsetAtEnd: end.offset, barWritesDuringSecondDrag: barWrites.length, sectionLayoutsDuringSecondDrag: sectionMoves, firstDragPath: d.pathAtRelease, screenshot: await shot(page, `afterrelease-${run}`) })
  await ctx.close()
}

/** A fresh tab: is the drag bar beside the column when the page has loaded? */
async function caseFreshBar(browser, run) {
  const ctx = await browser.newContext({ viewport: VIEW, ...(args.state ? { storageState: args.state } : {}) })
  const page = await openProject(ctx, origin, project)
  const st = await columnState(page, project)
  const top = [...st.sections].sort((a, b) => a.y - b.y)[0]
  const besideX = top ? top.x - 10 : null
  const gap = st.handle && besideX !== null ? Math.round(st.handle.x - besideX) : null
  record('freshbar', run, gap !== null && Math.abs(gap) <= 1, { bar: st.handle, columnX: top?.x, barMinusBesideX: gap, offset: st.offset })
  await ctx.close()
}

async function casePanZoom(browser, run) {
  const ctx = await browser.newContext({ viewport: VIEW, ...(args.state ? { storageState: args.state } : {}) })
  const page = await openProject(ctx, origin, project, { offset: OFFSETS[offsetNames[run % offsetNames.length]] })
  await viewSection(page, 5 + run, 200, 0.8)
  await startRecorder(page, project)
  const t0 = await page.evaluate(() => performance.now())
  await page.mouse.move(800, 500)
  // Fast pans: wheel bursts down then up, then sideways.
  for (let i = 0; i < 90; i++) { await page.mouse.wheel(i % 30 < 20 ? 0 : 80, i % 60 < 30 ? 140 : -140); await page.waitForTimeout(16) }
  // Fast zooms: ctrl+wheel in and out over the column.
  await page.keyboard.down('Control')
  for (let i = 0; i < 60; i++) { await page.mouse.wheel(0, i % 20 < 10 ? -60 : 60); await page.waitForTimeout(16) }
  await page.keyboard.up('Control')
  // A long fast pan across many sections.
  for (let i = 0; i < 60; i++) { await page.mouse.wheel(0, 400); await page.waitForTimeout(16) }
  await page.waitForTimeout(1500)
  const rec = await stopRecorder(page)
  const lf = await longFrames(page, t0)
  const gaps = []
  for (let i = 1; i < rec.frames.length; i++) { const g = rec.frames[i].t - rec.frames[i - 1].t; if (g > 200) gaps.push({ t: Math.round(rec.frames[i - 1].t), gap: Math.round(g) }) }
  const over = lf.entries.filter(e => e.duration > 200)
  const s = await shot(page, `panzoom-${run}`)
  record('panzoom', run, !lf.unsupported && over.length === 0 && gaps.length === 0, {
    loafUnsupported: lf.unsupported, longFrames: lf.entries.length, over200: over.map(e => ({ start: Math.round(e.start - t0), ms: Math.round(e.duration), blocking: Math.round(e.blocking), scripts: e.scripts })).slice(0, 8),
    maxFrameMs: Math.round(Math.max(0, ...lf.entries.map(e => e.duration))), rafGapsOver200: gaps.slice(0, 8), frames: rec.frames.length, screenshot: s,
  })
  await ctx.close()
}

async function caseTwoTabs(browser, run) {
  // Same browser profile (same device, shared localStorage), as a reader with two tabs.
  const shared = run % 2 === 0
  const ctxA = await browser.newContext({ viewport: VIEW, ...(args.state ? { storageState: args.state } : {}) })
  const ctxB = shared ? ctxA : await browser.newContext({ viewport: VIEW, ...(args.state ? { storageState: args.state } : {}) })
  const a = await openProject(ctxA, origin, project)
  const b = await openProject(ctxB, origin, project)
  await viewSection(a, 6)
  await viewSection(b, 6)
  const bStart = await columnState(b, project)
  await startRecorder(a, project)
  await startRecorder(b, project)
  await a.bringToFront()
  const d = await dragOnce(a, { dy: 300 })
  const tUpB = await recorderNow(b)
  await a.waitForTimeout(10000)
  const ra = await stopRecorder(a)
  const rb = await stopRecorder(b)
  const bEnd = await columnState(b, project)
  const sa = await shot(a, `two-tabs-${run}-A`)
  const sb = await shot(b, `two-tabs-${run}-B`)
  const bMove = visibleMovement(rb.frames, 0)
  const lateA = ra.writes.filter(w => w.t > d.tUp + 1000).length
  const lateB = rb.writes.filter(w => w.t > tUpB + 1000).length
  const ok = bMove.max <= 1 && lateA === 0 && lateB === 0
  record('two-tabs', run, ok, {
    profile: shared ? 'one profile, two tabs' : 'two profiles', bMaxVisibleMovePx: bMove.max, bWorstMove: bMove.worst,
    bOffsetStart: bStart.offset, bOffsetEnd: bEnd.offset, writesA: summarizeWrites(ra.writes), writesB: summarizeWrites(rb.writes),
    writesMoreThan1sAfterReleaseA: lateA, writesMoreThan1sAfterReleaseB: lateB, screenshots: [sa, sb],
  })
  await a.close(); await b.close()
  await ctxA.close(); if (!shared) await ctxB.close()
}

// ---------------------------------------------------------------- main

const browser = await launch({ proxy: args.proxy })
let commit = null
{
  const ctx = await browser.newContext({ viewport: VIEW, ...(args.state ? { storageState: args.state } : {}) })
  const page = await ctx.newPage()
  await page.goto(`${origin}/api/build-info`).catch(() => {})
  commit = await page.evaluate(() => document.body.innerText).catch(() => null)
  try { commit = JSON.parse(commit) } catch {}
  if (args.commit) commit = { ...(typeof commit === 'object' && commit ? commit : {}), client: args.commit }
  await ctx.close()
}
console.log(`origin ${origin} project ${project} commit ${JSON.stringify(commit)}`)
const table = { afterrelease: caseAfterRelease, freshbar: caseFreshBar, path: casePath, stationary: caseStationary, drag: caseDrag, 'rebuild-drag': caseRebuildDrag, marker: caseMarker, names: caseNames, panzoom: casePanZoom, 'two-tabs': caseTwoTabs }
for (const name of CASES) {
  for (let run = 0; run < RUNS; run++) {
    try { await table[name](browser, run) } catch (e) { record(name, run, false, { error: String(e?.stack || e).slice(0, 800) }) }
  }
}
await browser.close()
const summary = {}
for (const r of results) {
  const key = r.case + (r.variant ? `:${r.variant}` : '') + (r.startOffsetName ? `:${r.startOffsetName}` : '')
  summary[key] ||= { pass: 0, fail: 0 }
  summary[key][r.ok ? 'pass' : 'fail']++
}
console.log('\nSUMMARY', JSON.stringify(summary, null, 1))
writeFileSync(join(OUT, 'results.json'), JSON.stringify({ origin, project, label: args.label || '', commit, summary, results }, null, 1))
