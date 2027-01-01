// Panels don't crash, and the message box doesn't flicker or vanish.
//
// The crashes here all happened to somebody: an agent's screenshot, a tall card
// folding in the Inbox or in a background tab, a tall message shrinking. The
// app shows a crash as an error screen over everything.
import { createDocument, saveSettings } from './app-copy.mjs'
import { dragInPage } from './chat-does-what-you-ask.mjs'
import { SETTINGS as CHAT_SETTINGS, compactPrefs, writeHistory } from './chat-holds-still.mjs'
import { HELPER, openPeople, OTHER_HELPER, READER } from './people.mjs'
import { Reader } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 10_000) => {
  const deadline = Date.now() + ms
  let last
  while (!(last = await check())) { if (Date.now() > deadline) return last; await sleep(100) }
  return last
}

export const id = 'panels'
export const title = 'Panels don’t crash, and the message box doesn’t flicker or vanish'
export const screens = ['laptop', 'ipad', 'iphone']
// Cards fold themselves sooner than anyone would choose, so nobody waits a
// minute for each. Every activity card has to show for there to be one to fold.
export const SETTINGS = {
  changed: { ...CHAT_SETTINGS.changed, mode: 'normal', autoFoldSeconds: 15, prefs: { ...CHAT_SETTINGS.changed.prefs, 'activity-auto-fold-seconds': 15 } },
}

export async function prepare({ copy, appDir, dir, settings }) {
  const project = await createDocument(copy.origin)
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  await saveSettings(copy.origin, READER.id, { ...SETTINGS[settings].prefs, 'fleet-agents-default-scope': 'all' })
  await writeHistory(people)
  const theirs = { said: people.passage(), wrote: people.passage(), ran: 'inspect-hives --all' }
  await people.otherWorks({ said: theirs.said.text, wrote: theirs.wrote.text, ran: theirs.ran })
  return { project, people, theirs, close: () => people.close() }
}

// Runs in the page: looks at the message box after every paint, against the
// panel it sits in, and keeps each way it looked and for how long.
function watchBox() {
  const seen = []
  const watch = window.__checksBox = { on: true, seen, frames: 0 }
  const look = () => {
    if (!watch.on) return
    const panel = [...document.querySelectorAll(`[data-shape-id="${window.__checksPanel.id}"]`)].find(item => item.querySelector('.fleet-chat-log'))
    const box = panel?.querySelector('.fleet-chat-input-area')
    const field = box?.querySelector('textarea')
    let now = 'gone'
    if (box && field) {
      const [outer, inner, words] = [panel, box, field].map(item => item.getBoundingClientRect())
      let seeThrough = 1
      for (let item = field; item && item !== document.body; item = item.parentElement) {
        const style = getComputedStyle(item)
        if (style.visibility === 'hidden') seeThrough = 0
        seeThrough *= Number(style.opacity)
      }
      const hit = document.elementFromPoint(words.left + words.width / 2, words.top + words.height / 2)
      if (inner.width < 1 || inner.height < 1 || words.height < 1 || seeThrough < 0.05) now = 'hidden'
      else if (!box.contains(hit)) now = `covered by ${hit?.className || hit?.tagName}`
      else now = JSON.stringify({ left: Math.round(inner.left - outer.left), up: Math.round(outer.bottom - inner.bottom), width: Math.round(inner.width), height: Math.round(inner.height) })
    }
    const at = performance.now()
    watch.frames++
    if (seen.at(-1)?.now !== now) { if (seen.length) seen.at(-1).until = at; seen.push({ now, at }) }
    watch.last = at
    requestAnimationFrame(() => setTimeout(look))
  }
  requestAnimationFrame(() => setTimeout(look))
}

/** What was wrong with the box in a recording. `grows` is for a step that types. */
function judgeBox({ seen, frames, last }, { grows = false } = {}) {
  if (frames < 10) return [`only ${frames} frames were looked at, too few to judge`]
  const problems = []
  const lasted = item => Math.round((item.until ?? last) - item.at)
  for (const item of seen) if (!item.now.startsWith('{')) problems.push(`the message box was ${item.now} for ${lasted(item)} ms`)
  const places = seen.filter(item => item.now.startsWith('{')).map(item => ({ ...JSON.parse(item.now), ms: lasted(item) }))
  const first = places[0]
  for (const [side, name] of [['left', 'sideways'], ['up', 'up or down'], ['width', 'wider or narrower'], ...grows ? [] : [['height', 'taller or shorter']]]) {
    const most = Math.max(0, ...places.map(place => Math.abs(place[side] - first[side])))
    if (most > 1) problems.push(`the message box went ${most} px ${name}`)
  }
  return problems
}

// Runs in the page before anything else. No browser here can really put a tab in
// the background, so this gives the page what it would see there: it is told it
// is hidden, and gets no size reports until it is back. A busy page gets its
// size reports late too, without being hidden.
function slowerPage() {
  let late = false
  const kept = new Map()
  const Native = window.ResizeObserver
  window.ResizeObserver = class extends Native {
    constructor(report) {
      super((entries, observer) => {
        if (!late) return report(entries, observer)
        const waiting = kept.get(observer) || { report, entries: new Map() }
        for (const entry of entries) waiting.entries.set(entry.target, entry)
        kept.set(observer, waiting)
      })
    }
  }
  window.__checksBusy = value => {
    late = value
    if (late) return
    for (const [observer, { report, entries }] of kept) report([...entries.values()], observer)
    kept.clear()
  }
  window.__checksHide = hidden => {
    // Leave real navigation alone. Reporting “visible” during pagehide makes
    // the app check for a new build as the old document is being torn down.
    if (hidden) {
      late = true
      Object.defineProperty(document, 'hidden', { configurable: true, value: true })
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    } else {
      delete document.hidden
      delete document.visibilityState
    }
    document.dispatchEvent(new Event('visibilitychange'))
    if (!hidden) window.__checksBusy(false)
  }
}

export async function run({ browser, origin: server, browserOrigin: origin, project, screen, settings, people, theirs, report, only = '' }) {
  const { mode, autoFoldSeconds } = SETTINGS[settings]
  const reader = await Reader.open({ browser, origin, project, screen, seat: 'one', mode, before: slowerPage })
  const { page, touch } = reader
  const phone = screen === 'iphone'
  const field = page.locator('.fleet-chat-shape:visible textarea').last()
  const target = page.locator('.fleet-chat-send-hint:visible, .conv-send-btn:visible').first()
  const captures = []
  page.on('console', message => { if (message.text().includes('[ScreenshotCapture]')) captures.push(message.text().slice(0, 200)) })
  const press = async locator => { if (touch) await locator.tap(); else await locator.click() }

  /** What the app says when a panel has crashed, or null. */
  const crash = () => page.evaluate(() => {
    const over = document.querySelector('.ErrorScreen')
    if (over) return over.innerText.replace(/\s+/g, ' ').slice(0, 220)
    return document.body.innerText.match(/^(fleet|mini)-[\w-]+: error$/m)?.[0] ?? null
  })
  const step = async (name, body) => {
    if (!name.includes(only)) return
    reader.doing = name
    const outcome = { name, places: [] }
    let problems = []
    try { problems = await body() } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 1500) }
    const crashed = await crash().catch(() => null)
    // Whatever else went wrong went wrong because of the crash.
    if (crashed) { delete outcome.error; problems = [`the app crashed: “${crashed}”`] }
    outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
    outcome.ok = !outcome.error && !problems.length
    if (!outcome.ok) await report.evidence(name, reader, await page.evaluate(() => window.__checksBox ?? null).catch(() => null))
    report.step(outcome)
    try { if (crashed) throw new Error(crashed); await reader.toNewest() } catch { await reader.load() }
  }
  const watchTheBox = async (during, options) => {
    await page.evaluate(watchBox)
    try { await during(); await sleep(600) } finally { await page.evaluate(() => { window.__checksBox.on = false }) }
    return judgeBox(await page.evaluate(() => window.__checksBox), options)
  }
  const pointAt = agent => page.evaluate(agent => {
    window.__tldraw_editor__.updateShape({ id: window.__checksPanel.id, type: 'fleet-chat', props: { filter: [[['dm', agent]]] } })
  }, agent)
  // Another of the app's panels beside the chat, for as long as `body` runs.
  const withPanel = async (type, body) => {
    await page.evaluate(({ type }) => {
      const editor = window.__tldraw_editor__
      const chat = editor.getShape(window.__checksPanel.id)
      editor.createShape({ id: 'shape:checks-beside', type, x: chat.x + chat.props.w + 30, y: chat.y, props: { w: 420, h: 480, userId: chat.props.userId, deviceId: chat.props.deviceId } })
    }, { type })
    const beside = page.locator('[data-shape-id="shape:checks-beside"]:visible').first()
    try { await beside.waitFor({ state: 'visible' }); return await body(beside) }
    finally { await page.evaluate(() => window.__tldraw_editor__?.deleteShapes(['shape:checks-beside'])).catch(() => {}) }
  }
  /** A card tall enough that folding it moves everything, open and counting down. */
  const tallCard = async () => {
    const wrote = people.passagesOf(18)
    people.startTool('ls beds').finish({ line: 'north\nsouth' })
    people.helperWrites(wrote.text)
    await reader.waitToArrive(wrote.marks[17])
    return { ...wrote, foldsAt: Date.now() + autoFoldSeconds * 1000 }
  }

  await step('the message box stays put while messages arrive', () => watchTheBox(async () => {
    let mark
    for (let i = 0; i < 8; i++) { const said = people.passagesOf(1 + i % 4); mark = said.marks.at(-1); await people.helperSays(said.text); people.helperWrites(people.passage().text); await sleep(200) }
    await people.sendImage(people.passage().text)
    await reader.waitToArrive(mark)
  }))

  await step('the message box stays put while you type and send', () => watchTheBox(async () => {
    const message = people.passage(1)
    if (touch) await field.tap(); else await field.click()
    await page.keyboard.type(message.text, { delay: 15 })
    await press(target)
    if (!await until(async () => await field.inputValue() === '')) throw new Error('the message was not sent')
    await reader.waitToArrive(message.mark)
  }, { grows: true }))

  await step('the message box stays put while you move the paper', () => watchTheBox(async () => {
    const before = await page.evaluate(() => window.__tldraw_editor__.getCamera().y)
    if (touch) {
      // No finger can pan in this browser, so the paper is moved a little a frame.
      await page.evaluate(async () => {
        const editor = window.__tldraw_editor__
        for (let i = 0; i < 90; i++) { const { x, y, z } = editor.getCamera(); editor.setCamera({ x, y: y + (i < 45 ? -9 : 9), z }); await new Promise(resolve => requestAnimationFrame(resolve)); if (i === 44) window.__checksMoved = editor.getCamera().y }
      })
    } else {
      await page.mouse.move(1000, 600)
      for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, i < 20 ? 40 : -40); await sleep(20); if (i === 19) { await sleep(200); await page.evaluate(() => { window.__checksMoved = window.__tldraw_editor__.getCamera().y }) } }
    }
    if (Math.abs(await page.evaluate(() => window.__checksMoved) - before) < 50) throw new Error('the paper never moved, so this tested nothing')
  }))

  await step('the message box stays put while you switch chats', () => watchTheBox(async () => {
    for (let i = 0; i < 3; i++) {
      await pointAt(OTHER_HELPER.name)
      if (!await until(async () => await reader.position(theirs.said.mark) !== null)) throw new Error(`${OTHER_HELPER.name}’s chat never showed`)
      await pointAt(HELPER.name)
      if (!await until(async () => await reader.position(theirs.said.mark) === null)) throw new Error(`${HELPER.name}’s chat never came back`)
      await sleep(300)
    }
  }))

  if (!phone) await step('a chat opened from a reference has a message box', async () => {
    const problems = []
    const chats = () => page.evaluate(() => window.__tldraw_editor__.getCurrentPageShapes().filter(shape => ['fleet-chat', 'mini-chat'].includes(shape.type)).map(shape => shape.id))
    const opens = async (what, reference, act) => {
      const pointer = people.passage(1)
      await people.helperSays(`${pointer.mark} is about ${reference}`)
      await reader.waitToArrive(pointer.mark)
      await reader.settle()
      const chip = page.locator('.chat-line:visible', { hasText: pointer.mark }).locator('.ref-chip').first()
      const before = await chats()
      await act(chip)
      const opened = await until(async () => (await chats()).find(id => !before.includes(id)))
      if (!opened) { problems.push(`${what} opened no chat`); return }
      try {
        const box = page.locator(`[data-shape-id="${opened}"] .fleet-chat-input-area textarea:visible`).last()
        if (!await box.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) { problems.push(`${what} opened a chat with no message box`); return }
        await press(box)
        await box.fill('about these beds')
        if (await box.inputValue() !== 'about these beds') problems.push(`${what} opened a chat whose message box took no words`)
      } finally { await page.evaluate(id => window.__tldraw_editor__?.deleteShapes([id]), opened).catch(() => {}) }
    }
    const message = await people.helperSays(people.passage().text)
    await opens('dropping a message reference on the paper', `chat#${message}`, async chip => {
      const at = await chip.boundingBox()
      const [from, to] = [{ x: at.x + at.width / 2, y: at.y + at.height / 2 }, { x: 760, y: 300 }]
      if (touch) { await page.evaluate(dragInPage, { from, path: [to], touch }); await page.evaluate(() => window.__checksDrag.end()) }
      else { await page.mouse.move(from.x, from.y); await page.mouse.down(); await page.mouse.move(to.x, to.y, { steps: 14 }); await sleep(300); await page.mouse.up() }
    })
    const task = await people.delegate('water the beds', people.passage().text)
    await opens('pressing a task reference', task, press)
    return problems
  })

  await step('an agent takes a screenshot of the paper and your panels', async () => {
    const problems = []
    const take = async type => {
      // The app takes one at a time, and stays busy for a moment after each.
      await until(async () => await page.locator('.screenshot-capture-overlay').count() === 0)
      captures.length = 0
      const response = await fetch(`${server}/api/projects/${project}/signal`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'signal:screenshot-request', timestamp: Date.now(), shapeTypes: [type] }) })
      if (!response.ok) throw new Error(`asking for a screenshot answered HTTP ${response.status}`)
      const said = await until(async () => captures[0] || await crash(), 30_000)
      if (!said) problems.push(`no screenshot of ${type} was taken`)
      else if (!said.includes('Captured')) problems.push(`a screenshot of ${type} failed: ${said}`)
      await sleep(500)
    }
    // The paper has to be on screen to be taken.
    await take('html-page')
    await take('fleet-chat')
    if (!phone) for (const type of ['fleet-inbox', 'fleet-search', 'fleet-agents']) await withPanel(type, () => take(type))
    return problems
  })

  await step('a tall message shrinks while you’re reading the end of it', async () => {
    const problems = []
    for (const [where, away] of [['at the newest message', 0], ['scrolled up a little', 300]]) {
      const tall = people.passagesOf(30)
      const id = await people.helperSays(tall.text)
      await reader.waitToArrive(tall.marks[29])
      await reader.settle()
      if (away) { await reader.scroll(-away); await reader.settle() }
      const short = people.passage(1)
      await people.amend(id, short.text)
      await reader.waitToArrive(short.mark)
      await sleep(1200)
      const words = await page.evaluate(() => { const height = window.__painted.panel().clientHeight; return window.__painted.visibleMarks().filter(item => item.top > -20 && item.top < height).length })
      if (!words) problems.push(`${where}, the whole chat went blank`)
      await reader.toNewest()
    }
    return problems
  })

  await step('a tall card folds while the tab is in the background', async () => {
    // Only Compact opens live cards on a countdown. Keep the earlier phone
    // steps in Roomy, then switch looks for this step alone.
    if (phone) {
      const prefs = compactPrefs(SETTINGS[settings].prefs)
      await saveSettings(server, READER.id, { 'readability-profiles': prefs['readability-profiles'] })
      await reader.load()
    }
    const card = await tallCard()
    const state = () => page.evaluate(mark => {
      const log = window.__painted.panel()
      const row = [...log.querySelectorAll('.activity-prose-fold')].find(el => el.textContent.includes(mark))
      if (!row) return 'absent'
      if (row.classList.contains('collapsed')) return 'folded'
      if (!row.querySelector('.activity-fold-keep-open')) return 'no countdown'
      return row.offsetHeight > log.clientHeight ? 'open and tall' : 'short'
    }, card.marks[0])
    let observed
    const waitFor = async expected => {
      if (!await until(async () => (observed = await state()) === expected)) {
        throw new Error(`expected ${card.marks[0]} to be ${expected}, observed ${observed}`)
      }
    }
    await waitFor('open and tall')
    const hide = hidden => page.evaluate(hidden => window.__checksHide(hidden), hidden)
    let newest
    await hide(true)
    try {
      // Confirm the same card shrank before the arrivals can take it off screen.
      await sleep(Math.max(0, card.foldsAt + 1500 - Date.now()))
      await waitFor('folded')
      for (let i = 0; i < 4; i++) { newest = people.passagesOf(1, 1); await people.helperSays(newest.text); await sleep(600) }
      await reader.waitToArrive(newest.marks[0])
      const crashed = await crash()
      if (crashed) return [crashed]
    } finally { await hide(false) }
    await reader.settle()
    return await reader.position(newest.marks[0]) === null ? ['back in the tab, the newest message was not on screen'] : []
  })

  if (!phone) await step('a tall card folds in a conversation open in the Inbox', () => withPanel('fleet-inbox', async inbox => {
    const row = inbox.locator('.fleet-inbox-thread', { hasText: HELPER.name }).locator('.fleet-inbox-thread-preview-row').first()
    const back = inbox.locator('.fleet-inbox-back').first()
    const problems = []
    const open = async () => {
      await press(row)
      if (!await until(() => inbox.locator('.fleet-chat-log-anchored .chat-line').count(), 8000)) { if (!await crash()) problems.push('the conversation opened empty'); return false }
      // The paper's long-press timer runs for 0.7 seconds after a tap.
      await sleep(1100)
      if (await page.evaluate(() => window.__tldraw_editor__?.menus.getOpenMenus().length)) { problems.push('tapping a conversation opened the paper’s own menu, which covers everything'); await page.keyboard.press('Escape'); return false }
      return !await crash()
    }
    const close = async () => { await press(back); await row.waitFor({ state: 'visible' }) }
    // A card opens itself only when its work arrives with the conversation open.
    if (!await open()) return problems
    const card = await tallCard()
    await sleep(500)
    const cardIn = state => inbox.locator(`.activity-prose-fold${state}`, { hasText: card.marks[0] }).count()
    if (!await cardIn(':not(.collapsed)')) throw new Error('the card was not open in the Inbox, so this tested nothing')
    // A message comes while the page is too busy to have seen the card shrink.
    await sleep(Math.max(0, card.foldsAt - 1000 - Date.now()))
    await page.evaluate(() => window.__checksBusy(true))
    try {
      if (!await until(async () => await cardIn('.collapsed') || await crash())) throw new Error('the card never folded, so this tested nothing')
      const newest = people.passage()
      await people.helperSays(newest.text)
      await reader.waitToArrive(newest.mark)
      await sleep(800)
    } finally { await page.evaluate(() => window.__checksBusy(false)) }
    if (await crash()) return problems
    for (let i = 0; i < 3; i++) { await close(); if (!await open()) break }
    return problems
  }))

  report.page([reader])
  await reader.close()
}
