// Two people approve text of one paper. Each sees the other's green beside
// their own as it is made, and can only ever change their own.
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SCREENS } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const PROJECT = 'two-people'

export const id = 'ribbon'
export const title = 'What two people have approved stands side by side, and each changes only their own'
export const screens = ['laptop', 'ipad']
// Safari is what it is read in, at both sizes.
export const engine = 'webkit'
export const SETTINGS = { standard: { label: 'standard settings' } }

const PLANTS = ['Beans', 'Peas', 'Leeks', 'Beets', 'Chard', 'Kale', 'Garlic', 'Sorrel']
const paragraph = plant => `${plant} are sown in the long bed by the north wall once the ground has warmed. They are watered in the evening and thinned when they have four leaves. In a dry year they are covered with straw.`
const paper = (change = text => text) => change(String.raw`\documentclass{article}
\begin{document}
${PLANTS.map(paragraph).join('\n\n')}

\raggedright
The number of seeds we have in the two beds is
\[
N = a + b.
\]
We save half of them for spring.
\end{document}
`)

export async function prepare({ copy, dir }) {
  const checkout = join(dir, 'paper')
  mkdirSync(checkout, { recursive: true })
  const write = text => writeFileSync(join(checkout, 'paper.tex'), text)
  write(paper())
  for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-q', '-m', 'First draft']]) execFileSync('git', args, { cwd: checkout, env: copy.env })
  const record = async () => (await fetch(`${copy.origin}/api/projects/${PROJECT}`)).json()
  /** Runs `change` and waits for the build that follows it. */
  const built = async change => {
    const before = (await record().catch(() => null))?.lastBuild
    await change()
    for (const deadline = Date.now() + 60_000; Date.now() < deadline; await sleep(250)) {
      const now = await record()
      if (now.lastBuild !== before && !now.buildQueued && ['success', 'error', 'failed'].includes(now.buildStatus)) return now
    }
    throw new Error(`No build followed within a minute; its status is ${(await record()).buildStatus}`)
  }
  const first = await built(() => copy.cli(['project', 'link', PROJECT, 'paper.tex'], checkout))
  if (first.buildStatus !== 'success') throw new Error(`The paper did not build: ${first.buildStatus}`)
  return { project: PROJECT, write, built, close() {} }
}

// Runs in the page: the green in each stripe, on the canvas, and where the stripes are.
function painted() {
  const editor = window.__tldraw_editor__, ribbon = editor.getShape('shape:understanding-ribbon')
  const el = document.querySelector('[data-shape-id="shape:understanding-ribbon"] .tl-html-container')
  if (!el) return null
  const zoom = editor.getZoomLevel(), left = el.getBoundingClientRect().left
  const green = parts => [...parts].filter(part => part.style.opacity === '0.5').map(part => [part.style.top, part.style.height].map(parseFloat)).map(([top, height]) => [Math.round(ribbon.y + top), Math.round(ribbon.y + top + height)])
  const place = part => { const box = part.getBoundingClientRect(); return [(box.left - left) / zoom, box.width / zoom].map(n => Math.round(n * 10) / 10) }
  return { own: green(el.children), ownPlace: place(el.children[0]), others: [...el.querySelectorAll('[data-ribbon-stripe]')].map(stripe => ({ place: place(stripe), green: green(stripe.children) })) }
}

export async function run({ browser, browserOrigin, project, write, built, screen, report, only = '' }) {
  const people = []
  for (const name of ['ada', 'grace']) {
    const context = await browser.newContext(SCREENS[screen].context), page = await context.newPage(), pageErrors = []
    page.setDefaultTimeout(20_000)
    page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
    await page.goto(`${browserOrigin}/?project=${project}&name=${name}`)
    await page.waitForFunction(() => window.__tldaCameraRestoredAt && window.__tldraw_editor__?.getShape('shape:understanding-ribbon') && document.querySelector('.svg-page-content text'), null, { timeout: 60_000 })
    // Room for the margin, where the ribbon is.
    await page.evaluate(() => { const editor = window.__tldraw_editor__, zoom = 1; editor.setCamera({ x: 200, y: 20, z: zoom }, { force: true }) })
    people.push({ name, context, page, pageErrors })
  }
  const [ada, grace] = people
  await sleep(2500)

  // The baselines of the page's lines, on the canvas; a panel can hold a small copy of it. Each paragraph has three.
  const rows = await ada.page.evaluate(() => {
    const editor = window.__tldraw_editor__, found = new Set()
    for (const text of document.querySelectorAll('.svg-page-content :is(text, tspan)[y]')) {
      const { a, b, c, d, e, f } = text.getScreenCTM(), [x, y] = ['x', 'y'].map(name => parseFloat(text.getAttribute(name)) || 0)
      const at = editor.screenToPage({ x: a * x + c * y + e, y: b * x + d * y + f })
      if (at.x > 0) found.add(Math.round(at.y))
    }
    return [...found].sort((a, b) => a - b).filter((y, i, all) => !i || y - all[i - 1] > 4)
  })
  if (rows.length < 3 * PLANTS.length) throw new Error(`The paper is on ${rows.length} lines, not ${3 * PLANTS.length}`)
  const top = n => rows[3 * n] - 6, bottom = n => rows[3 * n + 2]
  /** What somebody sees once it has stopped changing. */
  const sees = async who => {
    let last = '', now = ''
    for (const end = Date.now() + 15_000; Date.now() < end; await sleep(400)) { now = JSON.stringify(await who.page.evaluate(painted)); if (now === last) break; last = now }
    return JSON.parse(now)
  }
  const point = (who, x, y) => who.page.evaluate(([x, y]) => { const { x: left, y: top } = window.__tldraw_editor__.pageToScreen({ x, y }); return [left, top] }, [x, y])
  /** A stroke on the canvas between two points, with a tool. */
  const stroke = async (who, tool, [x1, y1], [x2, y2]) => {
    await who.page.evaluate(tool => {
      const editor = window.__tldraw_editor__
      for (const style of editor.styleProps.highlight.keys()) if (style.id === 'tldraw:color') editor.setStyleForNextShapes(style, 'green')
      editor.setCurrentTool(tool)
    }, tool)
    await who.page.mouse.move(...await point(who, x1, y1)); await who.page.mouse.down()
    await who.page.mouse.move(...await point(who, x2, y2), { steps: 10 }); await who.page.mouse.up()
    await who.page.evaluate(() => { window.__tldraw_editor__.setCurrentTool('select') })
    await sleep(1200)
  }
  const covers = (green, n) => green.some(([from, to]) => from <= rows[3 * n] - 2 && to >= rows[3 * n + 2] - 4)
  const which = green => PLANTS.map((_, n) => n).filter(n => covers(green, n)).join()
  /** Problems with who has approved which paragraphs, as both of them see it. */
  const expect = async (adas, graces) => {
    const problems = []
    for (const [who, own, other] of [[ada, adas, graces], [grace, graces, adas]]) {
      const now = await sees(who)
      if (which(now.own) !== own.join()) problems.push(`${who.name} sees ${which(now.own) || 'nothing'} as their own, not ${own.join() || 'nothing'}`)
      if (now.ownPlace.join() !== '0,6') problems.push(`${who.name}'s own stripe is at ${now.ownPlace.join(' and is ')} wide, not at 0 and 6`)
      if (now.others.length !== 1) problems.push(`${who.name} sees ${now.others.length} other stripes`)
      else {
        const [{ place: [left, width], green }] = now.others
        if (which(green) !== other.join()) problems.push(`${who.name} sees ${which(green) || 'nothing'} as the other's, not ${other.join() || 'nothing'}`)
        if (left + width >= 0 || width >= 6) problems.push(`the other's stripe is ${width} wide at ${left}, not thinner and outside`)
      }
    }
    return problems
  }

  const step = async (name, body) => {
    if (!name.includes(only)) return
    const outcome = { name, places: [] }
    try {
      const problems = await body()
      outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) for (const who of people) await report.evidence(`${name} ${who.name}`, who, await who.page.evaluate(painted).catch(() => null))
    report.step(outcome)
  }

  await step('two people approve, and each sees the other’s stripe outside their own without a reload', async () => {
    await stroke(ada, 'highlight', [-3, top(0)], [-3, bottom(3)])
    await stroke(grace, 'highlight', [-3, top(1)], [-3, bottom(4)])
    return expect([0, 1, 2, 3], [1, 2, 3, 4])
  })
  await step('pointing at each stripe says whose it is and in which version', async () => {
    const problems = []
    for (const who of people) for (const [x, name] of [[-3, who.name], [-8.5, who === ada ? 'grace' : 'ada']]) {
      const [left, y] = await point(who, x, rows[4])
      await who.page.mouse.move(left + 0.5, y + 1); await who.page.mouse.move(left, y)
      const card = who.page.locator('[data-ribbon-hover]')
      const says = await card.waitFor({ timeout: 4000 }).then(() => card.innerText(), () => '')
      if (!says.includes(name) || !/version/.test(says)) problems.push(`at ${x} ${who.name} reads ${JSON.stringify(says)}, not ${name} and a version`)
      await who.page.mouse.move(700, 400); await sleep(200)
    }
    return problems
  })
  await step('erasing across both stripes takes away only your own', async () => {
    await stroke(grace, 'eraser', [-9, rows[6]], [-2, rows[8] - 7])
    return expect([0, 1, 2, 3], [1, 3, 4])
  })
  await step('highlighting on the other’s stripe adds only to your own', async () => {
    await stroke(ada, 'highlight', [-9, top(4)], [-3, bottom(5)])
    return expect([0, 1, 2, 3, 4, 5], [1, 3, 4])
  })
  await step('a rebuild that prints the same leaves both as they were', async () => {
    await built(() => write(paper(text => text.replace('Peas are', '% checked against the seed list\nPeas are'))))
    await sleep(1500)
    return expect([0, 1, 2, 3, 4, 5], [1, 3, 4])
  })
  await step('a changed paragraph loses both, and the rest of each stays', async () => {
    await built(() => write(paper(text => text.replace('Beets are sown', 'Beets are not sown'))))
    await sleep(1500)
    return expect([0, 1, 2, 4, 5], [1, 4])
  })
  await step('erasing an equation leaves its words green and erasing the words leaves the equation green', async () => {
    // With a ragged right margin, SyncTeX can tag the end of the words
    // with the display's source line too. Check the green beside each line.
    const first = 3 * PLANTS.length
    const lines = rows.slice(first, first + 3).map(y => y - 4)
    if (lines.length !== 3) return [`Expected words, an equation and more words, found baselines at ${lines.join(', ')}`]
    const [words, equation, after] = lines
    const problems = []
    const check = async (action, expected) => {
      const { own } = await sees(ada)
      const seen = lines.map(y => own.some(([a, b]) => a <= y && y <= b) ? 'green' : 'plain').join(' ')
      if (seen !== expected) problems.push(`${action} gave ${seen}, expected ${expected} beside words, equation, words`)
    }
    await stroke(ada, 'highlight', [-3, words], [-3, after])
    await check('marking the passage', 'green green green')
    await stroke(ada, 'eraser', [-3, equation - 1], [-3, equation + 1])
    await check('erasing the equation', 'green plain green')
    // Start the reverse check from a fully marked passage even if the first erasure failed.
    await stroke(ada, 'highlight', [-3, words], [-3, after])
    await check('marking the passage again', 'green green green')
    await stroke(ada, 'eraser', [-3, words - 1], [-3, words + 1])
    await check('erasing just the words', 'plain green green')
    return problems
  })
  report.page(people.map(({ pageErrors }) => ({ pageErrors, notes: [] })))
  for (const { context } of people) await context.close()
}
