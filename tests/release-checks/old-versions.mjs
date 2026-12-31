// An old version opens beside the paper from any link to it, and the two can be
// brought level.
//
// The handle that does that is part of every side-by-side column, not an extra
// (docs/side-by-side-columns.md). `lean` drags it beside the paper's Lean.
//
// An old version shows the figures it had, and comparing the two marks the
// words that changed and nothing else.
import { createProject } from './app-copy.mjs'
import { openPeople } from './people.mjs'
import { whereWords } from './marks-stay-on-text.mjs'
import { changer } from './reading-holds-still.mjs'
import { SCREENS } from './reader.mjs'
import { wholeOrNoneSteps } from './whole-or-none.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 10_000) => {
  const deadline = Date.now() + ms
  let last
  while (!(last = await check())) { if (Date.now() > deadline) return last; await sleep(100) }
  return last
}

export const id = 'history'
export const title = 'An old version opens beside the paper, and can be brought level with it'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: { label: 'standard settings' } }

const PROJECT = 'paper-with-history', FILE = 'main.tex'
const TEXT = 'The north bed dried out faster than the south one, so I moved the hose and checked it again after lunch. '
const paper = draft => `\\documentclass{article}\\usepackage[letterpaper,margin=1in]{geometry}\\usepackage{hyperref}\\begin{document}\n${['Tomatoes', 'Beans', 'Squash', 'Soil'].map(name => `\\section{${name}}\\label{sec:${name.toLowerCase()}}\n${draft} draft. ${TEXT.repeat(12)}${name === 'Tomatoes' ? 'See Section~\\ref{sec:soil}.' : ''}\n`).join('\\newpage\n')}\\end{document}\n`

// Between these two the paragraph by the gate moved to a file of its own, one
// word changed above the figure and one below it, and so did the figure.
const FIGURED = 'paper-with-a-figure', FRAMED = 'page-in-a-frame'
const figure = fill => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 288 144"><rect width="288" height="144" fill="${fill}"/></svg>\n`
const GATE = bucket => `By the gate there is a cracked ${bucket} bucket that nobody has moved since the spring.\n`
const SHED = ladder => `The ${ladder} ladder leans on the shed until somebody brings it inside again.\n`
const figured = files => ({
  'main.tex': `\\documentclass{article}\\usepackage[letterpaper,margin=1in]{geometry}\\usepackage{graphicx}\\begin{document}\n${files.map(name => `\\input{${name}}`).join('\n')}\n\\end{document}\n`,
})
const PLOT = '\n\\includegraphics[width=3in]{figures/plot}\n\n'
const THEN = { ...figured(['beds', 'shed']), 'beds.tex': `${TEXT.repeat(3)}\n\n${GATE('cobalt')}`, 'shed.tex': `${PLOT}${TEXT.repeat(4)}\n\n${SHED('wooden')}`, 'figures/plot.svg': figure('#d01010') }
const NOW = { ...figured(['beds', 'gate', 'shed']), 'beds.tex': `${TEXT.repeat(3)}\n\n`, 'gate.tex': GATE('emerald'), 'shed.tex': `${PLOT}${TEXT.repeat(4)}\n\n${SHED('iron')}`, 'figures/plot.svg': figure('#1010d0') }
const CHANGED = { above: ['cobalt', 'emerald'], below: ['wooden', 'iron'] }

export async function prepare({ copy, appDir, dir }) {
  const versions = async project => (await (await fetch(`${copy.origin}/api/projects/${project}/history/version-index`)).json()).hashes?.match(/.{40}/g) ?? []
  const twoDrafts = async (name, title, first, second) => {
    await createProject(copy.origin, { name, title, files: Object.entries(first), roots: [FILE] })
    const [old] = await until(async () => { const all = await versions(name); return all.length && all }, 60_000)
    await changer(copy, name, { ...first })(second)
    if (!await until(async () => (await versions(name))[0] !== old, 60_000)) throw new Error(`the second draft of ${title} never became a version`)
    return [old, (await versions(name))[0]].map(hash => hash.slice(0, 7))
  }
  const [hash, newest] = await twoDrafts(PROJECT, 'A paper with a history', { [FILE]: paper('First') }, { [FILE]: paper('Second') })
  const [figuredHash] = await twoDrafts(FIGURED, 'A paper with a figure', THEN, NOW)
  // A page of a document of its own, which gets its presses in a frame.
  await createProject(copy.origin, { name: FRAMED, title: 'A page in a frame', files: [['notes.md', `# Garden\n\nBefore [the frost](#frost).\n\n${`${TEXT.repeat(4)}\n\n`.repeat(12)}## Frost\n\n${`${TEXT.repeat(4)}\n\n`.repeat(6)}`]] })
  // Somebody proposes a wording for a sentence on the last page.
  const proposed = await fetch(`${copy.origin}/api/projects/${PROJECT}/passage-options`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ file: FILE, before: `\\section{Soil}\\label{sec:soil}\nSecond draft. ${TEXT.trim()}`, after: `\\section{Soil}\\label{sec:soil}\nSecond draft. The \\textbf{north} bed dried out first, so I moved the hose.`, why: 'Shorter.', author: 'fleet:gardener', author_name: 'gardener', edited: false }),
  })
  if (!proposed.ok) throw new Error(`the edit for the Edits column was refused: ${(await proposed.text()).slice(0, 200)}`)
  const { slot_id: slot } = await proposed.json()
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  await people.helperSays(`The first draft is [the first draft](/?project=${PROJECT}&history=${hash}&page=2), or ${PROJECT}@${hash}.`)
  // As `compare` puts it: a sentence halfway through a section, and one after it.
  await people.helperSays(`**\`${FILE}\`, line 5.** Says why. · [Open in Edits](/?project=${PROJECT}&edits=${slot})\n\n**Option, not in the paper** (**added**)\n\n> Second draft. **It was a dry week.**`)
  return { project: PROJECT, hash, newest, figuredHash, people, close: () => people.close() }
}

// Runs in the page: the old pages, the handle and the paper, on screen.
function whereIs() {
  const editor = window.__tldraw_editor__
  const shapes = editor.getCurrentPageShapes(), zoom = editor.getZoomLevel()
  const at = shape => { const point = editor.pageToScreen({ x: shape.x, y: shape.y }); return { x: point.x, y: point.y } }
  const old = shapes.filter(shape => /^shape:col-.*-shadow-.*-p\d+$/.test(shape.id)).sort((a, b) => a.y - b.y)[0]
  const bar = shapes.find(shape => shape.id.startsWith('shape:shadow-col-handle-'))
  const pages = shapes.filter(shape => shape.type === 'svg-page' && !/^shape:col-/.test(shape.id)).sort((a, b) => a.y - b.y)
  const middle = editor.screenToPage({ x: innerWidth / 2, y: innerHeight / 2 })
  return {
    version: old && /-shadow-([0-9a-f]+)-/.exec(old.id)[1], old: old && at(old), paper: at(pages[0]), zoom,
    bar: bar && { ...at(bar), length: bar.props.points.a2.y * zoom, opacity: Number(getComputedStyle(document.querySelector(`[data-shape-id="${bar.id}"]`) ?? document.body).opacity) },
    page: 1 + pages.findIndex(page => middle.y >= page.y && middle.y <= page.y + page.props.h),
  }
}

// Runs in the page: how much of the first page of the paper, and of the old
// version, is painted red and blue.
async function paintedColours() {
  const share = async svg => {
    if (!svg) return null
    const copy = svg.cloneNode(true), box = svg.viewBox.baseVal
    copy.setAttribute('width', 400); copy.setAttribute('height', 400 * box.height / box.width)
    const image = new Image()
    await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = () => reject(new Error('the page could not be drawn again to look at its colours')); image.src = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(copy)], { type: 'image/svg+xml' })) })
    const canvas = document.createElement('canvas'); canvas.width = 400; canvas.height = Math.round(400 * box.height / box.width)
    const paint = canvas.getContext('2d'); paint.drawImage(image, 0, 0, canvas.width, canvas.height)
    const { data } = paint.getImageData(0, 0, canvas.width, canvas.height)
    let red = 0, blue = 0
    for (let i = 0; i < data.length; i += 4) { if (data[i] > 150 && data[i + 1] < 80 && data[i + 2] < 80 && data[i + 3] > 200) red++; if (data[i + 2] > 150 && data[i] < 80 && data[i + 1] < 80 && data[i + 3] > 200) blue++ }
    return { red: red * 400 / data.length, blue: blue * 400 / data.length }
  }
  const editor = window.__tldraw_editor__
  const pages = editor.getCurrentPageShapes().filter(shape => shape.type === 'svg-page').sort((a, b) => a.y - b.y)
  const page = old => { const shape = pages.find(shape => /^shape:col-/.test(shape.id) === old); return shape && document.querySelector(`.tl-canvas [data-shape-id="${shape.id}"] .svg-page-content > svg`) }
  return { now: await share(page(false)), then: await share(page(true)) }
}

// Runs in the page: the middle of every mark a comparison made, and what asked for it.
function comparisonMarks() {
  const editor = window.__tldraw_editor__
  return editor.getCurrentPageShapes().filter(shape => shape.meta?.diffTrigger).map(shape => {
    const box = editor.getShapePageBounds(shape.id)
    return { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2, by: shape.meta.diffTrigger }
  })
}

export async function run({ browser, browserOrigin: origin, project, hash, newest, figuredHash, screen, report, only = '' }) {
  const { context: contextOptions, engine } = SCREENS[screen]
  const touch = engine === 'webkit'
  const { width, height } = contextOptions.viewport
  const context = await browser.newContext(contextOptions)
  await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
  const pressOn = async locator => { if (touch) await locator.tap(); else await locator.click() }
  const press = async locator => {
    // A newcomer is told how to set up their workspace, over the tabs on a small screen.
    const notice = locator.page().locator('.fleet-hud-diagnostic button').first()
    // It can go by itself meanwhile.
    if (await notice.isVisible()) await (touch ? notice.tap({ timeout: 2000 }) : notice.click({ timeout: 2000 })).catch(() => {})
    await pressOn(locator)
  }
  const look = () => page.evaluate(whereIs)
  const open = async (place = '') => {
    await page.goto(`${origin}/?project=${project}&name=reader${place}`)
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
    await sleep(1500)
  }
  const step = async (name, body) => {
    if (!name.includes(only)) return
    const outcome = { name, places: [] }
    try {
      const problems = await body()
      outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) await report.evidence(name, { page }, await look().catch(() => null))
    report.step(outcome)
  }
  /** The first draft beside the paper, with its handle, still there once everything has settled. */
  const beside = async () => {
    const shown = await until(async () => { const now = await look(); return now.version === hash && now.bar && now }, 60_000)
    if (!shown) { const now = await look(); return [!now.version ? 'the old version never appeared' : now.version !== hash ? `version ${now.version} opened, not ${hash}` : 'the old version has no handle'] }
    await sleep(3000)
    const now = await look()
    if (now.old && !(now.old.x < width - 60 && now.old.x + 800 * now.zoom > 60)) return ['the old version is off the screen']
    return [...!now.old ? ['the old pages went away again'] : [], ...!now.bar ? ['the handle went away again'] : now.bar.opacity < 0.25 ? [`the handle can hardly be seen: its opacity is ${now.bar.opacity}`] : []]
  }
  /** Drags the handle by hand each way. The old pages go as far as the hand, and the paper doesn't move. */
  const drags = async () => {
    const problems = []
    const start = await look()
    await page.evaluate(dx => { const editor = window.__tldraw_editor__, { x, y, z } = editor.getCamera(); editor.setCamera({ x: x + dx / z, y, z }) }, width * 0.4 - start.bar.x)
    await sleep(1500)
    for (const [way, dx, dy] of [['up', 0, -90], ['down', 0, 150], ['right', 80, 0], ['left', -60, 0]]) {
      const from = await look(), x = from.bar.x
      // Where nothing covers it, with room to go: a panel can stand in the way.
      const y = await page.evaluate(([x, dy]) => {
        const free = []
        for (let y = 60; y < innerHeight - 60; y += 10) if (y + dy > 10 && y + dy < innerHeight - 10 && document.elementFromPoint(x, y)?.closest('[data-shape-id^="shape:shadow-col-handle-"]')) free.push(y)
        return free[Math.floor(free.length / 2)] ?? null
      }, [x, dy])
      if (y === null) { problems.push(`dragging ${way}: there was nowhere to take hold of the handle`); break }
      await page.mouse.move(x, y); await page.mouse.down()
      for (let i = 1; i <= 12; i++) { await page.mouse.move(x + dx * i / 12, y + dy * i / 12); await sleep(25) }
      await page.mouse.up(); await sleep(2500)
      const to = await look()
      if (!to.old) { problems.push(`dragging ${way}: the old pages went away`); break }
      const went = { x: to.old.x - from.old.x, y: to.old.y - from.old.y }
      if (Math.abs(went.x - dx) > 4 || Math.abs(went.y - dy) > 4) problems.push(`dragging ${way} by ${dx || dy} px moved the old version ${Math.round(went.x)} across and ${Math.round(went.y)} down`)
      if (Math.abs(to.bar.x - from.bar.x - dx) > 4) problems.push(`dragging ${way}: the handle isn’t beside the old version any more`)
      if (Math.abs(to.paper.x - from.paper.x) > 2 || Math.abs(to.paper.y - from.paper.y) > 2) problems.push(`dragging ${way} moved the paper`)
    }
    return problems
  }
  /** Brings something in the chat onto the screen, wherever the view was left, and clear of the tools at the sides. */
  const bringIn = async thing => {
    await thing.waitFor({ state: 'attached' })
    for (let i = 0; i < 12; i++) {
      const box = await thing.boundingBox()
      if (box && box.x > 80 && box.x + box.width < width - 80 && box.y > 60 && box.y + box.height < height - 60) return
      const dx = box ? Math.max(-400, Math.min(400, width / 2 - box.x - box.width / 2)) : 200, dy = box ? Math.max(-300, Math.min(300, height / 2 - box.y - box.height / 2)) : 0
      await page.evaluate(([dx, dy]) => { const editor = window.__tldraw_editor__, { x, y, z } = editor.getCamera(); editor.setCamera({ x: x + dx / z, y: y + dy / z, z }) }, [dx, dy])
      await sleep(500)
    }
    throw new Error('the chat with the links could not be brought onto the screen')
  }
  const inTab = async (what, link) => {
    // A phone gets a chat by itself; elsewhere people choose where theirs goes.
    await open(screen === 'iphone' ? '' : '&fleetLayout=both-margins')
    await bringIn(link)
    if ((await look()).version) return ['an old version was already open']
    await page.evaluate(() => { window.__sameTab = true })
    const tabs = context.pages().length
    await press(link)
    const problems = await beside()
    if (context.pages().length !== tabs) problems.push(`${what} opened another tab`)
    if (!await page.evaluate(() => window.__sameTab)) problems.push(`${what} loaded the page again`)
    return problems
  }

  await step('the address of a version opens it beside the paper, and its handle brings them level', async () => {
    await open(`&history=${hash}`)
    const problems = await beside()
    return problems.length ? problems : drags()
  })
  await step('columns stack in a lane, detach side by side, keep Edits on the canvas, and give each version a slider dot', async () => {
    await open(`&history=${hash}`)
    const problems = await beside()
    if (problems.length) return problems
    const state = () => page.evaluate(() => {
      const shapes = window.__tldraw_editor__.getCurrentPageShapes()
      const versionRails = shapes.filter(s => s.id.startsWith('shape:shadow-col-handle-')).sort((a, b) => a.x - b.x)
      const editsRails = shapes.filter(s => s.id.startsWith('shape:edits-col-handle-')).sort((a, b) => a.x - b.x)
      const dots = [...document.querySelectorAll('[data-version-column-dot]')].map(el => ({
        id: el.getAttribute('data-version-column-dot'),
        selected: el.getAttribute('data-selected') === 'true',
      }))
      return {
        refs: window.__tlda_compare_refs__,
        first: window.__tlda_compare_ref__,
        versionXs: versionRails.map(s => s.x),
        editsXs: editsRails.map(s => s.x),
        hasLegacyConsole: Boolean(document.querySelector('.shadow-column-modes, .shadow-column-tabs')),
        hasEditsSheet: Boolean(document.querySelector('.edits-col--sheet')),
        hasEditsCanvas: Boolean(document.querySelector('.edits-col--canvas[data-column-active="true"]')),
        scrubberVisible: Boolean(document.querySelector('.shadow-scrubber-bar')),
        dots,
      }
    })
    const initial = await state()
    if (initial.hasLegacyConsole) problems.push('History bar still renders the old column console')
    // Add Edits into Lane 0 via the lane header `+` menu: stacks on top, hides History bar, stays on canvas (never a bottom sheet).
    const firstHeader = page.locator('.column-lane-header').first()
    await firstHeader.waitFor()
    await press(firstHeader.getByRole('button', { name: 'Add column' }))
    await press(firstHeader.getByRole('menuitem', { name: 'Edits' }))
    const stackedEdits = await until(async () => {
      const s = await state()
      return s.hasEditsCanvas && s.editsXs.length === 1 && s
    })
    if (!stackedEdits) return ['Edits did not open as a canvas column with a ColumnHandle']
    if (stackedEdits.hasEditsSheet) problems.push('Edits opened as a bottom-sheet popup instead of a canvas column')
    if (stackedEdits.scrubberVisible) problems.push('History bar stayed open while viewing Edits')
    if (stackedEdits.versionXs.length !== 0) problems.push('inactive stacked Version tab kept a gutter handle')
    if (stackedEdits.refs.join() !== hash) problems.push('stacking Edits dropped the open version ref')
    // Verify Edits' own ColumnHandle drags vertically on the canvas (docs/side-by-side-columns.md).
    const editsBar = await page.evaluate(() => {
      const editor = window.__tldraw_editor__
      const bar = editor.getCurrentPageShapes().find(s => s.id.startsWith('shape:edits-col-handle-'))
      if (!bar) return null
      const pt = editor.pageToScreen({ x: bar.x, y: bar.y })
      const col = document.querySelector('.edits-col--canvas[data-column-active="true"]')
      return { x: pt.x, top: col ? Number.parseFloat(col.style.top) : NaN, zoom: editor.getZoomLevel() }
    })
    if (editsBar && Number.isFinite(editsBar.top)) {
      await page.evaluate(dx => { const editor = window.__tldraw_editor__, { x, y, z } = editor.getCamera(); editor.setCamera({ x: x + dx / z, y, z }) }, width * 0.4 - editsBar.x)
      await sleep(600)
      const dragStart = await page.evaluate(() => {
        const editor = window.__tldraw_editor__
        const bar = editor.getCurrentPageShapes().find(s => s.id.startsWith('shape:edits-col-handle-'))
        const pt = bar ? editor.pageToScreen({ x: bar.x, y: bar.y }) : null
        const col = document.querySelector('.edits-col--canvas[data-column-active="true"]')
        const free = []
        if (pt) {
          for (let y = 70; y < innerHeight - 70; y += 10) {
            if (document.elementFromPoint(pt.x, y)?.closest('[data-shape-id^="shape:edits-col-handle-"]')) free.push(y)
          }
        }
        return { x: pt?.x ?? null, y: free[Math.floor(free.length / 2)] ?? null, top: col ? Number.parseFloat(col.style.top) : NaN, zoom: editor.getZoomLevel() }
      })
      if (dragStart.x !== null && dragStart.y !== null) {
        await page.mouse.move(dragStart.x, dragStart.y); await page.mouse.down()
        for (let i = 1; i <= 8; i++) { await page.mouse.move(dragStart.x, dragStart.y + 80 * i / 8); await sleep(20) }
        await page.mouse.up(); await sleep(400)
        const afterTop = await page.evaluate(() => Number.parseFloat(document.querySelector('.edits-col--canvas[data-column-active="true"]')?.style.top ?? 'NaN'))
        const expectedDelta = 80 / dragStart.zoom
        if (!Number.isFinite(afterTop) || Math.abs((afterTop - dragStart.top) - expectedDelta) > 6 / dragStart.zoom) {
          problems.push(`dragging the Edits handle moved Edits by ${Math.round(afterTop - dragStart.top)} instead of ${Math.round(expectedDelta)}`)
        }
      }
    }
    // Detach Edits side by side: both columns become visible with separate handles 848px apart.
    await press(firstHeader.getByRole('button', { name: 'Detach column side by side' }))
    const tiledEdits = await until(async () => {
      const s = await state()
      return s.versionXs.length === 1 && s.editsXs.length === 1 && s.scrubberVisible && s
    })
    if (!tiledEdits) return ['detaching Edits did not put Version and Edits side by side']
    if (Math.abs(tiledEdits.editsXs[0] - tiledEdits.versionXs[0] - 848) > 4) {
      problems.push(`detached Edits handle was ${Math.round(tiledEdits.editsXs[0] - tiledEdits.versionXs[0])} from the Version handle`)
    }
    // Close Edits cleanly via its quiet corner toggle (works at every viewport width even when Lane 1 is off-screen).
    await press(page.locator('[data-testid="column-edits-toggle"]'))
    await until(async () => (await state()).editsXs.length === 0)
    await press(firstHeader.getByRole('button', { name: 'Add column' }))
    await press(firstHeader.getByRole('menuitem', { name: 'Old version' }))
    await press(firstHeader.getByRole('button', { name: 'Detach column side by side' }))
    const twoVersions = await until(async () => {
      const s = await state()
      return s.versionXs.length === 2 && s.dots.length === 2 && s
    })
    if (!twoVersions) return ['two detached Version columns did not show two handles and two slider dots']
    if (Math.abs(twoVersions.versionXs[1] - twoVersions.versionXs[0] - 848) > 4) {
      problems.push(`two Version gutters were ${Math.round(twoVersions.versionXs[1] - twoVersions.versionXs[0])} apart`)
    }
    if (twoVersions.refs.join() !== [hash, hash].join() || twoVersions.first !== hash) {
      problems.push('both open versions were not reported')
    }
    // Clicking the unselected peer dot on the History track transfers selection to that column.
    const peerDot = twoVersions.dots.find(d => !d.selected)
    if (!peerDot) return ['multi-dot History track had no unselected peer dot']
    await press(page.locator(`[data-version-column-dot="${peerDot.id}"]`))
    const switched = await until(async () => {
      const s = await state()
      return s.dots.some(d => d.id === peerDot.id && d.selected) && s
    })
    if (!switched) problems.push('clicking a peer dot on the History track did not select that Version column')
    // Close both columns independently and confirm clean teardown.
    await press(firstHeader.locator('.column-lane-tab__close').first())
    await until(async () => (await state()).versionXs.length === 1)
    if ((await state()).refs.join() !== hash) problems.push('closing the first version lost the second')
    await press(page.locator('.shadow-scrubber-close'))
    const closed = await until(async () => {
      const s = await state()
      return s.versionXs.length === 0 && !s.scrubberVisible && s
    })
    if (!closed || closed.refs.length || closed.first !== null) {
      problems.push('closing the last column left a handle, scrubber, or version ref behind')
    }
    return problems
  })
  await step('reloading leaves you where you were reading', async () => {
    await open(`&history=${hash}`)
    const problems = await beside()
    if (problems.length) return problems
    await page.evaluate(() => { const editor = window.__tldraw_editor__, { x, y, z } = editor.getCamera(); editor.setCamera({ x: x + 900, y: y - 300, z }) })
    await sleep(2000)
    const before = await look()
    await page.reload()
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
    await sleep(6000)
    const after = await look()
    return Math.abs(after.paper.x - before.paper.x) > 4 || Math.abs(after.paper.y - before.paper.y) > 4 ? [`the view went ${Math.round(after.paper.x - before.paper.x)} across and ${Math.round(after.paper.y - before.paper.y)} down`] : []
  })
  await step('the paper reopens at the place and the zoom it was left at', async () => {
    const camera = () => page.evaluate(() => { const { x, y, z } = window.__tldraw_editor__.getCamera(); return { x, y, z } })
    const problems = []
    // Read closely, then left at once: with an old version just opened beside it, and without.
    for (const place of ['', `&history=${hash}`]) {
      await open()
      await page.evaluate(() => { const editor = window.__tldraw_editor__, { x, z } = editor.getCamera(); editor.setCamera({ x: x - 40, y: -1700, z: z * 1.3 }) })
      if (place) {
        await page.evaluate(at => window.__shadowScrubVersion({ hash: at, timestamp: 1 }), hash)
        await until(async () => (await look()).bar, 30_000)
      }
      const left = await camera()
      await page.goto('about:blank')
      await open()
      for (const [when, wait] of [['as it opened', 0], ['five seconds later', 5000]]) {
        await sleep(wait)
        const now = await camera()
        const off = [(now.x - left.x) * left.z, (now.y - left.y) * left.z].map(Math.round), zoom = now.z / left.z
        if (off.some(by => Math.abs(by) > 4) || Math.abs(zoom - 1) > 0.01) problems.push(`left ${place ? 'with an old version beside it' : 'by itself'}, ${when}: ${off[0]} across, ${off[1]} down, and ${zoom.toFixed(2)} times the zoom`)
      }
    }
    return problems
  })
  await step('a version its link opened stays closed after a reload', async () => {
    await open(`&history=${hash}`)
    const problems = await beside()
    if (problems.length) return problems
    await page.locator('.shadow-scrubber-bar .shadow-scrubber-close').click()
    await sleep(1000)
    await page.reload()
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
    await sleep(6000)
    return await page.locator('.shadow-scrubber-bar:visible').count() ? ['the version that was closed came back'] : []
  })
  await step('a link to a version and a page opens that version here, at that page', async () => {
    const problems = await inTab('the link', page.locator('.fleet-chat-log a', { hasText: 'the first draft' }).first())
    if (problems.length) return problems
    const { page: at } = await look()
    return at === 2 ? drags() : [`it went to page ${at}, not page 2`]
  })
  await step('pressing a version named in a message opens it here', () =>
    inTab('the version', page.locator(`.fleet-chat-log [data-commit-ref="${project}@${hash}"]`).first()))
  await step('a press on an old version says it is being got ready until a page of it is there', async () => {
    await open(screen === 'iphone' ? '' : '&fleetLayout=both-margins')
    const link = page.locator('a[href*="history="]').first()
    await bringIn(link)
    await page.evaluate(() => {
      window.__said = []
      const watch = () => {
        const old = window.__tldraw_editor__.getCurrentPageShapes().some(shape => /^shape:col-.*-shadow-.*-p\d+$/.test(shape.id))
        window.__said.push({ at: performance.now(), says: [...document.querySelectorAll('.shadow-scrubber-says [role="status"]')].map(node => node.innerText).join(' '), old })
        if (!old) requestAnimationFrame(watch)
      }
      document.addEventListener('click', () => { window.__pressed = performance.now(); watch() }, { capture: true, once: true })
    })
    await press(link)
    const problems = await beside()
    const { said, pressed } = await page.evaluate(() => ({ said: window.__said, pressed: window.__pressed }))
    const first = said.find(({ says }) => says.includes('Getting'))
    if (!first || first.at - pressed > 250) problems.push(first ? `it took ${Math.round(first.at - pressed)} ms to say anything` : 'nothing said that the version was being got ready')
    else if (said.some(({ at, says, old }) => at > first.at && !old && !says)) problems.push('it stopped saying so before there was a page')
    return problems
  })
  // The paper reopens where the last step left it, so go to its top, above the edit.
  const editBelow = async () => {
    await open('&edits=1')
    const below = page.locator('.away-marker--below')
    // The paper opens where it was left, near the edit, and can go there again while it loads.
    return await until(async () => {
      if (await below.count()) return true
      await page.evaluate(() => { const editor = window.__tldraw_editor__, { x, z } = editor.getCamera(); editor.setCamera({ x, y: 0, z }) })
      await showMargin('shape:edits-col-handle-')
      await sleep(500)
    }, 30_000) ? below : null
  }
  /** On a phone the words can fill the screen, and then nothing is said over them. */
  const showMargin = async handle => {
    if (screen !== 'iphone') return
    await until(() => page.evaluate(handle => {
      const editor = window.__tldraw_editor__, { y, z } = editor.getCamera(), at = editor.getCurrentPageShapes().find(({ id }) => id.startsWith(handle))
      if (at) editor.setCamera({ x: innerWidth / 2 / z - at.x, y, z })
      return !!at
    }, handle))
  }
  /** What says there is something above or below covers no words, and has no box of its own. */
  const quiet = marker => marker.evaluate(marker => {
    const box = marker.getBoundingClientRect(), style = getComputedStyle(marker), text = document.createRange()
    text.selectNodeContents(marker)
    const own = text.getBoundingClientRect()
    const over = [...document.querySelectorAll('.tl-canvas .svg-page-content text, .edits-col__option, .edits-col__summary')].filter(words => {
      const { left, right, top, bottom } = words.getBoundingClientRect()
      return right > own.left && left < own.right && bottom > own.top && top < own.bottom
    })
    return [...over.length ? [`“${marker.textContent}” covers “${over[0].textContent.slice(0, 40)}”`] : [],
      ...style.boxShadow !== 'none' || style.borderTopWidth !== '0px' || !/, 0\)$|transparent/.test(style.backgroundColor) ? ['it has a box of its own'] : [],
      ...own.right > innerWidth || own.left < 0 || !box.width ? ['it runs off the screen'] : []]
  })
  await step('the Edits column says where the edits are, goes to one, and shows its new words as the paper prints them', async () => {
    const below = await editBelow()
    if (!below) return ['nothing said there was an edit below']
    const problems = [...await quiet(below), ...await below.getAttribute('aria-label') === '1 edit below' ? [] : [`the marker said “${await below.getAttribute('aria-label')}”`]]
    await press(below)
    const place = page.locator('.edits-col__slot--open')
    await place.waitFor()
    await sleep(1500)
    const box = await place.boundingBox()
    if (!box || box.y > height || box.y + box.height < 0) problems.push('the edit it went to is not on the screen')
    if (await below.count()) problems.push('it still says there is an edit below')
    if (!await place.locator('b', { hasText: 'north' }).count()) problems.push('bold in the paper is not bold in the edit')
    if (!await place.locator('strong').count()) problems.push('nothing marks what is new')
    // The paper's words are lit only while the edit is pointed at.
    const lit = () => page.evaluate(() => window.__tldraw_editor__.getCurrentPageShapes().filter(({ id }) => id.startsWith('shape:edits-slot-words-')).length)
    if (!touch) {
      await page.mouse.move(5, height - 5)
      if (!await until(async () => !await lit(), 3000)) problems.push('the paper’s words are lit when nobody is pointing at the edit')
      await place.hover()
      if (!await until(lit, 3000)) problems.push('pointing at the edit doesn’t light up its words in the paper')
      await page.mouse.move(5, height - 5)
      if (!await until(async () => !await lit(), 3000)) problems.push('its words stay lit after')
    }
    if (screen !== 'iphone' && /In the paper now/.test(await place.innerText())) problems.push('the paper’s own words are offered beside the paper')
    return problems
  })
  await step('an edit can be used, and put back, in the paper itself', async () => {
    const below = await editBelow()
    if (!below) return ['nothing said there was an edit below']
    await press(below)
    const place = page.locator('.edits-col__slot--open'), problems = []
    const button = name => page.locator('.edits-col').getByRole('button', { name, exact: true })
    const inPaper = async () => {
      const files = await (await fetch(`${origin}/api/projects/${project}/passage-options?versions=`)).json()
      return files.slots.flatMap(slot => slot.options).find(option => option.is_live)?.source.includes('dried out first, so I moved the hose')
    }
    // Clear of the round buttons at the side of the screen, wherever the zoom left it.
    const reach = async name => {
      await button(name).waitFor()
      const box = await button(name).boundingBox()
      if (box.x < 60 || box.x + box.width > width - 80 || box.y < 90 || box.y + box.height > height - 120) {
        await page.evaluate(([dx, dy]) => { const editor = window.__tldraw_editor__, { x, y, z } = editor.getCamera(); editor.setCamera({ x: x + dx / z, y: y + dy / z, z }) }, [width / 2 - box.x, height / 2 - box.y])
        await sleep(500)
      }
      await press(button(name))
    }
    await place.waitFor(); await sleep(1500)
    // The place stays where it is while the paper is saved and built.
    await page.evaluate(() => {
      window.__tops = new Set()
      window.__lefts = {}
      const watch = () => {
        const row = document.querySelector('.edits-col__slot--open')?.closest('.edits-col__place')
        if (row) window.__tops.add(Math.round(parseFloat(row.style.top)))
        // Of the edit, not of the paper's own words above it where the column covers the paper.
        const header = row?.querySelector('.edits-col__option:has(.edits-col__spot) .edits-col__header')
        for (const [what, part] of [['name', '.edits-col__label'], ['reason', '.edits-col__why']]) {
          const box = header?.querySelector(part)
          if (box) { const at = box.offsetLeft - header.offsetLeft; if (!(window.__lefts[what] ??= []).includes(at)) { window.__lefts[what].push(at); (window.__rows ??= []).push([...header.children].map(item => `${item.className.split(' ')[0].replace('edits-col__', '')} ${item.offsetWidth}`).join(' + ')) } }
        }
        requestAnimationFrame(watch)
      }
      watch()
    })
    await reach('Use this')
    // Every place each thing on the edit's own line has been, from before the press to after the build.
    if (!await until(async () => await inPaper() && await button('Put back').count(), 60_000)) return [...problems, 'Use this didn’t put the edit in the paper']
    if (await place.locator('button').getByText('Approve', { exact: true }).count()) problems.push('Approve was offered for text nobody had approved')
    const lefts = await page.evaluate(() => window.__lefts)
    for (const [what, seen] of Object.entries(lefts)) if (Math.max(...seen) - Math.min(...seen) > 1) problems.push(`the ${what} moved sideways while the edit was used: ${seen.join(', ')} (${await page.evaluate(() => window.__rows.join(' → '))})`)
    await reach('Put back')
    if (!await until(async () => !await inPaper(), 60_000)) problems.push('Put back didn’t take it out again')
    await sleep(3000)
    const tops = await page.evaluate(() => [...window.__tops])
    if (Math.max(...tops) - Math.min(...tops) > 40) problems.push(`the edit moved about the column while it was used and put back: ${tops.join(', ')}`)
    return problems
  })
  await step('using an edit doesn’t say the paper has changed, and somebody else’s change does', async () => {
    // Until a save is in, the server finds the edit's place gone. Here that lasts as long as on a slow machine.
    // It answers from the version before, in which what was used isn't printed.
    let slowUntil = 0
    const last = new Map()
    const late = async route => {
      const response = await route.fetch(), body = await response.json(), asked = route.request().url()
      if (Date.now() >= slowUntil) last.set(asked, body)
      const before = last.get(asked)
      await route.fulfill({ response, json: Date.now() < slowUntil && before ? { ...before, slots: before.slots.map(slot => ({ ...slot, stale: true, ...(slot.options && { options: slot.options.filter(option => !option.is_live) }) })) } : body })
    }
    const url = /\/passage-options\?/
    await page.route(url, late)
    try {
      const below = await editBelow()
      if (!below) return ['nothing said there was an edit below']
      await press(below)
      const place = page.locator('.edits-col__slot--open'), problems = [], button = name => page.locator('.edits-col').getByRole('button', { name, exact: true })
      const says = () => place.getByText('the paper has changed here since').count()
      await button('Use this').waitFor(); await sleep(1500)
      slowUntil = Date.now() + 9000
      await press(button('Use this'))
      while (Date.now() < slowUntil) { if (await says()) { problems.push('it said so of the reader’s own change'); break } await sleep(100) }
      await until(() => button('Put back').count(), 30_000); await sleep(Math.max(0, slowUntil - Date.now()) + 2000)
      await press(button('Put back')); await sleep(6000)
      slowUntil = Infinity
      await open('&edits=1')
      if (!await until(async () => await page.locator('.edits-col').getByText(/no longer match/).count() || await says(), 20_000)) problems.push('nothing said so of somebody else’s')
      return problems
    } finally { await page.unroute(url, late) }
  })
  await step('an edit is all on the screen, however close in the paper was', async () => {
    const problems = [], zoom = () => page.evaluate(() => window.__tldraw_editor__.getZoomLevel())
    const inChat = page.locator('.fleet-chat-log a', { hasText: 'Open in Edits' }).first(), use = page.locator('.edits-col').getByRole('button', { name: 'Use this', exact: true }).first()
    for (const closer of screen === 'iphone' ? [1, 1.6] : [1]) {
      await open(screen === 'iphone' ? '' : '&fleetLayout=both-margins')
      await bringIn(inChat)
      await page.evaluate(closer => { const editor = window.__tldraw_editor__, { x, y, z } = editor.getCamera(), { w, h } = editor.getViewportScreenBounds(), to = z * closer; editor.setCamera({ x: x + w / 2 / to - w / 2 / z, y: y + h / 2 / to - h / 2 / z, z: to }) }, closer)
      await sleep(500); await bringIn(inChat)
      const was = await zoom()
      await press(inChat)
      await use.waitFor(); await sleep(2500)
      const off = await use.evaluate(button => {
        const parts = [button, ...button.closest('.edits-col__option').querySelectorAll('.edits-col__label, .edits-col__splice')]
        return parts.map(part => part.getBoundingClientRect()).filter(({ left, right }) => left < 0 || right > innerWidth).map(({ left, right }) => `${Math.round(left)} to ${Math.round(right)}`)
      })
      if (off.length) problems.push(`${closer} times as close, parts of it are off the screen, which is ${width} wide: ${off.join(', ')}`)
      await press(page.locator('[data-testid="column-edits-toggle"]'))
      await sleep(1000)
      const now = await zoom()
      if (Math.abs(now / was - 1) > 0.01) problems.push(`${closer} times as close, closing it left the zoom at ${now.toFixed(2)}, not ${was.toFixed(2)}`)
    }
    return problems
  })
  // The page can be drawn from the new version before the edits are read again.
  await step('an edit you used is still yours to put back when the paper is drawn before the edits are read', async () => {
    const below = await editBelow()
    if (!below) return ['nothing said there was an edit below']
    await press(below)
    const place = page.locator('.edits-col__slot--open')
    await place.waitFor(); await sleep(1500)
    const inView = async button => {
      const box = await button.boundingBox()
      await page.evaluate(([dx, dy]) => { const editor = window.__tldraw_editor__, { x, y, z } = editor.getCamera(); editor.setCamera({ x: x + dx / z, y: y + dy / z, z }) }, [width / 2 - box.x, height / 2 - box.y])
      await sleep(500)
    }
    const use = place.getByRole('button', { name: 'Use this', exact: true }), putBack = place.getByRole('button', { name: 'Put back', exact: true })
    const says = () => place.locator('.edits-col__close').innerText()
    await inView(use)
    const list = url => url.pathname.endsWith('/passage-options') && !url.searchParams.has('summary')
    const drawn = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/passage')).then(() => sleep(9000))
    await page.route(list, async route => { await drawn; await route.continue().catch(() => {}) })
    await press(use)
    await drawn
    if (!await until(() => putBack.count(), 30_000)) return ['Put back never came']
    await sleep(2000)
    const said = await says(), problems = /^1 edit/.test(said) ? [] : [`the edit just used was forgotten: its place says “${said}”`]
    await page.unroute(list)
    await inView(putBack); await press(putBack)
    if (!await until(() => use.count(), 60_000)) problems.push('Put back didn’t take it out again')
    return problems
  })
  await step('Show diff says where the changes are, and a press goes to one', async () => {
    await open(`&history=${hash}`)
    const problems = await beside()
    if (problems.length) return problems
    await page.evaluate(() => { const editor = window.__tldraw_editor__, { x, z } = editor.getCamera(); editor.setCamera({ x, y: 0, z }) })
    await press(page.locator('.shadow-scrubber-action', { hasText: 'Show diff' }))
    await showMargin('shape:shadow-col-handle-')
    const below = page.locator('.away-marker--below')
    if (!await until(() => below.count(), 30_000)) return ['nothing said there was a change below']
    problems.push(...await quiet(below))
    const said = await below.getAttribute('aria-label')
    if (!/^\d+ changes? below$/.test(said)) problems.push(`the marker said “${said}”`)
    await press(below)
    const seen = () => page.evaluate(() => {
      const editor = window.__tldraw_editor__, view = editor.getViewportPageBounds()
      return editor.getCurrentPageShapes().some(({ meta, y }) => meta?.diffTrigger && y > view.y && y < view.maxY)
    })
    if (!await until(seen)) problems.push('pressing it didn’t bring a change into view')
    await page.locator('button', { hasText: /^Edits/ }).first().evaluate(button => button.click())
    await sleep(2500)
    const columns = () => page.locator('.column-lane-header').innerText().then(text => text.replace(/\s+/g, ' '), () => 'none')
    const before = await columns()
    await page.reload()
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
    if (!/Edits/.test(before) || !await until(async () => (await columns()).startsWith(before.split(' ‹')[0]), 20_000)) problems.push(`reloading took away what was open: “${before}” became “${await columns()}”`)
    await page.locator('.column-lane-header button', { hasText: hash.slice(0, 7) }).first().evaluate(tab => tab.click())
    if (!await until(() => page.evaluate(comparisonMarks).then(marks => marks.length), 30_000)) problems.push('Show diff was off after a reload')
    return problems
  })
  await step('a change sent in chat can be read where it would go, in a card that stays its size', async () => {
    await open(screen === 'iphone' ? '' : '&fleetLayout=both-margins')
    const text = page.locator('.compare-card__scroll').first()
    await text.waitFor({ timeout: 60_000 })
    // On a phone the chat is wider than the clear part of the screen.
    if (screen !== 'iphone') await bringIn(text)
    const now = () => text.evaluate(scroll => {
      const quote = scroll.parentElement, change = scroll.querySelector('.compare-card__change')
      return {
        off: Math.round(change.getBoundingClientRect().top - quote.getBoundingClientRect().top), height: quote.getBoundingClientRect().height,
        alone: change.getBoundingClientRect().height, above: scroll.scrollTop, below: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop, chat: scroll.closest('.fleet-chat-log').scrollTop,
      }
    })
    const problems = [], first = await now()
    if (first.off < 0 || first.off > 14) problems.push(`it opened ${first.off} px from the change`)
    if (first.height > first.alone + 40) problems.push(`the card grew to ${first.height} px for a change of ${first.alone}`)
    if (first.below < 40) problems.push('there is nothing to read after the change')
    if (screen !== 'laptop') return problems
    await text.hover()
    await page.mouse.wheel(0, 30)
    if (!await until(async () => (await now()).above > first.above)) problems.push('it doesn’t scroll')
    const then = await now()
    if (then.chat !== first.chat || then.height !== first.height) problems.push('scrolling in it moved the chat, or its size')
    return problems
  })
  await step('with cameras linked, the other person sees the old version you open, and nobody else does', async () => {
    const others = await Promise.all([1, 0].map(async linked => {
      const other = await (await browser.newContext(contextOptions)).newPage()
      await other.goto(`${origin}/?project=${project}&name=reader&cameraLink=${linked}`)
      await other.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
      return other
    }))
    try {
      await open(`&cameraLink=1&history=${hash}`)
      const problems = await beside()
      if (problems.length) return problems
      const shown = other => other.evaluate(whereIs).then(({ version }) => version)
      if (!await until(async () => await shown(others[0]) === hash, 20_000)) problems.push('the person linked to you doesn’t see it')
      if (await shown(others[1])) problems.push('somebody who isn’t linked sees it')
      const marked = other => other.evaluate(comparisonMarks).then(marks => marks.length)
      await press(page.locator('.shadow-scrubber-action', { hasText: 'Show diff' }))
      if (!await until(async () => await marked(page) && await marked(others[0]), 30_000)) problems.push('Show diff didn’t mark the changes for both of you')
      if (await marked(others[1])) problems.push('somebody who isn’t linked sees the marks')
      const late = await (await browser.newContext(contextOptions)).newPage()
      others.push(late)
      await late.goto(`${origin}/?project=${project}&name=reader&cameraLink=1`)
      await late.waitForFunction(() => window.__tldraw_editor__, null, { timeout: 60_000 })
      if (!await until(async () => await shown(late) === hash && await marked(late), 60_000)) problems.push('somebody who links later doesn’t see it until you move')
      await late.evaluate(() => { const editor = window.__tldraw_editor__, { x, y, z } = editor.getCamera(); editor.setCamera({ x, y: y - 40, z }) })
      await sleep(1500)
      if (await shown(others[0]) !== hash) problems.push('it closed for one person when another moved')
      await press(page.locator('.shadow-scrubber-bar .shadow-scrubber-close'))
      await sleep(2500)
      if (await marked(page) || await marked(others[0])) problems.push('marks stayed behind when it was closed')
      if (!await until(async () => !await shown(others[0]), 10_000)) problems.push('it stayed open for them after you closed it')
      return problems
    } finally {
      for (const other of others) await other.context().close()
      await page.evaluate(() => localStorage.removeItem('tlda-camera-linked'))
    }
  })
  await step('with cameras linked, what one person presses takes the other along', async () => {
    const theirs = await browser.newContext(contextOptions), other = await theirs.newPage()
    const link = async (project, place = '') => {
      await Promise.all([page, other].map(async (where, i) => {
        await where.goto(`${origin}/?project=${project}&name=reader&cameraLink=1${i ? '' : place}`)
        await where.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
      }))
      await sleep(3000)
    }
    const middle = where => where.evaluate(() => window.__tldraw_editor__.getViewportPageBounds().center.y)
    /** The other one led last, so this one was following when it presses. */
    const takesAlong = async (what, thing, start = 0) => {
      // From somewhere else: a view that is there already has nothing to say.
      for (const y of [start + 400, start]) {
        await other.evaluate(y => { dispatchEvent(new WheelEvent('wheel')); const editor = window.__tldraw_editor__, { x, z } = editor.getCamera(); editor.setCamera({ x, y: -y, z }) }, y)
        await sleep(300)
      }
      const there = await until(async () => { const [a, b] = [await middle(page), await middle(other)]; return Math.abs(a - b) < 3 && a })
      if (!there) return [`before ${what}: the other one led and this one didn’t follow`]
      await sleep(600)
      await press(typeof thing === 'function' ? await thing() : thing)
      if (!await until(async () => Math.abs(await middle(page) - there) > 200, 15_000)) return [`${what} went nowhere`]
      await sleep(2500)
      const apart = Math.round(await middle(page) - await middle(other))
      return Math.abs(apart) > 5 ? [`${what} left the other person ${apart} away`] : []
    }
    try {
      const problems = []
      await link(project)
      const heading = async () => {
        // The closed drawer stays in the page, unseen, and its button is there only then.
        const opener = page.locator('.phone-toc-btn:visible')
        if (await opener.count()) { await press(opener.first()); await until(async () => !await opener.count(), 3000); await sleep(400) }
        return page.locator('.toc-item .toc-title:visible', { hasText: 'Soil' }).first()
      }
      problems.push(...await takesAlong('a heading in the contents', heading))
      for (let times = 0; times < 3; times++) {
        await Promise.all([page, other].map((where, i) => where.evaluate(y => { dispatchEvent(new WheelEvent('wheel')); const editor = window.__tldraw_editor__, { x, z } = editor.getCamera(); editor.setCamera({ x, y: -y, z }) }, 300 + times * 100 + i * 900)))
        await sleep(2000)
        const apart = Math.round(await middle(page) - await middle(other))
        if (Math.abs(apart) > 5) problems.push(`two who moved at once ended ${apart} apart`)
      }
      const back = page.getByRole('button', { name: 'Back', exact: true }).first()
      // A phone's contents don't always leave something to go back to.
      if (screen !== 'iphone' || await until(() => back.isEnabled(), 3000)) problems.push(...await takesAlong('Back', back, 1500))
      let panels
      problems.push(...await takesAlong('a reference in the paper', async () => {
        const reference = page.locator('.tl-canvas .svg-page-content a[data-anchor], .tl-canvas .svg-page-content a[data-href]').first()
        await bringIn(reference)
        // A viewer among the panels would show it, and the paper would stay where it is.
        panels = await page.evaluate(() => { const was = localStorage.getItem('fleet-hud-expanded'); localStorage.setItem('fleet-hud-expanded', '0'); return was })
        return reference
      }))
      await page.evaluate(was => { if (was !== null) localStorage.setItem('fleet-hud-expanded', was) }, panels)
      await link(project, screen === 'iphone' ? '' : '&fleetLayout=both-margins')
      problems.push(...await takesAlong('a link in the chat', async () => {
        const inChat = page.locator('.fleet-chat-log a', { hasText: 'the first draft' }).first()
        await bringIn(inChat)
        return inChat
      }))
      await link(project, `&history=${hash}`)
      problems.push(...await beside())
      await press(page.locator('.shadow-scrubber-action', { hasText: 'Show diff' }))
      problems.push(...await takesAlong('what says there are changes below', async () => {
        await showMargin('shape:shadow-col-handle-')
        const below = page.locator('.away-marker--below')
        await below.waitFor({ timeout: 30_000 })
        return below
      }))
      if (!touch) problems.push(...await takesAlong('a change on the slider', async () => {
        const track = await page.locator('.shadow-track').boundingBox()
        await page.mouse.move(track.x + track.width / 2, track.y + track.height / 2)
        await page.locator('.history-map__dots').waitFor()
        const dot = await page.evaluate(() => {
          const field = document.querySelector('.history-map__dots svg').getBoundingClientRect()
          const dots = [...document.querySelectorAll('.history-map__dots path')].flatMap(path => (path.getAttribute('d') ?? '').split('M').slice(1).map(dot => dot.split(/[ h]/).map(Number)))
          const [x, y] = dots.sort((a, b) => b[1] - a[1])[0]
          return { x: field.x + x, y: field.y + y }
        })
        await page.mouse.move(dot.x, dot.y, { steps: 6 })
        return { page: () => page, click: () => page.mouse.click(dot.x, dot.y) }
      }))
      await link(FRAMED)
      // The press is in the frame, and the app moves the view for it.
      problems.push(...await takesAlong('what the app does after a press in a page in a frame', async () => ({
        page: () => page,
        ...Object.fromEntries(['click', 'tap'].map(way => [way, async () => {
          await page.frameLocator('iframe').first().locator('p').nth(2)[way]()
          // The press comes to the app as a message.
          await sleep(100)
          await page.evaluate(() => { const editor = window.__tldraw_editor__, { x, y, z } = editor.getCamera(); editor.setCamera({ x, y: y - 600, z }) })
        }])),
      })))
      return problems
    } finally {
      await theirs.close()
      await page.evaluate(() => localStorage.removeItem('tlda-camera-linked'))
    }
  })
  await step('a link to a heading by its name goes to it', async () => {
    await page.goto(`${origin}/?project=${FRAMED}&name=reader`)
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
    await sleep(2000)
    await page.evaluate(() => { const editor = window.__tldraw_editor__, { x } = editor.getCamera(); editor.setCamera({ x, y: 0, z: 1 }) })
    await sleep(500)
    const frame = page.frameLocator('iframe').first()
    const there = async () => { const box = await frame.locator('h2', { hasText: 'Frost' }).boundingBox(); return box && box.y > 0 && box.y < height }
    return await there() ? ['the heading was on the screen before the press'] : (await press(frame.locator('a', { hasText: 'the frost' })), await until(there)) ? [] : ['the heading isn’t on the screen']
  })
  await step('a phone’s first visit fits the words, however late they come', async () => {
    if (screen !== 'iphone') return []
    const problems = []
    for (const late of [0, 1500]) {
      const theirs = await browser.newContext(contextOptions), first = await theirs.newPage()
      try {
        if (late) await first.route(url => /page-\d+\.svg$/.test(url.pathname), async route => { await sleep(late); await route.continue().catch(() => {}) })
        await first.goto(`${origin}/?project=${project}&name=reader`)
        const fits = async () => first.evaluate(() => {
          const texts = [...document.querySelectorAll('.tl-canvas .svg-page-content text')].map(text => text.getBoundingClientRect()).filter(({ width, top }) => width && top < innerHeight)
          return texts.length > 0 && Math.abs(Math.min(...texts.map(({ left }) => left))) < 6 && Math.abs(Math.max(...texts.map(({ right }) => right)) - innerWidth) < 6
        })
        if (!await until(fits, 20_000)) problems.push(late ? 'with the page late, its words don’t fill the width' : 'its words don’t fill the width')
      } finally { await theirs.close() }
    }
    return problems
  })
  await step('someone else opening the paper takes nothing away', async () => {
    await open(`&history=${hash}`)
    const problems = await beside()
    if (problems.length) return problems
    const other = await browser.newContext(contextOptions)
    try {
      const theirs = await other.newPage()
      await theirs.goto(`${origin}/?project=${project}&name=reader`)
      await theirs.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
      await sleep(5000)
      if ((await theirs.evaluate(whereIs)).version) problems.push('the old version opened for them too')
    } finally { await other.close() }
    const now = await look()
    return [...problems, ...!now.old ? ['the old pages went away'] : [], ...!now.bar ? ['the handle went away'] : []]
  })

  /** The paper with a figure beside its first draft, both in view. */
  const openFigured = async () => {
    await page.goto(`${origin}/?project=${FIGURED}&name=reader&history=${figuredHash}`)
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
    const shown = await until(async () => { const now = await look(); return now.version === figuredHash && now.bar && now }, 60_000)
    if (!shown) throw new Error('the first draft never appeared')
    await sleep(2500)
  }
  await step('an old version shows the figure it had, and the paper the one it has', async () => {
    await openFigured()
    const seen = await until(async () => { const { now, then } = await page.evaluate(paintedColours); return (screen === 'iphone' || now) && then && { now, then } }, 20_000)
    if (!seen) return ['the pages never appeared']
    const problems = []
    for (const [which, painted, own, other] of [['the first draft', seen.then, 'red', 'blue'], ...seen.now ? [['the paper', seen.now, 'blue', 'red']] : []]) {
      if (painted[own] < 3) problems.push(`${which} has ${painted[other] > 3 ? 'the other version’s figure' : 'a blank where its figure goes'}`)
    }
    return problems
  })
  /** The marks a comparison made, against the words that changed. */
  const compared = async (pairs, by = null) => {
    const words = pairs.flatMap(([then, now]) => [then, now])
    const boxes = {}
    for (const word of words) { boxes[word] = await page.evaluate(whereWords, { words: word }); if (!boxes[word]) return [`“${word}” wasn’t on the page`] }
    const on = (mark, box) => mark.x > box.left - 2 && mark.x < box.right + 2 && mark.y > box.top - 6 && mark.y < box.bottom + 8
    const ours = async () => (await page.evaluate(comparisonMarks)).filter(mark => !by || mark.by === by)
    await until(async () => { const marks = await ours(); return words.every(word => marks.some(mark => on(mark, boxes[word]))) }, 30_000)
    await sleep(1500)
    const marks = await ours(), stray = marks.filter(mark => !words.some(word => on(mark, boxes[word])))
    return [...words.filter(word => !marks.some(mark => on(mark, boxes[word]))).map(word => `“${word}” isn’t marked`), ...stray.length ? [`${stray.length} of the ${marks.length} marks are on words that didn’t change`] : []]
  }
  // A phone never has both versions in view.
  if (screen !== 'iphone') {
    const bothInView = async () => {
      await openFigured()
      await page.evaluate(() => { const editor = window.__tldraw_editor__, z = Math.min(1, innerWidth / 1750); editor.setCamera({ x: 40, y: -60, z }) })
      await sleep(3000)
    }
    await step('Show diff marks the words that changed, and only those, when text moved to another file', async () => {
      await bothInView()
      await press(page.locator('.shadow-scrubber-action', { hasText: 'Show diff' }))
      const problems = await compared([CHANGED.above, CHANGED.below])
      const error = await page.locator('.shadow-history-error[role="alert"]').allInnerTexts()
      return [...problems, ...error.map(words => `it said “${words}”`)]
    })
    await step('a stroke between the two versions marks only what changed beside it', async () => {
      await bothInView()
      const at = await page.evaluate(whereWords, { words: CHANGED.above[1] }), { bar } = await look()
      if (!at) return ['the changed word wasn’t on the page']
      const from = await page.evaluate(({ top, bottom }) => { const editor = window.__tldraw_editor__; return { top: editor.pageToScreen({ x: 0, y: top }).y, bottom: editor.pageToScreen({ x: 0, y: bottom }).y } }, at)
      await page.evaluate(() => { window.__tldraw_editor__.setCurrentTool('highlight') })
      const x = bar.x - 8
      await page.mouse.move(x, from.top - 6); await page.mouse.down()
      for (let i = 1; i <= 10; i++) { await page.mouse.move(x + i % 3, from.top - 6 + (from.bottom - from.top + 12) * i / 10); await sleep(25) }
      await page.mouse.up()
      const stroke = await page.evaluate(() => { const editor = window.__tldraw_editor__; editor.setCurrentTool('select'); return editor.getCurrentPageShapes().filter(shape => shape.type === 'highlight' && !shape.meta?.diffTrigger).at(-1)?.id })
      if (!stroke) return ['the stroke wasn’t drawn']
      const problems = await compared([CHANGED.above], stroke)
      await page.evaluate(id => { window.__tldraw_editor__.deleteShapes([id]) }, stroke)
      if (!await until(async () => !(await page.evaluate(comparisonMarks)).length, 5000)) problems.push('erasing the stroke left its marks behind')
      return problems
    })
  }
  if (!touch) await step('pointing at the history slider shows what each version changed, and a press on that goes to it', async () => {
    await open(`&history=${hash}`)
    const problems = await beside()
    if (problems.length) return problems
    const shown = () => page.evaluate(() => {
      const map = document.querySelector('.history-map'), field = map?.querySelector('.history-map__dots svg')?.getBoundingClientRect()
      const dots = map ? [...map.querySelectorAll('.history-map__dots path')].flatMap(path => (path.getAttribute('d') ?? '').split('M').slice(1).map(dot => dot.split(/[ h]/).map(Number))) : []
      return { map: !!map, dots: dots.map(([x, y]) => ({ x: field.x + x, y: field.y + y })) }
    })
    if ((await shown()).map) problems.push('it shows before the slider is pointed at')
    const track = await page.locator('.shadow-track').boundingBox(), handle = () => page.locator('.shadow-track-dot.selected').boundingBox()
    // On the way to a button beside it.
    await page.mouse.move(track.x + 20, track.y - 60); await page.mouse.move(track.x + 40, track.y + track.height / 2); await page.mouse.move(track.x + 40, track.y + 60); await sleep(600)
    if ((await shown()).map) problems.push('it shows when the pointer only crosses the slider')
    await page.mouse.move(track.x + track.width / 2, track.y + track.height / 2)
    const now = await until(async () => { const now = await shown(); return now.dots.length && now })
    // The second draft changed all four pages, and what was used from Edits after it, one at a time.
    const second = (now?.dots ?? []).filter(({ x }, _, all) => all.filter(dot => Math.abs(dot.x - x) < 0.2).length === 4)
    if (second.length !== 4) return [...problems, `it doesn’t show the four pages the second draft changed, one above another: ${JSON.stringify(now?.dots ?? [])}`]
    const third = second.sort((a, b) => a.y - b.y)[2]
    await page.mouse.move(third.x, third.y, { steps: 8 }); await page.mouse.down(); await page.mouse.up()
    if (!await until(async () => { const { version, page } = await look(); return version === newest && page === 3 })) problems.push('pressing the change on page 3 didn’t go to that version there')
    const put = await handle()
    await page.mouse.move(track.x, 80)
    if (await until(async () => !(await shown()).map, 3000) === false) problems.push('it stayed when the pointer had left')
    const kept = await handle()
    if (Math.abs(kept.x - put.x) > 1) problems.push(`the handle moved ${Math.round(kept.x - put.x)} px after it was let go of`)
    return problems
  })
  const canvas = where => where.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
  const enter = async (where, place = '', paper = project) => { await where.goto(`${origin}/?project=${paper}&name=reader${place}`); await canvas(where) }
  enter.reload = async where => { await where.reload(); await canvas(where) }
  await wholeOrNoneSteps({ step, origin, page, press, enter, hash, newest, project, other: FIGURED, contextOptions })
  await step('the address of a version that isn’t there says so', async () => {
    await page.goto(`${origin}/?project=${project}&name=reader&history=0000000`)
    return await until(() => page.evaluate(() => /has no version “0000000”/.test(document.body.innerText)), 60_000) ? [] : ['nothing was said']
  })

  report.page([{ pageErrors, notes: [] }])
  await context.close()
}
