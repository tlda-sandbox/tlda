// An old version opens beside the paper from any link to it, and the two can be
// brought level.
//
// The handle that does that is part of every side-by-side column, not an extra
// (docs/side-by-side-columns.md). `lean` drags it beside the paper's Lean.
import { createProject } from './app-copy.mjs'
import { openPeople } from './people.mjs'
import { changer } from './reading-holds-still.mjs'
import { SCREENS } from './reader.mjs'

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
const paper = draft => `\\documentclass{article}\\usepackage[letterpaper,margin=1in]{geometry}\\begin{document}\n${['Tomatoes', 'Beans', 'Squash', 'Soil'].map(name => `\\section{${name}}\\label{sec:${name.toLowerCase()}}\n${draft} draft. ${TEXT.repeat(12)}\n`).join('\\newpage\n')}\\end{document}\n`

export async function prepare({ copy, appDir, dir }) {
  await createProject(copy.origin, { name: PROJECT, title: 'A paper with a history', files: [[FILE, paper('First')]] })
  const versions = async () => (await (await fetch(`${copy.origin}/api/projects/${PROJECT}/history/version-index`)).json()).hashes?.match(/.{40}/g) ?? []
  const [old] = await until(async () => { const all = await versions(); return all.length && all }, 60_000)
  await changer(copy, PROJECT, { [FILE]: paper('First') })({ [FILE]: paper('Second') })
  if (!await until(async () => (await versions())[0] !== old, 60_000)) throw new Error('the second draft never became a version')
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  const hash = old.slice(0, 7)
  await people.helperSays(`The first draft is [the first draft](/?project=${PROJECT}&history=${hash}&page=2), or ${PROJECT}@${hash}.`)
  return { project: PROJECT, hash, people, close: () => people.close() }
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

export async function run({ browser, browserOrigin: origin, project, hash, screen, report, only = '' }) {
  const { context: contextOptions, engine } = SCREENS[screen]
  const touch = engine === 'webkit'
  const { width, height } = contextOptions.viewport
  const context = await browser.newContext(contextOptions)
  await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
  const press = async locator => { if (touch) await locator.tap(); else await locator.click() }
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
  await step('a link to a version and a page opens that version here, at that page', async () => {
    const problems = await inTab('the link', page.locator('.fleet-chat-log a', { hasText: 'the first draft' }).first())
    if (problems.length) return problems
    const { page: at } = await look()
    return at === 2 ? drags() : [`it went to page ${at}, not page 2`]
  })
  await step('pressing a version named in a message opens it here', () =>
    inTab('the version', page.locator(`.fleet-chat-log [data-commit-ref="${project}@${hash}"]`).first()))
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
    } finally { await other.close() }
    const now = await look()
    return [...!now.old ? ['the old pages went away'] : [], ...!now.bar ? ['the handle went away'] : []]
  })

  await step('the address of a version that isn’t there says so', async () => {
    await page.goto(`${origin}/?project=${project}&name=reader&history=0000000`)
    return await until(() => page.evaluate(() => /has no version “0000000”/.test(document.body.innerText)), 60_000) ? [] : ['nothing was said']
  })

  report.page([{ pageErrors, notes: [] }])
  await context.close()
}
