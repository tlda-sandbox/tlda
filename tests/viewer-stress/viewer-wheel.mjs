#!/usr/bin/env node
// The annotation viewer as a reader handles it, with a real mouse and wheel:
// open it from a Lean name or symbol in a column section, pin it with a press,
// then wheel over its content (both directions, past both limits), move it by
// its top strip (and check the release really lets go), resize it so its
// content overflows, and wheel again. For every wheel burst it records whether
// the MAIN camera moved or the viewer's own clip moved.
// node tests/viewer-stress/viewer-wheel.mjs --origin URL --project NAME --item "Theorem 3.1" --name linearExpansion [--proxy URL] [--viewport WxH] [--runs N] [--out DIR]
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch, openProject, placeCamera } from './lib.mjs'

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') && a.push([x.slice(2), all[i + 1]]), a), []))
const [W, H] = (args.viewport || '2499x1289').split('x').map(Number)
const OUT = args.out || 'viewer-wheel-out'
mkdirSync(OUT, { recursive: true })
const RUNS = Number(args.runs || 3)

const viewer = page => page.evaluate(() => {
  const v = document.querySelector('.annotation-viewer')
  if (!v) return null
  const r = v.getBoundingClientRect()
  const f = v.querySelector('.annotation-viewer-canvas iframe, .annotation-viewer-canvas [data-shape-id]')
  const fr = f?.getBoundingClientRect()
  const iframe = v.querySelector('.annotation-viewer-canvas iframe')
  const scale = iframe ? iframe.getBoundingClientRect().width / (iframe.offsetWidth || 1) : null
  // Scrolled containers inside the viewer (a card that scrolls its own content rather than a clip camera).
  let scrollTop = 0
  for (const e of v.querySelectorAll('*')) if (e.scrollHeight > e.clientHeight + 2 && e.scrollTop) scrollTop += e.scrollTop
  for (const fr2 of v.querySelectorAll('iframe')) { try { scrollTop += fr2.contentWindow.scrollY || 0 } catch {} }
  const sources = [...new Set([...v.querySelectorAll('[data-shape-id]')].map(e => e.dataset.shapeId))].sort().join(',')
  const ed = window.__tldraw_editor__
  const c = ed.getCamera()
  // The main canvas as painted: the paper pages and column sections outside the viewer, by their screen boxes.
  const anchors = [...document.querySelectorAll('.tl-shape[data-shape-id]')].filter(e => !e.closest('.annotation-viewer') && /page/.test(e.dataset.shapeId))
  const anchor = anchors.map(e => ({ id: e.dataset.shapeId, r: e.getBoundingClientRect() })).find(a => a.r.height > 50 && a.r.bottom > 0 && a.r.top < innerHeight)
  window.__anchorId ||= anchor?.id
  const fixed = window.__anchorId && document.querySelector(`.tl-shape[data-shape-id="${CSS.escape(window.__anchorId)}"]`)
  const ar = fixed && !fixed.closest('.annotation-viewer') ? fixed.getBoundingClientRect() : null
  return { notationCard: !!v.querySelector('.annotation-viewer-lean-notation'), state: [...v.classList].find(c => c.startsWith('annotation-viewer--')), box: { x: r.x, y: r.y, w: r.width, h: r.height }, content: fr ? { x: fr.x, y: fr.y } : null, scrollTop, scale, sources, cam: { x: c.x, y: c.y, z: c.z }, mainAnchor: ar ? { x: ar.x, y: ar.y } : null }
})

async function wheelBurst(page, label, dy, n, at = 'inside') {
  const a = await viewer(page)
  if (!a) return { label, error: 'viewer closed' }
  // inside: the content; outside: 6 px beyond the right edge; lower: the lowest band of the content.
  const px = at === 'outside' ? a.box.x + a.box.w + 6 : a.box.x + a.box.w / 2
  const py = at === 'lower' ? a.box.y + a.box.h - 18 : a.box.y + a.box.h * 0.6
  await page.mouse.move(px, py)
  const clip = { x: Math.max(0, a.box.x + 4), y: Math.max(0, a.box.y + 30), width: Math.max(10, a.box.w - 8), height: Math.max(10, a.box.h - 40) }
  const pixBefore = await page.screenshot({ clip }).catch(() => null)
  await page.evaluate(() => { window.__wheels = []; if (!window.__wheelLog) { window.__wheelLog = true; window.addEventListener('wheel', e => window.__wheels.push({ ctrl: e.ctrlKey, meta: e.metaKey, dy: e.deltaY }), true) } })
  for (let i = 0; i < n; i++) { await page.mouse.wheel(0, dy); await page.waitForTimeout(30) }
  await page.waitForTimeout(400)
  const b = await viewer(page)
  if (!b) return { label, error: 'viewer closed during wheel' }
  // Measured on the painted main canvas; the editor global can be a clip panel's editor.
  const mainMoved = a.mainAnchor && b.mainAnchor ? Math.hypot(b.mainAnchor.x - a.mainAnchor.x, b.mainAnchor.y - a.mainAnchor.y) : NaN
  const clipMoved = a.content && b.content ? b.content.y - a.content.y : null
  const wheels = await page.evaluate(() => window.__wheels)
  const pixAfter = await page.screenshot({ clip }).catch(() => null)
  const cardPixelsChanged = pixBefore && pixAfter ? !pixBefore.equals(pixAfter) : null
  return { label, at, wheel: dy * n, cardPixelsChanged, mainCameraMovedPx: Math.round(mainMoved), clipContentMovedPx: clipMoved === null ? null : Math.round(clipMoved), cardScrolledPx: Math.round((b.scrollTop || 0) - (a.scrollTop || 0)), clipScaleBefore: a.scale && +a.scale.toFixed(3), clipScaleAfter: b.scale && +b.scale.toFixed(3), sourceChanged: a.sources !== b.sources, boxMoved: Math.round(Math.hypot(b.box.x - a.box.x, b.box.y - a.box.y)), wheelsSeen: wheels.length, ctrlOrMeta: wheels.filter(w => w.ctrl || w.meta).length, state: b.state }
}

async function dragStrip(page, selector, dx, dy) {
  const el = page.locator(`.annotation-viewer ${selector}`).first()
  const box = await el.boundingBox().catch(() => null)
  if (!box) return { error: `no ${selector}` }
  const before = await viewer(page)
  const sx = box.x + box.width / 2, sy = box.y + box.height / 2
  await page.mouse.move(sx, sy)
  await page.mouse.down()
  for (let i = 1; i <= 15; i++) { await page.mouse.move(sx + dx * i / 15, sy + dy * i / 15); await page.waitForTimeout(16) }
  await page.mouse.up()
  const atRelease = await viewer(page)
  // After release the pointer goes elsewhere: the viewer must stay put.
  await page.mouse.move(sx + dx + 200, sy + dy + 120, { steps: 10 })
  await page.waitForTimeout(500)
  const after = await viewer(page)
  return {
    moved: atRelease && before ? { dx: Math.round(atRelease.box.x - before.box.x), dy: Math.round(atRelease.box.y - before.box.y), dw: Math.round(atRelease.box.w - before.box.w), dh: Math.round(atRelease.box.h - before.box.h) } : null,
    followedAfterRelease: after && atRelease ? Math.round(Math.hypot(after.box.x - atRelease.box.x, after.box.y - atRelease.box.y) + Math.abs(after.box.w - atRelease.box.w) + Math.abs(after.box.h - atRelease.box.h)) : null,
    mainCameraMovedPx: after?.mainAnchor && before?.mainAnchor ? Math.round(Math.hypot(after.mainAnchor.x - before.mainAnchor.x, after.mainAnchor.y - before.mainAnchor.y)) : null,
  }
}

const browser = await launch({ proxy: args.proxy })
const results = []
for (let run = 0; run < RUNS; run++) {
  const ctx = await browser.newContext({ viewport: { width: W, height: H }, ...(args.state ? { storageState: args.state } : {}) })
  const page = await openProject(ctx, args.origin, args.project)
  const row = { run, item: args.item, name: args.name, phases: [] }
  try {
    await page.evaluate(() => { window.__surfReq = []; window.addEventListener('wm-managed-surface-request', e => { const r = e.detail?.request; if (r?.kind === 'annotation-viewer') window.__surfReq.push({ surfaceId: r.surfaceId, bounds: r.payload?.bounds, extent: r.extent, shapeIds: r.payload?.shapeIds, label: r.payload?.label, leanNotation: r.payload?.leanNotation ?? null }) }) })
    // Find the item and the name in its section, bring it on screen, click it.
    const where = await page.evaluate(async ([item, name]) => {
      const ed = window.__tldraw_editor__
      for (const s of ed.getCurrentPageShapes().filter(s => s.type === 'html-page' && /-paper-lean\//.test(s.props.url || ''))) {
        const html = await fetch(s.props.url).then(r => r.text())
        const doc = new DOMParser().parseFromString(html, 'text/html')
        if ([...doc.querySelectorAll('h3')].some(h => h.textContent.trim().startsWith(item)) && [...doc.querySelectorAll('[data-lean-jump-label]')].some(e => e.textContent.trim() === name)) return { id: s.id, x: s.x, y: s.y }
      }
      return null
    }, [args.item, args.name])
    if (!where) throw new Error(`no section with ${args.item}`)
    await placeCamera(page, where.x, where.y, 900, 100, 1)
    await page.waitForTimeout(2500)
    const fe = page.locator(`[data-shape-id="${where.id}"]:not(.tl-shape-background) iframe`).first()
    const frame = await (await fe.elementHandle()).contentFrame()
    const find = () => frame.evaluate(([item, name]) => {
      const head = [...document.querySelectorAll('h3')].find(h => h.textContent.includes(item))
      const all = [...document.querySelectorAll('[data-lean-jump-label]')].filter(e => e.textContent.trim() === name)
      const after = all.filter(e => head && (head.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING))
      // A symbol that carries its notation (a notation card) is preferred over the same text in the notation box.
      const e = after.find(e => e.dataset.leanNotation) || after[0] || all[0]
      if (!e) return null
      const r = e.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    }, [args.item, args.name])
    const off = await find()
    if (!off) throw new Error(`no "${args.name}" link in ${args.item}'s section`)
    await placeCamera(page, where.x + off.x, where.y + off.y, Math.round(W * 0.4), Math.round(H * 0.35), 1)
    await page.waitForTimeout(2000)
    const fb = await fe.boundingBox()
    const off2 = await find()
    await page.mouse.click(fb.x + off2.x, fb.y + off2.y)
    await page.waitForTimeout(250)
    const opened = await viewer(page)
    if (!opened) throw new Error('no viewer opened')
    row.opening = await page.evaluate(() => {
      const v = document.querySelector('.annotation-viewer')
      const req = window.__surfReq.at(-1) || null
      const ed = window.__tldraw_editor__
      const sec = req?.shapeIds?.[0] && ed.getShape(req.shapeIds[0])
      return { managedSurfaceId: v?.dataset.managedSurfaceId, request: req, clipTransform: v?.querySelector('.tl-html-layer.tl-shapes')?.style.transform || null, sectionH: sec?.props?.h ?? null, notationLine: v?.querySelector('.annotation-viewer-lean-notation')?.textContent || null }
    })
    // Held still for 1 s after the click: is it still open, and pinned?
    await page.waitForTimeout(1000)
    row.after1sStill = (await viewer(page))?.state || 'closed'
    if (row.after1sStill !== 'closed' && args.hover !== 'no') {
      row.hoverWheel = [await wheelBurst(page, 'hover: down 3 inside', 120, 3), await wheelBurst(page, 'hover: down 3 just outside', 120, 3, 'outside')]
    }
    if (!(await viewer(page))) {
      // Reopen it for the pinned phases.
      await placeCamera(page, where.x + off.x, where.y + off.y, Math.round(W * 0.4), Math.round(H * 0.35), 1)
      await page.waitForTimeout(1500)
      const fb3 = await fe.boundingBox(); const off3 = await find()
      await page.mouse.click(fb3.x + off3.x, fb3.y + off3.y)
      await page.waitForTimeout(250)
    }
    const reopened = await viewer(page)
    if (!reopened) throw new Error('viewer did not reopen for the pinned phases')
    // Pin: a press inside the viewer, away from its links.
    if (reopened.state !== 'annotation-viewer--pinned') await page.mouse.click(reopened.box.x + reopened.box.w - 40, reopened.box.y + reopened.box.h - 30)
    await page.waitForTimeout(400)
    row.pinned = (await viewer(page))?.state
    await page.screenshot({ path: join(OUT, `run${run}-pinned.png`) })
    const wheelSet = async phase => {
      const p = { phase, bursts: [] }
      p.bursts.push(await wheelBurst(page, 'down 5', 120, 5))
      p.bursts.push(await wheelBurst(page, 'up past top', -120, 25))
      p.bursts.push(await wheelBurst(page, 'up again at top', -120, 5))
      p.bursts.push(await wheelBurst(page, 'down past bottom', 120, 60))
      p.bursts.push(await wheelBurst(page, 'down again at bottom', 120, 5))
      p.bursts.push(await wheelBurst(page, 'up 3 over the lower band', -120, 3, 'lower'))
      p.bursts.push(await wheelBurst(page, 'down 3 just outside the edge', 120, 3, 'outside'))
      await page.screenshot({ path: join(OUT, `run${run}-${phase}.png`) })
      return p
    }
    row.phases.push(await wheelSet('unmoved'))
    row.move = await dragStrip(page, '.annotation-viewer-move', -350, 180)
    row.phases.push(await wheelSet('moved'))
    row.resize = await dragStrip(page, '.annotation-viewer-resize', 250, 350)
    row.phases.push(await wheelSet('resized'))
  } catch (e) { row.error = String(e.message || e).slice(0, 300) }
  results.push(row)
  console.log(JSON.stringify(row))
  writeFileSync(join(OUT, 'results.json'), JSON.stringify(results, null, 1))
  await ctx.close()
}
await browser.close()
