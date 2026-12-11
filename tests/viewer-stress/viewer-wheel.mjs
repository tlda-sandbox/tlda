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
  const ed = window.__tldraw_editor__
  const c = ed.getCamera()
  return { state: [...v.classList].find(c => c.startsWith('annotation-viewer--')), box: { x: r.x, y: r.y, w: r.width, h: r.height }, content: fr ? { x: fr.x, y: fr.y } : null, cam: { x: c.x, y: c.y, z: c.z } }
})

async function wheelBurst(page, label, dy, n) {
  const a = await viewer(page)
  if (!a) return { label, error: 'viewer closed' }
  await page.mouse.move(a.box.x + a.box.w / 2, a.box.y + a.box.h * 0.6)
  for (let i = 0; i < n; i++) { await page.mouse.wheel(0, dy); await page.waitForTimeout(30) }
  await page.waitForTimeout(400)
  const b = await viewer(page)
  if (!b) return { label, error: 'viewer closed during wheel' }
  const mainMoved = Math.hypot((b.cam.x - a.cam.x) * b.cam.z, (b.cam.y - a.cam.y) * b.cam.z)
  const clipMoved = a.content && b.content ? b.content.y - a.content.y : null
  return { label, wheel: dy * n, mainCameraMovedPx: Math.round(mainMoved), clipContentMovedPx: clipMoved === null ? null : Math.round(clipMoved), boxMoved: Math.round(Math.hypot(b.box.x - a.box.x, b.box.y - a.box.y)) }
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
    mainCameraMovedPx: after && before ? Math.round(Math.hypot(after.cam.x - before.cam.x, after.cam.y - before.cam.y) * after.cam.z) : null,
  }
}

const browser = await launch({ proxy: args.proxy })
const results = []
for (let run = 0; run < RUNS; run++) {
  const ctx = await browser.newContext({ viewport: { width: W, height: H } })
  const page = await openProject(ctx, args.origin, args.project)
  const row = { run, item: args.item, name: args.name, phases: [] }
  try {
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
      const e = all.find(e => head && (head.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING)) || all[0]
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
    // Pin: a press inside the viewer, away from its links.
    await page.mouse.click(opened.box.x + opened.box.w - 40, opened.box.y + opened.box.h - 30)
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
