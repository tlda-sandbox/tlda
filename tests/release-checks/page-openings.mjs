// What a reader sees on first opening a document, before arranging any panels.
// Classroom already exercises Markdown and both kinds of course deck. The
// published notebook accepts TeX only and has its own checks. A raw SVG or
// Classroom file is one asset, not an entry point to a whole paper.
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
export const screens = ['laptop', 'iphone']
export const SETTINGS = { standard: { label: 'standard settings' } }

// Use the extension's example and its own student source generator. No built
// runtime in the source tree: the real Quarto build has to supply it. R chunks
// are for the student to run in the browser.
async function homework(appDir) {
  const source = join(appDir, 'extensions/hw-notebook')
  const read = file => readFileSync(join(source, file), 'utf8')
  const extension = '_extensions/hw-notebook'
  const { stripHomeworkSolutions } = await import(pathToFileURL(join(source, extension, 'strip-solutions.mjs')))
  const { studentQmd } = stripHomeworkSolutions(read('homework.qmd'), { preserveFormat: true })
  const handout = studentQmd.replace('---\n', '---\nengine: markdown\nhw-notebook-student-qmd: exercise.qmd\n')
  return [['exercise.qmd', handout], ...['_extension.yml', 'hw-notebook.lua'].map(file => {
    const path = `${extension}/${file}`
    return [path, read(path)]
  })]
}

export async function prepare({ copy, appDir, dir }) {
  await prepareCourse({ copy, appDir })
  const chapter = '---\ntitle: North beds\nformat: html\n---\n\n[South bed](#south-bed)\n\n' + FILES.find(([file]) => file === 'notes.md')[1]
  await createProject(copy.origin, { name: 'chapter', title: 'North beds', files: [['chapter.qmd', chapter]] })
  await createProject(copy.origin, { name: 'exercise', title: 'Exercise', files: await homework(appDir), roots: ['exercise.qmd'] })
  await createProject(copy.origin, { name: 'papers', title: 'Papers', files: FILES.filter(([path]) => path.endsWith('.tex')) })
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  return { people, close: () => people.close() }
}

const openings = ['chat', 'index', '?project', '/app/']
const documents = [
  ['homework', 'exercise', 'exercise.html', [...openings, 'plain', 'Classroom']],
  ['chapter', 'chapter', 'chapter.html', [...openings, 'plain', 'Classroom']],
  ['deck', 'lecture-1', 'deck.html', [...openings, 'plain']],
  // The scroll check already presses a bare Markdown link and a deck in
  // Reveal's scrolling view. Here the plain deck opens in its default view.
  ['Markdown', 'homework-1', 'index.html', openings],
  ['paper', 'papers', '', openings],
]

function address(project, file, route) {
  if (route === 'plain') return `/docs/${project}/${file}`
  if (route === 'Classroom') return '/' + coursePage(project, file)
  if (route === '?project' || (route === 'chat' && !file)) return `/?project=${project}`
  return `/docs/${project}/app/${file}`
}

async function openPage(page, origin, project, file, route) {
  if (route === 'index') {
    await page.goto(origin + '/?name=reader')
    await page.locator(`.project-index-name a[href="?project=${project}"]`).first().click()
  } else {
    if (route === 'Classroom') await signIn(page, origin)
    const path = address(project, file, route)
    const login = route === 'Classroom' ? '' : (path.includes('?') ? '&' : '?') + 'name=reader'
    await page.goto(origin + path + login)
  }
}

// Measure the printed page, including an iframe's position on the canvas.
// A wheel over the margin can work even when the page eats every gesture.
async function wheel(page, sheet) {
  const box = await sheet.boundingBox()
  const x = (Math.max(0, box.x) + Math.min(box.x + box.width, page.viewportSize().width)) / 2
  const y = Math.max(0, box.y) + 250
  if (x >= box.x + box.width || y >= box.y + box.height || y >= page.viewportSize().height) return 'there was no page under the pointer'
  await page.mouse.move(x, y)
  await page.mouse.wheel(0, 160)
  await page.waitForTimeout(650)
  const moved = Math.round(box.y - (await sheet.boundingBox()).y)
  if (Math.abs(moved - 160) > 12) return `the page moved ${moved} px for a 160 px wheel gesture`
}

async function slides(page, deck, plain) {
  // In scrolling view Reveal gives several slides the class "present".
  // Follow the heading a reader can actually see through the iframe.
  const next = async (action, how, heading) => {
    const title = deck.getByRole('heading', { name: heading, exact: true }).first()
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
  await next(() => page.keyboard.press('ArrowRight'), 'Right arrow', 'In the garden')
  if (!plain) return
  await next(() => page.locator('.controls .navigate-right').click(), 'Next control', 'What came up')
  const line = await page.context().newCDPSession(page)
  const touch = (type, x) => line.send('Input.dispatchTouchEvent', { type, touchPoints: x ? [{ x, y: 400, id: 1 }] : [] })
  await next(async () => {
    await touch('touchStart', 350)
    for (let x = 380; x < 850; x += 30) { await touch('touchMove', x); await page.waitForTimeout(20) }
    await touch('touchEnd')
  }, 'Swipe back', 'In the garden')
}

async function checkPage(page, kind, route, problems, phone) {
  const plain = route === 'plain'
  const paper = kind === 'paper'
  const sheet = plain ? page.locator('body') : paper ? page.locator('[data-shape-id$="body-page-0"] .svg-page-content').first()
    : page.locator('.tl-shape[data-shape-type="html-page"] iframe:visible').first()
  const content = plain || paper ? page : sheet.contentFrame()
  await sheet.waitFor({ state: 'visible' })
  if (paper) await sheet.locator('text').first().waitFor()
  else await content.locator('body').waitFor()
  if (!plain) {
    if (route !== 'Classroom') await page.waitForFunction(() => !!window.__tldaCameraRestoredAt)
  }
  if (!plain && !phone) {
    const buttons = route === 'Classroom' ? ['phone-hl-btn'] : ['phone-hl-btn', 'voice-note-btn']
    for (const button of buttons) {
      const count = await page.locator(`.${button}:visible`).count()
      if (count !== 1) problems.push(`found ${count} visible ${button} controls`)
    }
  }
  if (kind === 'deck') await content.locator('.slides section.present').first().waitFor()
  if (kind === 'Markdown') await content.getByText('Answer both exercises.', { exact: true }).first().waitFor()
  if (kind === 'chapter') await content.getByText('Words about the garden.', { exact: true }).first().waitFor()
  await page.waitForTimeout(850)
  if (phone) {
    const box = await sheet.boundingBox()
    const { width, height } = page.viewportSize()
    const visibleWidth = box ? Math.min(width, box.x + box.width) - Math.max(0, box.x) : 0
    if (!box || visibleWidth < width / 2 || box.y >= height || box.y + box.height <= 0) {
      problems.push(`the opened page does not fill the reading area (${Math.max(0, Math.round(visibleWidth))} px visible)`)
    }
    return
  }
  if (kind !== 'deck' || !plain) {
    const problem = await wheel(page, sheet)
    if (problem) problems.push(problem)
  }
  if (kind === 'homework') {
    const answers = content.locator('.nb-answer:visible')
    const run = content.getByRole('button', { name: 'Run', exact: true }).first()
    await run.waitFor({ timeout: 6000 }).catch(() => {})
    const count = await answers.count()
    if (count !== 2) problems.push(`found ${count} of the two answers`)
    if (!await run.isVisible() || !await run.isEnabled()) problems.push('no usable Run button')
    else if (plain) {
      await content.locator('.nb-answer .nb-code').first().click()
      await content.getByLabel('R code', { exact: true }).waitFor()
      await page.keyboard.press('Control+a')
      await page.keyboard.insertText('print(6 * 7)')
      await run.click()
      await content.locator('.nb-output').getByText('[1] 42').first().waitFor({ timeout: 30000 })
    }
  }
  if (kind === 'deck') await slides(page, content, plain)
  if (kind === 'chapter' && plain) {
    await page.getByRole('link', { name: 'South bed', exact: true }).first().click()
    await page.waitForFunction(() => location.hash === '#south-bed' && document.getElementById('south-bed')?.getBoundingClientRect().top < innerHeight)
  }
  // The links check follows all four references from ?project, including Back.
  if (paper && route !== '?project') {
    const destination = { paper: 'body', at: 2, heading: 'Squash' }
    if (await page.evaluate(headingShows, destination)) throw new Error('the destination was already visible')
    await page.mouse.wheel(0, -160)
    await page.waitForTimeout(600)
    await paperReference(page, { number: 0 }).click()
    await page.waitForFunction(headingShows, destination, { timeout: 5000 })
  }
}

// As in links, use a fresh reader. Automation's three-column workspace adds
// a second copy of the page and redirects reference clicks to that viewer.
const asReader = context => context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })

export async function run({ browser, browserOrigin: origin, screen, people, report, only = '' }) {
  const phone = screen === 'iphone'
  const cases = documents.flatMap(([kind, project, file, routes]) => routes.map(route => ({
    kind, project, file, route, name: `open ${kind} from ${route}`,
  }))).filter(({ name, kind, route }) => name.includes(only) && (
    !phone || (route === '?project' && ['chapter', 'deck', 'paper'].includes(kind))
  ))
  const viaChat = cases.filter(({ route }) => route === 'chat' || route === 'plain')
  let reader
  if (viaChat.length) {
    for (let i = 0; i < 10; i++) await people.helperSays(people.passage(1).text)
    const links = viaChat.map(({ project, file, route, name }) => `[${name}](${address(project, file, route)})`)
    await people.helperSays(people.passage(1).text + ' ' + links.join(' '))
    reader = await Reader.open({ browser, origin, screen, seat: 'pages', mode: 'normal', place: 'the front page' })
    await asReader(reader.context)
  }
  try {
    for (const item of cases) {
      const { kind, project, file, route, name } = item
      const problems = []
      let page, context
      try {
        if (viaChat.includes(item)) {
          const link = reader.page.getByRole('link', { name, exact: true })
          ;[page] = await Promise.all([reader.context.waitForEvent('page', { timeout: 8000 }), link.click()])
          await page.waitForLoadState('domcontentloaded')
        } else {
          const options = phone
            ? { ...SCREENS[screen].context, viewport: { width: 375, height: 740 } }
            : SCREENS[screen].context
          context = route === 'Classroom' ? await studentContext(browser, options, origin) : await browser.newContext(options)
          if (route !== 'Classroom') await asReader(context)
          page = await context.newPage()
          page.setDefaultTimeout(12000)
          await openPage(page, origin, project, file, route)
        }
        page.setDefaultTimeout(10000)
        await checkPage(page, kind, route, problems, phone)
      } catch (error) { problems.push(error.message.replace(/\s+/g, ' ').slice(0, 450)) }
      if (problems.length && page) await report.evidence(name, { page }, { url: page.url(), problems })
      report.step({ name, ok: !problems.length, places: [{ where: route, problems, ok: !problems.length }] })
      if (context) await context.close()
      else await page?.close()
    }
  } finally { await reader?.close() }
}
