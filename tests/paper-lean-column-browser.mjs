#!/usr/bin/env node
// The Paper ⇄ Lean column's place, drag and rebuild behaviour, driven with a
// real mouse in a real browser against a running app, on a TeX project whose
// paper has a Lean column (tests/fixtures/paper-lean-column/make-project.mjs).
//
// node tests/paper-lean-column-browser.mjs <origin> <project> <checkout> [check ...] [--out DIR]
//   <checkout>: the project's linked checkout; a rebuild is a source edit there.
//   checks (default: all): frame drift restack complete remote reading
//                          rebuild dragrebuild edge strayup afterrelease
//                          settle twotab over fresh chatlinks marker fit2499 fit1600
//                          cite200z16 cite200z1 cite32kz16 cite32kz1 release
// twotab opens a second reader of the project with its own offset.
// rebuild also fails if a section on screen gets shorter while the rebuild
// lands: that cut off the Lean it showed until the new frame was measured.
// restack and reading set a reading offset through the app's module, which
// only a dev server (vite) serves; marker, fit2499 and fit1600 read the Lean
// inside the section frames, which needs the app and the frames on one origin.
// Each check starts from a saved column offset (TLDA_COLUMN_OFFSET, default
// {"dx":200,"dy":26000}) and records every write of the drag bar and of the
// saved offset, with the writer's stack, into <out>/<check>.json.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'

const args = process.argv.slice(2)
const outDir = args.includes('--out') ? args.splice(args.indexOf('--out'), 2)[1] : null
const [origin, project, checkout, ...only] = args
if (!origin || !project || !checkout) {
  console.error('usage: node tests/paper-lean-column-browser.mjs <origin> <project> <checkout> [check ...] [--out DIR]')
  process.exit(2)
}
const OFFSET = JSON.parse(process.env.TLDA_COLUMN_OFFSET || '{"dx":200,"dy":26000}')
const KEY = `tlda-paper-lean-offset:${project}`
const BAR = `shape:paper-lean-handle-${project}`
const SECTION = `shape:${project}--parts-page-`
const DY = 300
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
if (outDir) mkdirSync(outDir, { recursive: true })

// A source edit to the statement of every theorem in the main target's Lean
// (so every section showing one is rebuilt with new content), and to the paper.
let revision = Date.now() % 1_000_000
// The same edit to the Lean alone (the paper is not rebuilt): each changed
// section's frame is replaced behind the one on screen.
function rebuildLean() {
  revision++
  const lean = join(checkout, 'checks/main/claims.lean')
  writeFileSync(lean, readFileSync(lean, 'utf8').replace(/(\ntheorem t\d+ : )(D \+ 0|0 \+ D)( \+ )/g, (_, head, term, tail) => head + (term === 'D + 0' ? '0 + D' : 'D + 0') + tail))
}

function rebuild() {
  revision++
  const lean = join(checkout, 'checks/main/claims.lean')
  writeFileSync(lean, readFileSync(lean, 'utf8').replace(/(\ntheorem t\d+ : )(D \+ 0|0 \+ D)( \+ )/g, (_, head, term, tail) => head + (term === 'D + 0' ? '0 + D' : 'D + 0') + tail))
  const tex = join(checkout, 'main.tex')
  writeFileSync(tex, readFileSync(tex, 'utf8').replace(/% rev \d+\n/g, '') + `% rev ${revision}\n`)
}

async function open(browser, name, { viewport = { width: 1440, height: 900 }, offset = OFFSET } = {}) {
  const context = await browser.newContext({ viewport, serviceWorkers: 'block' })
  await context.addInitScript(([key, offset]) => {
    try {
      if (!sessionStorage.getItem('column-test-seeded')) {
        localStorage.setItem(key, JSON.stringify(offset))
        sessionStorage.setItem('column-test-seeded', '1')
      }
    } catch { /* storage unavailable: the check reports the offset it reads */ }
  }, [KEY, offset])
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  // An isolated test identity on a sandbox server.
  await page.goto(`${origin}/?project=${encodeURIComponent(project)}&name=column-${name}`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(([bar, section]) => {
    const editor = window.__tldraw_editor__
    return editor?.getShape(bar) && editor.getCurrentPageShapes().filter(s => s.id.startsWith(section)).length > 1
  }, [BAR, SECTION], { timeout: 120_000 })
  await sleep(5000)
  await page.evaluate(([key, bar, section]) => {
    const editor = window.__tldraw_editor__
    const t0 = performance.now()
    const now = () => Math.round(performance.now() - t0)
    const log = []
    const stack = () => new Error().stack.split('\n').slice(3).map(line => line.trim().replace(/^at /, '').replace(/ \(.*$/, ''))
      .filter(frame => !/^(transact|HistoryManager\.batch|Editor\.run|Editor\._updateShapes|Editor\.updateShapes|Editor\.updateShape|Store\.atomic|Store\.put|<anonymous>)$/.test(frame) && !frame.startsWith('http'))
      .slice(0, 6).join(' < ')
    const store = editor.store
    const put = store.put.bind(store)
    store.put = (records, phase) => {
      for (const record of records) {
        const before = store.get(record.id)
        if (!before || (before.x === record.x && before.y === record.y && before.parentId === record.parentId)) continue
        if (record.id === bar) log.push({ t: now(), kind: 'bar', x: Math.round(record.x), y: Math.round(record.y), dx: Math.round(record.x - before.x), dy: Math.round(record.y - before.y), parent: record.parentId, tool: editor.getPath(), stack: stack() })
        else if (record.id.startsWith(section)) log.push({ t: now(), kind: 'section', id: record.id, dx: Math.round(record.x - before.x), dy: Math.round(record.y - before.y), stack: stack() })
      }
      return put(records, phase)
    }
    const setItem = Storage.prototype.setItem
    Storage.prototype.setItem = function (k, v) {
      if (k === key) log.push({ t: now(), kind: 'offset', value: JSON.parse(v), tool: editor.getPath(), stack: stack() })
      return setItem.call(this, k, v)
    }
    const urls = []
    const shrinks = []
    const last = new Map()
    const height = new Map()
    const tick = () => {
      const view = editor.getViewportPageBounds()
      for (const shape of editor.getCurrentPageShapes()) {
        if (!shape.id.startsWith(section)) continue
        if (last.has(shape.id) && last.get(shape.id) !== shape.props.url) urls.push({ t: now(), id: shape.id })
        last.set(shape.id, shape.props.url)
        // A section on screen that gets shorter cuts off the Lean it shows.
        const onScreen = shape.y < view.maxY && shape.y + shape.props.h > view.minY && shape.x < view.maxX && shape.x + shape.props.w > view.minX
        if (onScreen && height.has(shape.id) && shape.props.h < height.get(shape.id) - 1) shrinks.push({ t: now(), id: shape.id, from: Math.round(height.get(shape.id)), to: Math.round(shape.props.h) })
        height.set(shape.id, shape.props.h)
      }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    window.__column = { now, log, urls, shrinks }
  }, [KEY, BAR, SECTION])
  // The column on screen: a section near the top of the paper, centred.
  await page.evaluate(section => {
    const editor = window.__tldraw_editor__
    const shape = editor.getCurrentPageShapes().filter(s => s.id.startsWith(section)).sort((a, b) => a.y - b.y)[2]
    editor.centerOnPoint({ x: shape.x + 100, y: shape.y + 200 })
  }, SECTION)
  await sleep(1500)
  return { page, context, errors }
}

const read = page => page.evaluate(([key, bar, section]) => {
  const editor = window.__tldraw_editor__
  const shape = editor.getShape(bar)
  const sections = editor.getCurrentPageShapes().filter(s => s.id.startsWith(section))
  return {
    t: window.__column.now(),
    offset: JSON.parse(localStorage.getItem(key) || 'null'),
    bar: shape && { x: shape.x, y: shape.y, parent: shape.parentId, page: editor.getShapePageBounds(bar) && { x: editor.getShapePageBounds(bar).x, y: editor.getShapePageBounds(bar).y } },
    tool: editor.getPath(),
    sections: Object.fromEntries(sections.map(s => [s.id, { x: s.x, y: s.y }])),
  }
}, [KEY, BAR, SECTION])
const since = (page, t) => page.evaluate(t => ({ log: window.__column.log.filter(e => e.t > t), urls: window.__column.urls.filter(e => e.t > t), shrinks: window.__column.shrinks.filter(e => e.t > t) }), t)
const barOnScreen = page => page.evaluate(bar => {
  const editor = window.__tldraw_editor__
  const pagePoint = editor.getShapePageBounds(bar)
  return editor.pageToScreen({ x: pagePoint.x, y: editor.getViewportPageBounds().midY })
}, BAR)
const rebuildLanded = (page, t) => page.waitForFunction(t => window.__column.urls.some(u => u.t > t), t, { timeout: 120_000 })
const change = (a, b) => ({ dx: Math.round(b.offset.dx - a.offset.dx), dy: Math.round(b.offset.dy - a.offset.dy) })
const moved = (a, b) => Object.entries(b.sections).reduce((most, [id, at]) => a.sections[id]
  ? Math.max(most, Math.abs(at.x - a.sections[id].x), Math.abs(at.y - a.sections[id].y)) : most, 0)

// A real mouse drag of the bar, DY down in `steps` moves, the pointer
// drifting `drift` to the right; `during(i)` runs after move i.
async function drag(page, { steps = 30, drift = 0, during } = {}) {
  const at = await barOnScreen(page)
  await page.mouse.move(at.x, at.y)
  await page.mouse.down()
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(at.x + drift * i / steps, at.y + DY * i / steps)
    await sleep(16)
    await during?.(i)
  }
  const tool = (await read(page)).tool
  await page.mouse.up()
  return { at, tool }
}

const checks = {
  // A container under the bar where it is dragged must not take it in, and
  // the column moves by the drag alone.
  async frame(page) {
    const at = await barOnScreen(page)
    const frame = await page.evaluate(([at, dy]) => {
      const editor = window.__tldraw_editor__
      const p = editor.screenToPage({ x: at.x, y: at.y + dy })
      editor.createShape({ id: 'shape:column-test-frame', type: 'frame', x: p.x - 200, y: p.y - 150, props: { w: 400, h: 300 } })
      return { x: p.x - 200, y: p.y - 150 }
    }, [at, DY])
    const before = await read(page)
    const { tool } = await drag(page)
    await sleep(3000)
    const after = await read(page)
    return { frame, tool, before, after, change: change(before, after), expect: { dx: 0, dy: DY },
      pass: change(before, after).dx === 0 && change(before, after).dy === DY && after.bar.parent.startsWith('page:') }
  },
  // A slow vertical drag that drifts sideways moves the column only down.
  async drift(page) {
    const before = await read(page)
    const { tool } = await drag(page, { steps: 150, drift: 60 })
    await sleep(3000)
    const after = await read(page)
    return { tool, before, after, change: change(before, after), expect: { dx: 0, dy: DY },
      pass: change(before, after).dx === 0 && change(before, after).dy === DY }
  },
  // A re-stack while the bar is held (a citation aligning the column) is not
  // read back as part of the drag.
  async restack(page) {
    const before = await read(page)
    const { tool } = await drag(page, {
      during: i => i === 15 && page.evaluate(async () => {
        const { getPaperLeanPlacement } = await import('/src/paperLeanVisibility.ts')
        getPaperLeanPlacement(window.__tldraw_editor__)?.moveBy(0, 700)
      }),
    })
    await sleep(3000)
    const after = await read(page)
    return { tool, before, after, change: change(before, after), expect: { dx: 0, dy: DY },
      pass: change(before, after).dx === 0 && change(before, after).dy === DY }
  },
  // The translate's own write on release adds nothing: a vertical drag with
  // a little sideways drift at the end moves the column only down.
  async complete(page) {
    const before = await read(page)
    const { tool } = await drag(page, { steps: 30, drift: 10 })
    await sleep(3000)
    const after = await read(page)
    return { tool, before, after, change: change(before, after), expect: { dx: 0, dy: DY },
      pass: change(before, after).dx === 0 && change(before, after).dy === DY }
  },
  // Someone else placing the bar, then the column re-stacking, with no drag:
  // the saved offset stays.
  async remote(page) {
    const before = await read(page)
    await page.evaluate(([bar, section]) => {
      const editor = window.__tldraw_editor__
      const shape = editor.getShape(bar)
      editor.store.mergeRemoteChanges(() => editor.store.put([{ ...shape, y: shape.y - 4878 }]))
      // A section's measured height changes: the column re-stacks.
      const s = editor.getCurrentPageShapes().find(x => x.id.startsWith(section))
      editor.run(() => editor.updateShape({ id: s.id, type: s.type, props: { h: s.props.h + 1 } }), { ignoreShapeLock: true })
    }, [BAR, SECTION])
    await sleep(4000)
    const after = await read(page)
    return { before, after, change: change(before, after), expect: { dx: 0, dy: 0 },
      pass: change(before, after).dx === 0 && change(before, after).dy === 0 }
  },
  // A column a citation aligned stays where it is through a rebuild.
  async reading(page) {
    await page.evaluate(async () => {
      const { getPaperLeanPlacement } = await import('/src/paperLeanVisibility.ts')
      getPaperLeanPlacement(window.__tldraw_editor__)?.moveBy(0, 700)
    })
    await sleep(1500)
    const before = await read(page)
    rebuild()
    await rebuildLanded(page, before.t)
    await sleep(5000)
    const after = await read(page)
    return { before, after, sectionsMovedPx: moved(before, after), change: change(before, after),
      pass: moved(before, after) < 200 && change(before, after).dy === 0 }
  },
  // A rebuild with nothing held leaves the column where it is: no section is
  // written away from its place and back.
  async rebuild(page) {
    const before = await read(page)
    rebuild()
    await rebuildLanded(page, before.t)
    await sleep(5000)
    const after = await read(page)
    const { log, urls, shrinks } = await since(page, before.t)
    const writes = log.filter(e => e.kind === 'section')
    const far = writes.filter(e => Math.abs(e.dx) > 500 || Math.abs(e.dy) > 500)
    return { before: before.offset, after: after.offset, reloadedSections: new Set(urls.map(u => u.id)).size,
      sectionWrites: writes.length, farSectionWrites: far.length, farSample: far.slice(0, 4), sectionsMovedPx: moved(before, after),
      onScreenSectionsCutShort: shrinks,
      pass: far.length === 0 && moved(before, after) < 200 && shrinks.length === 0 }
  },
  // A rebuild while the bar is held: the drag goes on, and the column moves by it.
  async dragrebuild(page) {
    const before = await read(page)
    const at = await barOnScreen(page)
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    for (let i = 1; i <= 15; i++) { await page.mouse.move(at.x, at.y + DY / 2 * i / 15); await sleep(16) }
    const t = (await read(page)).t
    rebuild()
    const deadline = Date.now() + 120_000
    let landed = false
    let wiggle = 0
    while (!landed && Date.now() < deadline) {
      await page.mouse.move(at.x, at.y + DY / 2 + (wiggle++ % 2))
      await sleep(100)
      landed = await page.evaluate(t => window.__column.urls.some(u => u.t > t), t)
    }
    await sleep(2000)
    for (let i = 1; i <= 15; i++) { await page.mouse.move(at.x, at.y + DY / 2 + DY / 2 * i / 15); await sleep(16) }
    const tool = (await read(page)).tool
    await page.mouse.up()
    await sleep(3000)
    const after = await read(page)
    return { landed, tool, before: before.offset, after: after.offset, change: change(before, after), expect: { dx: 0, dy: DY },
      pass: landed && change(before, after).dx === 0 && change(before, after).dy === DY }
  },
  // A drag that ends near the window's edge, held there: the canvas scrolls
  // under the pointer, and the column still moves by the hand's movement.
  edge: { viewport: { width: 2499, height: 1289 }, offset: { dx: 0, dy: 0 }, async run(page) {
    const before = await read(page)
    const at = await barOnScreen(page)
    const z = await page.evaluate(() => window.__tldraw_editor__.getZoomLevel())
    const camera0 = await page.evaluate(() => window.__tldraw_editor__.getCamera())
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    const bottom = 1289 - 3
    for (let i = 1; i <= 30; i++) { await page.mouse.move(at.x, at.y + (bottom - at.y) * i / 30); await sleep(16) }
    await sleep(1500)
    await page.mouse.up()
    await sleep(3000)
    const after = await read(page)
    const camera1 = await page.evaluate(() => window.__tldraw_editor__.getCamera())
    const hand = Math.round((bottom - at.y) / z)
    return { hand, cameraScrolled: Math.round(camera0.y - camera1.y), change: change(before, after), expect: { dx: 0, dy: hand },
      pass: change(before, after).dx === 0 && Math.abs(change(before, after).dy - hand) <= 1 }
  } },
  // Cross the paper with a real pointer, re-grab over the paper, then leave
  // Lean to its left. The bar changes edges only on release.
  over: { viewport: { width: 1600, height: 1000 }, offset: { dx: 0, dy: 0 }, async run(page) {
    const state = () => page.evaluate(([bar, section, key]) => {
      const editor = window.__tldraw_editor__
      const shapes = editor.getCurrentPageShapes()
      const paper = shapes.filter(s => s.type === 'svg-page' && !s.meta.managedKind).map(s => {
        const { x, y, w, h } = editor.getShapePageBounds(s)
        return { id: s.id, x, y, w, h }
      }).sort((a, b) => a.y - b.y)
      const lean = shapes.filter(s => s.id.startsWith(section))
      const left = lean[0].x
      const right = left + Math.max(...lean.map(s => s.props.w))
      const camera = editor.getCamera()
      return { paper, left, right, firstSectionY: Math.min(...lean.map(s => s.y)),
        barX: editor.getShape(bar).x, camera: { x: camera.x, y: camera.y, z: camera.z },
        wireEnds: Array.from(document.querySelectorAll('[data-paper-lean-circuit] path'), path => {
          return path.getPointAtLength(path.getTotalLength()).x
        }),
        offset: JSON.parse(localStorage.getItem(key)), tool: editor.getPath() }
    }, [BAR, SECTION, KEY])
    const initial = await state()
    const paperLeft = Math.min(...initial.paper.map(p => p.x))
    const paperRight = Math.max(...initial.paper.map(p => p.x + p.w))
    const width = initial.right - initial.left
    const overlapX = paperRight - (paperRight - paperLeft) / 4
    const leftX = paperLeft - width - 60
    // The return drag holds the right edge until release. Keep that edge
    // on screen throughout, with the first section in view for its wires.
    const fitCamera = () => page.evaluate(({ leftX, rightRailX, y }) => {
      const editor = window.__tldraw_editor__
      const viewport = editor.getViewportScreenBounds()
      const z = Math.min(1, (viewport.w - 320) / (rightRailX - leftX))
      editor.setCamera({ x: 160 / z - leftX, y: viewport.h / 2 / z - y, z })
    }, { leftX, rightRailX: initial.right + 10, y: initial.firstSectionY + 100 })
    await fitCamera()
    await page.waitForFunction(() => document.querySelector('[data-paper-lean-circuit] path'))
    const before = await state()
    const close = (actual, expected) => assert.ok(Math.abs(actual - expected) <= 2, [actual, expected].join(' vs '))
    const wiresAt = (current, x) => {
      assert.ok(current.wireEnds.length, 'paper citations drew connecting lines')
      for (const end of current.wireEnds) close(end, x)
    }
    const dragTo = async (columnX, oldEdge) => {
      const start = await state()
      const at = await barOnScreen(page)
      const finishX = at.x + (columnX - start.left) * start.camera.z
      await page.mouse.move(at.x, at.y)
      await page.mouse.down()
      await page.mouse.move(finishX, at.y, { steps: 30 })
      await sleep(150)
      const held = await state()
      assert.equal(held.tool, 'select.translating')
      close(held.left, columnX)
      close(held.barX - held[oldEdge], start.barX - start[oldEdge])
      close((await barOnScreen(page)).x, finishX)
      wiresAt(held, held[oldEdge])
      await page.mouse.up()
      await sleep(150)
      const released = await state()
      close(released.left, columnX)
      assert.deepEqual(released.paper, start.paper)
      assert.deepEqual(released.camera, start.camera)
      return released
    }

    const overlap = await dragTo(overlapX, 'left')
    assert.ok(overlap.barX > paperLeft && overlap.barX < paperRight)
    close(overlap.barX, overlap.left - 10)
    const left = await dragTo(leftX, 'left')
    close(left.barX, left.right + 10)
    wiresAt(left, left.right)
    assert.ok(left.offset.dx < 0)

    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(([bar, section]) => {
      const editor = window.__tldraw_editor__
      const shapes = editor?.getCurrentPageShapes().filter(s => s.id.startsWith(section))
      const handle = editor?.getShape(bar)
      return shapes?.length > 1 && handle && Math.abs(handle.x - Math.max(...shapes.map(s => s.x + s.props.w)) - 10) <= 2
    }, [BAR, SECTION])
    await fitCamera()
    await page.waitForFunction(() => document.querySelector('[data-paper-lean-circuit] path'))
    const reloaded = await state()
    assert.deepEqual(reloaded.offset, left.offset)
    assert.deepEqual(reloaded.paper, before.paper)
    close(reloaded.left, left.left)
    close(reloaded.barX, left.barX)
    wiresAt(reloaded, reloaded.right)

    const right = await dragTo(before.left - 80, 'right')
    close(right.barX, right.left - 10)
    wiresAt(right, right.left)
    return { pass: true, before, overlap, left, reloaded, after: right }
  } },
  // A release the hand did not make: a pointerup arrives mid-drag (seen on a
  // real client as a rebuild landed, button still held). The drag goes on,
  // and the column moves by the whole of the hand's movement.
  async strayup(page) {
    const before = await read(page)
    const at = await barOnScreen(page)
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    for (let i = 1; i <= 15; i++) { await page.mouse.move(at.x, at.y + DY / 2 * i / 15); await sleep(16) }
    const stray = await page.evaluate(([x, y]) => {
      const canvas = document.querySelector('.tl-canvas')
      canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 0, clientX: x, clientY: y }))
      return window.__tldraw_editor__.getPath()
    }, [at.x, at.y + DY / 2])
    await sleep(100)
    const afterStray = (await read(page)).tool
    for (let i = 1; i <= 15; i++) { await page.mouse.move(at.x, at.y + DY / 2 + DY / 2 * i / 15); await sleep(16) }
    await page.mouse.up()
    await sleep(3000)
    const after = await read(page)
    return { stray, afterStray, change: change(before, after), expect: { dx: 0, dy: DY },
      pass: change(before, after).dx === 0 && change(before, after).dy === DY }
  },
  // After a drag is let go, the column stays put: a mouse moved with no
  // button, and later a press inside a section's frame dragged out of it
  // with the button held, move nothing.
  async afterrelease(page) {
    const before = await read(page)
    const { at } = await drag(page)
    await sleep(1000)
    const released = await read(page)
    // The mouse moved with no button held.
    for (let i = 1; i <= 10; i++) { await page.mouse.move(at.x, at.y + DY + 20 * i); await sleep(16) }
    await sleep(1000)
    const moved = await read(page)
    // A press inside a column section's frame, dragged out of it.
    const inside = await page.evaluate(section => {
      const editor = window.__tldraw_editor__
      const view = editor.getViewportPageBounds()
      const overlap = s => Math.min(s.y + s.props.h, view.maxY) - Math.max(s.y, view.minY)
      const shape = editor.getCurrentPageShapes().filter(s => s.id.startsWith(section)).sort((a, b) => overlap(b) - overlap(a))[0]
      if (!shape || overlap(shape) < 100) return null
      const p = editor.pageToScreen({ x: shape.x + 200, y: Math.max(shape.y, view.minY) + overlap(shape) / 3 })
      const el = document.elementFromPoint(p.x, p.y)
      return { x: p.x, y: p.y, element: el?.tagName ?? null }
    }, SECTION)
    if (!inside) return { pass: false, error: 'no column section across the middle of the view' }
    await page.mouse.move(inside.x, inside.y)
    await page.mouse.down()
    for (let i = 1; i <= 20; i++) { await page.mouse.move(inside.x - 15 * i, inside.y + 10 * i); await sleep(16) }
    await page.mouse.up()
    await sleep(3000)
    const after = await read(page)
    // A press the page never hears of (stopped before it reaches the
    // document, as a frame's or a panel's own press is), then a drag with
    // the button held across the canvas.
    await page.evaluate(() => {
      const stop = e => { e.stopImmediatePropagation(); window.removeEventListener('pointerdown', stop, true) }
      window.addEventListener('pointerdown', stop, true)
    })
    await page.mouse.move(at.x + 300, at.y)
    await page.mouse.down()
    for (let i = 1; i <= 20; i++) { await page.mouse.move(at.x + 300, at.y + 10 * i); await sleep(16) }
    await page.mouse.up()
    await sleep(3000)
    const unheard = await read(page)
    return { pressedOn: inside.element, drag: change(before, released), noButton: change(released, moved), frameDrag: change(released, after), unheardPressDrag: change(after, unheard),
      pass: change(before, released).dy === DY && change(released, moved).dx === 0 && change(released, moved).dy === 0 &&
        change(released, after).dx === 0 && change(released, after).dy === 0 && change(after, unheard).dx === 0 && change(after, unheard).dy === 0 }
  },
  // A rebuild's new frame first reports a height short of its true one, then
  // the true one about half a second later (measured on a real copy: 1,591
  // reported 1,555 first, 2,100 reported 1,957). The section on screen keeps
  // its height through the swap and ends at the true height.
  async settle(page) {
    // Every section is watched; the first whose frame is swapped gets the
    // short-then-true reports.
    await page.evaluate(section => {
      const editor = window.__tldraw_editor__
      const watched = editor.getCurrentPageShapes().filter(s => s.id.startsWith(section))
        .map(s => ({ id: s.id, h: s.props.h, staged: false }))
      window.__settle = { watched: watched.length, staged: 0, error: null, section: null, height: null, swappedAt: null, lowest: Infinity, last: null }
      const t0 = performance.now()
      const watch = () => { try { step() } catch (error) { window.__settle.error = String(error) } requestAnimationFrame(watch) }
      const step = () => {
        const settle = window.__settle
        for (const w of watched) {
          if (settle.section) break
          const frames = [...document.querySelectorAll('iframe')].filter(f => f.closest('[data-shape-id]')?.getAttribute('data-shape-id') === w.id)
          if (frames.some(f => f.style.visibility === 'hidden') && !w.staged) { w.staged = true; settle.staged++ }
          else if (w.staged && frames.length === 1) {
            Object.assign(settle, { section: w.id, height: Math.round(w.h), swappedAt: Math.round(performance.now() - t0) })
            const report = height => window.dispatchEvent(new MessageEvent('message', { data: { type: 'tlda-resize', shapeId: w.id, height }, source: frames[0].contentWindow }))
            setTimeout(() => report(w.h - 150), 50)
            setTimeout(() => report(w.h), 600)
          }
        }
        const h = settle.section && editor.getShape(settle.section)?.props.h
        if (typeof h === 'number') { settle.lowest = Math.min(settle.lowest, h); settle.last = h }
      }
      requestAnimationFrame(watch)
    }, SECTION)
    const t = (await read(page)).t
    rebuildLean()
    await rebuildLanded(page, t)
    await page.waitForFunction(() => window.__settle.section !== null, null, { timeout: 60_000 }).catch(() => {})
    await sleep(4000)
    const seen = await page.evaluate(() => ({ ...window.__settle, lowest: Math.round(window.__settle.lowest), last: Math.round(window.__settle.last) }))
    return { ...seen, pass: seen.section !== null && seen.lowest >= seen.height - 1 && Math.abs(seen.last - seen.height) <= 1 }
  },
  // A link in a chat message to this paper's item (&item=<label>), clicked:
  // the same tab moves to the item, its Lean statement comes level with it
  // as a margin citation's click brings it, and Back returns. The same for a
  // &page= link. Needs the app and the column's frames on one origin.
  chatlinks: { viewport: { width: 2499, height: 1289 }, offset: { dx: 0, dy: 0 }, run: page => chatLinks(page) },
  // A fresh tab whose viewer's identity is slow to arrive, on a canvas whose
  // shared bar another viewer left far away: the bar is put beside this
  // tab's column, where a press takes it.
  fresh: { viewport: { width: 2499, height: 1289 }, offset: { dx: 0, dy: 0 }, run: page => freshTab(page) },
  // Two readers of one project, each with their own saved offset: one drags
  // while a rebuild lands; each column stays at its own reader's placement.
  twotab: { viewport: { width: 2499, height: 1289 }, offset: { dx: 0, dy: 3000 }, run: page => twoReaders(page) },
  // A Lean citation clicked on the paper, at a reading zoom where the column
  // cannot sit beside the paper on screen: the passage clicked stays on screen.
  async marker(page) {
    const target = await page.evaluate(project => {
      const editor = window.__tldraw_editor__
      const paper = editor.getShape(`shape:${project}-main-page-4`)
      editor.setCamera({ ...editor.getCamera(), z: 1.6 })
      editor.centerOnPoint({ x: paper.x + paper.props.w / 2, y: paper.y + paper.props.h * 0.3 })
      return paper.id
    }, project)
    await sleep(3000)
    const citations = await page.$$eval('.paper-lean-citation', buttons => buttons
      .filter(b => !b.closest('.fleet-docview'))
      .map(b => { const r = b.getBoundingClientRect(); return { label: b.dataset.label, x: r.x + r.width / 2, y: r.y + r.height / 2 } }))
    const cite = citations.find(c => c.x > 0 && c.x < 1440 && c.y > 60 && c.y < 840)
    if (!cite) return { pass: false, error: `no Lean citation on screen near ${target}; ${citations.length} in the page` }
    const before = await read(page)
    const camera0 = await page.evaluate(() => window.__tldraw_editor__.getCamera())
    await page.mouse.click(cite.x, cite.y)
    await sleep(3000)
    const after = await read(page)
    const camera1 = await page.evaluate(() => window.__tldraw_editor__.getCamera())
    const onScreen = await page.$$eval(`.paper-lean-citation[data-label="${cite.label}"]`, buttons => buttons
      .filter(b => !b.closest('.fleet-docview'))
      .map(b => { const r = b.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y) } }))
    const viewJump = { x: Math.round(camera1.x - camera0.x), y: Math.round(camera1.y - camera0.y) }
    const stillSeen = onScreen.some(r => r.y > 0 && r.y < 900)
    return { clicked: cite, zoom: camera0.z, viewJump, citationAfter: onScreen, stillSeen, before: before.offset, after: after.offset,
      pass: stillSeen && Math.abs(viewJump.y) < 900 }
  },
  // The geometry the marker jump was reproduced at on a real paper: saved
  // offset 0, zoom 1.012, the column's left edge on screen 509 px from the
  // right, too narrow for the whole column. The view goes only across, the
  // item clicked stays on screen, and its Lean statement comes level with it.
  fit2499: { viewport: { width: 2499, height: 1289 }, offset: { dx: 0, dy: 0 }, run: page => fitted(page, { width: 2499, height: 1289 }) },
  fit1600: { viewport: { width: 1600, height: 1000 }, offset: { dx: 0, dy: 0 }, run: page => fitted(page, { width: 1600, height: 1000 }) },
  // A Lean citation clicked, whatever the reader's saved column offset: the
  // cited Lean comes level with the item, the view does not move up or down
  // the paper, and the item stays on screen. A column saved right of its
  // place (dx +200), and far down (dy 32,552, a real reader's), at a reading
  // zoom and at 1.
  cite200z16: { offset: { dx: 200, dy: 26000 }, run: page => cited(page, 1.6) },
  cite200z1: { offset: { dx: 200, dy: 26000 }, run: page => cited(page, 1) },
  cite32kz16: { offset: { dx: 0, dy: 32552 }, run: page => cited(page, 1.6) },
  cite32kz1: { offset: { dx: 0, dy: 32552 }, run: page => cited(page, 1) },
  // After letting go, the saved offset stays put.
  async release(page) {
    const before = await read(page)
    await drag(page, { drift: 6 })
    const up = await read(page)
    const seen = []
    for (let i = 0; i < 20; i++) { seen.push(JSON.stringify((await read(page)).offset)); await sleep(500) }
    const { log } = await since(page, up.t + 200)
    const after = await read(page)
    return { before: before.offset, after: after.offset, change: change(before, after), distinctAfterRelease: [...new Set(seen)],
      offsetWritesAfterRelease: log.filter(e => e.kind === 'offset'),
      pass: new Set(seen).size === 1 && change(before, after).dx === 0 && change(before, after).dy === DY }
  },
}

// Every lemma's proof one step longer or shorter: each section showing one
// is rebuilt with new content and a new height.
function rebuildHeights() {
  rebuild()
  const lean = join(checkout, 'checks/main/claims.lean')
  const extra = '\n  have extra : 1 + 1 = 2 := rfl'
  const text = readFileSync(lean, 'utf8').split(extra).join('')
  writeFileSync(lean, revision % 2 ? text.replace(/\n  exact ⟨by omega/g, extra + '\n  exact ⟨by omega') : text)
}

// Where this reader's column is: its first section's place, and the bar's.
const placement = page => page.evaluate(([bar, section]) => {
  const editor = window.__tldraw_editor__
  const first = editor.getShape(`${section}0`)
  const handle = editor.getShape(bar)
  return { section: first && { x: Math.round(first.x), y: Math.round(first.y) }, bar: handle && { x: Math.round(handle.x), y: Math.round(handle.y) } }
}, [BAR, SECTION])

async function twoReaders(a) {
  const other = await open(browser, 'twotab-b', { viewport: { width: 2499, height: 1289 }, offset: { dx: 0, dy: 0 } })
  const b = other.page
  try {
    const before = { a: await read(a), b: await read(b), aAt: await placement(a), bAt: await placement(b) }
    const at = await barOnScreen(a)
    await a.mouse.move(at.x, at.y)
    await a.mouse.down()
    let y = 0
    const step = async dy => { y += dy; await a.mouse.move(at.x, at.y + y); await sleep(16) }
    for (let i = 0; i < 20; i++) await step(5)
    const t = (await read(a)).t
    rebuildHeights()
    const deadline = Date.now() + 120_000
    let landed = false
    for (let i = 0; !landed && Date.now() < deadline; i++) {
      await step(i % 40 < 20 ? 2 : -2)
      if (i % 10 === 0) landed = await a.evaluate(t => window.__column.urls.some(u => u.t > t), t)
    }
    for (let i = 0; i < 60; i++) await step(3)
    await a.mouse.up()
    await sleep(5000)
    const after = { a: await read(a), b: await read(b), aAt: await placement(a), bAt: await placement(b) }
    // Each column where its own reader's offset puts it: the two columns
    // stand apart by the difference of the two offsets, and the reader who
    // did not drag sees their column where it was.
    const aDrag = change(before.a, after.a)
    const bDrag = change(before.b, after.b)
    const apart = after.aAt.section && after.bAt.section ? after.aAt.section.y - after.bAt.section.y : null
    const expectApart = Math.round(after.a.offset.dy - after.b.offset.dy)
    const bMoved = before.bAt.section && after.bAt.section ? after.bAt.section.y - before.bAt.section.y : null
    return { landed, pointer: y, aOffset: after.a.offset, bOffset: after.b.offset, aDrag, bDrag, before: { a: before.aAt, b: before.bAt }, after: { a: after.aAt, b: after.bAt },
      columnsApart: apart, expectApart, bColumnMoved: bMoved,
      pass: landed && aDrag.dx === 0 && Math.abs(aDrag.dy - y) <= 1 && bDrag.dx === 0 && bDrag.dy === 0 &&
        apart !== null && Math.abs(apart - expectApart) <= 1 && bMoved === 0 }
  } finally {
    await other.context.close()
  }
}

async function cited(page, z) {
  await page.evaluate(([project, z]) => {
    const editor = window.__tldraw_editor__
    const paper = editor.getShape(`shape:${project}-main-page-4`)
    editor.setCamera({ ...editor.getCamera(), z })
    editor.centerOnPoint({ x: paper.x + paper.props.w / 2, y: paper.y + paper.props.h * 0.3 })
  }, [project, z])
  await sleep(3000)
  const viewport = page.viewportSize()
  const citations = await page.$$eval('.paper-lean-citation', buttons => buttons
    .filter(b => !b.closest('.fleet-docview'))
    .map(b => { const r = b.getBoundingClientRect(); return { label: b.dataset.label, x: r.x + r.width / 2, y: r.y + r.height / 2 } }))
  const cite = citations.find(c => c.x > 0 && c.x < viewport.width && c.y > 60 && c.y < viewport.height - 60)
  if (!cite) return { pass: false, error: `no Lean citation on screen at zoom ${z}; ${citations.length} in the page` }
  const camera0 = await page.evaluate(() => window.__tldraw_editor__.getCamera())
  await page.mouse.click(cite.x, cite.y)
  await sleep(3500)
  const camera1 = await page.evaluate(() => window.__tldraw_editor__.getCamera())
  const seen = await page.evaluate(label => {
    const editor = window.__tldraw_editor__
    const button = [...document.querySelectorAll('.paper-lean-citation')].find(b => b.dataset.label === label && !b.closest('.fleet-docview'))
    const cite = button?.getBoundingClientRect()
    let lean = null
    for (const frame of document.querySelectorAll('iframe')) {
      let anchor = null
      try { anchor = frame.contentDocument?.querySelector(`[data-lean-label="${label}"]`) } catch { continue }
      if (!anchor) continue
      const at = frame.getBoundingClientRect()
      const scale = at.width / (frame.offsetWidth || at.width)
      // The statement: the first code block after the item's heading, past
      // the variables and notation in force (each in its own block).
      let block = anchor.closest('h3')
      do block = block?.nextElementSibling
      while (block && !block.matches('pre, h1, h2, h3, h4, details'))
      const statement = block?.matches('pre') ? block.getBoundingClientRect() : null
      lean = { statementY: statement ? at.y + statement.y * scale : null, left: Math.round(at.x) }
    }
    // The citation is drawn 10 canvas px above the point its item is read at.
    return { cite: cite && { x: Math.round(cite.x), y: cite.y, point: cite.y + 10 * editor.getZoomLevel() }, lean }
  }, cite.label)
  const verticalJumpPx = Math.round((camera1.y - camera0.y) * camera1.z)
  const citeOnScreen = !!seen.cite && seen.cite.x >= 0 && seen.cite.x < viewport.width && seen.cite.y >= 0 && seen.cite.y < viewport.height
  const level = seen.lean?.statementY != null && seen.cite ? Math.abs(seen.lean.statementY - seen.cite.point) : null
  return { clicked: cite, zoom: z, verticalJumpPx, acrossPx: Math.round((camera0.x - camera1.x) * camera1.z), citeOnScreen, statementToItemPx: level, leanLeftOnScreen: seen.lean?.left,
    pass: verticalJumpPx === 0 && citeOnScreen && level !== null && level <= 4 }
}

// A chat message from another viewer to this reader, rendered in the
// reader's chat panel on screen; returns where its link is on screen.
async function chatLinkOnScreen(reader, href) {
  const stamp = `${Date.now() % 1_000_000}`
  const sender = await open(browser, `linksender-${stamp}`)
  try {
    const readerId = await reader.evaluate(() => window.__tldaFleetIdentity?.().id ?? null)
    const senderName = await sender.page.evaluate(() => window.__tldaFleetIdentity?.().name ?? null)
    await reader.evaluate(name => {
      const editor = window.__tldraw_editor__
      const chat = editor.getCurrentPageShapes().filter(s => s.type === 'fleet-chat').find(s => {
        const r = document.querySelector(`[data-shape-id="${s.id}"]`)?.getBoundingClientRect()
        return r && r.x >= 0 && r.x < innerWidth && r.width > 100
      })
      if (chat) editor.updateShape({ id: chat.id, type: 'fleet-chat', props: { filter: [[['from', name]]] } })
    }, senderName)
    // Sent over the fleet protocol the app's own transport speaks, as the sender.
    await sender.page.evaluate(([to, from, message]) => new Promise(resolve => {
      const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws/fleet')
      ws.onmessage = m => {
        let d = null
        try { d = JSON.parse(m.data) } catch { return }
        if (d.id === 'link-login') ws.send(JSON.stringify({ id: 'link-send', type: 'chat', to, from: d.result?.id, message }))
        if (d.id === 'link-send') { ws.close(); resolve(d) }
      }
      ws.onopen = () => ws.send(JSON.stringify({ id: 'link-login', type: 'login', name: from }))
      setTimeout(() => resolve(null), 10_000)
    }), [readerId, senderName, `See [Item](${href}) ${stamp}`])
    await reader.waitForFunction(h => [...document.querySelectorAll('a[href]')].some(a => a.getAttribute('href') === h && a.getBoundingClientRect().width > 0), href, { timeout: 20_000 }).catch(() => {})
    return reader.evaluate(h => {
      const r = [...document.querySelectorAll('a[href]')].filter(a => a.getAttribute('href') === h).map(a => a.getBoundingClientRect())
        .find(r => r.width > 0 && r.x > 0 && r.x < innerWidth && r.y > 0 && r.y < innerHeight)
      return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null
    }, href)
  } finally {
    await sender.context.close()
  }
}

// Back, by the reader's own control in the table of contents.
async function placeBack(page) {
  const at = async label => page.evaluate(label => {
    const r = document.querySelector(`button[aria-label="${label}"]`)?.getBoundingClientRect()
    return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null
  }, label)
  const toc = await at('Open table of contents')
  if (toc) { await page.mouse.click(toc.x, toc.y); await sleep(1200) }
  const back = await at('Back to the previous document')
  if (back) await page.mouse.click(back.x, back.y)
  await sleep(2000)
  return !!back
}

// How far the item's Lean statement is from the item, as `cited` measures it.
const itemLevel = (page, label) => page.evaluate(label => {
  const editor = window.__tldraw_editor__
  const button = [...document.querySelectorAll('.paper-lean-citation')].find(b => b.dataset.label === label && !b.closest('.fleet-docview'))
  const cite = button?.getBoundingClientRect()
  let statementY = null
  for (const frame of document.querySelectorAll('iframe')) {
    let anchor = null
    try { anchor = frame.contentDocument?.querySelector(`[data-lean-label="${label}"]`) } catch { continue }
    if (!anchor || frame.style.visibility === 'hidden') continue
    const at = frame.getBoundingClientRect()
    const scale = at.width / (frame.offsetWidth || at.width)
    let block = anchor.closest('h3')
    do block = block?.nextElementSibling
    while (block && !block.matches('pre, h1, h2, h3, h4, details'))
    if (block?.matches('pre')) statementY = at.y + block.getBoundingClientRect().y * scale
  }
  const point = cite ? cite.y + 10 * editor.getZoomLevel() : null
  return { itemY: point && Math.round(point), onScreen: !!cite && cite.y > 0 && cite.y < innerHeight, statementY: statementY && Math.round(statementY),
    gap: point !== null && statementY !== null ? Math.round((statementY - point) * 100) / 100 : null }
}, label)

async function chatLinks(page) {
  // The reader at the top of the paper, the paper centred, as it opens: its
  // chat panel sits in the margin beside it, on screen.
  await page.evaluate(project => {
    const editor = window.__tldraw_editor__
    const paper = editor.getShapePageBounds(`shape:${project}-main-page-1`)
    editor.centerOnPoint({ x: paper.midX, y: paper.y + editor.getViewportPageBounds().h / 2 - 50 })
  }, project)
  await sleep(2000)
  const results = {}
  for (const [name, href] of [['item', `/?project=${encodeURIComponent(project)}&item=lem:m2`], ['page', `/?project=${encodeURIComponent(project)}&page=5`]]) {
    const link = await chatLinkOnScreen(page, href)
    if (!link) { results[name] = { pass: false, error: `the link ${href} is not on screen in the reader's chat panel` }; continue }
    await page.evaluate(() => { window.__sameDocument = true })
    const camera0 = await page.evaluate(() => window.__tldraw_editor__.getCamera())
    const url0 = page.url()
    const tabs0 = page.context().pages().length
    await page.mouse.click(link.x, link.y)
    await sleep(3500)
    const sameTab = page.url() === url0 && page.context().pages().length === tabs0 && await page.evaluate(() => window.__sameDocument === true)
    const there = name === 'item' ? await itemLevel(page, 'lem:m2') : await page.evaluate(() => {
      const editor = window.__tldraw_editor__
      const shape = editor.getCurrentPageShapes().find(s => s.type === 'svg-page' && s.props.pageIndex === 4)
      const top = shape && editor.pageToScreen({ x: 0, y: editor.getShapePageBounds(shape.id).y }).y
      return { pageTopY: top && Math.round(top), onScreen: top !== undefined && top >= 0 && top < innerHeight }
    })
    const pressedBack = await placeBack(page)
    const camera2 = await page.evaluate(() => window.__tldraw_editor__.getCamera())
    const backReturned = Math.abs(camera2.x - camera0.x) < 1 && Math.abs(camera2.y - camera0.y) < 1 && Math.abs(camera2.z - camera0.z) < 0.001
    results[name] = { sameTab, ...there, pressedBack, backReturned,
      pass: sameTab && there.onScreen && backReturned && (name !== 'item' || (there.gap !== null && Math.abs(there.gap) <= 4)) }
  }
  return { ...results, pass: Object.values(results).every(r => r.pass) }
}

async function freshTab(other) {
  // Another viewer's far-off placement of the shared bar.
  await other.evaluate(bar => {
    const editor = window.__tldraw_editor__
    const shape = editor.getShape(bar)
    editor.updateShape({ id: bar, type: 'line', x: shape.x - 60000, y: shape.y + 1406656 })
  }, BAR)
  await sleep(3000)
  const context = await browser.newContext({ viewport: { width: 2499, height: 1289 }, serviceWorkers: 'block' })
  // The fleet connection, which brings this viewer's identity, opens 15 s late.
  await context.routeWebSocket(/\/ws\/fleet/, ws => {
    const held = []
    ws.onMessage(message => held.push(message))
    setTimeout(() => { const server = ws.connectToServer(); for (const message of held) server.send(message) }, 15_000)
  })
  const page = await context.newPage()
  try {
    await page.goto(`${origin}/?project=${encodeURIComponent(project)}&name=column-fresh-${Date.now() % 100000}`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(([bar, section]) => {
      const editor = window.__tldraw_editor__
      return editor?.getShape(bar) && editor.getCurrentPageShapes().filter(s => s.id.startsWith(section)).length > 1
    }, [BAR, SECTION], { timeout: 120_000 })
    await sleep(4000)
    // Where this tab's column is, and where its bar is.
    const seen = await page.evaluate(([bar, section]) => {
      const editor = window.__tldraw_editor__
      const column = editor.getCurrentPageShapes().filter(s => s.id.startsWith(section)).sort((a, b) => a.y - b.y)[2]
      editor.centerOnPoint({ x: column.x + 100, y: column.y + 200 })
      const handle = editor.getShape(bar)
      return { column: { x: Math.round(column.x), y: Math.round(column.y) }, bar: { x: Math.round(handle.x), y: Math.round(handle.y) } }
    }, [BAR, SECTION])
    await sleep(500)
    // Press where the bar belongs: just left of the column, mid-window.
    const at = await page.evaluate(x => {
      const editor = window.__tldraw_editor__
      return editor.pageToScreen({ x, y: editor.getViewportPageBounds().midY })
    }, seen.column.x - 10)
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    for (let i = 1; i <= 10; i++) { await page.mouse.move(at.x, at.y + 10 * i); await sleep(16) }
    const tool = await page.evaluate(() => window.__tldraw_editor__.getPath())
    await page.mouse.up()
    return { seen, pressedAt: at, tool, pass: tool.endsWith('translating') && seen.bar.x === seen.column.x - 10 }
  } finally {
    await context.close()
  }
}

async function fitted(page, { width, height }) {
  const z = 1.012
  await page.evaluate(([project, section, z, width, height]) => {
    const editor = window.__tldraw_editor__
    const paper = editor.getShape(`shape:${project}-main-page-4`)
    const column = editor.getCurrentPageShapes().filter(s => s.id.startsWith(section)).reduce((a, b) => (a && a.x <= b.x ? a : b), null)
    const y = paper.y + paper.props.h * 0.3
    editor.setCamera({ x: (width - 509) / z - column.x, y: height / 2 / z - y, z })
  }, [project, SECTION, z, width, height])
  await sleep(3000)
  const citations = await page.$$eval('.paper-lean-citation', buttons => buttons
    .filter(b => !b.closest('.fleet-docview'))
    .map(b => { const r = b.getBoundingClientRect(); return { label: b.dataset.label, x: r.x + r.width / 2, y: r.y + r.height / 2 } }))
  const cite = citations.find(c => c.x > 40 && c.x < width - 600 && c.y > 100 && c.y < height - 100)
  if (!cite) return { pass: false, error: `no Lean citation on screen; ${citations.length} in the page: ${JSON.stringify(citations.slice(0, 4))}` }
  const column = await page.evaluate(section => {
    const editor = window.__tldraw_editor__
    const s = editor.getCurrentPageShapes().filter(x => x.id.startsWith(section)).reduce((a, b) => (a && a.x <= b.x ? a : b), null)
    return { leftOnScreen: Math.round(editor.pageToScreen({ x: s.x, y: s.y }).x), width: s.props.w }
  }, SECTION)
  const camera0 = await page.evaluate(() => window.__tldraw_editor__.getCamera())
  await page.mouse.click(cite.x, cite.y)
  await sleep(3000)
  const camera1 = await page.evaluate(() => window.__tldraw_editor__.getCamera())
  const seen = await page.evaluate(label => {
    const button = [...document.querySelectorAll('.paper-lean-citation')].find(b => b.dataset.label === label && !b.closest('.fleet-docview'))
    const cite = button?.getBoundingClientRect()
    let lean = null
    for (const frame of document.querySelectorAll('iframe')) {
      let anchor = null
      try { anchor = frame.contentDocument?.querySelector(`[data-lean-label="${label}"]`) } catch { continue }
      if (!anchor || frame.style.visibility === 'hidden') continue
      const at = frame.getBoundingClientRect()
      const scale = at.width / frame.contentDocument.documentElement.clientWidth
      const statement = anchor.closest('.lean-item')?.querySelector('pre')?.getBoundingClientRect()
      lean = { headingY: Math.round(at.y + anchor.getBoundingClientRect().y * scale), statementY: statement ? Math.round(at.y + statement.y * scale) : null, left: Math.round(at.x), right: Math.round(at.x + Math.min(at.width, 600 * scale)) }
    }
    return { cite: cite && { x: Math.round(cite.x), y: Math.round(cite.y) }, lean }
  }, cite.label)
  const viewJump = { x: Math.round((camera0.x - camera1.x) * camera1.z), y: Math.round((camera0.y - camera1.y) * camera1.z) }
  const citeOnScreen = !!seen.cite && seen.cite.x >= 0 && seen.cite.x < width && seen.cite.y >= 0 && seen.cite.y < height
  const leanInView = !!seen.lean && seen.lean.left >= 0 && seen.lean.right <= width + 1
  const level = seen.lean?.statementY != null && seen.cite ? Math.abs(seen.lean.statementY - seen.cite.y) : null
  return { clicked: cite, column, viewJumpScreenPx: viewJump, after: seen, citeOnScreen, leanInView, statementToItemPx: level,
    pass: Math.abs(viewJump.y) < 1 && citeOnScreen && leanInView && level !== null && level < 80 }
}

const names = only.length ? only : Object.keys(checks)
const browser = await chromium.launch()
const results = {}
for (const name of names) {
  const check = typeof checks[name] === 'function' ? { run: checks[name] } : checks[name]
  const { page, context, errors } = await open(browser, name, check)
  let result
  try {
    result = await check.run(page)
  } catch (error) {
    result = { pass: false, error: String(error?.stack || error) }
  }
  // The room is shared: leave nothing of this check on the canvas for the next.
  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    if (editor.getShape('shape:column-test-frame')) editor.deleteShapes(['shape:column-test-frame'])
  }).catch(() => {})
  await sleep(1000)
  result.errors = errors.slice(0, 5)
  const { log } = await since(page, -1).catch(() => ({ log: [] }))
  if (outDir) writeFileSync(join(outDir, `${name}.json`), JSON.stringify({ ...result, trace: log }, null, 1))
  const { before, after, ...summary } = result
  results[name] = summary
  console.log(`${result.pass ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(summary)}`)
  await context.close()
}
await browser.close()
const failed = Object.entries(results).filter(([, r]) => !r.pass).map(([n]) => n)
assert.equal(failed.length, 0, `failed: ${failed.join(', ')} (offset ${JSON.stringify(OFFSET)}, ${new Date().toISOString()})`)
