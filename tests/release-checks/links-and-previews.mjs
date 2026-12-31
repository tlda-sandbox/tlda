// Links and the table of contents take you to the right place, and previews
// show the right thing.
//
// The project is four papers and a page of notes. Each section starts its own
// page, so the page you land on says whether a link went to the right one.
import { createProject } from './app-copy.mjs'
import { compare, measure } from './panels-come-along.mjs'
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

const LEMMA = '\\begin{lemma}\\label{lem:beds}Two beds and one bed make three beds.\\end{lemma}\n'
const SECTIONS = {
  body: ['Tomatoes', 'Beans', 'Squash'],
  supplement: ['Soil', 'Frost', 'Compost', 'Hoses'],
  reading: ['Weather', 'Tools'],
  // This one says nothing about its page size, as a first paper often doesn't.
  plain: ['Shade', 'Rain'],
}
// The references on the first page, in the order they are printed.
const REFERENCES = {
  own: { number: 0, name: 'Section 3, “Squash”', paper: 'body', at: 2, heading: 'Squash' },
  pdf: { number: 1, name: 'Section 2 of the reading, “Tools”', paper: 'reading', at: 1, heading: 'Tools' },
  plain: { number: 2, name: 'Section 2 of the supplement, “Frost”', paper: 'supplement', at: 1, heading: 'Frost' },
  unsized: { number: 3, name: 'Section 2 of the plain paper, “Rain”', paper: 'plain', at: 1, heading: 'Rain' },
}
const label = name => `sec:${name.toLowerCase()}`
const paper = (names, { head = '', first = '', size = '\\usepackage[letterpaper,margin=1in]{geometry}' } = {}) => `\\documentclass{article}${size}\\usepackage{xr-hyper}\\usepackage{hyperref}${head}\\begin{document}\n${names.map((name, i) =>
  `\\section{${name}}\\label{${label(name)}}\n${i ? '' : first}${name === 'Beans' ? LEMMA : ''}The ${name.toLowerCase()} were looked at this morning, and again after lunch.\n`).join('\\newpage\n')}\\end{document}\n`

export const FILES = [
  // Two of the usual ways to refer to another document, and a reference to
  // a later section of the paper itself. See REFERENCES.
  ['body.tex', paper(SECTIONS.body, {
    head: '\\newtheorem{lemma}{Lemma}\\externaldocument{supplement}\\externaldocument{reading}[reading.pdf]\\externaldocument{plain}[plain.pdf]',
    first: `Section~\\ref{${label('Squash')}} is about squash. Section~\\ref{${label('Tools')}} of the reading has the tools. Section~\\ref{${label('Frost')}} of the supplement has the numbers. Section~\\ref{${label('Rain')}} of the plain paper is about rain. `,
  })],
  ['supplement.tex', paper(SECTIONS.supplement)],
  ['reading.tex', paper(SECTIONS.reading)],
  ['plain.tex', paper(SECTIONS.plain, { size: '' })],
  // The comment pairs this with the lemma, which gives the paper its Lean column.
  ['checks/Beds.lean', '-- ---- \\ref{lem:beds} ----\ntheorem beds : 2 + 1 = 3 := rfl\n'],
  ['notes.md', `# Garden notes\n\nWords about the garden.\n\n## North bed\n\n${'The north bed dried out first. '.repeat(260)}\n\n## South bed\n\nThe south bed is in shade.\n`],
]
const SHARED = { first: 'The first line of the shared file.' }
export const ROOTS = ['body.tex', 'supplement.tex', 'reading.tex', 'plain.tex', 'notes.md']

export async function prepare({ copy, appDir, dir }) {
  const project = await createProject(copy.origin, {
    name: 'papers', title: 'Papers',
    files: FILES, roots: ROOTS,
  })
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  // A file an agent shares arrives as an upload, with a link to it in the chat.
  const upload = await fetch(`${copy.origin}/api/upload`, { method: 'POST', headers: { 'x-filename': 'shared.md' }, body: `# Shared notes\n\n${SHARED.first}\n\n${Array.from({ length: 80 }, (_, i) => `Paragraph ${i + 1} of the shared file.`).join('\n\n')}\n` })
  if (!upload.ok) throw new Error(`Uploading a Markdown file answered HTTP ${upload.status}`)
  await people.helperSays(`The [south bed](/docs/${project}/app/notes.html#line-9) is as dry as the [north bed](/docs/${project}/app/notes.html#line-5) now.`)
  await people.helperSays(`Here is [shared.md](${(await upload.json()).url}), and [the lemma](/?project=${project}&item=lem:beds) it is about, in [the papers](/?project=${project}).`)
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

// Runs in the page: whether a section's heading can be read, on the page itself
// or inside the viewer, whose edges cut off what it doesn't show.
export function headingShows({ paper, at, heading, inViewer }) {
  const viewer = [...document.querySelectorAll('[data-shape-type="fleet-docview"], .fleet-docview-shape')].map(item => item.getBoundingClientRect()).filter(box => box.width > 50)
  const frames = inViewer ? viewer : [{ left: 0, top: 0, right: innerWidth, bottom: innerHeight }]
  for (const page of document.querySelectorAll(`[data-shape-id$="${paper}-page-${at}"] .svg-page-content`)) {
    for (const text of page.querySelectorAll('text')) {
      if (!text.textContent.replace(/\s+/g, '').includes(heading)) continue
      const box = text.getBoundingClientRect()
      if (box.width && frames.some(frame => box.left >= frame.left - 2 && box.top >= frame.top - 2 && box.right <= frame.right + 2 && box.bottom <= frame.bottom + 2)) return true
    }
  }
  return false
}

export const paperReference = (page, { number }) => page.locator('[data-shape-id$="body-page-0"] .svg-page-content a[data-href], [data-shape-id$="body-page-0"] .svg-page-content a[data-anchor]').nth(number)

export async function run({ browser, browserOrigin: origin, project, screen, report, only = '' }) {
  const { context: contextOptions, engine } = SCREENS[screen]
  const touch = engine === 'webkit'
  let context = await browser.newContext(contextOptions)
  const asAPerson = context => context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
  await asAPerson(context)
  let page = await context.newPage()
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
  // Looked up afresh, because the page is another one for the second visitor.
  const entries = () => page.locator('.toc-item .toc-title:visible')
  // The button that opens the contents is there only while they are closed. The
  // closed drawer itself stays in the page, unseen.
  const opener = () => page.locator('.phone-toc-btn:visible')
  const openContents = async () => {
    if (await opener().count()) { await press(opener().first()); await until(async () => !await opener().count(), 3000); await sleep(400) }
    const tab = page.locator('.doc-panel-tab:visible', { hasText: 'Document' }).first()
    if (!await tab.evaluate(item => item.classList.contains('active'))) await press(tab)
    await entries().first().waitFor({ state: 'visible' })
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

  // The first step opens the page. Without it, somebody has to.
  if (only) await open()

  await step('entries in the contents go to the right page', async () => {
    // Each paper's contents load on their own, and once whichever came first
    // took the first pages. So the first paper is made to come last.
    const slow = { body: 3000, supplement: 1500, reading: 0, plain: 500 }
    await page.route(/\/(body|supplement|reading|plain)-lookup\.json/, async route => { await sleep(slow[/(\w+)-lookup/.exec(route.request().url())[1]]); await route.continue() })
    await open()
    await openContents()
    const all = Object.entries(SECTIONS).flatMap(([paper, names]) => names.map((name, number) => ({ paper, name, number })))
    if (!await until(async () => await entries().count() >= all.length)) {
      // Say which side lost them: what the server has for each paper just now.
      const served = await page.evaluate(async ({ project, papers }) => Promise.all(papers.map(async paper => {
        const response = await fetch(`/docs/${project}/${paper}-lookup.json`)
        const lines = response.ok ? Object.values((await response.json()).lines || {}) : []
        return `${paper}: HTTP ${response.status}, ${lines.filter(line => /\\section/.test(line.content || '')).length} sections`
      })), { project, papers: Object.keys(SECTIONS) })
      throw new Error(`the contents list only ${await entries().count()} of ${all.length} sections: ${(await entries().allInnerTexts()).join(', ')}. The server has ${served.join('; ')}`)
    }
    await page.unroute(/\/(body|supplement|reading|plain)-lookup\.json/)
    const problems = []
    // Out of order, so that no entry is already on screen when it is pressed.
    for (const { paper, name, number } of [...all.filter((_, i) => i % 2), ...all.filter((_, i) => !(i % 2)).reverse()]) {
      await openContents()
      await press(entries().getByText(name, { exact: true }).first())
      await sleep(400)
      await settle()
      const wrong = await landedOn(paper, number)
      if (wrong) problems.push(`“${name}” is on page ${number + 1} of ${paper}, but ${wrong}`)
    }
    return problems
  })

  const pressOffContents = async () => {
    // On a phone the contents cover all but a strip at the left.
    const { width, height } = contextOptions.viewport
    const at = { x: width * 0.1, y: height * 0.7 }
    if (await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.doc-panel'), at)) throw new Error('the contents covered the whole page, so there was nowhere to press')
    if (touch) await page.touchscreen.tap(at.x, at.y); else await page.mouse.click(at.x, at.y)
    return until(async () => await opener().count() > 0, 3000)
  }
  await step('pressing off the contents closes them', async () => {
    await openContents()
    const before = await view()
    const closed = await pressOffContents()
    await settle()
    return [...closed ? [] : ['they stayed open'], ...await view() === before ? [] : ['the page moved']]
  })

  // The Lean column is shown until you hide it, and then only its own button
  // should bring it back.
  const lean = () => page.locator('.paper-lean-toggle[aria-pressed]').first()
  const hideLean = async () => {
    if (!await until(async () => await lean().count(), 5000)) throw new Error('the paper has no Lean column, so this cannot see one open')
    if (await lean().getAttribute('aria-pressed') === 'true') { await press(lean()); await settle() }
  }
  const leanStaysHidden = async which => await lean().getAttribute('aria-pressed') === 'false' ? [] : [`pressing ${which.name} opened the Lean column`]

  /** Goes to the first page of the paper, where the references are. */
  const toReferences = async () => {
    await openContents()
    await press(entries().getByText('Tomatoes', { exact: true }).first())
    await sleep(400)
    if (!await opener().count()) await pressOffContents()
    await settle()
    const wrong = await landedOn('body', 0)
    if (wrong) throw new Error(`could not get to the page with the references: ${wrong}`)
  }
  const reference = which => paperReference(page, which)

  await step('a paper that states no page size keeps its whole page', async () => {
    await openContents()
    await press(entries().getByText('Shade', { exact: true }).first())
    await sleep(400)
    if (!await opener().count()) await pressOffContents()
    await settle()
    // Trimmed to its text, the page has no margins and every position on it is
    // out: the letter-size page of a plain article is 612 by 792 points.
    const size = await until(() => page.evaluate(() => {
      const drawn = document.querySelector('[data-shape-id$="plain-page-0"] .svg-page-content svg')?.viewBox.baseVal
      return drawn && { width: Math.round(drawn.width), height: Math.round(drawn.height) }
    }))
    if (!size) return ['its first page was never drawn']
    return size.width === 612 && size.height === 792 ? [] : [`its page is ${size.width} by ${size.height} points, not 612 by 792`]
  })

  // Nobody new has a viewer, and a phone never does.
  const goesThere = async (which, ready = async () => {}) => {
    await hideLean()
    await toReferences()
    await ready()
    const before = await view()
    await reference(which).waitFor({ state: 'visible' })
    await press(reference(which))
    if (!await until(async () => await view() !== before, 4000)) return [`pressing ${which.name} did nothing`]
    await sleep(400)
    await settle()
    const wrong = await landedOn(which.paper, which.at)
    if (wrong) return [`pressing ${which.name}: ${wrong}`]
    const problems = await leanStaysHidden(which)
    if (!await page.evaluate(headingShows, which)) problems.push(`pressing ${which.name} went to its page, but the heading isn’t in sight`)
    await press(page.locator('button[title="Back"]:visible').first())
    if (!await until(async () => await view() === before, 5000)) problems.push(`Back did not return from ${which.name} to where you were`)
    await settle()
    return problems
  }
  await step('with no viewer, a reference in a paper goes to its section, and Back returns', async () => [
    ...await goesThere(REFERENCES.own), ...await goesThere(REFERENCES.pdf),
  ])
  await step('with no viewer, a reference to a supplement goes there too', () => goesThere(REFERENCES.plain))

  // Somebody with a viewer beside the paper sees the section there, and the
  // paper stays where it is. A viewer less than half on the screen can't show
  // it, so then the paper goes there as if there were none.
  if (screen !== 'iphone') {
    await context.close()
    context = await browser.newContext(contextOptions)
    await asAPerson(context)
    page = await context.newPage()
    page.setDefaultTimeout(20_000)
    page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
    await page.goto(`${origin}/?project=${project}&name=reader&fleetLayout=both-margins`)
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
    const inViewer = () => page.evaluate(() => {
      const editor = window.__tldraw_editor__
      const shapes = editor.getCurrentPageShapes()
      const viewer = shapes.find(shape => shape.type === 'fleet-docview' && shape.props.deviceId === localStorage.getItem('tlda-device-id'))
      if (!viewer) return null
      const pages = shapes.filter(shape => shape.type === 'svg-page').sort((a, b) => a.props.pageIndex - b.props.pageIndex)
      return /([a-z]+)-page-(\d+)$/.exec(pages[viewer.props.page - 1]?.id || '')?.slice(1).join(' ') ?? 'something else'
    })
    /** Slides the view across, as a reader would, until this share of the viewer is on the screen. */
    const showViewer = async share => {
      const seen = () => page.evaluate(() => {
        const box = [...document.querySelectorAll('.fleet-hud-wrap .fleet-docview')].map(item => item.getBoundingClientRect()).find(({ width }) => width > 50)
        return box && { right: box.right, width: box.width, share: (Math.min(box.right, innerWidth) - Math.max(box.left, 0)) / box.width }
      })
      const now = await until(seen)
      if (!now) throw new Error('there was no viewer beside the paper')
      if (share === 1 && now.share > 0.99) return
      await page.evaluate(by => { const editor = window.__tldraw_editor__, { x, y, z } = editor.getCamera(); editor.setCamera({ x: x + by / z, y, z }) }, now.width * share + (share === 1 ? 4 : 0) - now.right)
      await settle()
      const got = (await seen()).share
      if (Math.abs(got - share) > 0.05) throw new Error(`wanted ${share} of the viewer on the screen and got ${got.toFixed(2)}`)
    }
    const showsThere = async which => {
      if (await until(inViewer) === null) throw new Error('there was no viewer beside the paper')
      await hideLean()
      await toReferences()
      await showViewer(1)
      const before = await view()
      const wanted = `${which.paper} ${which.at}`
      if (await inViewer() === wanted) throw new Error('the viewer was already showing that section, so a press would prove nothing')
      await reference(which).waitFor({ state: 'visible' })
      await press(reference(which))
      const shown = await until(async () => await inViewer() === wanted, 4000)
      await settle()
      if (shown && !await until(() => page.evaluate(headingShows, { ...which, inViewer: true }), 4000)) return [`pressing ${which.name} showed its page in the viewer, but the heading isn’t in sight`]
      return [...await leanStaysHidden(which), ...shown ? [] : [`pressing ${which.name} left the viewer showing ${await inViewer()}`], ...await view() === before ? [] : [`pressing ${which.name} moved the paper`]]
    }
    await step('with a viewer, a reference in a paper shows its section there', async () => [
      ...await showsThere(REFERENCES.own), ...await showsThere(REFERENCES.pdf),
    ])
    await step('with a viewer, a reference to a supplement shows there too', () => showsThere(REFERENCES.plain))
    await step('with a viewer, a reference to a paper with no stated page size shows its heading', () => showsThere(REFERENCES.unsized))
    await step('with a viewer mostly off the screen, a reference goes to its section, and Back returns', () => goesThere(REFERENCES.own, () => showViewer(0.3)))
  }

  // ---------------------------------------------------------------- previews

  const inChat = words => page.locator('.fleet-chat-log a:visible, .fleet-chat-log .chat-link:visible', { hasText: words }).first()
  // The chat stands left of the page, partly or wholly out of sight.
  const bringChatIn = async (link = 'shared.md') => {
    const chat = typeof link === 'string' ? inChat(link) : link
    await chat.waitFor({ state: 'attached' })
    for (let i = 0; i < 8; i++) {
      // A link that wraps is pressed on its first line, and all its lines together can be wider than a phone.
      const box = await chat.evaluate(link => { const { x, width } = link.getClientRects()[0] ?? {}; return width ? { x, width } : null })
      // Clear of the tools down the left side.
      if (box && box.x > 80 && box.x + box.width < contextOptions.viewport.width) return
      await page.evaluate(by => { const editor = window.__tldraw_editor__; const { x, y, z } = editor.getCamera(); editor.setCamera({ x: x + by / z, y, z }) }, box ? Math.min(120, 100 - box.x) : 120)
      await settle(300)
    }
    throw new Error('the chat with the links could not be brought onto the screen')
  }
  // The window a link's preview opens in, and what can be read in it.
  const preview = () => page.evaluate(() => {
    const window_ = [...document.querySelectorAll('.annotation-viewer')].find(item => item.getClientRects().length)
    if (!window_) return null
    const box = window_.getBoundingClientRect()
    const readable = []
    const look = (root, left, top, scale = 1) => {
      const words = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      for (let node = words.nextNode(); node; node = words.nextNode()) {
        if (!node.data.trim() || /^(STYLE|SCRIPT)$/.test(node.parentElement.tagName)) continue
        const at = node.parentElement.getBoundingClientRect()
        if (at.width && at.top * scale + top >= box.top - 2 && at.bottom * scale + top <= box.bottom + 2 && at.left * scale + left >= box.left - 2 && at.left * scale + left < box.right) readable.push(node.data)
      }
    }
    look(window_, 0, 0)
    for (const frame of window_.querySelectorAll('iframe')) {
      const at = frame.getBoundingClientRect()
      try { if (frame.contentDocument?.body) look(frame.contentDocument.body, at.left, at.top, at.width / frame.offsetWidth) } catch { /* another site's page */ }
    }
    return { pinned: window_.classList.contains('annotation-viewer--pinned'), box: [box.left, box.top, box.width, box.height].map(Math.round).join(), words: readable.join(' ').replace(/\s+/g, ' ') }
  })
  const closePreview = async () => {
    const button = page.locator('.annotation-viewer button[aria-label="Close viewer"]:visible')
    if (await button.count()) await press(button.first())
    return until(async () => await preview() === null, 3000)
  }
  const pressElsewhere = async () => {
    // On the paper, clear of the preview, the chat and the controls.
    const { width, height } = contextOptions.viewport
    const spots = [[width - 90, height * 0.3], [width - 90, height * 0.93], [width * 0.6, height - 25], [width * 0.6, 20]]
    const at = await page.evaluate(spots => spots.find(([x, y]) => { const hit = document.elementFromPoint(x, y); return hit && !hit.closest('.annotation-viewer, .fleet-shape, button, .doc-panel') }), spots)
    if (!at) throw new Error('there was nowhere clear of the preview to press')
    if (touch) await page.touchscreen.tap(...at); else await page.mouse.click(...at)
  }

  await step('a Markdown file someone shared opens at once, and stays as it opened', async () => {
    await bringChatIn()
    const pressed = Date.now()
    await press(inChat('shared.md'))
    const shown = await until(async () => (await preview())?.words.includes(SHARED.first), 20_000)
    const took = Date.now() - pressed
    if (!shown) return [`its text never appeared; the window showed “${(await preview())?.words.slice(0, 80) ?? 'nothing'}”`]
    const problems = took > 2000 ? [`it took ${(took / 1000).toFixed(1)} seconds to show its text`] : []
    // It once turned into another window with other controls when it was saved.
    const first = await preview()
    let gone = 0
    for (let i = 0; i < 60; i++) {
      const now = await preview()
      if (!now) { problems.push('the window closed by itself'); break }
      if (now.box !== first.box || now.pinned !== first.pinned) { problems.push('the window changed into another one'); break }
      if (!now.words.includes(SHARED.first)) gone += 100
      await sleep(100)
    }
    if (gone > 500) problems.push(`its text went away for ${gone} ms after it had been shown`)
    if (await preview() && !await closePreview()) problems.push('its × did not close it')
    return problems
  })

  await step('a link to a place in some notes opens the viewer there, never another panel', async () => {
    await closePreview()
    await bringChatIn()
    const panels = () => page.evaluate(() => window.__tldraw_editor__.getCurrentPageShapes().filter(shape => shape.type === 'fleet-docview')
      .map(({ id, props }) => ({ id, title: props.title })))
    const problems = [], open = await panels()
    if (open.length) {
      // With a panel open, the notes show in it.
      await bringChatIn('south bed'); await press(inChat('south bed'))
      if (!await until(async () => (await panels()).some(panel => panel.title === 'south bed'), 8000)) problems.push('the panel already open did not show the notes')
      await sleep(1500)
      if ((await panels()).length !== open.length) problems.push('a press made another panel')
      if (await preview()) problems.push('the viewer opened as well')
      await page.evaluate(ids => { window.__tldraw_editor__.deleteShapes(ids) }, (await panels()).map(panel => panel.id)); await sleep(500)
    }
    // The first again at the end: a page seen before has to go to its place too.
    for (const [link, words] of [['south bed', 'The south bed is in shade.'], ['north bed', 'North bed'], ['south bed', 'The south bed is in shade.']]) {
      await bringChatIn(link); await press(inChat(link))
      if (!await until(async () => (await preview())?.words.includes(words), 12_000)) problems.push(`pressing “${link}” showed ${await preview() ? `“${(await preview()).words.slice(0, 80)}”` : 'nothing'}`)
      else if (!(await preview()).pinned) problems.push(`the viewer for “${link}” was not pinned`)
      if (await preview() && !await closePreview()) problems.push('its × did not close it')
    }
    if ((await panels()).length) problems.push('a press made a document panel')
    return problems
  })

  await step('the eye beside a link to a project shows words you can read', async () => {
    await closePreview()
    await bringChatIn('the papers')
    await press(inChat('the papers').locator('xpath=preceding-sibling::*[1][contains(@class,"tlda-preview-eye")]'))
    await page.locator('.chip-hover-popover:visible').first().waitFor()
    const colors = await page.evaluate(() => {
      const box = document.querySelector('.chip-hover-popover'), words = box.querySelector('strong')
      const light = color => color.match(/[\d.]+/g).slice(0, 3).reduce((sum, value) => sum + Number(value), 0) / 3
      return { box: light(getComputedStyle(box).backgroundColor), words: light(getComputedStyle(words).color), text: words.textContent }
    })
    await page.keyboard.press('Escape'); await pressElsewhere()
    return Math.abs(colors.box - colors.words) > 90 ? [] : [`“${colors.text}” was drawn at ${Math.round(colors.words)} on ${Math.round(colors.box)}, of 255`]
  })

  await step('the eye shows what a link points at, and goes away when you leave it', async () => {
    await closePreview()
    await bringChatIn()
    const eye = inChat('the lemma').locator('xpath=preceding-sibling::*[1][contains(@class,"tlda-preview-eye")]')
    if (!await eye.count()) return ['the link to the lemma has no eye']
    await bringChatIn(eye)
    const problems = []
    const look = async () => {
      await press(eye)
      if (!await until(async () => /Lemma/.test((await preview())?.words ?? ''), 8000)) return `the eye showed ${await preview() ? `“${(await preview()).words.slice(0, 80)}”, not the lemma` : 'nothing'}`
      return null
    }
    const before = await view()
    const ways = [['pressing elsewhere', pressElsewhere], ['Escape', () => page.keyboard.press('Escape')]]
    if (!touch) ways.push(['moving the pointer away', () => page.mouse.move(contextOptions.viewport.width - 60, contextOptions.viewport.height * 0.95, { steps: 20 })])
    for (const [how, leave] of ways) {
      const wrong = await look()
      if (wrong) { problems.push(wrong); break }
      await leave()
      if (!await until(async () => await preview() === null, 3000)) { problems.push(`${how} did not close it`); await page.keyboard.press('Escape'); if (!await closePreview()) break }
    }
    if (await view() !== before) problems.push('the page moved')
    return problems
  })

  // Only with a mouse: the test WebKit can't scroll with a finger.
  if (!touch) await step('scrolling over a preview scrolls what is in it, and nothing else', async () => {
    const problems = []
    /** Where some words in the preview are, whether or not they are in view. */
    const wordsAt = words => page.evaluate(words => {
      const window_ = [...document.querySelectorAll('.annotation-viewer')].find(item => item.getClientRects().length)
      for (const [root, frame] of [[window_, null], ...[...window_?.querySelectorAll('iframe') ?? []].map(frame => [frame.contentDocument?.body, frame])]) {
        if (!root) continue
        const texts = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT)
        for (let node = texts.nextNode(); node; node = texts.nextNode()) {
          if (!node.data.replace(/\s+/g, '').includes(words.replace(/\s+/g, ''))) continue
          const at = node.parentElement.getBoundingClientRect(), outer = frame?.getBoundingClientRect(), scale = frame ? outer.width / frame.offsetWidth : 1
          if (at.width) return (outer?.top ?? 0) + at.top * scale
        }
      }
      return null
    }, words)
    const chatAt = () => page.evaluate(() => [...document.querySelectorAll('.fleet-chat-log')].map(log => log.scrollTop).join())
    for (const [what, open, words] of [
      ['a shared file', () => press(inChat('shared.md')), SHARED.first],
      ['a reference to a paper', () => press(inChat('the lemma').locator('xpath=preceding-sibling::*[1][contains(@class,"tlda-preview-eye")]')), 'Lemma'],
    ]) {
      await closePreview(); await bringChatIn(); await open()
      if (!await until(async () => (await preview())?.words.replace(/\s+/g, '').includes(words.replace(/\s+/g, '')), 15_000)) { problems.push(`the preview of ${what} never showed “${words}”`); continue }
      await sleep(1500)
      const [left, top, w, h] = (await preview()).box.split(',').map(Number)
      await page.mouse.move(left + w / 2, top + h / 2, { steps: 5 }); await sleep(600)
      for (const by of [80, -80]) {
        const [from, paper, chat] = [await wordsAt(words), await view(), await chatAt()]
        await page.mouse.wheel(0, by); await sleep(700)
        if (!await preview()) { problems.push(`scrolling over ${what} closed it`); break }
        const went = await wordsAt(words) - from
        if (Math.abs(went + by) > 20) problems.push(`scrolling ${by} px over ${what} moved it ${Math.round(-went)}`)
        if (await view() !== paper) problems.push(`scrolling over ${what} moved the page behind it`)
        if (await chatAt() !== chat) problems.push(`scrolling over ${what} scrolled the chat`)
      }
    }
    await closePreview(); await page.keyboard.press('Escape')
    return problems
  })

  if (screen !== 'iphone') await step('opening a previewed document brings your panels along', async () => {
    await closePreview()
    await bringChatIn()
    // Nothing has come to rest until it has been still for a while: panels have
    // arrived in the right place and then jumped.
    const before = await page.evaluate(measure)
    await press(inChat('shared.md'))
    const open = page.locator('.annotation-viewer button[aria-label="Open document"]:visible').first()
    await open.waitFor({ state: 'visible' })
    if (!await until(async () => (await preview())?.words.includes(SHARED.first), 8000)) throw new Error('the preview never showed the file')
    await press(open)
    if (!await until(async () => (await page.evaluate(measure)).document !== before.document, 10_000)) return ['pressing Open document did not go to it']
    await settle(2500)
    return compare(before, await page.evaluate(measure))
  })

  report.page([{ pageErrors, notes: [] }])
  await context.close()
}
