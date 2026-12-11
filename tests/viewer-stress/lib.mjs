// Shared instruments for the Paper ⇄ Lean column stress suite (stress.mjs).
// Everything is measured on the running app: shape geometry from the editor
// (window.__tldraw_editor__), the saved offset in localStorage, the camera,
// iframe text inside each column section, long animation frames, and
// screenshots. Nothing here changes product code or product state beyond what
// a reader's pointer does.
import { chromium } from 'playwright'

export const offsetKey = project => `tlda-paper-lean-offset:${project}`

export async function launch({ proxy } = {}) {
  return chromium.launch(proxy ? { proxy: { server: proxy } } : {})
}

/** Open the project in a fresh page. `offset` seeds the saved column offset before the app reads it. */
export async function openProject(context, origin, project, { offset = null, settle = 6000 } = {}) {
  const page = await context.newPage()
  if (offset) {
    await page.addInitScript(([key, value]) => {
      try { if (!sessionStorage.getItem('stress-seeded')) { localStorage.setItem(key, value); sessionStorage.setItem('stress-seeded', '1') } } catch {}
    }, [offsetKey(project), JSON.stringify(offset)])
  }
  await page.addInitScript(INSTRUMENT)
  await page.goto(`${origin}/?project=${encodeURIComponent(project)}`, { waitUntil: 'load', timeout: 120000 })
  await page.waitForFunction(() => !!window.__tldraw_editor__, null, { timeout: 120000 })
  await page.waitForFunction(p => !!window.__tldraw_editor__.getShape(`shape:paper-lean-handle-${p}`), project, { timeout: 60000 }).catch(() => {})
  await page.waitForTimeout(settle)
  return page
}

// Runs in the page before the app: long-animation-frame capture and a
// recorder the cases start and stop.
const INSTRUMENT = () => {
  // Deep enough stacks to reach the caller of a store write.
  Error.stackTraceLimit = 60
  window.__loaf = []
  try {
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) {
        window.__loaf.push({ start: e.startTime, duration: e.duration, blocking: e.blockingDuration,
          scripts: (e.scripts || []).slice(0, 3).map(s => ({ d: Math.round(s.duration), f: (s.sourceFunctionName || '') + ' ' + String(s.sourceURL || '').split('/').pop() + ':' + (s.sourceCharPosition ?? '') })) })
      }
    }).observe({ type: 'long-animation-frame', buffered: true })
  } catch { window.__loafUnsupported = true }
}

/** Column state now: sections, handle, saved offset, camera, and each section's screen box. */
export async function columnState(page, project) {
  return page.evaluate(project => {
    const ed = window.__tldraw_editor__
    const handle = ed.getShape(`shape:paper-lean-handle-${project}`)
    const sections = ed.getCurrentPageShapes().filter(s => s.type === 'html-page' && /-paper-lean\//.test(s.props.url || ''))
      .map(s => ({ id: s.id, x: s.x, y: s.y, w: s.props.w, h: s.props.h, url: s.props.url }))
    let offset = null
    try { offset = JSON.parse(localStorage.getItem(`tlda-paper-lean-offset:${project}`) || 'null') } catch {}
    const cam = ed.getCamera()
    return { t: performance.now(), handle: handle ? { x: handle.x, y: handle.y } : null, sections, offset, camera: { x: cam.x, y: cam.y, z: cam.z } }
  }, project)
}

/**
 * Start a per-frame recorder in the page. Each animation frame it reads the
 * handle, every section's page position and height, the camera, the saved
 * offset, and for each section on screen its iframe's text length. It also
 * logs every store change to the handle or a section with its source and a
 * short stack, so a writer can be named.
 */
export async function startRecorder(page, project) {
  await page.evaluate(project => {
    const ed = window.__tldraw_editor__
    const handleId = `shape:paper-lean-handle-${project}`
    const isSection = s => s && s.type === 'html-page' && /-paper-lean\//.test(s.props?.url || '')
    const rec = window.__rec = { frames: [], writes: [], callers: [], puts: [], running: true, t0: performance.now() }
    const key = `tlda-paper-lean-offset:${project}`
    const sample = () => {
      if (!rec.running) return
      const cam = ed.getCamera()
      const h = ed.getShape(handleId)
      const vp = ed.getViewportPageBounds()
      const sections = []
      for (const s of ed.getCurrentPageShapes()) {
        if (!isSection(s)) continue
        const onScreen = s.y < vp.maxY && s.y + s.props.h > vp.minY && s.x < vp.maxX && s.x + s.props.w > vp.minX
        let text = null, frames = null
        if (onScreen) {
          const els = document.querySelectorAll(`[data-shape-id="${CSS.escape(s.id)}"]:not(.tl-shape-background) iframe`)
          frames = els.length
          text = 0
          for (const f of els) {
            try {
              const doc = f.contentDocument
              const visible = doc && doc.readyState !== 'loading' && f.style.visibility !== 'hidden' && getComputedStyle(f).opacity !== '0'
              if (visible) text = Math.max(text, (doc.body?.innerText || '').trim().length)
            } catch { text = -1 }
          }
        }
        sections.push([s.id, Math.round(s.x * 10) / 10, Math.round(s.y * 10) / 10, s.props.h, onScreen ? 1 : 0, text, frames, (s.props.url || '').split('?v=')[1]?.split('&')[0] || ''])
      }
      let offset = null
      try { offset = localStorage.getItem(key) } catch {}
      // The printed paper: the page at the viewport's centre, its page y.
      const cy = vp.y + vp.h / 2
      const pp = ed.getCurrentPageShapes().find(p => p.type === 'svg-page' && p.y <= cy && cy <= p.y + (p.props.h || 0))
      rec.frames.push({ paper: pp ? [pp.id, Math.round(pp.y * 10) / 10] : null, t: performance.now() - rec.t0, cam: [cam.x, cam.y, cam.z], handle: h ? [h.x, h.y] : null, offset, sections, tool: ed.getPath?.() || '' })
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
    // Name the writer: wrap the editor's shape writers for the column's shapes.
    if (!ed.__stressWrapped) {
      ed.__stressWrapped = true
      const touches = list => list.some(x => { const id = typeof x === 'string' ? x : x?.id; return id === handleId || /paper-lean|parts-page/.test(String(id)) })
      for (const name of ['updateShapes', 'updateShape', 'deleteShapes', 'createShape', 'createShapes']) {
        const orig = ed[name].bind(ed)
        ed[name] = (arg, ...rest) => {
          const list = Array.isArray(arg) ? arg : [arg]
          if (window.__rec?.running && touches(list)) {
            window.__rec.callers.push({ t: performance.now() - window.__rec.t0, op: name, ids: list.map(x => typeof x === 'string' ? x : x?.id).slice(0, 3), stack: new Error().stack.split('\n').slice(2, 8).map(l => l.trim().replace(/\(?https?:\/\/[^/]+\//, '(').replace(/\?[^:)]*/, '')).join(' < ') })
          }
          return orig(arg, ...rest)
        }
      }
    }
    // Pointer events the editor gets (not moves), and the DOM's own ends of a press, with what they hit.
    rec.pointer = []
    const where = t => { const el = t instanceof Element ? t : null; return el ? `${el.tagName.toLowerCase()}${el.closest('[data-shape-id]') ? ' in ' + el.closest('[data-shape-id]').dataset.shapeId : ''}` : String(t && t.nodeName) }
    const onEvent = i => {
      if (!rec.running || i.type !== 'pointer') return
      const row = { t: performance.now() - rec.t0, via: 'editor', name: i.name, viewportId: i.viewportId ?? null, button: i.button, buttons: i.buttons ?? null, point: i.point && [Math.round(i.point.x), Math.round(i.point.y)], path: ed.getPath() }
      // Moves are kept in a ring so those near a jump can be reported.
      if (i.name === 'pointer_move') { (rec.moves ||= []).push(row); if (rec.moves.length > 400) rec.moves.shift() } else rec.pointer.push(row)
    }
    ed.on('event', onEvent)
    const domEnds = e => { if (rec.running) rec.pointer.push({ t: performance.now() - rec.t0, via: 'dom', name: e.type, target: where(e.target), trusted: e.isTrusted, buttons: e.buttons, path: ed.getPath() }) }
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture', 'pointerdown']) document.addEventListener(type, domEnds, true)
    rec.unpointer = () => { ed.off('event', onEvent); for (const type of ['pointerup', 'pointercancel', 'lostpointercapture', 'pointerdown']) document.removeEventListener(type, domEnds, true) }
    // The stack at the write itself: every store.put of the bar.
    if (!ed.store.__stressPut) {
      ed.store.__stressPut = true
      const put = ed.store.put.bind(ed.store)
      ed.store.put = (records, ...rest) => {
        if (window.__rec?.running) for (const r of records || []) if (r && r.id === handleId) {
          const prev = ed.store.get(r.id)
          if (prev && (Math.abs(r.x - prev.x) > 0.5 || Math.abs(r.y - prev.y) > 0.5)) window.__rec.puts.push({ t: performance.now() - window.__rec.t0, dx: r.x - prev.x, dy: r.y - prev.y, to: [r.x, r.y], stack: new Error().stack.split('\n').slice(2, 24).map(l => l.trim().replace(/\(?https?:\/\/[^/]+\//, '(').replace(/\?[^:)]*/, '')).join(' < ') })
        }
        return put(records, ...rest)
      }
    }
    rec.unlisten = ed.store.listen(({ changes, source }) => {
      const stack = new Error().stack.split('\n').slice(2, 9).map(l => l.trim().replace(/\(?https?:\/\/[^/]+\//, '(').replace(/\?[^:)]*/, '')).join(' < ')
      for (const [from, to] of Object.values(changes.updated)) {
        if (to.typeName !== 'shape' || (to.id !== handleId && !isSection(to))) continue
        if (from.x === to.x && from.y === to.y && from.props?.h === to.props?.h) continue
        const dh = (to.props?.h ?? 0) - (from.props?.h ?? 0)
        let frames = null
        if (dh) {
          // A height change: which of the shape's frames exist and which are hidden (a staging frame) at this moment.
          frames = [...document.querySelectorAll(`[data-shape-id="${CSS.escape(to.id)}"] iframe`)].map(f => ({ hidden: f.style.visibility === 'hidden' || getComputedStyle(f).visibility === 'hidden', v: (f.getAttribute('src') || '').split('?v=')[1]?.split('&')[0] || '' }))
        }
        rec.writes.push({ t: performance.now() - rec.t0, id: to.id, source, dx: to.x - from.x, dy: to.y - from.y, dh, ...(dh ? { hFrom: from.props?.h, hTo: to.props?.h, v: (to.props?.url || '').split('?v=')[1]?.split('&')[0] || '', vBefore: (from.props?.url || '').split('?v=')[1]?.split('&')[0] || '', frames } : {}), stack })
      }
      for (const r of Object.values(changes.removed)) if (r.typeName === 'shape' && (r.id === handleId || isSection(r))) rec.writes.push({ t: performance.now() - rec.t0, id: r.id, source, removed: true, stack })
      for (const r of Object.values(changes.added)) if (r.typeName === 'shape' && (r.id === handleId || isSection(r))) rec.writes.push({ t: performance.now() - rec.t0, id: r.id, source, added: true, stack })
    }, { scope: 'document' })
  }, project)
}

export async function stopRecorder(page) {
  return page.evaluate(() => {
    const rec = window.__rec
    rec.running = false
    rec.unlisten?.()
    rec.unpointer?.()
    return { frames: rec.frames, writes: rec.writes, callers: rec.callers, pointer: rec.pointer, puts: rec.puts, moves: rec.moves || [] }
  })
}

export async function recorderNow(page) {
  return page.evaluate(() => performance.now() - window.__rec.t0)
}

/** Each section's on-screen box at a frame: page position + camera, in CSS px. */
export const screenOf = (frame, s) => ({ x: (s[1] + frame.cam[0]) * frame.cam[2], y: (s[2] + frame.cam[1]) * frame.cam[2] })

/** Largest on-screen movement of any visible section, and the frames it happened in. */
export function visibleMovement(frames, fromT = -Infinity, toT = Infinity) {
  let max = 0, worst = null
  const first = new Map()
  for (const f of frames) {
    if (f.t < fromT || f.t > toT) continue
    for (const s of f.sections) {
      if (!s[4]) continue
      const at = screenOf(f, s)
      if (!first.has(s[0])) { first.set(s[0], { at, t: f.t }); continue }
      const base = first.get(s[0]).at
      const d = Math.hypot(at.x - base.x, at.y - base.y)
      if (d > max) { max = d; worst = { id: s[0], t: Math.round(f.t), from: base, to: at } }
    }
  }
  return { max: Math.round(max * 10) / 10, worst }
}

/** Frames in which a visible section that had text shows none (blank while its new version loads). */
export function textGaps(frames, fromT = -Infinity, toT = Infinity) {
  const had = new Map()
  const gaps = []
  for (const f of frames) {
    if (f.t < fromT || f.t > toT) continue
    for (const s of f.sections) {
      if (!s[4] || s[5] === null) continue
      if (s[5] > 0) { had.set(s[0], s[5]); continue }
      if (had.has(s[0])) gaps.push({ id: s[0], t: Math.round(f.t), text: s[5], frames: s[6], before: had.get(s[0]) })
    }
  }
  // Collapse consecutive frames per section into spans.
  const spans = []
  for (const g of gaps) {
    const last = spans.findLast(sp => sp.id === g.id)
    if (last && g.t - last.end < 100) last.end = g.t
    else spans.push({ id: g.id, start: g.t, end: g.t, frames: g.frames, textBefore: g.before })
  }
  return spans
}

/** On-screen sections drawn shorter than before (cut short), with how long until they came back. */
export function heightDrops(frames, fromT = -Infinity, toT = Infinity) {
  const base = new Map()
  const open = new Map()
  const spans = []
  for (const f of frames) {
    if (f.t > toT) break
    for (const s of f.sections) {
      if (f.t < fromT) { base.set(s[0], s[3]); continue }
      const b = base.get(s[0])
      if (b === undefined) continue
      const short = s[3] < b - 1
      if (short && s[4] && !open.has(s[0])) open.set(s[0], { id: s[0], start: Math.round(f.t), from: b, to: s[3] })
      if (!short && open.has(s[0])) { const sp = open.get(s[0]); sp.end = Math.round(f.t); spans.push(sp); open.delete(s[0]) }
    }
  }
  for (const sp of open.values()) spans.push({ ...sp, end: null })
  return spans
}

/** Camera change between two frames, in screen px. */
export function cameraMove(frames, fromT, toT) {
  const a = frames.find(f => f.t >= fromT)
  const b = frames.findLast(f => f.t <= toT)
  if (!a || !b) return null
  return { dx: Math.round((b.cam[0] - a.cam[0]) * b.cam[2] * 10) / 10, dy: Math.round((b.cam[1] - a.cam[1]) * b.cam[2] * 10) / 10, dz: b.cam[2] - a.cam[2] }
}

/** The handle's screen x and a y inside the viewport, for a pointer to grab. */
export async function handleGrabPoint(page, project) {
  return page.evaluate(project => {
    const ed = window.__tldraw_editor__
    const h = ed.getShape(`shape:paper-lean-handle-${project}`)
    if (!h) return null
    const vp = ed.getViewportScreenBounds()
    const p = ed.pageToScreen({ x: h.x, y: h.y })
    return { x: p.x - vp.x, y: Math.round(vp.h * 0.55) }
  }, project)
}

/** Pan the camera so a page point sits at a screen point, without animation. */
export async function placeCamera(page, pageX, pageY, screenX, screenY, z = 1) {
  await page.evaluate(([px, py, sx, sy, z]) => {
    const ed = window.__tldraw_editor__
    ed.setCamera({ x: sx / z - px, y: sy / z - py, z }, { animation: { duration: 0 } })
  }, [pageX, pageY, screenX, screenY, z])
}

export async function longFrames(page, sinceMs = 0) {
  return page.evaluate(since => ({ unsupported: !!window.__loafUnsupported, entries: window.__loaf.filter(e => e.start >= since) }), sinceMs)
}

export const summarizeWrites = (writes, fromT = -Infinity, toT = Infinity) => {
  const inRange = writes.filter(w => w.t >= fromT && w.t <= toT)
  const bySource = {}
  for (const w of inRange) bySource[`${w.source}${w.removed ? ':removed' : w.added ? ':added' : ''}`] = (bySource[`${w.source}${w.removed ? ':removed' : w.added ? ':added' : ''}`] || 0) + 1
  return { count: inRange.length, bySource, first: inRange.slice(0, 4), last: inRange.slice(-4) }
}
