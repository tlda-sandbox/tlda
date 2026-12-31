// Scrolling, pinching and a mouse's side buttons act on what is under the
// pointer, and on nothing else.
//
// On a touch screen, one finger scrolls a chat, two on the page move it and zoom
// it, and two on a panel move the panel.
//
// The side buttons (a Logitech Lift has two) turn panning on and off: with it
// on, moving the mouse moves what is under it.
import { createProject } from './app-copy.mjs'
import { writeHistory } from './chat-holds-still.mjs'
import { openPeople } from './people.mjs'
import { Reader, SCREENS } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export const id = 'scroll'
export const title = 'Scrolling, pinching and the side buttons act on what is under the pointer'
export const screens = ['laptop', 'ipad', 'iphone']
// The check's WebKit can't be given real fingers, and Chromium can. So here the
// iPad and iPhone are Chromium at their size, with a touch screen.
export const engine = 'chromium'
export const SETTINGS = { standard: { label: 'standard settings' } }

const TEXT = 'The north bed dried out faster than the south one, so I moved the hose and checked it again after lunch. '
// One sentence a line, so there is something to scroll in the source editor too.
const paragraphs = Array.from({ length: 14 }, () => `${TEXT.trim()}\n`.repeat(4)).join('\n')
const DOCUMENTS = {
  'a paper': ['scrolled-paper', 'main.tex', `\\documentclass{article}\\usepackage[letterpaper,margin=1in]{geometry}\\begin{document}\n${paragraphs}\n\\end{document}\n`],
  notes: ['scrolled-notes', 'main.md', `# Garden notes\n\n${paragraphs}\n`],
  'a deck': ['scrolled-deck', 'deck.qmd', `---\ntitle: "The garden"\nformat: revealjs\n---\n\n${[1, 2, 3, 4].map(number => `## Bed ${number}\n\n${TEXT.repeat(3)}\n`).join('\n')}`],
}

export async function prepare({ copy, appDir, dir }) {
  for (const [what, [name, file, text]] of Object.entries(DOCUMENTS)) await createProject(copy.origin, { name, title: `Scrolled: ${what}`, files: [[file, text]] })
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  // More agents than the agents panel has room for.
  for (let i = 0; i < 26; i++) await people.addAgent(`bed-${String(i + 1).padStart(2, '0')}`)
  await writeHistory(people)
  return { people, close: () => people.close() }
}

export async function run(options) {
  await (SCREENS[options.screen].context.hasTouch ? withFingers : withMouse)(options)
  if (options.screen === 'laptop') await standalonePages(options)
}

// A link in the front-page chat opens the rendered HTML itself. There is
// no canvas in that tab to receive a gesture the page hands to its parent.
async function standalonePages({ browser, origin, browserOrigin, screen, people, report, only = '' }) {
  const name = 'a page opened on its own from chat scrolls with the wheel'
  if (!name.includes(only)) return
  const outcome = { name, places: [] }
  const pages = ['notes', 'a deck']
  for (const what of pages) {
    const [project] = DOCUMENTS[what]
    const [page] = await fetch(`${origin}/docs/${project}/page-info.json`).then(response => response.json())
    // Use Reveal's scrolling view so even a deck of short slides has more
    // than a screenful. In that view the body is the scrolling element.
    const href = `/docs/${project}/${page.file}${what === 'a deck' ? '?view=scroll' : ''}`
    await people.helperSays(`${people.passage(1).text} [Open ${what}](${href})`)
  }
  const reader = await Reader.open({ browser, origin: browserOrigin, screen, seat: 'links', mode: 'normal', place: 'the front page' })
  try {
    for (const what of pages) {
      const problems = []
      const [tab] = await Promise.all([
        reader.context.waitForEvent('page', { timeout: 8000 }),
        reader.page.getByRole('link', { name: `Open ${what}`, exact: true }).click(),
      ])
      try {
        await tab.waitForLoadState('load')
        if (what === 'a deck') await tab.waitForFunction(() => window.Reveal?.isReady() && document.body.classList.contains('reveal-scroll'), null, { timeout: 8000 })
        const position = () => tab.evaluate(() => {
          const scroller = document.querySelector('body.reveal-scroll') || document.scrollingElement
          return { top: scroller.scrollTop, remaining: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop, snap: getComputedStyle(scroller).scrollSnapType }
        })
        // Reveal can snap a short scroll back to the current slide.
        const by = what === 'a deck' ? tab.viewportSize().height : 150
        const before = await position()
        if (before.remaining < by) problems.push(`only ${before.remaining} px available to scroll`)
        await tab.mouse.move(600, 400)
        await tab.mouse.wheel(0, by)
        await sleep(700)
        const moved = (await position()).top - before.top
        report.note(`${what} moved ${moved} px for a ${by} px wheel gesture (scroll snap ${before.snap})`)
        if (moved < 100) problems.push(`a ${by} px wheel gesture moved the page ${moved} px`)
        if (problems.length) await report.evidence(`${name} in ${what}`, { page: tab }, { before, moved })
        outcome.places.push({ where: what, problems, ok: !problems.length })
      } finally { await tab.close() }
    }
  } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
  finally { await reader.close() }
  outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
  report.step(outcome)
}

async function withFingers({ browser, browserOrigin: origin, screen, report, only = '' }) {
  const { width, height } = SCREENS[screen].context.viewport
  for (const [what, [project]] of Object.entries(DOCUMENTS)) {
    if (only && !FINGER_STEPS.some(name => `${name}, in ${what}`.includes(only))) continue
    const reader = await Reader.open({ browser, origin, project, screen, seat: project, mode: 'normal' })
    const { page, panel } = reader
    const line = await page.context().newCDPSession(page)
    const touch = (type, points) => line.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) })
    /** Fingers go down at `from`, slide to `to`, rest there and lift, so nothing is flung. */
    const slide = async (from, to, steps = 20) => {
      await touch('touchStart', from)
      for (let i = 1; i <= steps; i++) { await touch('touchMove', from.map(([x, y], k) => [x + (to[k][0] - x) * i / steps, y + (to[k][1] - y) * i / steps])); await sleep(16) }
      await sleep(250); await touch('touchEnd', []); await sleep(900)
    }
    const look = () => page.evaluate(() => {
      const { x, y, z } = window.__tldraw_editor__.getCamera(), box = window.__painted.panel()?.getBoundingClientRect()
      return { x: x * z, y: y * z, z, whole: visualViewport.scale, panel: box && [box.left, box.top], marks: window.__painted.visibleMarks() }
    })
    const slid = (before, after) => { // how far the words in the chat went
      const both = after.marks.flatMap(({ mark, top }) => { const was = before.marks.find(item => item.mark === mark); return was ? [top - was.top] : [] }).sort((a, b) => a - b)
      return both.length ? both[Math.floor(both.length / 2)] : NaN
    }
    const start = await page.evaluate(() => { const { x, y, z } = window.__tldraw_editor__.getCamera(); return { x, y, z } })
    const fresh = async () => { await page.evaluate(camera => { window.__tldraw_editor__.setCamera(camera) }, start); await sleep(700) }
    const step = async (name, body) => {
      const full = `${name}, in ${what}`
      if (!full.includes(only)) return
      const outcome = { name: full, places: [] }
      try {
        await fresh()
        const problems = await body()
        outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
      } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
      outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
      if (!outcome.ok) await report.evidence(full, reader, await look().catch(() => null))
      report.step(outcome)
    }
    const chat = [panel.x + panel.w / 2, panel.y + 260]
    // Below the chat on a phone, beside it on an iPad.
    const paper = screen === 'iphone' ? [width / 2, height - 75] : [width - 250, height / 2]

    await step(FINGER_STEPS[0], async () => {
      const problems = []
      await slide([chat], [[chat[0], chat[1] + 150]]); await slide([chat], [[chat[0], chat[1] + 150]])
      for (const by of [140, -140, 90, -90]) {
        const before = await look()
        // A drag's first few pixels go on telling it from a tap. After that the
        // words should go exactly as far as the finger.
        let y = chat[1]
        const to = async (end, steps) => { const from = y; for (let i = 1; i <= steps; i++) { y = from + (end - from) * i / steps; await touch('touchMove', [[chat[0], y]]); await sleep(16) } await sleep(250) }
        await touch('touchStart', [[chat[0], y]]); await to(chat[1] + Math.sign(by) * 50, 8)
        const dragging = await look(); await to(chat[1] + Math.sign(by) * 50 + by, 20); const after = await look()
        await touch('touchEnd', []); await sleep(900)
        const far = slid(dragging, after)
        if (Number.isNaN(far)) problems.push(`a finger moving ${by} px took every message off the screen`)
        else if (Math.abs(far - by) > 6) problems.push(`a finger moving ${Math.abs(by)} px ${by > 0 ? 'down' : 'up'} moved the messages ${Math.abs(Math.round(far))} px ${far > 0 ? 'down' : far < 0 ? 'up' : ''}`.trim())
        if (Math.hypot(after.x - before.x, after.y - before.y) > 2) problems.push('a finger on the chat moved the document')
      }
      return problems
    })

    await step(FINGER_STEPS[1], async () => {
      const problems = []
      for (const [dx, dy] of [[0, 60], [0, -60]]) {
        await fresh()
        const two = [[paper[0] - 45, paper[1]], [paper[0] + 45, paper[1]]], before = await look()
        await slide(two, two.map(([x, y]) => [x + dx, y + dy])); const after = await look()
        if (Math.abs(after.y - before.y - dy) > 20) problems.push(`two fingers moving ${dy} px moved the document ${Math.round(after.y - before.y)} px`)
        if (Math.abs(after.z / before.z - 1) > 0.05) problems.push(`two fingers moving together zoomed the document to ${after.z.toFixed(2)}`)
        if (Math.abs(slid(before, after)) > 2) problems.push('two fingers on the document scrolled the chat')
      }
      return problems
    })

    await step(FINGER_STEPS[2], async () => {
      const problems = []
      for (const [from, to] of [[35, 70], [70, 35]]) {
        await fresh()
        const pair = apart => [[paper[0] - apart, paper[1]], [paper[0] + apart, paper[1]]]
        const under = () => page.evaluate(([x, y]) => { const point = window.__tldraw_editor__.screenToPage({ x, y }); return [point.x, point.y] }, paper)
        const [before, place] = [await look(), await under()]
        await slide(pair(from), pair(to)); const [after, now] = [await look(), await under()]
        const wanted = to / from, got = after.z / before.z
        if (Math.abs(Math.log(got / wanted)) > 0.25) problems.push(`fingers going from ${from * 2} to ${to * 2} px apart zoomed the document ${got.toFixed(2)} times`)
        const off = Math.hypot(now[0] - place[0], now[1] - place[1]) * after.z
        if (off > 15) problems.push(`the place between the fingers went ${Math.round(off)} px away`)
        if (Math.abs(after.whole - 1) > 0.01) problems.push('the whole app was zoomed, not the document')
      }
      return problems
    })

    if (screen !== 'iphone') await step(FINGER_STEPS[3], async () => {
      const two = [[chat[0] - 45, chat[1]], [chat[0] + 45, chat[1]]], before = await look()
      await slide(two, two.map(([x, y]) => [x + 50, y + 40])); const after = await look()
      const problems = [], went = [after.panel[0] - before.panel[0], after.panel[1] - before.panel[1]].map(Math.round)
      if (Math.abs(went[0] - 50) > 20 || Math.abs(went[1] - 40) > 20) problems.push(`two fingers on the chat moving 50 px across and 40 down moved it ${went[0]} and ${went[1]}`)
      if (Math.hypot(after.x - before.x, after.y - before.y) > 2) problems.push('two fingers on the chat moved the document')
      return problems
    })

    report.page([reader])
    await reader.context.close()
  }
}

async function withMouse({ browser, browserOrigin: origin, screen, report, only = '' }) {
  const { width, height } = SCREENS[screen].context.viewport
  for (const [what, [project]] of Object.entries(DOCUMENTS)) {
    if (only && !STEPS.some(name => `${name}, in ${what}`.includes(only))) continue
    const reader = await Reader.open({ browser, origin, project, screen, seat: project, mode: 'normal' })
    const { page } = reader
    const browserLine = await page.context().newCDPSession(page)

    // Puts a panel at the right, from the toolbar, as a person takes one.
    const open = async (label, kind, panelWidth) => {
      await page.locator('.fleet-shapes-btn').click()
      const item = await page.locator('.fleet-shapes-palette button', { hasText: new RegExp(`^${label}$`) }).boundingBox()
      await page.mouse.move(item.x + 10, item.y + 8); await page.mouse.down()
      await page.mouse.move(item.x + 60, item.y + 40, { steps: 4 }); await page.mouse.move(width - panelWidth / 2 - 20, 330, { steps: 6 }); await sleep(200)
      await page.mouse.up(); await sleep(2500)
      // Others can be parked off screen, so mark the one that isn't.
      if (!await page.evaluate(kind => {
        document.querySelector('[data-checks-panel]')?.removeAttribute('data-checks-panel')
        const shown = [...document.querySelectorAll(`.fleet-hud [data-shape-type="${kind}"], .fleet-hud .${kind}-shape`)].find(panel => { const box = panel.getBoundingClientRect(); return box.width && box.left > 0 && box.right <= innerWidth + 1 })
        if (shown) shown.dataset.checksPanel = ''
        return !!shown
      }, kind)) throw new Error(`the ${label} panel didn’t open on screen`)
      return page.locator('[data-checks-panel]')
    }
    const agents = await open('Agents', 'fleet-agents', 400)
    // It remembers this from one document to the next.
    const showAll = agents.locator('.fleet-agents-scope-btn', { hasText: 'Show all' }).first()
    if (await showAll.count()) await showAll.click()
    await agents.locator('.fleet-agents-row').nth(20).waitFor({ state: 'attached' }); await sleep(1000)

    const look = () => page.evaluate(() => {
      const camera = window.__tldraw_editor__.getCamera()
      const list = [...document.querySelectorAll('[data-checks-panel] *')].filter(part => /auto|scroll/.test(getComputedStyle(part).overflowY) && part.scrollHeight > part.clientHeight + 40)
      return {
        document: [camera.x, camera.y], zoom: camera.z, panning: document.body.classList.contains('tlda-pan-mode'),
        chat: Object.fromEntries(window.__painted.visibleMarks().map(({ mark, top }) => [mark, top])), panel: list[0]?.scrollTop ?? null,
      }
    })
    let beside = 'agents list' // what is in the panel at the right
    const moved = (before, after) => [
      ...(Math.hypot(after.document[0] - before.document[0], after.document[1] - before.document[1]) > 2 || Math.abs(after.zoom - before.zoom) > 0.005 ? ['document'] : []),
      ...(Object.entries(after.chat).some(([mark, top]) => mark in before.chat && Math.abs(before.chat[mark] - top) > 2) || !Object.keys(after.chat).some(mark => mark in before.chat) ? ['chat'] : []),
      ...(Math.abs(after.panel - before.panel) > 2 ? [beside] : []),
    ]
    const middle = async locator => { const box = await locator.boundingBox(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 } }
    const panel = reader.panel
    const SPOTS = {
      chat: { x: panel.x + panel.w / 2, y: panel.y + 260 }, 'agents list': await middle(agents), document: { x: 780, y: 520 }, 'blank canvas': { x: width - 90, y: height - 110 },
      toolbar: await middle(page.locator('.fleet-shapes-btn')),
    }
    // What should move there.
    const others = { 'blank canvas': 'document', toolbar: null }
    const belongs = spot => spot in others ? others[spot] : spot
    // Everything back where it was, so one surprise doesn't spoil what comes after.
    const start = await page.evaluate(() => { const { x, y, z } = window.__tldraw_editor__.getCamera(); return { x, y, z } })
    const fresh = async () => { await page.evaluate(camera => { window.__tldraw_editor__.setCamera(camera) }, start); await sleep(500) }
    const go = async (spot, dy = 0) => { const at = SPOTS[spot]; await page.mouse.move(at.x, at.y + dy, { steps: 4 }); return at }
    const wrong = (doing, spot, was) => {
      const want = belongs(spot), problems = []
      if (want && !was.includes(want)) problems.push(`${doing} over the ${spot} didn’t move the ${want}`)
      for (const other of was) if (other !== want) problems.push(`${doing} over the ${spot} moved the ${other}`)
      return problems
    }

    const step = async (name, body) => {
      const full = `${name}, in ${what}`
      if (!full.includes(only)) return
      const outcome = { name: full, places: [] }
      try {
        const problems = await body()
        outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
      } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
      outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
      if (!outcome.ok) await report.evidence(full, reader, await look().catch(() => null))
      report.step(outcome)
      if (await page.evaluate(() => document.body.classList.contains('tlda-pan-mode'))) { await go('blank canvas'); await side(SPOTS['blank canvas']) }
    }
    // Off the end of the chat, so it can go either way.
    await go('chat'); await page.mouse.wheel(0, -900); await sleep(1500)

    await step(STEPS[0], async () => {
      const problems = []
      // Round and round, because a scroll once stayed with the page it came from.
      for (const spot of ['chat', 'document', 'chat', 'blank canvas', 'agents list', 'document', 'agents list', 'chat']) for (const way of [-1, 1]) {
        await go(spot); await sleep(600)
        // From the top, a list can only go down.
        const by = (spot === 'agents list' ? -1 : 1) * way * 120
        const before = await look(); await page.mouse.wheel(0, by); await sleep(500)
        problems.push(...wrong('scrolling', spot, moved(before, await look())))
      }
      return [...new Set(problems)]
    })

    await step(STEPS[1], async () => {
      const problems = []
      for (const spot of ['document', 'blank canvas']) for (const way of [-1, 1]) {
        await fresh()
        const at = await go(spot); await sleep(600)
        const under = () => page.evaluate(({ x, y }) => { const point = window.__tldraw_editor__.screenToPage({ x, y }); return [point.x, point.y] }, at)
        const [before, place] = [await look(), await under()]
        await page.keyboard.down('Control')
        for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, way * 5); await sleep(16) }
        await page.keyboard.up('Control'); await sleep(500)
        const [after, now] = [await look(), await under()]
        const slid = Math.hypot(now[0] - place[0], now[1] - place[1]) * after.zoom
        if (way * (before.zoom - after.zoom) < 0.05) problems.push(`pinching ${way < 0 ? 'out' : 'in'} over the ${spot} left the zoom at ${after.zoom.toFixed(2)}`)
        else if (slid > 3) problems.push(`pinching over the ${spot} moved what was under the pointer ${Math.round(slid)} px away`)
        for (const other of moved(before, after)) if (other !== 'document') problems.push(`pinching over the ${spot} moved the ${other}`)
      }
      return problems
    })

    await step(STEPS[2], async () => {
      const problems = []
      const panning = async () => (await look()).panning
      for (const button of ['forward', 'back']) for (const spot of Object.keys(SPOTS)) for (let time = 1; time <= 2; time++) {
        await fresh()
        const at = await go(spot); await sleep(300)
        if (await panning()) throw new Error(`panning was already on before pressing over the ${spot}`)
        const claimed = await side(at, button); await sleep(300)
        if (!claimed) problems.push(`pressing ${button} over the ${spot} was left for the browser, which would go to another page`)
        if (!await panning()) { problems.push(`pressing ${button} over the ${spot} didn’t turn panning on`); continue }
        await side(at, button); await sleep(300)
        if (await panning()) { problems.push(`pressing ${button} again over the ${spot} didn’t turn panning off`); await go('blank canvas'); await side(SPOTS['blank canvas']) }
      }
      await fresh()
      for (const spot of ['document', 'blank canvas']) {
        const at = await go(spot); await page.mouse.click(at.x, at.y); await sleep(300)
        if (await panning()) problems.push(`an ordinary click on the ${spot} turned panning on`)
      }
      return [...new Set(problems)]
    })

    await step(STEPS[3], async () => {
      const problems = []
      for (const spot of ['document', 'chat', 'agents list', 'blank canvas']) {
        await fresh()
        const at = await go(spot, 20); await sleep(300)
        // Off the top of the list, so there is somewhere to go.
        if (spot === 'agents list' && (await look()).panel < 100) { await page.mouse.wheel(0, 150); await sleep(700) }
        await side({ x: at.x, y: at.y + 20 }); await sleep(300)
        const before = await look(); await go(spot, -20); await sleep(300)
        problems.push(...wrong('moving the mouse with panning on', spot, moved(before, await look())))
        const still = await look(); await sleep(700)
        if (moved(still, await look()).length) problems.push(`over the ${spot}, something went on moving with the mouse still`)
        await side({ x: at.x, y: at.y - 20 }); await sleep(300)
        const off = await look(); await go(spot, 20); await sleep(300)
        if (moved(off, await look()).length) problems.push(`over the ${spot}, moving the mouse still moved the ${moved(off, await look()).join(' and the ')} with panning off`)
      }
      return problems
    })

    await step(STEPS[5], async () => {
      await fresh(); await go('chat')
      const problems = []
      // A pixel at a time, as a trackpad does under a slow finger.
      for (const way of [-1, 1, -1]) {
        await sleep(700); const before = await look()
        for (let i = 0; i < 60; i++) { await page.mouse.wheel(0, way); await sleep(16) }
        await sleep(700); const after = await look()
        const both = Object.keys(after.chat).filter(mark => mark in before.chat).map(mark => after.chat[mark] - before.chat[mark]).sort((a, b) => a - b)
        const far = -way * both[Math.floor(both.length / 2)]
        if (!(Math.abs(far - 60) <= 6)) problems.push(`scrolling ${way < 0 ? 'back' : 'on'} 60 px slowly moved the messages ${Math.round(far)} px`)
      }
      return [...new Set(problems)]
    })

    await step(STEPS[4], async () => {
      await fresh()
      await page.evaluate(() => { const editor = window.__tldraw_editor__; editor.deleteShapes(editor.getCurrentPageShapes().filter(shape => shape.type === 'fleet-agents').map(shape => shape.id)) }); await sleep(500)
      SPOTS['source editor'] = await middle(await open('Editor', 'fleet-source-editor', 560))
      beside = 'source editor'; await sleep(2500)
      if ((await look()).panel === null) throw new Error('the source editor had nothing to scroll')
      const problems = []
      for (const by of [240, -120]) {
        await go('chat'); await go('source editor'); await sleep(600)
        const before = await look(); await page.mouse.wheel(0, by); await sleep(500)
        problems.push(...wrong('scrolling', 'source editor', moved(before, await look())))
      }
      const at = await go('source editor', 20); await sleep(300)
      await side({ x: at.x, y: at.y + 20 }); await sleep(300)
      const before = await look(); await go('source editor', -20); await sleep(300)
      problems.push(...wrong('moving the mouse with panning on', 'source editor', moved(before, await look())))
      return [...new Set(problems)]
    })

    // The Lift has a back and a forward button, and the app takes either. A back
    // press made through the browser leaves even a page that claims it, so this
    // one is made in the page, inside the document's own frame if it has one.
    // Returns whether the app claimed the press.
    async function side({ x, y }, button = 'forward') {
      if (button === 'forward') {
        await page.evaluate(() => {
          window.__checksClaimed = null
          window.addEventListener('auxclick', event => setTimeout(() => { window.__checksClaimed = event.defaultPrevented }), { capture: true, once: true })
        })
        for (const type of ['mousePressed', 'mouseReleased']) await browserLine.send('Input.dispatchMouseEvent', { type, x, y, button, buttons: type === 'mousePressed' ? 16 : 0, clickCount: 1 })
        // A press inside a frame isn't seen out here; pressing back looks there.
        return await page.evaluate(() => window.__checksClaimed) !== false
      }
      return page.evaluate(({ x, y }) => {
        let root = document, target = root.elementFromPoint(x, y)
        while (target?.tagName === 'IFRAME' && target.contentDocument) {
          const box = target.getBoundingClientRect(), scale = box.width / target.offsetWidth || 1
          ;[x, y, root] = [(x - box.left) / scale, (y - box.top) / scale, target.contentDocument]
          target = root.elementFromPoint(x, y) || root.documentElement
        }
        const view = root.defaultView, common = { bubbles: true, cancelable: true, composed: true, view, clientX: x, clientY: y, button: 3 }
        const send = (Kind, type, buttons) => !target.dispatchEvent(new view[Kind](type, { ...common, buttons, ...(Kind === 'PointerEvent' ? { pointerId: 1, pointerType: 'mouse', isPrimary: true } : {}) }))
        if (!send('PointerEvent', 'pointerdown', 8)) send('MouseEvent', 'mousedown', 8)
        send('PointerEvent', 'pointerup', 0)
        const claims = [send('MouseEvent', 'mouseup', 0), send('MouseEvent', 'auxclick', 0)]
        return claims.every(Boolean)
      }, { x, y })
    }

    report.page([reader])
    await reader.context.close()
  }
}

const STEPS = [
  'scrolling moves what is under the pointer and nothing else',
  'pinching on a trackpad zooms about the pointer',
  'one press of a side button turns panning on and another turns it off, wherever the pointer is',
  'with panning on, moving the mouse moves what is under it and nothing else',
  'scrolling and panning over the source editor move only the editor',
  'scrolling a chat slowly moves it as far as you scroll',
]

const FINGER_STEPS = [
  'one finger on a chat moves the messages with it and nothing else',
  'two fingers on the document move it and nothing else',
  'spreading and pinching two fingers zooms the document about them',
  'two fingers on a panel move the panel and nothing else',
]
