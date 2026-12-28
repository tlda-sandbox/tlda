// The public notebook shows papers in a reader of its own, made of static
// pages, with the app's pages, Lean column and previews in it. They have to
// pass the same steps there.
import { execFile } from 'node:child_process'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join, normalize } from 'node:path'
import { promisify } from 'node:util'
import * as paperAndLean from './paper-and-lean.mjs'
import { findCanvas, SCREENS } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 10_000) => {
  const deadline = Date.now() + ms
  let last
  while (!(last = await check())) { if (Date.now() > deadline) return last; await sleep(100) }
  return last
}

export const id = 'notebook'
export const title = 'A paper in the notebook does what it does in tlda'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: { label: 'standard settings' } }

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.pdf': 'application/pdf' }
const FOLDER = '/notebook/garden/'

export async function prepare(options) {
  const { copy, dir } = options
  const prepared = await paperAndLean.prepare(options)
  // Published the way a paper is, but to a folder here, and served to this machine only.
  const { sourceRevision } = await fetch(`${copy.origin}/api/projects/${prepared.project}`).then(response => response.json())
  const site = join(dir, 'site')
  await promisify(execFile)(process.execPath, ['bin/stage-paper-snapshot.mjs', '--server', copy.origin, '--project', prepared.project, '--revision', sourceRevision,
    '--base', FOLDER, '--dist', join(copy.appDir, 'dist'), '--into', join(site, FOLDER)], { cwd: copy.appDir, env: copy.env })
  const server = createServer((request, response) => {
    const path = join(site, normalize(decodeURIComponent(new URL(request.url, 'http://localhost').pathname)))
    if (!path.startsWith(site) || !existsSync(path) || !statSync(path).isFile()) { response.writeHead(404); response.end(); return }
    response.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream' })
    createReadStream(path).pipe(response)
  })
  await new Promise(listening => server.listen(0, '127.0.0.1', listening))
  return { ...prepared, address: `http://127.0.0.1:${server.address().port}${FOLDER}app.html`, close: () => { server.close(); server.closeAllConnections(); prepared.close() } }
}

// A published paper never changes while you read it.
const skip = ['rebuild', 'in the same file changes', 'when the paper changes']

export async function run(options) {
  await paperAndLean.run({ ...options, skip })
  await reading(options)
}

const SECTIONS = ['beds', 'rows', 'pots', 'cans'] // a page each

async function reading({ browser, address, screen, report, only = '' }) {
  const { context: contextOptions, engine } = SCREENS[screen]
  const { width, height } = contextOptions.viewport
  const touch = engine === 'webkit'
  const context = await browser.newContext(contextOptions)
  await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
  await context.addInitScript(findCanvas)
  const page = await context.newPage(), pageErrors = []
  page.setDefaultTimeout(20_000)
  page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
  const press = async locator => { if (touch) await locator.tap(); else await locator.click() }
  /** Where the canvas is, and where some printed words are on the screen. */
  const look = (words = 'Two rows and one more') => page.evaluate(words => {
    const canvas = window.__checksCanvas(), { x, y, z } = canvas.getCamera(), squashed = words.replace(/\s+/g, '')
    const line = [...document.querySelectorAll('.tl-canvas .svg-page-content text')].find(item => !item.closest('.annotation-viewer') && item.textContent.replace(/\s+/g, '').includes(squashed))
    const box = line?.getBoundingClientRect()
    const mark = canvas.getCurrentPageShapes().find(shape => shape.type === 'highlight'), bounds = mark && canvas.getShapePageBounds(mark.id), at = bounds && canvas.pageToScreen({ x: bounds.x, y: bounds.y + bounds.h / 2 })
    return { x: x * z, y: y * z, z, words: box && { left: box.left, right: box.right, y: (box.top + box.bottom) / 2, top: box.top }, mark: at && { x: at.x, y: at.y }, panning: document.body.classList.contains('tlda-pan-mode') }
  }, words)
  const ready = async () => {
    // It opens where you left it, so any page will do.
    if (!await until(() => page.evaluate(() => !!window.__checksCanvas() && !!document.querySelector('.tl-canvas .svg-page-content text')), 60_000)) throw new Error('the paper never opened')
    await sleep(2500)
  }
  const afresh = async () => { await page.goto(address); await ready() }
  const goTo = async name => { // its theorem, a third of the way down
    await page.evaluate(index => {
      const canvas = window.__checksCanvas(), sheet = canvas.getCurrentPageShapes().find(shape => shape.type === 'svg-page' && shape.props.pageIndex === index), box = canvas.getShapePageBounds(sheet.id)
      canvas.setCamera({ x: 20 - box.x, y: -box.y, z: 1 })
    }, SECTIONS.indexOf(name))
    const at = await until(async () => { const seen = await look(`Two ${name} and one more`); return seen.words && seen })
    if (!at) throw new Error(`the page about ${name} was never drawn`)
    await page.evaluate(by => { const canvas = window.__checksCanvas(), { x, y, z } = canvas.getCamera(); canvas.setCamera({ x, y: y + by / z, z }) }, height * 0.4 - at.words.y)
    await sleep(700)
  }
  const step = async (name, body) => {
    if (!name.includes(only)) return
    const outcome = { name, places: [] }
    try {
      await afresh()
      const problems = await body()
      outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) await report.evidence(name, { page }, await look().catch(() => null))
    report.step(outcome)
  }
  const opener = () => page.locator('.phone-toc-btn:visible')
  const openDrawer = async tab => {
    if (await opener().count()) { await press(opener().first()); await until(async () => !await opener().count(), 3000); await sleep(500) }
    const wanted = page.locator(`.doc-panel-tab[aria-label="${tab}"]:visible, .doc-panel-tab:visible:has-text("${tab}")`).first()
    if (await wanted.count()) { await press(wanted); await sleep(300) }
  }

  await step('entries in the contents go to the right page', async () => {
    const problems = []
    for (const name of ['pots', 'beds', 'cans', 'rows']) {
      await openDrawer('Document')
      const entry = page.locator('.toc-item .toc-title:visible', { hasText: `About ${name}` }).first()
      if (!await until(() => entry.count())) return [`the contents didn’t list “About ${name}”; they had ${(await page.locator('.toc-item:visible').allInnerTexts()).join(', ') || 'nothing'}`]
      await press(entry); await sleep(1800)
      const { words } = await look(`About ${name}`)
      if (!words) problems.push(`“About ${name}” was not on screen after pressing it`)
      else if (words.top < -10 || words.top > height * 0.5) problems.push(`“About ${name}” came up ${Math.round(words.top)} px down the screen`)
    }
    return problems
  })

  await step('pages you have already seen stay on screen as you scroll down and back', async () => {
    await goTo('beds')
    const gone = () => page.evaluate(() => {
      const canvas = window.__checksCanvas()
      return canvas.getCurrentPageShapes().filter(shape => shape.type === 'svg-page').filter(shape => {
        const box = canvas.getShapePageBounds(shape.id), top = canvas.pageToScreen(box).y, bottom = canvas.pageToScreen({ x: box.x, y: box.maxY }).y
        if (bottom < 40 || top > innerHeight - 40) return false
        return !document.querySelector(`.tl-canvas [data-shape-id="${shape.id}"] .svg-page-content text`)
      }).map(shape => shape.props.pageIndex + 1)
    })
    const far = await page.evaluate(() => { const canvas = window.__checksCanvas(), sheets = canvas.getCurrentPageShapes().filter(shape => shape.type === 'svg-page').map(shape => canvas.getShapePageBounds(shape.id)); return Math.max(...sheets.map(box => box.maxY)) - Math.min(...sheets.map(box => box.y)) })
    const scroll = by => page.evaluate(by => { const canvas = window.__checksCanvas(), { x, y, z } = canvas.getCamera(); canvas.setCamera({ x, y: y - by / z, z }) }, by)
    const pass = async way => { const lost = new Set(); for (let i = 0; i < far / 120; i++) { await scroll(way * 120); await sleep(30); for (const number of await gone()) lost.add(number) } return lost }
    await pass(1); await sleep(1500)
    const back = await pass(-1), again = await pass(1)
    return [...new Set([...back, ...again])].map(number => `page ${number} went blank`)
  })

  await step('a highlight stays on its words when you zoom, and after a reload', async () => {
    await goTo('rows')
    const { words } = await look()
    await page.evaluate(() => { window.__checksCanvas().setCurrentTool('highlight') })
    await page.mouse.move(words.left + 4, words.y); await page.mouse.down()
    for (let part = 1; part <= 12; part++) { await page.mouse.move(words.left + 4 + (Math.min(words.right, width - 10) - words.left - 8) * part / 12, words.y); await sleep(15) }
    await page.mouse.up(); await sleep(1500)
    await page.evaluate(() => { window.__checksCanvas().setCurrentTool('select') })
    const from = at => ({ x: (at.mark.x - at.words.left) / at.z, y: (at.mark.y - at.words.y) / at.z })
    const before = await look()
    if (!before.mark) return ['no highlight was made']
    const was = from(before), problems = []
    if (Math.abs(was.y) > 8) problems.push(`it started ${Math.round(was.y)} px from its words`)
    const check = async when => {
      const now = await look()
      if (!now.mark) { problems.push(`${when}, it was gone`); return }
      if (!now.words) throw new Error(`${when}, its words were not on screen`)
      const at = from(now), far = Math.hypot(at.x - was.x, at.y - was.y)
      if (far > 3) problems.push(`${when}, it was ${Math.round(far)} px from its place`)
    }
    for (const z of [0.6, 1.6, 1]) { await page.evaluate(z => { const canvas = window.__checksCanvas(), camera = canvas.getCamera(); canvas.setCamera({ ...camera, x: camera.x, z }) }, z); await sleep(500); if ((await look()).words) await check(`at ${z} times size`) }
    await page.reload(); await ready(); await goTo('rows'); await sleep(1500)
    await check('after a reload')
    return problems
  })

  if (!touch) await step('scrolling, pinching and the side button move the paper', async () => {
    await goTo('rows')
    const problems = [], at = { x: width * 0.45, y: height * 0.6 }
    await page.mouse.move(at.x, at.y); await sleep(400)
    const before = await look(); await page.mouse.wheel(0, 90); await sleep(600); const scrolled = await look()
    if (Math.abs(before.y - scrolled.y - 90) > 3) problems.push(`scrolling 90 px moved it ${Math.round(before.y - scrolled.y)}`)
    await page.keyboard.down('Control'); for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, -5); await sleep(16) } await page.keyboard.up('Control'); await sleep(600)
    const pinched = await look()
    if (pinched.z < scrolled.z * 1.1) problems.push(`a trackpad pinch left the zoom at ${pinched.z.toFixed(2)}`)
    const line = await context.newCDPSession(page)
    const side = async () => { for (const type of ['mousePressed', 'mouseReleased']) await line.send('Input.dispatchMouseEvent', { type, ...at, button: 'forward', buttons: type === 'mousePressed' ? 16 : 0, clickCount: 1 }); await sleep(300) }
    await side()
    if (!(await look()).panning) problems.push('the side button didn’t turn panning on')
    else {
      const still = await look(); await page.mouse.move(at.x, at.y + 40, { steps: 5 }); await sleep(300)
      if (Math.abs((await look()).y - still.y) < 20) problems.push('with panning on, moving the mouse didn’t move the paper')
      at.y += 40; await side()
      if ((await look()).panning) problems.push('pressing it again didn’t turn panning off')
    }
    return problems
  })

  await step('the theme you choose is still there after a reload', async () => {
    const dark = () => page.evaluate(() => !!document.querySelector('.tl-container.tl-theme__dark, .tl-theme__dark'))
    await openDrawer('Settings')
    const choice = name => page.locator('[role="group"][aria-label="Color scheme"] button, button', { hasText: new RegExp(`^${name}$`) }).locator('visible=true').first()
    if (!await until(() => choice('Dark').count(), 4000)) return ['Settings had no Dark to choose']
    await press(choice('Dark')); await sleep(1200)
    if (!await dark()) return ['choosing Dark didn’t make it dark']
    await page.reload(); await ready()
    return await dark() ? [] : ['after a reload it was light again']
  })

  report.page([{ pageErrors, notes: [] }])
  await context.close()
}
