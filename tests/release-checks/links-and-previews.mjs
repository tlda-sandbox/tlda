// Links and the table of contents take you to the right place, and previews
// show the right thing.
//
// The project is three papers and a page of notes. Each section starts its own
// page, so the page you land on says whether a link went to the right one.
import { createProject } from './app-copy.mjs'
import { openPeople } from './people.mjs'
import { SCREENS } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 10_000) => {
  const deadline = Date.now() + ms
  let last
  while (!(last = await check())) { if (Date.now() > deadline) return last; await sleep(100) }
  return last
}

export const id = 'links'
export const title = 'Links and the table of contents take you to the right place'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: { label: 'standard settings' } }

const SECTIONS = {
  body: ['Tomatoes', 'Beans', 'Squash'],
  supplement: ['Soil', 'Frost', 'Compost', 'Hoses'],
  reading: ['Weather', 'Tools'],
}
const label = name => `sec:${name.toLowerCase()}`
const paper = (names, { head = '', first = '' } = {}) => `\\documentclass{article}\\usepackage{hyperref}${head}\\begin{document}\n${names.map((name, i) =>
  `\\section{${name}}\\label{${label(name)}}\n${i ? '' : first}The ${name.toLowerCase()} were looked at this morning, and again after lunch.\n`).join('\\newpage\n')}\\end{document}\n`

export async function prepare({ copy, appDir, dir }) {
  const project = await createProject(copy.origin, {
    name: 'papers', title: 'Papers',
    files: [
      ['body.tex', paper(SECTIONS.body, { head: '\\usepackage{xr-hyper}\\externaldocument{supplement}', first: `Section~\\ref{${label('Frost')}} of the supplement has the numbers. ` })],
      ['supplement.tex', paper(SECTIONS.supplement)],
      ['reading.tex', paper(SECTIONS.reading)],
      ['notes.md', `# Garden notes\n\nWords about the garden.\n\n## North bed\n\n${'The north bed dried out first. '.repeat(260)}\n\n## South bed\n\nThe south bed is in shade.\n`],
    ],
  })
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  return { project, people, close: () => people.close() }
}

// Runs in the page: which paper's page is where, on screen, top to bottom.
function pagesOnScreen() {
  const editor = window.__tldraw_editor__
  return editor.getCurrentPageShapes().filter(shape => shape.type === 'svg-page').map(shape => {
    const at = editor.pageToScreen({ x: shape.x, y: shape.y })
    const end = editor.pageToScreen({ x: shape.x + shape.props.w, y: shape.y + shape.props.h })
    return { page: /([a-z]+)-page-(\d+)$/.exec(shape.id)?.slice(1).join(' '), top: Math.round(at.y), bottom: Math.round(end.y), across: at.x < innerWidth && end.x > 0 }
  }).filter(page => page.across && page.bottom > 0 && page.top < innerHeight).sort((a, b) => a.top - b.top)
}

export async function run({ browser, browserOrigin: origin, project, screen, report, only = '' }) {
  const { context: contextOptions, engine } = SCREENS[screen]
  const touch = engine === 'webkit'
  const context = await browser.newContext(contextOptions)
  await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
  const press = async locator => { if (touch) await locator.tap(); else await locator.click() }
  const view = () => page.evaluate(() => { const { x, y, z } = window.__tldraw_editor__.getCamera(); return [x, y, z].map(value => Math.round(value * 100) / 100).join() })
  const settle = async (quiet = 800) => {
    let last = null
    let since = Date.now()
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const now = await view()
      if (now !== last) { last = now; since = Date.now() } else if (Date.now() - since > quiet) return
      await sleep(80)
    }
    throw new Error('the page never came to rest')
  }
  const open = async () => {
    await page.goto(`${origin}/?project=${project}&name=reader`)
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
    await settle()
  }
  const step = async (name, body) => {
    if (!name.includes(only)) return
    const outcome = { name, places: [] }
    try {
      const problems = await body()
      outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) await report.evidence(name, { page }, await page.evaluate(pagesOnScreen).catch(() => null))
    report.step(outcome)
  }
  const entries = page.locator('.toc-item .toc-title:visible')
  // The button that opens the contents is there only while they are closed. The
  // closed drawer itself stays in the page, unseen.
  const opener = page.locator('.phone-toc-btn:visible')
  const openContents = async () => {
    if (await opener.count()) { await press(opener.first()); await until(async () => !await opener.count(), 3000); await sleep(400) }
    const tab = page.locator('.doc-panel-tab:visible', { hasText: 'Document' }).first()
    if (!await tab.evaluate(item => item.classList.contains('active'))) await press(tab)
    await entries.first().waitFor({ state: 'visible' })
  }
  /** Where a section should be: the top of its own page, near the top of the screen. */
  const landedOn = async (paper, number) => {
    const pages = await page.evaluate(pagesOnScreen)
    const height = contextOptions.viewport.height
    const wanted = pages.find(item => item.page === `${paper} ${number}`)
    if (wanted && wanted.top > -20 && wanted.top < height * 0.6) return null
    const reading = pages.find(item => item.bottom > height * 0.4)
    return wanted ? `its page came up ${wanted.top} px down the screen` : `it went to ${reading ? `page ${Number(reading.page.split(' ')[1]) + 1} of ${reading.page.split(' ')[0]}` : 'no page at all'}`
  }

  await step('entries in the contents go to the right page', async () => {
    // Each paper's contents load on their own, and once whichever came first
    // took the first pages. So the first paper is made to come last.
    const slow = { body: 3000, supplement: 1500, reading: 0 }
    await page.route(/\/(body|supplement|reading)-lookup\.json/, async route => { await sleep(slow[/(\w+)-lookup/.exec(route.request().url())[1]]); await route.continue() })
    await open()
    await openContents()
    const all = Object.entries(SECTIONS).flatMap(([paper, names]) => names.map((name, number) => ({ paper, name, number })))
    if (!await until(async () => await entries.count() >= all.length)) throw new Error(`the contents list only ${await entries.count()} of ${all.length} sections`)
    await page.unroute(/\/(body|supplement|reading)-lookup\.json/)
    const problems = []
    // Out of order, so that no entry is already on screen when it is pressed.
    for (const { paper, name, number } of [...all.filter((_, i) => i % 2), ...all.filter((_, i) => !(i % 2)).reverse()]) {
      await openContents()
      await press(entries.getByText(name, { exact: true }).first())
      await sleep(400)
      await settle()
      const wrong = await landedOn(paper, number)
      if (wrong) problems.push(`“${name}” is on page ${number + 1} of ${paper}, but ${wrong}`)
    }
    return problems
  })

  await step('pressing off the contents closes them', async () => {
    await openContents()
    const before = await view()
    const { width, height } = contextOptions.viewport
    // On a phone the contents cover all but a strip at the left.
    const at = { x: width * 0.1, y: height * 0.7 }
    if (await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.doc-panel'), at)) throw new Error('the contents covered the whole page, so there was nowhere to press')
    if (touch) await page.touchscreen.tap(at.x, at.y); else await page.mouse.click(at.x, at.y)
    const closed = await until(async () => await opener.count() > 0, 3000)
    await settle()
    return [...closed ? [] : ['they stayed open'], ...await view() === before ? [] : ['the page moved']]
  })

  await step('a reference from a paper to its supplement goes to the right section', async () => {
    await openContents()
    await press(entries.getByText('Tomatoes', { exact: true }).first())
    await sleep(400)
    await settle()
    const wrong = await landedOn('body', 0)
    if (wrong) throw new Error(`could not get to the page with the reference: ${wrong}`)
    if (!await opener.count()) { await page.touchscreen.tap(contextOptions.viewport.width * 0.1, contextOptions.viewport.height * 0.7).catch(() => page.mouse.click(contextOptions.viewport.width * 0.1, contextOptions.viewport.height * 0.7)); await sleep(600) }
    const link = page.locator('a[data-href*="supplement"]:visible').first()
    await link.waitFor({ state: 'visible' })
    const before = await view()
    await press(link)
    if (!await until(async () => await view() !== before, 5000)) return ['pressing it did nothing']
    await settle()
    const missed = await landedOn('supplement', 1)
    return missed ? [`it names Section 2 of the supplement, “Frost”, but ${missed}`] : []
  })

  report.page([{ pageErrors, notes: [] }])
  await context.close()
}
