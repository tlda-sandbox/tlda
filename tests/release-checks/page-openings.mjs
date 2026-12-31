// What a reader sees on first opening a document, before arranging any panels.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createProject } from './app-copy.mjs'
import { coursePage, prepareCourse, signIn, studentContext } from './classroom.mjs'
import { FILES, headingShows, paperReference } from './links-and-previews.mjs'
import { openPeople } from './people.mjs'
import { Reader, SCREENS } from './reader.mjs'

export const id = 'pages'
export const title = 'A document works however you open it'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: { label: 'standard settings' } }

const openings = ['front page', 'chat', 'another page', 'its address']
const notebookExtras = ['project address', 'plain', 'Classroom']
const documents = [
  { kind: 'paper', project: 'papers', target: 'body', marker: 'Tomatoes' },
  { kind: 'supplement', project: 'papers', target: 'supplement', marker: 'Frost', at: 1 },
  { kind: 'chapter', project: 'chapter', file: 'chapter.html', marker: 'Words about the garden.', extras: ['project address', 'plain', 'Classroom'] },
  { kind: 'slides', project: 'lecture-1', file: 'deck.html', marker: 'Lecture 1', extras: ['project address', 'plain'] },
  { kind: 'homework', project: 'homework-1', file: 'index.html', marker: 'Answer both exercises.', extras: ['project address', 'Classroom'] },
  { kind: 'handout', project: 'handout', file: 'handout.html', marker: 'Exercise 1 (Sample Mean and Standard Deviation)' },
  { kind: 'notebook', project: 'exercise', file: 'exercise.html', marker: 'Exercise 1 (Sample Mean and Standard Deviation)', extras: notebookExtras },
  { kind: 'Markdown', project: 'garden-notes', file: 'index.html', marker: 'Words about the garden.' },
  { kind: 'PDF', project: 'garden-pdf', target: 'garden-pdf' },
]

function address({ kind, project, file }, route) {
  if (route === 'plain') return `/docs/${project}/${file}`
  if (route === 'Classroom') return '/' + coursePage(project, file)
  if (kind === 'supplement') return `/?project=${project}&item=sec:frost&target=supplement`
  if (!file || route === 'project address') return `/?project=${project}`
  return `/docs/${project}/app/${file}`
}

// Build both student editions through Quarto, from the extension's example
// and the same source generator used to strip solutions for students.
async function studentEditions(appDir) {
  const source = join(appDir, 'extensions/hw-notebook')
  const read = file => readFileSync(join(source, file), 'utf8')
  const extension = '_extensions/hw-notebook'
  const { stripHomeworkSolutions } = await import(pathToFileURL(join(source, extension, 'strip-solutions.mjs')))
  const master = read('homework.qmd')
  const handout = stripHomeworkSolutions(master).studentQmd
    .replace('---\n', '---\nengine: markdown\n')
  const notebook = stripHomeworkSolutions(master, { preserveFormat: true }).studentQmd
    .replace('---\n', '---\nengine: markdown\nhw-notebook-student-qmd: exercise.qmd\n')
  const notebookFiles = [['exercise.qmd', notebook], ...['_extension.yml', 'hw-notebook.lua'].map(file => {
    const path = `${extension}/${file}`
    return [path, read(path)]
  })]
  return { handout, notebookFiles }
}

export async function prepare({ copy, appDir, dir }) {
  const { origin } = copy
  await prepareCourse({ copy, appDir })
  const notes = FILES.find(([file]) => file === 'notes.md')[1]
  const chapter = '---\ntitle: North beds\nformat: html\n---\n\n[South bed](#south-bed)\n\n' + notes
  const { handout, notebookFiles } = await studentEditions(appDir)
  await createProject(origin, { name: 'chapter', title: 'North beds', files: [['chapter.qmd', chapter]] })
  await createProject(origin, { name: 'handout', title: 'Handout', files: [['handout.qmd', handout]] })
  await createProject(origin, { name: 'exercise', title: 'Exercise', files: notebookFiles, roots: ['exercise.qmd'] })
  await createProject(origin, { name: 'garden-notes', title: 'Garden notes', files: [['main.md', notes]] })
  await createProject(origin, { name: 'papers', title: 'Papers', files: FILES.filter(([path]) => path.endsWith('.tex')) })
  const pdf = await fetch(`${origin}/docs/papers/plain.pdf`)
  if (!pdf.ok) throw new Error(`Opening the built PDF answered HTTP ${pdf.status}`)
  await createProject(origin, { name: 'garden-pdf', title: 'Garden PDF', files: [['plain.pdf', Buffer.from(await pdf.arrayBuffer())]] })
  const links = documents.map(doc => `- [Open ${doc.kind}](${address(doc)})`).join('\n')
  await createProject(origin, { name: 'opening-links', title: 'Garden reading list', files: [['main.md', `# Garden reading list\n\n${links}\n`]] })
  const people = await openPeople({ origin, appDir, dir })
  return { people, close: () => people.close() }
}

const htmlPage = page => page.locator('.tl-shape[data-shape-type="html-page"] iframe:visible').first()
const press = (locator, touch) => touch ? locator.tap() : locator.click()

async function follow(page, link, touch) {
  const [opened] = await Promise.all([
    page.context().waitForEvent('page', { timeout: 10000 }),
    press(link, touch),
  ])
  await opened.waitForLoadState('domcontentloaded')
  return opened
}

async function openPage(page, origin, item, touch) {
  const { kind, project, route } = item
  if (route === 'front page') {
    await page.goto(origin + '/?name=reader')
    await press(page.locator(`.project-index-name a[href="?project=${project}"]`).first(), touch)
    // The front page lists the whole paper. The supplement is available
    // from the reference on its first page.
    if (kind === 'supplement') {
      await page.waitForFunction(() => !!window.__tldaCameraRestoredAt)
      await press(paperReference(page, { number: 2 }), touch)
    }
  } else if (route === 'another page') {
    await page.goto(origin + '/?project=opening-links&name=reader')
    await page.waitForFunction(() => !!window.__tldaCameraRestoredAt)
    const link = htmlPage(page).contentFrame().getByRole('link', { name: `Open ${kind}`, exact: true })
    return follow(page, link, touch)
  } else {
    if (route === 'Classroom') await signIn(page, origin)
    const path = address(item, route)
    const login = route === 'Classroom' ? '' : (path.includes('?') ? '&' : '?') + 'name=reader'
    await page.goto(origin + path + login)
  }
  return page
}

// Measure the printed page, including an iframe's position on the canvas.
// A wheel over the margin can work even when the page eats every gesture.
async function scrollPage(page, sheet, { touch, plain }) {
  const box = await sheet.boundingBox()
  if (!box) return 'the page lost its visible surface before the wheel gesture'
  const { width, height } = page.viewportSize()
  const left = Math.max(0, box.x), right = Math.min(width, box.x + box.width)
  const top = Math.max(0, box.y), bottom = Math.min(height, box.y + box.height)
  if (right <= left || bottom <= top) return 'there was no page under the pointer'
  const x = (left + right) / 2
  const y = top + Math.min(250, (bottom - top) * 0.7)
  const distance = touch ? Math.min(90, Math.floor((y - top) * 0.8)) : 160
  if (touch) {
    const line = await page.context().newCDPSession(page)
    const positions = plain ? [x] : [x - 24, x + 24]
    const gesture = (type, points) => line.send('Input.dispatchTouchEvent', { type, touchPoints: points })
    const pointsAt = y => positions.map((x, id) => ({ x, y, id }))
    try {
      await gesture('touchStart', pointsAt(y))
      for (let step = 1; step <= 16; step++) {
        await gesture('touchMove', pointsAt(y - distance * step / 16))
        await page.waitForTimeout(16)
      }
      await page.waitForTimeout(180)
      await gesture('touchEnd', [])
    } finally { await line.detach() }
  } else {
    await page.mouse.move(x, y)
    await page.mouse.wheel(0, distance)
  }
  await page.waitForTimeout(650)
  const after = await sheet.boundingBox()
  if (!after) return 'the page lost its visible surface after the wheel gesture'
  const moved = Math.round(box.y - after.y)
  const enough = touch ? moved >= Math.max(20, distance * 0.4) : Math.abs(moved - distance) <= 12
  if (!enough) return `the page moved ${moved} px for a ${distance} px ${touch ? 'touch' : 'wheel'} gesture`
}

async function slides(page, deck, plain, touch) {
  if (!plain) {
    const navigator = page.locator('.slides-navigator')
    const counter = navigator.locator('.slides-nav-counter')
    await counter.filter({ hasText: /^1\s*\/\s*3$/ }).waitFor()
    await press(navigator.getByRole('button', { name: 'Advance', exact: true }), touch)
    await counter.filter({ hasText: /^2\s*\/\s*3$/ }).waitFor()
    await deck.getByRole('heading', { name: 'In the garden', exact: true }).first().waitFor()
    return
  }
  await page.waitForFunction(() => window.Reveal?.isReady())
  if (await page.locator('body.reveal-scroll').count()) {
    await page.waitForFunction(() => {
      const scroller = document.querySelector('body.reveal-scroll')
      return scroller && scroller.scrollHeight > scroller.clientHeight && scroller.querySelectorAll('.scroll-page').length === 3
    })
    return
  }
  // In scrolling view Reveal gives several slides the class "present".
  // Follow the heading a reader can actually see through the iframe.
  const next = async (action, how, heading) => {
    const title = deck.locator('.slides section.present').getByRole('heading', { name: heading, exact: true }).first()
    const inView = async () => {
      const box = await title.boundingBox({ timeout: 200 }).catch(() => null)
      return box && box.y >= 0 && box.y + box.height <= page.viewportSize().height && box.x >= 0 && box.x < page.viewportSize().width
    }
    if (await inView()) throw new Error(`${heading} was already visible before ${how}`)
    await action()
    const deadline = Date.now() + 4000
    while (!await inView()) {
      if (Date.now() > deadline) throw new Error(`${how} did not bring ${heading} into view`)
      await page.waitForTimeout(100)
    }
    await page.waitForTimeout(500)
  }
  const button = deck.locator('.controls .navigate-right')
  if (touch) {
    await next(() => press(button, touch), 'Next control', 'In the garden')
    return
  }
  await next(() => page.keyboard.press('ArrowRight'), 'Right arrow', 'In the garden')
  await next(() => button.click(), 'Next control', 'What came up')
  const line = await page.context().newCDPSession(page)
  const swipe = (type, x) => line.send('Input.dispatchTouchEvent', { type, touchPoints: x ? [{ x, y: 400, id: 1 }] : [] })
  await next(async () => {
    await swipe('touchStart', 350)
    for (let x = 380; x < 850; x += 30) { await swipe('touchMove', x); await page.waitForTimeout(20) }
    await swipe('touchEnd')
  }, 'Swipe back', 'In the garden')
}

async function checkPage(page, item, problems, { touch, scrollOnly }) {
  const { kind, route, target, marker, at = 0 } = item
  const plain = route === 'plain'
  const sheet = plain ? page.locator('body') : target ? page.locator(`[data-shape-id$="${target}-page-${at}"] .svg-page-content`).first() : htmlPage(page)
  const content = plain || target ? page : sheet.contentFrame()
  if (!plain && route !== 'Classroom') await page.waitForFunction(() => !!window.__tldaCameraRestoredAt)
  await sheet.waitFor({ state: 'visible' })
  if (kind === 'PDF') {
    await sheet.locator('svg use').first().waitFor({ state: 'attached' })
  } else if (target) {
    await page.waitForFunction(headingShows, { paper: target, at, heading: marker })
  } else {
    await content.getByText(marker, { exact: true }).first().waitFor()
  }
  await page.waitForTimeout(850)
  if (scrollOnly) {
    const problem = await scrollPage(page, sheet, { touch, plain })
    if (problem) problems.push(problem)
    return
  }
  if (!plain) {
    const buttons = route === 'Classroom' ? ['phone-hl-btn'] : ['phone-hl-btn', 'voice-note-btn']
    for (const button of buttons) {
      const controls = page.locator(`.${button}:visible`)
      const count = await controls.count()
      if (count !== 1 || !await controls.first().isEnabled().catch(() => false)) problems.push(`expected one usable ${button} control, found ${count} visible`)
    }
  }
  const box = await sheet.boundingBox()
  const { width, height } = page.viewportSize()
  const visibleWidth = box ? Math.min(width, box.x + box.width) - Math.max(0, box.x) : 0
  if (!box || visibleWidth < Math.min(width, box.width) / 2 || box.y >= height || box.y + box.height <= 0) {
    problems.push(`the opened page is outside the reading area (${Math.max(0, Math.round(visibleWidth))} px visible)`)
  }
  if (kind === 'slides') await slides(page, content, plain, touch)
  if (!touch && (kind !== 'slides' || !plain)) {
    const problem = await scrollPage(page, sheet, { touch, plain })
    if (problem) problems.push(problem)
  }
  if (kind === 'notebook') {
    const answers = content.locator('[id^="ans-"] .classroom-nb-draft:visible')
    const run = content.getByRole('button', { name: 'Run', exact: true }).first()
    await run.waitFor({ timeout: 6000 }).catch(() => {})
    const count = await answers.count()
    if (count !== 2) problems.push(`found ${count} of the two answer editors`)
    if (!await run.isVisible() || !await run.isEnabled()) problems.push('no usable Run button')
    else {
      // Chat and plain links use the same reader, which restores earlier R output.
      const offset = [...openings, ...notebookExtras].indexOf(route)
      const output = content.locator('.classroom-nb-r-output').getByText(`[1] ${42 + offset}`, { exact: true }).first()
      if (await output.isVisible()) throw new Error('the expected R output was already visible before Run')
      await content.getByLabel('R code', { exact: true }).first().fill(`print(6 * 7 + ${offset})`)
      await press(run, touch)
      await output.waitFor({ timeout: 45000 })
    }
  }
  if (kind === 'chapter' && plain) {
    await press(page.getByRole('link', { name: 'South bed', exact: true }).first(), touch)
    await page.waitForFunction(() => location.hash === '#south-bed' && document.getElementById('south-bed')?.getBoundingClientRect().top < innerHeight)
  }
}

// As in links, use a fresh reader. Automation's three-column workspace adds
// a second copy of the page and redirects reference clicks to that viewer.
const asReader = context => context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })

async function runCases({ browser, origin, screen, cases, viaChat, report, scrollOnly = false }) {
  const { context: options } = SCREENS[screen]
  const touch = Boolean(options.hasTouch)
  let reader
  if (cases.some(item => viaChat.includes(item))) {
    reader = await Reader.open({ browser, origin, screen, seat: scrollOnly ? 'pages-scroll' : 'pages', mode: 'normal', place: 'the front page' })
    await asReader(reader.context)
  }
  try {
    for (const item of cases) {
      const { route, name } = item
      const problems = []
      let page, context
      try {
        if (viaChat.includes(item)) {
          page = reader.page
          page = await follow(page, page.getByRole('link', { name, exact: true }), touch)
        } else {
          context = route === 'Classroom' ? await studentContext(browser, options, origin) : await browser.newContext(options)
          if (route !== 'Classroom') await asReader(context)
          page = await context.newPage()
          page.setDefaultTimeout(12000)
          page = await openPage(page, origin, item, touch)
        }
        page.setDefaultTimeout(10000)
        await checkPage(page, item, problems, { touch, scrollOnly })
      } catch (error) { problems.push(error.message.replace(/\s+/g, ' ').slice(0, 450)) }
      const step = scrollOnly ? `${name} (touch scroll)` : name
      if (problems.length && page) await report.evidence(step, { page }, { url: page.url(), problems })
      report.step({ name: step, ok: !problems.length, places: [{ where: route, problems, ok: !problems.length }] })
      if (context) await context.close()
      else if (page !== reader?.page) await page?.close()
    }
  } finally { await reader?.close() }
}

export async function run({ browser, launchBrowser, browserOrigin: origin, screen, people, report, only = '' }) {
  const available = documents.flatMap(doc => [...openings, ...(doc.extras ?? [])].map(route => ({
    ...doc, route, name: `open ${doc.kind} from ${route}`,
  })))
  const cases = available.filter(({ name }) => name.includes(only))
  const scrollingCases = SCREENS[screen].context.hasTouch
    ? available.filter(({ kind, route, name }) => (kind !== 'slides' || route !== 'plain') && `${name} (touch scroll)`.includes(only))
    : []
  const selected = new Set([...cases, ...scrollingCases])
  const viaChat = [...selected].filter(({ route }) => route === 'chat' || route === 'plain')
  if (viaChat.length) {
    for (let i = 0; i < 10; i++) await people.helperSays(people.passage(1).text)
    const links = viaChat.map(item => `[${item.name}](${address(item, item.route)})`)
    await people.helperSays(people.passage(1).text + ' ' + links.join(' '))
  }
  if (cases.length) await runCases({ browser, origin, screen, cases, viaChat, report })
  // Playwright WebKit can tap in a mobile context but cannot send a wheel
  // event or a two-finger gesture there. Reopen the same routes in Chromium
  // at the same viewport size to measure actual touch movement.
  if (scrollingCases.length) {
    await browser.close()
    const chromium = await launchBrowser('chromium')
    await runCases({ browser: chromium, origin, screen, cases: scrollingCases, viaChat, report, scrollOnly: true })
  }
}
