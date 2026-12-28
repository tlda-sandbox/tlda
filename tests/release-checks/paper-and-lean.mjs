// A paper and its Lean stay lined up.
//
// The Lean column slides beside the paper. A theorem's link brings that
// theorem's Lean level with it, the grey bar moves the column by hand, and
// nothing else moves it.
import { createProject } from './app-copy.mjs'
import { openPeople } from './people.mjs'
import { changer, judge, watchWords } from './reading-holds-still.mjs'
import { SCREENS, findCanvas } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 10_000) => {
  const deadline = Date.now() + ms
  let last
  while (!(last = await check())) { if (Date.now() > deadline) return last; await sleep(100) }
  return last
}

export const id = 'lean'
export const title = 'A paper and its Lean stay lined up'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: { label: 'standard settings' } }

const PROJECT = 'paper-and-lean'
const TEXT = 'The north bed dried out faster than the south one, so I moved the hose and checked it again after lunch. '
const THINGS = ['beds', 'rows', 'pots', 'cans']
const paper = ({ above = '', later = '' } = {}) => `\\documentclass{article}\\usepackage[letterpaper,margin=1in]{geometry}\\newtheorem{theorem}{Theorem}\\begin{document}\n${THINGS.map((name, i) =>
  `\\section{About ${name}}\n${TEXT.repeat(5 + i * 2)}\n\n${name === 'rows' ? `${above}\n\n` : ''}\\begin{theorem}\\label{thm:${name}}Two ${name} and one more make three.\\end{theorem}\n${TEXT.repeat(8)}${name === 'cans' ? `\n\n${later}` : ''}\n`).join('\\newpage\n')}\\end{document}\n`
// Each marker stands right above the theorem it pairs with the paper's.
const lean = (extra = '') => `${THINGS.map(name => `/-- How many ${name} there were. -/\ndef count_${name} : Nat := 2\n`).join('\n')}\n${THINGS.map(name =>
  `-- ---- \\ref{thm:${name}} ----\ntheorem ${name}_add : count_${name} + 1 = 3 := by\n  rfl\n${name === 'rows' ? extra : ''}`).join('\n')}`

export async function prepare({ copy, appDir, dir }) {
  const files = { 'paper.tex': paper(), 'checks/Beds.lean': lean() }
  await createProject(copy.origin, { name: PROJECT, title: 'Paper and Lean', files: Object.entries(files), roots: ['paper.tex'] })
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  return { project: PROJECT, people, change: changer(copy, PROJECT, files), close: () => people.close() }
}

// Runs in the page: where a theorem's link, its words in the paper and its
// Lean statement are on screen, and where the bar and the column are.
function whereIs({ label, words }) {
  const editor = window.__checksCanvas()
  const { x, y, z } = editor.getCamera()
  const onPage = item => !item.closest('.fleet-docview, .fleet-shape, .annotation-viewer')
  const link = [...document.querySelectorAll(`.paper-lean-citation[data-label="${label}"]`)].find(onPage)
  const linkBox = link?.getBoundingClientRect()
  // How much of the link can be pressed, from its left end.
  let clear = 0
  while (linkBox && clear < linkBox.width - 2 && document.elementFromPoint(linkBox.x + clear + 1, linkBox.y + linkBox.height / 2) === link) clear += 2
  const squashed = words.replace(/\s+/g, '')
  const line = [...document.querySelectorAll('.tl-canvas .svg-page-content text')].filter(onPage).find(item => item.textContent.replace(/\s+/g, '').includes(squashed))
  const printed = line && new DOMPoint(Number(line.getAttribute('x')), Number(line.getAttribute('y'))).matrixTransform(line.getScreenCTM())
  let statement = null
  for (const frame of document.querySelectorAll('.tl-canvas iframe')) {
    if (!onPage(frame)) continue
    let block = null
    try { block = frame.contentDocument?.querySelector(`[data-lean-label="${label}"]`)?.closest('h3') } catch { continue }
    // The first code after the heading is the statement; what is above it is
    // the variables and notation in force.
    while (block && !block.matches('pre')) block = block.nextElementSibling
    if (!block) continue
    const box = frame.getBoundingClientRect(), scale = box.width / frame.offsetWidth, at = block.getBoundingClientRect()
    statement = { left: box.left + at.left * scale, top: box.top + at.top * scale, seen: getComputedStyle(frame).visibility !== 'hidden' }
  }
  const bar = editor.getCurrentPageShapes().find(shape => shape.id.startsWith('shape:paper-lean-handle-'))
  const paperTop = editor.pageToScreen({ x: 0, y: 0 })
  return {
    camera: { x: x * z, y: y * z, z }, zoom: z,
    link: linkBox && { left: linkBox.x, width: linkBox.width, clear, y: linkBox.y + linkBox.height / 2 },
    printed: printed && { x: printed.x, y: printed.y, right: line.getBoundingClientRect().right }, statement,
    bar: bar && { x: editor.pageToScreen({ x: bar.x, y: 0 }).x }, paperTop: { x: paperTop.x, y: paperTop.y },
  }
}

export async function run({ browser, browserOrigin: origin, project, change, screen, report, only = '', address = null, skip = [] }) {
  const { context: contextOptions, engine } = SCREENS[screen]
  const touch = engine === 'webkit'
  const context = await browser.newContext(contextOptions)
  await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
  await context.addInitScript(findCanvas)
  await context.addInitScript(`window.__checksWatch = ${JSON.stringify(watchWords.toString())}`)
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
  const press = async locator => { if (touch) await locator.tap(); else await locator.click() }
  const { width, height } = contextOptions.viewport
  const look = (name = 'rows') => page.evaluate(whereIs, { label: `thm:${name}`, words: `Two ${name} and one more` })
  const ready = async () => {
    await page.waitForFunction(published => window.__checksCanvas() && (published || window.__tldaCameraRestoredAt), !!address, { timeout: 60_000 }).catch(() => { throw new Error('the paper never opened') })
    if (!await until(async () => { const { bar, statement } = await look('beds'); return bar && statement }, 30_000)) throw new Error('the Lean column never appeared')
    await sleep(2000)
  }
  // Where the paper's left edge is when it first opens. It opens again where it
  // was left, which after a step that slid it across can be anywhere.
  let home = null
  /** Opens the paper again with the column where it starts out. */
  const afresh = async () => {
    await page.goto(address || `${origin}/?project=${project}&name=reader`)
    await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('tlda-paper-lean-offset:')).forEach(key => localStorage.removeItem(key)))
    await page.reload(); await ready()
    home ??= (await look('beds')).paperTop.x
  }
  const slide = (dx, dy) => page.evaluate(([dx, dy]) => { const editor = window.__checksCanvas(); const { x, y, z } = editor.getCamera(); editor.setCamera({ x: x + dx / z, y: y + dy / z, z }) }, [dx, dy])
  /** Brings a theorem to a third of the way down; `both` also puts the bar mid-screen, so paper and Lean both show. */
  const goTo = async (name, { both = false } = {}) => {
    const index = THINGS.indexOf(name)
    await page.evaluate(index => {
      const editor = window.__checksCanvas()
      const paper = editor.getCurrentPageShapes().find(shape => shape.type === 'svg-page' && shape.props.pageIndex === index)
      editor.setCamera({ ...editor.getCamera(), y: -editor.getShapePageBounds(paper.id).minY })
    }, index)
    const found = await until(async () => { const at = await look(name); return at.link && at.printed && at.statement && at }, 15_000)
    if (!found) {
      const at = await look(name)
      const missing = [['link', 'the link beside it'], ['printed', 'its words in the paper'], ['statement', 'its Lean']].filter(([part]) => !at[part]).map(([, what]) => what)
      throw new Error(`for the theorem about ${name}, ${missing.join(' and ')} never appeared`)
    }
    await slide(both ? width * 0.4 - found.bar.x : home - found.paperTop.x, height * 0.4 - found.link.y)
    await sleep(1000)
    return look(name)
  }
  const step = async (name, body) => {
    if (!name.includes(only) || skip.some(words => name.includes(words))) return
    const outcome = { name, places: [] }
    try {
      await afresh()
      const problems = await body()
      outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) await report.evidence(name, { page }, await page.evaluate(() => ({ words: window.__checksReading?.seen ?? null, column: window.__checksColumn?.seen ?? null })).catch(() => null))
    report.step(outcome)
  }
  /** How far the column went between two looks, measured against the paper. */
  const went = (from, to) => ({
    x: (to.statement.left - to.paperTop.x) - (from.statement.left - from.paperTop.x),
    y: (to.statement.top - to.paperTop.y) - (from.statement.top - from.paperTop.y),
  })
  const paperMoved = (from, to) => Math.abs(to.paperTop.y - from.paperTop.y) > 1.5 || Math.abs(to.paperTop.x - from.paperTop.x) > 1.5
  const off = (got, wanted, what) => Math.abs(got - wanted) > 4 ? [`${what} ${Math.round(got)} px, and not the ${Math.round(wanted)} px the bar was dragged`] : []

  // A real mouse on every screen, as with an iPad's trackpad. The app only
  // believes a release that comes from the browser, and WebKit on the check
  // machine can't be sent a finger that moves.
  const hold = async at => { pointer = at; await page.mouse.move(at.x, at.y); await page.mouse.down() }
  let pointer = null
  const drag = async to => { // at about the speed of a hand
    const from = pointer
    for (let part = 1; part <= 30; part++) { await page.mouse.move(from.x + (to.x - from.x) * part / 30, from.y + (to.y - from.y) * part / 30); await sleep(20) }
    pointer = to
  }
  const letGo = () => page.mouse.up()
  /** Moves the column down by hand, away from where it was. */
  const pullAway = async distance => {
    const before = await goTo('rows', { both: true })
    const from = { x: before.bar.x, y: height * 0.5 }
    await hold(from); await drag({ x: from.x, y: from.y + distance }); await letGo(); await sleep(1500)
    if (Math.abs(went(before, await look()).y - distance) > 4) throw new Error('the bar would not move the column out of the way first')
  }
  /** Records the column after every paint while `during` runs, against the paper. */
  const watchColumn = async (name, during) => {
    await page.evaluate(({ whereIs, name }) => {
      const look = (0, eval)(`(${whereIs})`)
      const state = window.__checksColumn = { on: true, seen: [] }
      const frame = () => {
        if (!state.on) return
        const { statement, paperTop } = look({ label: `thm:${name}`, words: `Two ${name} and one more` })
        state.seen.push({ at: performance.now(), ...statement?.seen ? { x: statement.left - paperTop.x, y: statement.top - paperTop.y } : { gone: true } })
        requestAnimationFrame(() => setTimeout(frame))
      }
      requestAnimationFrame(() => setTimeout(frame))
    }, { whereIs: whereIs.toString(), name })
    try { await during() } finally { await page.evaluate(() => { window.__checksColumn.on = false }) }
    return page.evaluate(() => window.__checksColumn.seen)
  }
  /** A column following a hand goes one way, and is there the whole time. */
  const followed = (frames, side, distance) => {
    const problems = []
    if (frames.some(frame => frame.gone)) problems.push('the Lean disappeared while the bar was dragged')
    const drawn = frames.filter(frame => !frame.gone)
    let furthest = 0, back = 0
    for (const frame of drawn) { const at = (frame[side] - drawn[0][side]) * Math.sign(distance); furthest = Math.max(furthest, at); back = Math.max(back, furthest - at) }
    if (back > 4) problems.push(`the column swung back ${Math.round(back)} px while the bar went one way`)
    if (furthest > Math.abs(distance) + 4) problems.push(`the column overshot by ${Math.round(furthest - Math.abs(distance))} px`)
    return problems
  }

  // Where there is no room to read the column, the notebook shows the Lean in a
  // window over the paper. Zoomed out, a laptop and an iPad have room.
  const zoomOut = () => page.evaluate(() => { const canvas = window.__checksCanvas(); canvas.setCamera({ ...canvas.getCamera(), z: 0.5 }) })
  if (address) await step('with no room for the Lean, its link shows it in a window, and nothing moves', async () => {
    const before = await goTo('rows')
    const at = [before.link.left + before.link.clear / 2, before.link.y]
    if (touch) await page.touchscreen.tap(...at); else await page.mouse.click(...at)
    const shows = () => page.evaluate(() => {
      const viewer = [...document.querySelectorAll('.annotation-viewer')].find(item => item.getBoundingClientRect().width)
      if (!viewer) return null
      const box = viewer.getBoundingClientRect()
      return [...viewer.querySelectorAll('iframe')].some(frame => {
        const found = [...frame.contentDocument?.querySelectorAll('pre') ?? []].find(item => item.textContent.includes('theorem rows_add'))
        if (!found) return false
        const outer = frame.getBoundingClientRect(), scale = outer.width / frame.offsetWidth, top = outer.top + found.getBoundingClientRect().top * scale
        return top >= box.top - 2 && top < box.bottom - 10
      })
    })
    if (!await until(shows)) return [await shows() === null ? 'nothing opened' : 'what opened didn’t show the theorem’s Lean']
    await sleep(1000)
    const after = await look(), moved = went(before, after)
    return [...Math.abs(moved.x) > 2 || Math.abs(moved.y) > 2 ? ['the Lean column moved'] : [], ...paperMoved(before, after) ? ['the paper moved'] : []]
  })
  if (!address || screen !== 'iphone') await step('a theorem’s Lean link brings its Lean level with it, and the paper stays put', async () => {
    const problems = []
    if (address) { await zoomOut(); await sleep(800) }
    for (const name of ['rows', 'pots']) {
      await pullAway(90)
      const before = await goTo(name)
      if (before.link.clear < 8) throw new Error('its link could not be pressed at all')
      const at = [before.link.left + before.link.clear / 2, before.link.y]
      if (touch) await page.touchscreen.tap(...at); else await page.mouse.click(...at)
      await sleep(3000)
      const after = await look(name)
      const say = problem => problems.push(`for the theorem about ${name}, ${problem}`)
      if (!after.link || !after.statement?.seen) { say('its Lean was not there'); continue }
      if (Math.abs(before.statement.top - before.link.y) < 20) throw new Error('its Lean was already level with it, so this proves nothing')
      if (Math.abs(after.statement.top - after.link.y) > 5) say(`its Lean came ${Math.round(Math.abs(after.statement.top - after.link.y))} px ${after.statement.top > after.link.y ? 'below' : 'above'} it`)
      if (Math.abs(after.paperTop.y - before.paperTop.y) > 1.5) say(`the paper moved ${Math.round(Math.abs(after.paperTop.y - before.paperTop.y))} px up or down`)
      if (after.link.left < 0 || after.link.left > width) say('it went off the side of the screen')
      // A phone has no room for both. There the app lines the Lean up out of
      // sight, so as not to move the paper.
      if (screen !== 'iphone' && (after.statement.left > width - 60 || after.statement.left < -60)) say('its Lean was off the side of the screen')
    }
    return problems
  })

  await step('the whole of a theorem’s Lean link can be pressed', async () => {
    const { link } = await goTo('rows')
    return link.clear < link.width - 4 ? [`only the first ${Math.round(link.clear)} px of its ${Math.round(link.width)} could be; the bar and the Lean column cover the rest`] : []
  })

  for (const [name, dx, dy] of [['down', 0, 160], ['sideways', Math.round(width * 0.2), 0]]) {
    await step(`dragging the bar ${name} moves the Lean with it, and it stays where you let go`, async () => {
      const before = await goTo('rows', { both: true })
      const from = { x: before.bar.x, y: height * 0.5 }
      const problems = []
      const frames = await watchColumn('rows', async () => {
        await hold(from); await drag({ x: from.x + dx, y: from.y + dy }); await sleep(300); await letGo(); await sleep(2500)
      })
      problems.push(...followed(frames, dx ? 'x' : 'y', dx || dy))
      const after = await look()
      const moved = went(before, after)
      problems.push(...off(dx ? moved.x : moved.y, dx || dy, 'the column went'))
      if (Math.abs(dx ? moved.y : moved.x) > 4) problems.push(`the column also went ${Math.round(Math.abs(dx ? moved.y : moved.x))} px ${dx ? 'up or down' : 'sideways'}`)
      if (paperMoved(before, after)) problems.push('the paper moved too')
      if (problems.length) return problems
      await page.reload(); await ready(); await goTo('rows', { both: true })
      const again = went(after, await look())
      if (Math.abs(again.x) > 4 || Math.abs(again.y) > 4) problems.push(`after a reload, the column was ${Math.round(Math.max(Math.abs(again.x), Math.abs(again.y)))} px from where it was left`)
      return problems
    })
  }

  let edit = 0
  /** Puts the column somewhere by hand, then watches the Lean while files change. */
  const throughRebuild = async (changed, arrives) => {
    await pullAway(60)
    const words = 'theorem rows_add'
    await page.evaluate(words => { (0, eval)(`(${window.__checksWatch})`)(words) }, words)
    await sleep(500)
    let arrived
    try { await change(changed); arrived = await until(arrives, 15_000); await sleep(3000) } finally { await page.evaluate(() => { window.__checksReading.on = false }) }
    const problems = judge(await page.evaluate(() => window.__checksReading.seen)).map(problem => problem.replace('what you were reading', 'the Lean'))
    if (!arrived) problems.push('the change never showed up')
    return problems
  }
  await step('the Lean stays put while the paper rebuilds', () => {
    const words = `Edit ${++edit} is here.`
    return throughRebuild({ 'paper.tex': paper({ later: words }) }, () => page.evaluate(words => [...document.querySelectorAll('.tl-canvas .svg-page-content')].some(item => item.textContent.replace(/\s+/g, '').includes(words)), words.replace(/\s+/g, '')))
  })
  await step('the Lean stays put while something below it in the same file changes', () => {
    const name = `more_rows_${++edit}`
    return throughRebuild({ 'checks/Beds.lean': lean(`\ntheorem ${name} : 1 + 1 = 2 := by\n  rfl\n`) }, () => page.evaluate(name => [...document.querySelectorAll('.tl-canvas iframe')].some(frame => { try { return frame.contentDocument.body.textContent.includes(name) } catch { return false } }), name))
  })

  await step('a rebuild while you drag the bar doesn’t cut the drag off', async () => {
    const before = await goTo('rows', { both: true })
    const from = { x: before.bar.x, y: height * 0.45 }
    const half = { x: from.x, y: from.y + 70 }, end = { x: from.x, y: from.y + 140 }
    const frames = await watchColumn('rows', async () => {
      await hold(from); await drag(half)
      await change({ 'paper.tex': paper({ later: `Edit ${++edit} is here.` }) })
      await sleep(3000)
      await drag(end)
      await letGo(); await sleep(2000)
    })
    return [...followed(frames, 'y', 140), ...off(went(before, await look()).y, 140, 'the column went')]
  })

  await step('a theorem’s Lean link moves with it when the paper changes', async () => {
    const before = await goTo('rows')
    const from = at => ({ x: (at.link.left - at.printed.right) / at.zoom, y: (at.link.y - at.printed.y) / at.zoom })
    await change({ 'paper.tex': paper({ above: `Edit ${++edit} is here. ${TEXT.repeat(4)}` }) })
    const moved = await until(async () => { const at = await look(); return at.printed && at.link && at.printed.y - at.paperTop.y > before.printed.y - before.paperTop.y + 20 * at.zoom && at }, 15_000)
    if (!moved) throw new Error('the theorem never moved down the page')
    await sleep(2000)
    const after = await look()
    const [was, now] = [from(before), from(after)]
    return [
      ...Math.abs(now.y - was.y) > 3 ? [`the link was left ${Math.round(Math.abs(now.y - was.y))} px ${now.y < was.y ? 'above' : 'below'} its theorem`] : [],
      ...Math.abs(now.x - was.x) > 3 ? [`the link went ${Math.round(Math.abs(now.x - was.x))} px sideways`] : [],
    ]
  })

  await step('hiding the Lean and showing it again puts it back where it was', async () => {
    await pullAway(60)
    const before = await look()
    const button = page.locator('.paper-lean-toggle:visible').first()
    await press(button)
    if (!await until(async () => !(await look()).statement?.seen)) return ['pressing the button didn’t hide the Lean']
    await press(button)
    if (!await until(async () => (await look()).statement?.seen)) return ['pressing it again didn’t bring the Lean back']
    await sleep(1500)
    const after = await look()
    const moved = went(before, after)
    return [...Math.abs(moved.x) > 2 || Math.abs(moved.y) > 2 ? [`it came back ${Math.round(Math.max(Math.abs(moved.x), Math.abs(moved.y)))} px from where it was`] : [], ...paperMoved(before, after) ? ['the paper moved'] : []]
  })

  // With the mouse on every screen: in the check machine's WebKit a tap inside
  // a frame gives no click, on any page.
  await step('pressing a name in the Lean shows its definition, and nothing moves', async () => {
    const before = await goTo('rows', { both: true })
    const name = page.frames().find(frame => /-p2\.html/.test(frame.url()))?.locator('pre .lean-def', { hasText: 'count_rows' }).first()
    if (!await name?.count()) return ['the name was not something to press']
    await name.click()
    const shows = () => page.evaluate(() => {
      const viewer = [...document.querySelectorAll('.annotation-viewer')].find(item => item.getBoundingClientRect().width)
      if (!viewer) return null
      const box = viewer.getBoundingClientRect()
      return [...viewer.querySelectorAll('iframe')].some(frame => {
        const found = [...frame.contentDocument?.querySelectorAll('pre') ?? []].find(item => item.textContent.includes('def count_rows'))
        if (!found) return false
        const outer = frame.getBoundingClientRect(), scale = outer.width / frame.offsetWidth, top = outer.top + found.getBoundingClientRect().top * scale
        return top >= box.top - 2 && top < box.bottom - 10
      })
    })
    if (!await until(shows)) return [await shows() === null ? 'nothing opened' : 'what opened didn’t show the definition']
    await sleep(1000)
    const after = await look(), moved = went(before, after)
    return [...Math.abs(moved.x) > 2 || Math.abs(moved.y) > 2 ? ['the Lean column moved'] : [], ...paperMoved(before, after) ? ['the paper moved'] : []]
  })

  report.page([{ pageErrors, notes: [] }])
  await context.close()
}
