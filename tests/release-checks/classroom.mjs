// Classroom shows course pages with the app's pages, pens and settings in it. A
// student's marks are on a canvas of their own over the page's, so the two have
// to move as one.
import { cpSync, createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import { extname, join, normalize } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createProject } from './app-copy.mjs'
import { findCanvas, penButtonTaps, SCREENS } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 10_000) => {
  const deadline = Date.now() + ms
  let last
  while (!(last = await check())) { if (Date.now() > deadline) return last; await sleep(100) }
  return last
}

export const id = 'classroom'
export const title = 'A page in Classroom can be read and marked as in tlda'
export const screens = ['laptop', 'ipad', 'iphone']
// Moved only by a real wheel or real fingers: moving one of the two canvases from
// a script leaves the other behind, which nobody can do by hand. The test WebKit
// can't be given fingers, so this is Chromium at every size.
export const engine = 'chromium'
export const SETTINGS = { standard: { label: 'standard settings' } }

const COURSE = 'gardening', TOKEN = 'made-up-student'
const TEXT = 'The north bed dried out faster than the south one, so I moved the hose and checked it again after lunch. '
const PHRASE = 'cracked blue bucket'
const DOCUMENTS = {
  'a homework page': ['homework-1', 'main.md', `# Homework 1\n\nAnswer both exercises.\n\n## Beds\n\n${TEXT.repeat(4)}\n\nBy the gate there is a ${PHRASE} that nobody has moved.\n\n${TEXT.repeat(6)}\n\n## Rows\n\n${Array(12).fill(TEXT.repeat(4)).join('\n\n')}\n`],
  'a deck': ['lecture-1', 'deck.qmd', `---\ntitle: "Lecture 1"\nformat: revealjs\n---\n\n## In the garden\n\nThere is a ${PHRASE} by the gate.\n\n- Squash\n- Beans\n\n## What came up\n\nNothing yet.\n`],
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' }
/**
 * The course's own site, where students open decks: flat files with a list of
 * pages that says how big a deck's slides are. Everything else goes to the copy,
 * so that the site and Classroom's server share an address.
 */
async function publish(copy, appDir, dir) {
  const site = join(dir, 'site'), course = join(site, 'course')
  mkdirSync(course, { recursive: true })
  cpSync(join(copy.dir, 'projects', 'lecture-1', 'output'), course, { recursive: true })
  const [{ file, width, height, title }] = await fetch(`${copy.origin}/docs/lecture-1/page-info.json`).then(response => response.json())
  // The publisher adds to each page what lets a reader's window drive it.
  const { injectPublicationBridge } = await import(pathToFileURL(join(appDir, 'server/lib/html-injector.mjs')).href)
  writeFileSync(join(course, file), injectPublicationBridge(readFileSync(join(course, file), 'utf8')))
  writeFileSync(join(course, 'page-info.json'), JSON.stringify([{ file, title, variant: 'slides', width, height }]))
  writeFileSync(join(course, 'manifest.json'), JSON.stringify({ documents: { 'gardening-course': { name: 'gardening-course', pages: 1, format: 'html' } } }))
  const target = new URL(copy.origin)
  const server = createServer((asked, answer) => {
    const path = join(site, normalize(decodeURIComponent(new URL(asked.url, 'http://localhost').pathname)))
    if (asked.url.startsWith('/course/')) {
      if (!path.startsWith(course) || !existsSync(path) || !statSync(path).isFile()) { answer.writeHead(404); answer.end(); return }
      answer.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream' }); createReadStream(path).pipe(answer); return
    }
    const onward = request({ host: target.hostname, port: target.port, path: asked.url, method: asked.method, headers: asked.headers }, reply => { answer.writeHead(reply.statusCode, reply.headers); reply.pipe(answer) })
    onward.on('error', () => answer.destroy()); asked.pipe(onward)
  })
  server.on('upgrade', (asked, socket, head) => {
    const onward = connect(target.port, target.hostname, () => {
      const headers = []; for (let i = 0; i < asked.rawHeaders.length; i += 2) headers.push(`${asked.rawHeaders[i]}: ${asked.rawHeaders[i + 1]}`)
      onward.write(`${asked.method} ${asked.url} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`); if (head.length) onward.write(head)
      socket.pipe(onward).pipe(socket)
    })
    for (const end of [socket, onward]) end.on('error', () => { socket.destroy(); onward.destroy() })
  })
  await new Promise(listening => server.listen(0, '127.0.0.1', listening))
  return { origin: `http://127.0.0.1:${server.address().port}`, file, close: () => { server.close(); server.closeAllConnections() } }
}

export function coursePage(name, file) {
  return `classroom.html?course=${COURSE}&project=${name}&document=${name}&file=${encodeURIComponent(file)}`
}

export async function prepareCourse({ copy, appDir }) {
  const addresses = {}
  for (const [what, [name, file, text]] of Object.entries(DOCUMENTS)) {
    await createProject(copy.origin, { name, title: name, files: [[file, text]] })
    const [page] = await fetch(`${copy.origin}/docs/${name}/page-info.json`).then(response => response.json())
    addresses[what] = { page: coursePage(name, page.file), loads: `/docs/${name}/${page.file}` }
  }
  const { ClassroomStore } = await import(pathToFileURL(join(appDir, 'server/lib/classroom-store.mjs')).href)
  const store = new ClassroomStore(join(copy.configDir, 'classroom.db'))
  store.upsertCourse({ id: COURSE, title: 'Gardening', preferredName: 'Instructor' })
  store.registerStudent({ courseId: COURSE, preferredName: 'Bea', universityLogin: 'bea', enrollmentToken: TOKEN })
  store.db.close?.()
  return addresses
}

export async function prepare({ copy, appDir, dir = copy.dir }) {
  const addresses = await prepareCourse({ copy, appDir })
  const site = await publish(copy, appDir, dir)
  addresses['a deck on the course site'] = { site: site.origin, page: `classroom.html?course=${COURSE}&location=${encodeURIComponent(site.file)}`, loads: `/course/${site.file}` }
  return { addresses, close: () => site.close() }
}

// Runs in the page: where the words are painted, and where the mark is.
function whereBoth(phrase) {
  const out = { words: null, mark: null, zoom: window.__checksCanvas()?.getZoomLevel() }
  for (const frame of document.querySelectorAll('.tl-canvas iframe')) {
    const doc = frame.contentDocument, outer = frame.getBoundingClientRect(), scale = outer.width / frame.offsetWidth
    if (!doc?.body || !outer.width) continue
    const texts = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      const at = node.data.indexOf(phrase)
      if (at < 0) continue
      const range = doc.createRange(); range.setStart(node, at); range.setEnd(node, at + phrase.length)
      const box = range.getBoundingClientRect()
      if (box.width) { out.words = { left: outer.left + box.left * scale, right: outer.left + box.right * scale, y: outer.top + (box.top + box.bottom) / 2 * scale }; break }
    }
    if (out.words) break
  }
  const mark = [...document.querySelectorAll('.tl-canvas .tl-shape[data-shape-type="highlight"] path')].map(path => path.getBoundingClientRect()).find(box => box.width > 4)
  if (mark) out.mark = { left: mark.left, right: mark.right, y: (mark.top + mark.bottom) / 2 }
  return out
}

export async function studentContext(browser, contextOptions, origin, site) {
  const context = await browser.newContext(contextOptions)
  await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
  await context.addInitScript(findCanvas)
  // The page carries the address of whichever server it was built for.
  const ws = origin.replace(/^http/, 'ws'), here = { http: origin, ws }
  await context.addInitScript(config => { Object.defineProperty(window, '__TLDA_CONFIG__', { configurable: false, get: () => config, set: () => {} }) }, { name: 'local', database: here, store: here, licenseKey: '', ...site ? { pages: 'files', frontend: 'classroom', basePath: '/course/' } : { pages: 'store', basePath: '/' } })
  return context
}

export async function signIn(page, origin) {
  await page.goto(`${origin}/classroom.html?course=${COURSE}&classroomToken=${TOKEN}`); await sleep(3000)
}

export async function run({ browser, browserOrigin, addresses, screen, report, only = '' }) {
  const { context: contextOptions } = SCREENS[screen]
  const { width, height } = contextOptions.viewport
  const touch = !!contextOptions.hasTouch
  const pageErrors = []
  const press = async locator => { if (touch) await locator.tap(); else await locator.click() }
  for (const [what, { site, page: address, loads: file }] of Object.entries(addresses)) {
    const origin = site || browserOrigin
    if (only && !STEPS.some(name => `${name}, on ${what}`.includes(only))) continue
    const context = await studentContext(browser, contextOptions, origin, site)
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
    const look = () => page.evaluate(whereBoth, PHRASE)
    const line = await context.newCDPSession(page)
    const fingers = (type, points) => line.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) })
    /** Two fingers go from one place, and distance apart, to another. */
    const slide = async ({ x, y, apart }, to) => {
      const pair = at => [[at.x - at.apart, at.y], [at.x + at.apart, at.y]]
      await fingers('touchStart', pair({ x, y, apart }))
      for (let i = 1; i <= 20; i++) { const part = (a, b) => a + (b - a) * i / 20; await fingers('touchMove', pair({ x: part(x, to.x), y: part(y, to.y), apart: part(apart, to.apart) })); await sleep(16) }
      await sleep(200); await fingers('touchEnd', []); await sleep(700)
    }
    /** Down and back, then in and out, the way each kind of screen does it. */
    const moveAbout = async () => {
      const at = { x: width * 0.6, y: height * 0.6 }
      if (touch) {
        await slide({ ...at, apart: 35 }, { ...at, y: at.y - 70, apart: 35 }); await slide({ ...at, y: at.y - 70, apart: 35 }, { ...at, apart: 35 })
        await slide({ ...at, apart: 35 }, { ...at, apart: 50 }); await slide({ ...at, apart: 60 }, { ...at, apart: 35 })
        return
      }
      await page.mouse.move(at.x, at.y)
      for (const by of [12, -12]) for (let i = 0; i < 10; i++) { await page.mouse.wheel(0, by); await sleep(16) }
      await page.keyboard.down('Control'); for (const by of [-4, 4]) for (let i = 0; i < 10; i++) { await page.mouse.wheel(0, by); await sleep(16) } await page.keyboard.up('Control'); await sleep(600)
    }
    const ready = async () => { if (!await until(async () => (await look()).words, 60_000)) throw new Error('the page never opened'); await sleep(3000) }
    /** From the tools at the left, or on a phone without them the round pen button: sliding it takes the highlighter up, a tap puts it down. */
    const highlighter = async up => {
      const tool = page.locator(`[data-testid="tools.${up ? 'highlight' : 'select'}"]:visible`).first(), button = page.locator('.phone-hl-btn:visible').first()
      if (await tool.count()) await press(tool)
      else if (!up) await button.tap()
      else {
        const box = await button.boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2
        await fingers('touchStart', [[x, y]]); for (let i = 1; i <= 15; i++) { await fingers('touchMove', [[x - i * 9, y]]); await sleep(20) } await fingers('touchEnd', [])
      }
      await sleep(900)
    }
    /** Turns to the slide the words are on. A page has them on screen already. */
    const turnToWords = async () => {
      const onScreen = async () => { const { words } = await look(); return words && words.left > 0 && words.right < width && words.y > 0 && words.y < height }
      for (let turn = 0; turn < 4 && !await onScreen(); turn++) { await page.keyboard.press('ArrowRight'); await sleep(1500) }
      if (!await onScreen()) throw new Error('the words never came on screen')
      // On a phone the tools cover the left of the page, so slide it clear of them.
      const { words } = await look()
      if (touch && words.left < 100) await slide({ x: width * 0.45, y: height * 0.6, apart: 35 }, { x: width * 0.45 + 115 - words.left, y: height * 0.6, apart: 35 })
    }
    const step = async (name, body) => {
      const full = `${name}, on ${what}`
      if (!full.includes(only)) return
      const outcome = { name: full, places: [] }
      try {
        const problems = await body()
        outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
      } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
      outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
      if (!outcome.ok) await report.evidence(full, { page }, await look().catch(() => null))
      report.step(outcome)
    }
    await signIn(page, origin)
    await page.goto(`${origin}/${address}`); await ready()

    await step(STEPS[2], async () => {
      // Classroom once opened every page twice for a student: before it knew who was reading, and after.
      let loads = 0
      const count = request => { if (request.resourceType() === 'document' && new URL(request.url()).pathname === file) loads++ }
      page.on('request', count)
      try { await page.reload(); await ready(); await sleep(2000) } finally { page.off('request', count) }
      await turnToWords() // loading nothing at all would also be loading it once
      return loads === 1 ? [] : [`it was loaded ${loads} times`]
    })

    await step(STEPS[3], async () => {
      await page.reload(); await ready()
      return penButtonTaps(page, touch)
    })

    await step(STEPS[0], async () => {
      await turnToWords()
      const { words } = await look()
      if (words.left < 90) throw new Error('the page would not slide clear of the tools')
      await highlighter(true)
      await page.mouse.move(words.left + 3, words.y); await page.mouse.down()
      for (let part = 1; part <= 12; part++) { await page.mouse.move(words.left + 3 + (words.right - words.left - 6) * part / 12, words.y); await sleep(15) }
      await page.mouse.up(); await sleep(1500)
      await highlighter(false)
      const from = at => at.words && at.mark && { x: (at.mark.left - at.words.left) / at.zoom, y: (at.mark.y - at.words.y) / at.zoom }
      const was = from(await look()), problems = []
      if (!was) return ['no highlight was made']
      if (Math.abs(was.x) > 25 || Math.abs(was.y) > 10) problems.push(`it started ${Math.round(Math.hypot(was.x, was.y))} px from its words`)
      // Every frame, as painted.
      await page.evaluate(({ whereBoth, phrase }) => {
        const find = (0, eval)(`(${whereBoth})`), watch = window.__checksBoth = { on: true, seen: [] }
        const frame = () => { if (!watch.on) return; watch.seen.push(find(phrase)); requestAnimationFrame(() => setTimeout(frame)) }
        requestAnimationFrame(() => setTimeout(frame))
      }, { whereBoth: whereBoth.toString(), phrase: PHRASE })
      await moveAbout()
      const frames = await page.evaluate(() => { window.__checksBoth.on = false; return window.__checksBoth.seen })
      const spread = key => { const all = frames.map(key).filter(Number.isFinite); return Math.max(...all) - Math.min(...all) }
      if (spread(frame => frame.words?.y) < 30 || spread(frame => frame.zoom) < 0.02) throw new Error(`the page hardly moved, so this proves nothing: ${Math.round(spread(frame => frame.words?.y))} px, and ${spread(frame => frame.zoom).toFixed(3)} of zoom`)
      const drawn = frames.map(from).filter(Boolean)
      if (drawn.length < 20) throw new Error(`both were on screen in only ${drawn.length} of ${frames.length} frames`)
      const far = Math.max(...drawn.map(at => Math.hypot(at.x - was.x, at.y - was.y)))
      if (far > 3) problems.push(`while scrolling and zooming, it came ${Math.round(far)} px away from its place`)
      await page.reload(); await ready(); await turnToWords()
      const again = from(await look())
      if (!again) problems.push('after a reload, it was gone')
      else if (Math.hypot(again.x - was.x, again.y - was.y) > 3) problems.push(`after a reload, it was ${Math.round(Math.hypot(again.x - was.x, again.y - was.y))} px from its place`)
      return problems
    })

    if (!touch) await step(STEPS[1], async () => {
      await turnToWords()
      // Over the page itself: beside it, the canvas gets the wheel directly.
      const problems = [], { words } = await look(), at = { x: words.left + 60, y: words.y + 60 }
      if (await page.evaluate(({ x, y }) => ![...document.querySelectorAll('.tl-canvas iframe')].some(frame => { const box = frame.getBoundingClientRect(); return x > box.left && x < box.right && y > box.top && y < box.bottom }), at)) throw new Error('the pointer was not over the page')
      const camera = () => page.evaluate(() => { const { x, y, z } = window.__checksCanvas().getCamera(); return { x: x * z, y: y * z, z } })
      await page.mouse.move(at.x, at.y); await sleep(400)
      const before = await camera(); await page.mouse.wheel(0, 80); await sleep(600); const scrolled = await camera()
      if (Math.abs(before.y - scrolled.y - 80) > 3) problems.push(`scrolling 80 px moved the page ${Math.round(before.y - scrolled.y)}`)
      await page.keyboard.down('Control'); for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, -5); await sleep(16) } await page.keyboard.up('Control'); await sleep(600)
      const pinched = await camera()
      if (pinched.z < scrolled.z * 1.1) problems.push(`a trackpad pinch left the zoom at ${pinched.z.toFixed(2)}, from ${scrolled.z.toFixed(2)}`)
      return problems
    })

    report.page([{ pageErrors: [...new Set(pageErrors)], notes: [] }])
    await context.close()
  }
}

const STEPS = [
  'a student’s highlight stays on its words when you scroll and zoom, and after a reload',
  'scrolling and pinching move the page',
  'a page is loaded once when a student opens it',
  'one tap on the round pen button takes up the highlighter',
]
