// Your panels are still there after a reload or after going to another document.
//
// Panels stand in the margins, left and right of the page. Wherever you go,
// each keeps its size and its distance from its side of the page.
import { createDocument, createProject } from './app-copy.mjs'
import { openPeople } from './people.mjs'
import { SCREENS } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 10_000) => {
  const deadline = Date.now() + ms
  let last
  while (!(last = await check())) { if (Date.now() > deadline) return last; await sleep(100) }
  return last
}

export const id = 'layout'
export const title = 'Your panels are still there after a reload or after going to another document'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: { label: 'standard settings' } }

const TEXT = 'The north bed dried out faster than the south one, so I moved the hose and checked it again after lunch. '

export async function prepare({ copy, appDir, dir }) {
  const project = await createProject(copy.origin, {
    name: 'three-documents', title: 'Three documents',
    files: [
      ['notes.md', `# Garden notes\n\nThe [water log](water.md) has the numbers.\n\n${TEXT.repeat(20)}\n`],
      ['water.md', `# Water log\n\n${TEXT.repeat(8)}\n`],
      ['paper.tex', `\\documentclass{article}\\newtheorem{lemma}{Lemma}\\begin{document}\\section{Beds}\n\\begin{lemma}\\label{lem:beds}Two beds and one bed make three beds.\\end{lemma}\n${TEXT.repeat(40)}\\end{document}\n`],
      // The comment pairs this with the lemma, which gives the paper its Lean column.
      ['checks/Beds.lean', '-- ---- \\ref{lem:beds} ----\ntheorem beds : 2 + 1 = 3 := rfl\n'],
    ],
    roots: ['notes.md', 'water.md', 'paper.tex'],
  })
  const other = await createDocument(copy.origin, 'other-notes')
  const paper = await createProject(copy.origin, {
    name: 'one-paper', title: 'One paper',
    files: [['main.tex', `\\documentclass{article}\\begin{document}\\section{Beds}\n${TEXT.repeat(40)}\\end{document}\n`]],
  })
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  for (let i = 0; i < 4; i++) await people.helperSays(people.passagesOf(2).text)
  return { project, other, paper, people, close: () => people.close() }
}

// Runs in the page: this window's own panels, each with its size and its
// distance on screen from the side of the page it stands beside.
export function measure() {
  const editor = window.__tldraw_editor__
  const device = localStorage.getItem('tlda-device-id')
  const shapes = editor.getCurrentPageShapes()
  const middle = innerWidth / 2
  const pages = shapes.filter(shape => ['html-page', 'svg-page'].includes(shape.type)).map(shape => {
    const [a, b] = [editor.pageToScreen({ x: shape.x, y: shape.y }), editor.pageToScreen({ x: shape.x + shape.props.w, y: shape.y })]
    return { left: a.x, right: b.x, x: Math.round(shape.x), name: shape.meta?.spatialWorldIdentity || 'the paper', off: Math.max(a.x - middle, middle - b.x, 0) }
  }).sort((a, b) => a.off - b.off)
  // A paper and the Lean column shown beside it are one page: panels on the
  // right stand clear of both.
  const together = pages.filter(item => Math.abs(item.x - pages[0].x) < 1000)
  const paper = together.reduce((first, item) => item.x < first.x ? item : first)
  const lean = document.querySelector('.paper-lean-toggle[aria-pressed]')?.getAttribute('aria-pressed') !== 'false'
  const page = { name: paper.name, left: paper.left, right: lean ? Math.max(...together.map(item => item.right)) : paper.right }
  const panels = {}
  for (const shape of shapes) {
    if (!shape.type.startsWith('fleet-') || !shape.props.w || shape.props.deviceId !== device) continue
    // Only in the panels' layer: the page holds an empty copy of each.
    const box = [...document.querySelectorAll(`.fleet-hud [data-shape-id="${shape.id}"]`)].map(item => item.getBoundingClientRect()).filter(item => item.width)
      .sort((a, b) => Math.abs(a.left - middle) - Math.abs(b.left - middle))[0]
    if (!box) { panels[shape.id] = { type: shape.type, drawn: false }; continue }
    const left = box.left + box.width / 2 < (page.left + page.right) / 2
    panels[shape.id] = {
      type: shape.type, drawn: true, side: left ? 'left' : 'right', width: Math.round(box.width), height: Math.round(box.height),
      gap: Math.round(left ? page.left - box.right : box.left - page.right), top: Math.round(box.top),
      onScreen: box.right > 20 && box.left < innerWidth - 20 && box.bottom > 20 && box.top < innerHeight - 20,
    }
  }
  return { document: page.name, pageLeft: Math.round(page.left), panels }
}

/** What changed about the panels between two measurements, in words. */
export function compare(before, after, { resized = {} } = {}) {
  const problems = []
  for (const [id, was] of Object.entries(before.panels)) {
    const now = after.panels[id]
    const name = `the ${was.type.replace('fleet-', '')} panel`
    if (!now) { problems.push(`${name} was gone`); continue }
    if (!now.drawn) { problems.push(`${name} was not drawn`); continue }
    const width = resized[id] ?? was.width
    if (Math.abs(now.width - width) > 2 || Math.abs(now.height - was.height) > 2) problems.push(`${name} changed size, from ${width}×${was.height} to ${now.width}×${now.height}`)
    if (now.side !== was.side) problems.push(`${name} went to the other side of the page, ${now.gap} px from it (the page’s left edge was at ${after.pageLeft})`)
    else if (Math.abs(now.gap - was.gap) > 2) problems.push(`${name} went ${Math.abs(now.gap - was.gap)} px ${now.gap > was.gap ? 'further from' : 'closer to'} the page`)
    if (Math.abs(now.top - was.top) > 2) problems.push(`${name} went ${Math.abs(now.top - was.top)} px ${now.top > was.top ? 'down' : 'up'}`)
  }
  const added = Object.keys(after.panels).filter(id => !before.panels[id])
  if (added.length) problems.push(`${added.length} panels appeared that weren’t there before`)
  return problems
}

export async function run({ browser, browserOrigin: origin, project, other, paper, screen, report, only = '' }) {
  const { context: contextOptions, engine } = SCREENS[screen]
  const touch = engine === 'webkit'
  const context = await browser.newContext(contextOptions)
  // As a person opens it: automated browsers are given a layout of their own.
  await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
  const pageErrors = []
  const open = async (where, query = '') => {
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
    await visit(page, where, query)
    return page
  }
  const ready = async page => {
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
    await settle(page)
  }
  const visit = async (page, where, query = '') => { await page.goto(`${origin}/?project=${where}&name=reader${query}`); await ready(page) }
  // Panels have arrived in the right place and then jumped a moment later, so
  // nothing is judged until it has been still for two seconds.
  const settle = async page => {
    let last = null
    let since = Date.now()
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      const now = JSON.stringify(await page.evaluate(measure))
      if (now !== last) { last = now; since = Date.now() } else if (Date.now() - since > 2000) return
      await sleep(150)
    }
    throw new Error('the panels never came to rest')
  }
  // Moves the view in small steps, as a hand does.
  const slide = (page, { dx = 0, zoom = 1 }) => page.evaluate(async ({ dx, zoom }) => {
    const editor = window.__tldraw_editor__
    const from = editor.getCamera()
    const { w, h } = editor.getViewportScreenBounds()
    for (let i = 1; i <= 15; i++) {
      const z = from.z * (1 + (zoom - 1) * i / 15)
      editor.setCamera({ x: from.x + (w / 2 + dx * i / 15) / z - w / 2 / from.z, y: from.y + h / 2 / z - h / 2 / from.z, z })
      await new Promise(resolve => requestAnimationFrame(resolve))
    }
  }, { dx, zoom })
  // Zooming holds the middle of the screen, so the page's edge has to start well
  // away from it for a zoom to move the page past its panels.
  const toTheSide = async page => {
    const { pageLeft } = await page.evaluate(measure)
    await page.evaluate(by => { const editor = window.__tldraw_editor__; const { x, y, z } = editor.getCamera(); editor.setCamera({ x: x + by / z, y, z }) }, Math.round(contextOptions.viewport.width * 0.15) - pageLeft)
    await settle(page)
  }
  const press = async locator => { if (touch) await locator.tap(); else await locator.click() }

  if (screen === 'iphone') {
    await phone()
  } else {
    await desk()
  }
  report.page([{ pageErrors, notes: [] }])
  await context.close()

  async function step(page, name, body) {
    if (!name.includes(only)) return true
    const outcome = { name, places: [] }
    try {
      const problems = await body()
      outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) await report.evidence(name, { page }, await page.evaluate(measure).catch(() => null))
    report.step(outcome)
    return outcome.ok
  }

  async function phone() {
    const page = await open(project)
    await step(page, 'the chat is beside the page the first time a phone opens it', async () => {
      const { panels } = await page.evaluate(measure)
      const chat = Object.values(panels)[0]
      if (!chat) return ['there was no chat at all']
      return Math.abs(chat.gap) > 400 ? [`the chat was ${chat.gap} px from the page`] : []
    })
    await step(page, 'reloading keeps your panels', async () => {
      const before = await page.evaluate(measure)
      await page.reload(); await ready(page)
      return compare(before, await page.evaluate(measure))
    })
    await step(page, 'reloading keeps a chat you have slid onto the screen', async () => {
      await page.evaluate(async () => {
        const editor = window.__tldraw_editor__
        for (let i = 0; i < 20; i++) { const { x, y, z } = editor.getCamera(); editor.setCamera({ x: x + 17 / z, y, z }); await new Promise(resolve => requestAnimationFrame(resolve)) }
      })
      await settle(page)
      const before = await page.evaluate(measure)
      if (!Object.values(before.panels)[0]?.onScreen) throw new Error('sliding the page never brought the chat into view')
      await page.reload(); await ready(page)
      const after = await page.evaluate(measure)
      const problems = compare(before, after)
      if (Math.abs(after.pageLeft - before.pageLeft) > 2) problems.push(`the page came back ${Math.abs(after.pageLeft - before.pageLeft)} px from where it was`)
      return problems
    })
  }

  async function desk() {
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
    let start
    const lateToDraw = []
    // Chats left of the page, a source editor right of it, as the ship offers.
    const layOut = async () => {
      await visit(page, project, '&fleetLayout=both-margins')
      if (!await until(async () => Object.keys((await page.evaluate(measure)).panels).length >= 3)) throw new Error('the layout with panels in both margins never appeared')
      await settle(page)
      // Without the layout in the address, which would lay the panels out again.
      await visit(page, project)
      // The page opens where it was left, which after a failure can be anywhere.
      if (start && await documentNow() !== start.document) await goTo(NOTES)
      start = await page.evaluate(measure)
      // A panel not drawn yet has no side, and would seem to change sides later.
      const missing = () => Object.values(start.panels).filter(panel => !panel.drawn).map(panel => panel.type.replace('fleet-', ''))
      if (missing().length) {
        const [names, since] = [missing().join(', '), Date.now()]
        await until(async () => { start = await page.evaluate(measure); return !missing().length }, 15_000)
        const seconds = Math.round((Date.now() - since) / 100) / 10
        // On an iPad the left panels blink out for a fraction of a second on
        // every opening. That is a fault of its own, so only a longer absence counts.
        if (missing().length || seconds > 1) lateToDraw.push(`${names} ${missing().length ? 'never appeared' : `took ${seconds} seconds more to appear`} after the page had come to rest`)
        await settle(page)
        start = await page.evaluate(measure)
      }
      if (new Set(Object.values(start.panels).map(panel => panel.side)).size < 2) throw new Error(`the panels were not in both margins: ${JSON.stringify(start)}`)
    }
    await layOut()
    // Each step stands alone: after one that lost the panels, they are laid out
    // afresh, so the next doesn't fail for the same reason.
    const attempt = async (name, body) => { if (!await step(page, name, body)) await layOut() }

    const drawer = async tab => {
      const opener = page.locator('.phone-toc-btn:visible')
      if (await opener.count()) { await press(opener.first()); await sleep(600) }
      await press(page.locator('.doc-panel-tab:visible', { hasText: tab }).first())
    }
    const documentNow = async () => (await page.evaluate(measure)).document
    const goTo = async name => {
      const from = await documentNow()
      await drawer('Project')
      await press(page.locator('.project-document-row:visible').getByText(name, { exact: true }).first())
      if (!await until(async () => await documentNow() !== from)) throw new Error(`pressing “${name}” in the list of documents went nowhere`)
      await settle(page)
    }
    const NOTES = 'Garden notes'
    const WATER = 'Water log'
    // The paper goes by the project's name.
    const PAPER = 'three-documents'
    const fromTheNotes = async () => { if (await documentNow() !== start.document) await goTo(NOTES) }

    await attempt('reloading keeps your panels', async () => {
      await page.reload(); await ready(page)
      return compare(start, await page.evaluate(measure))
    })

    // Zooming moves the panels with the page on screen; a reload has to agree.
    for (const layout of ['3-col', 'both-margins']) for (const [verb, zoom] of [['out', 0.6], ['in', 1.5]]) {
      await attempt(`zooming ${verb} and reloading keeps ${layout === '3-col' ? 'panels on one side' : 'panels on both sides'} off the page`, async () => {
        await visit(page, project, `&fleetLayout=${layout}`)
        // Laying out replaces the panels from the step before, a moment after opening.
        const sides = layout === '3-col' ? 1 : 2
        if (!await until(async () => { const { panels } = await page.evaluate(measure); return Object.values(panels).every(panel => panel.drawn) && new Set(Object.values(panels).map(panel => panel.side)).size === sides })) throw new Error(`the ${layout} layout never appeared`)
        await settle(page)
        await visit(page, project)
        await toTheSide(page)
        await slide(page, { dx: 120 }); await settle(page)
        const before = await page.evaluate(measure)
        if (!Object.keys(before.panels).length) throw new Error('there were no panels to look at')
        await slide(page, { zoom }); await settle(page)
        const zoomed = await page.evaluate(measure)
        await page.reload(); await ready(page)
        return [...compare(before, zoomed).map(problem => `after zooming, ${problem}`),
          ...compare(before, await page.evaluate(measure)).map(problem => `after reloading, ${problem}`)]
      })
    }
    for (const when of ['before', 'after', 'without']) await attempt(`closing the panel next to the page, ${when} sliding it, leaves the others where they were after a reload`, async () => {
      await visit(page, project, '&fleetLayout=3-col')
      if (!await until(async () => { const { panels } = await page.evaluate(measure); return Object.values(panels).every(panel => panel.drawn && panel.side === 'left') })) throw new Error('the 3-col layout never appeared')
      await settle(page)
      await visit(page, project)
      const slideNow = async () => { await slide(page, { dx: 40 }); await settle(page) }
      if (when === 'after') await slideNow()
      const before = await page.evaluate(measure)
      const nearest = Math.min(...Object.values(before.panels).map(panel => panel.gap))
      const closed = Object.keys(before.panels).filter(id => before.panels[id].gap <= nearest + 2)
      if (closed.length === Object.keys(before.panels).length) throw new Error('every panel was next to the page, so closing them would leave nothing to look at')
      await page.evaluate(ids => { const editor = window.__tldraw_editor__; editor.run(() => editor.deleteShapes(ids), { ignoreShapeLock: true }) }, closed)
      for (const id of closed) delete before.panels[id]
      await settle(page)
      if (when === 'before') await slideNow()
      await page.reload(); await ready(page)
      return compare(before, await page.evaluate(measure))
    })
    await layOut()

    await attempt('going to another document from the list brings your panels along', async () => {
      const problems = []
      const visited = new Set([start.document])
      for (const name of [WATER, PAPER, NOTES]) {
        await goTo(name)
        const now = await page.evaluate(measure)
        visited.add(now.document)
        problems.push(...compare(start, now).map(problem => `after going to “${name}”, ${problem}`))
      }
      if (visited.size < 3) throw new Error('this never got to all three documents')
      return problems
    })

    await attempt('going back brings your panels back', async () => {
      await fromTheNotes()
      await goTo(PAPER)
      await drawer('Document')
      await press(page.locator('button[title="Back to the previous document"]:visible').first())
      if (!await until(async () => await documentNow() === start.document)) throw new Error('Back did not go back to the first document')
      await settle(page)
      return compare(start, await page.evaluate(measure))
    })

    // The first press on a link shows its document in the viewer beside the page
    // and leaves the page where it is; the second goes there. A press that did
    // nothing would leave the page alone too, so look in the viewer.
    const followLink = async (page, before) => {
      const link = page.frames().find(frame => frame.url().includes('/notes.html'))?.locator('a', { hasText: 'water log' }).first()
      if (!link) throw new Error('the notes were not on screen')
      const documentNow = async () => (await page.evaluate(measure)).document
      const view = () => page.evaluate(() => {
        const editor = window.__tldraw_editor__
        const { x, y, z } = editor.getCamera()
        const viewer = editor.getCurrentPageShapes().find(shape => shape.type === 'fleet-docview' && shape.props.deviceId === localStorage.getItem('tlda-device-id'))
        return { camera: [x, y, z].map(value => Math.round(value * 100) / 100).join(), has: !!viewer, viewer: editor.getShape(viewer?.props.targetShapeId)?.meta?.spatialWorldIdentity ?? null }
      })
      const water = 'water.html'
      const problems = []
      const from = await view()
      if (!from.has) throw new Error('there was no viewer beside the page to show the document in')
      if (from.viewer === water) throw new Error('the viewer was already showing the water log, so a first press would prove nothing')
      await press(link)
      await until(async () => (await view()).viewer === water, 5000)
      await settle(page)
      const once = await view()
      if (once.viewer !== water) problems.push('one press didn’t show the document in the viewer')
      if (once.camera !== from.camera) problems.push('one press moved the page, when it should only show the document in the viewer')
      if (await documentNow() === before.document) {
        problems.push(...compare(before, await page.evaluate(measure)).map(problem => `after one press, ${problem}`))
        await press(link)
        if (!await until(async () => await documentNow() !== before.document)) return [...problems, 'a second press didn’t go to the document']
        await settle(page)
      }
      const arrived = await documentNow()
      if (arrived !== water) problems.push(`it went to ${arrived}, not to the document the link names`)
      problems.push(...compare(before, await page.evaluate(measure)).map(problem => `after going there, ${problem}`))
      return problems
    }

    await attempt('following a link to another document brings your panels along', async () => {
      await fromTheNotes()
      const problems = await followLink(page, start)
      // A link moves the view and not the panels, which float: they can look
      // right until the next thing you do.
      await page.reload(); await ready(page)
      problems.push(...compare(start, await page.evaluate(measure)).map(problem => `after going there and reloading, ${problem}`))
      await goTo(PAPER)
      problems.push(...compare(start, await page.evaluate(measure)).map(problem => `after going on to another document, ${problem}`))
      return problems
    })

    // Someone new, who chooses a layout once the page has opened. Their panels
    // are filed beside the notes and not beside the paper, which links missed.
    await step(page, 'a link still shows in the viewer after you choose a layout with the ship', async () => {
      const fresh = await browser.newContext(contextOptions)
      await fresh.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
      try {
        const page = await fresh.newPage()
        page.setDefaultTimeout(20_000)
        page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
        await page.goto(`${origin}/?project=${project}&name=newcomer`)
        await ready(page)
        const badge = page.locator('.fleet-icon-pill-badge:visible').first()
        const tile = page.locator('.fleet-layout-slider').locator('[title^="Both margins"], [aria-label^="Both margins"]').first()
        if (touch) { await badge.tap(); await tile.tap() }
        else {
          const at = async item => { const box = await item.boundingBox(); if (!box) throw new Error('the ship or its layouts were not on screen'); return [box.x + box.width / 2, box.y + box.height / 2] }
          const [x, y] = await at(badge)
          await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x - 40, y, { steps: 6 })
          await tile.waitFor({ state: 'visible' })
          await page.mouse.move(...await at(tile), { steps: 12 }); await sleep(200)
          await page.mouse.up()
        }
        if (!await until(async () => Object.keys((await page.evaluate(measure)).panels).length >= 3)) throw new Error('choosing a layout with the ship made no panels')
        await settle(page)
        return await followLink(page, await page.evaluate(measure))
      } finally { await fresh.close() }
    })

    // Someone with no panels at all puts their first one somewhere. Panels are
    // drawn in a layer of their own, which isn't there until you have one.
    const firstPanel = async (name, where, place) => {
      const fresh = await browser.newContext(contextOptions)
      await fresh.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
      try {
        const page = await fresh.newPage()
        page.setDefaultTimeout(20_000)
        page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
        await page.goto(`${origin}/?project=${where}&name=${name}`)
        await ready(page)
        if (Object.keys((await page.evaluate(measure)).panels).length) throw new Error('this visitor already had panels')
        const { width, height } = page.viewportSize()
        const at = { x: Math.round(width * 0.62), y: Math.round(height * 0.5) }
        const type = await place(page, at)
        const wrong = async when => {
          const own = await page.evaluate(() => {
            const device = localStorage.getItem('tlda-device-id')
            return window.__tldraw_editor__.getCurrentPageShapes().filter(shape => shape.type.startsWith('fleet-') && shape.props.w && shape.props.deviceId === device).map(shape => ({
              type: shape.type,
              middles: [...document.querySelectorAll(`.fleet-hud [data-shape-id="${shape.id}"]`)].map(item => item.getBoundingClientRect()).filter(box => box.width).map(box => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 })),
            }))
          })
          const panel = own.find(item => item.type === type)
          if (!panel) return [`${when}, there was no ${type.replace('fleet-', '')} panel`]
          if (!panel.middles.length) return [`${when}, it was not drawn`]
          const off = Math.min(...panel.middles.map(middle => Math.max(Math.abs(middle.x - at.x), Math.abs(middle.y - at.y))))
          return off > 3 ? [`${when}, it was ${Math.round(off)} px from where it was put`] : []
        }
        await until(async () => !(await wrong('')).length, 5000)
        await settle(page)
        const problems = await wrong('once placed')
        if (problems.length) return problems
        await page.reload(); await ready(page)
        return await wrong('after a reload')
      } finally { await fresh.close() }
    }
    await step(page, 'a first editor opens where you click', () => firstPanel('first-editor', paper, async (page, at) => {
      const box = await page.locator('.tl-canvas .svg-page-content text', { hasText: 'north' }).first().boundingBox()
      if (!box) throw new Error('the paper was not on screen')
      await page.keyboard.down('Meta')
      await page.mouse.click(box.x + 60, box.y + 10)
      await page.keyboard.up('Meta')
      if (!await until(() => page.evaluate(() => window.__tldraw_editor__.getCurrentToolId() === 'fleet-source-editor'), 5000)) throw new Error('Command-click on a sentence did not offer to place an editor')
      await page.mouse.move(at.x - 20, at.y); await page.mouse.move(at.x, at.y); await sleep(300)
      await page.mouse.click(at.x, at.y)
      return 'fleet-source-editor'
    }))
    await step(page, 'a first chat lands where you drop it', () => firstPanel('first-chat', project, async (page, at) => {
      await page.locator('.fleet-shapes-btn').click()
      const box = await page.locator('.fleet-shapes-palette button', { hasText: /^Chat$/ }).boundingBox()
      if (!box) throw new Error('the toolbar did not offer a chat')
      await page.mouse.move(box.x + 10, box.y + 8); await page.mouse.down()
      await page.mouse.move(box.x + 60, box.y + 40, { steps: 4 }); await page.mouse.move(at.x, at.y, { steps: 6 }); await sleep(200)
      await page.mouse.up()
      return 'fleet-chat'
    }))

    await attempt('undo after changing documents leaves your panels beside the page', async () => {
      const chat = Object.entries(start.panels).find(([, panel]) => panel.type === 'fleet-chat')?.[0]
      await fromTheNotes()
      const before = await page.evaluate(measure)
      await page.evaluate(id => {
        const editor = window.__tldraw_editor__
        const shape = editor.getShape(id)
        editor.markHistoryStoppingPoint()
        editor.updateShape({ id, type: shape.type, props: { h: shape.props.h - 60 } })
      }, chat)
      try {
        await goTo(WATER)
        await page.evaluate(() => { window.__tldraw_editor__.undo() })
        await settle(page)
        const after = await page.evaluate(measure)
        await goTo(NOTES)
        return [...compare(before, after), ...compare(before, await page.evaluate(measure)).map(problem => `back where you started, ${problem}`)]
      } finally {
        // Whatever happened, the steps after this start from the same panels.
        await page.evaluate(({ id, height }) => { const editor = window.__tldraw_editor__; const shape = editor.getShape(id); if (shape && shape.props.h !== height) editor.updateShape({ id, type: shape.type, props: { h: height } }) }, { id: chat, height: before.panels[chat].height })
      }
    })

    await attempt('zooming keeps your panels beside the page', async () => {
      await fromTheNotes()
      const problems = []
      const zoom = async by => {
        await page.evaluate(async by => {
          const editor = window.__tldraw_editor__
          for (let i = 0; i < 12; i++) {
            const { x, y, z } = editor.getCamera()
            const next = z * by ** (1 / 12)
            const { x: cx, y: cy } = { x: innerWidth / 2, y: innerHeight / 2 }
            editor.setCamera({ x: x + cx / next - cx / z, y: y + cy / next - cy / z, z: next })
            await new Promise(resolve => requestAnimationFrame(resolve))
          }
        }, by)
        await settle(page)
      }
      for (const [by, words] of [[1.3, 'zoomed in'], [1 / 1.3, 'back at the first size']]) {
        await zoom(by)
        problems.push(...compare(start, await page.evaluate(measure)).map(problem => `${words}, ${problem}`))
      }
      return problems
    })

    await attempt('hiding and showing the Lean column keeps your panels', async () => {
      await goTo(PAPER)
      const problems = []
      const before = await page.evaluate(measure)
      const button = page.locator('.paper-lean-toggle[aria-pressed]:visible').first()
      const shown = () => page.evaluate(() => Math.max(...[...document.querySelectorAll('.paper-lean-toggle[aria-pressed]')].map(item => item.getAttribute('aria-pressed') === 'true' ? 1 : 0)))
      for (const [words, shows] of [['with the Lean column hidden', 0], ['with it shown again', 1]]) {
        await press(button)
        if (!await until(async () => await shown() === shows)) throw new Error(`the button didn’t ${shows ? 'show' : 'hide'} the Lean column`)
        await settle(page)
        problems.push(...compare(before, await page.evaluate(measure)).map(problem => `${words}, ${problem}`))
      }
      await page.reload(); await ready(page)
      problems.push(...compare(before, await page.evaluate(measure)).map(problem => `after reloading beside the Lean column, ${problem}`))
      await goTo(NOTES)
      return problems
    })

    await attempt('going to another project and back keeps your panels', async () => {
      await visit(page, other)
      await visit(page, project)
      return compare(start, await page.evaluate(measure))
    })

    await attempt('changing a panel in one window leaves the other window alone', async () => {
      const second = await open(project)
      try {
        const theirs = await second.evaluate(measure)
        const problems = compare(start, theirs).map(problem => `opening a second window, ${problem}`)
        const chat = Object.entries(theirs.panels).find(([, panel]) => panel.type === 'fleet-chat')?.[0]
        await second.evaluate(id => { const editor = window.__tldraw_editor__; const shape = editor.getShape(id); editor.updateShape({ id, type: shape.type, props: { h: shape.props.h - 80 } }) }, chat)
        await settle(second)
        if (compare(theirs, await second.evaluate(measure)).length !== 1) throw new Error('the panel in the second window didn’t change, so this tested nothing')
        await settle(page)
        return [...problems, ...compare(start, await page.evaluate(measure)).map(problem => `in the first window, ${problem}`)]
      } finally { await second.close() }
    })

    await step(page, 'your panels are there once the page has opened', async () => lateToDraw)
  }
}
