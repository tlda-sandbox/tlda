// One person reading a chat in the real page: opens it, scrolls it, and records
// what is painted on every frame.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export async function dragToCanvas(page, item, target, mode, beforeRelease) {
  const box = await item.boundingBox()
  const from = [box.x + box.width / 2, box.y + box.height / 2]
  if (mode === 'mouse') {
    await page.mouse.move(...from)
    await page.mouse.down()
    await page.mouse.move(...target, { steps: 16 })
    try { await beforeRelease?.(point => page.mouse.move(...point, { steps: 8 })) }
    finally { await page.mouse.up() }
    return
  }
  // WebKit's driver can tap but cannot slide a finger. Exercise the hold and
  // drag handlers there, and the full browser gesture under Chromium.
  const session = mode === 'chromium-touch' ? await page.context().newCDPSession(page) : null
  // An opened tab can remove the original row during a drag. Touch capture
  // then ends and the next event lands on the element under the finger.
  const origin = session ? null : await item.elementHandle()
  const send = (type, position) => {
    const [x, y] = position
    if (session) return session.send('Input.dispatchTouchEvent', {
      type: 'touch' + type, touchPoints: type === 'End' ? [] : [{ x, y, id: 1 }],
    })
    return origin.evaluate((node, { type, x, y }) => {
      if (!node.isConnected) node = document.elementFromPoint(x, y)
      node.dispatchEvent(new PointerEvent({ Start: 'pointerdown', Move: 'pointermove', End: 'pointerup' }[type], {
        bubbles: true, cancelable: true, pointerId: 17, pointerType: 'touch', isPrimary: true,
        button: type === 'Move' ? -1 : 0, buttons: type === 'End' ? 0 : 1, clientX: x, clientY: y,
      }))
    }, { type, x, y })
  }
  try {
    await send('Start', from)
    await page.waitForTimeout(320)
    for (let step = 1; step <= 12; step++) {
      await send('Move', from.map((v, i) => v + (target[i] - v) * step / 12))
      await page.waitForTimeout(16)
    }
    let end = target
    await beforeRelease?.(point => { end = point; return send('Move', point) })
    await send('End', end)
  } finally { await session?.detach(); await origin?.dispose() }
}

export const SCREENS = {
  laptop: { engine: 'chromium', label: 'Chromium, laptop', context: { viewport: { width: 1440, height: 900 } }, panel: { x: 110, y: 90, w: 560, h: 620 } },
  ipad: { engine: 'webkit', label: 'WebKit, iPad', context: { viewport: { width: 1194, height: 834 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }, panel: { x: 110, y: 90, w: 520, h: 600 } },
  iphone: { engine: 'webkit', label: 'WebKit, iPhone', context: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true }, panel: { x: 12, y: 90, w: 366, h: 600 } },
}

// Runs in the page before anything else. The app leaves its canvas where a check
// can find it; the notebook doesn't, so there it is found through React. It gets
// a name of its own, since the app behaves differently when it finds its own.
export function findCanvas() {
  let found = null
  window.__checksCanvas = () => {
    if (window.__tldraw_editor__) return window.__tldraw_editor__
    if (found?.element.isConnected) return found.editor
    for (const element of document.querySelectorAll('.tl-canvas')) {
      if (element.closest('.annotation-viewer')) continue
      const key = Object.keys(element).find(name => name.startsWith('__reactFiber$'))
      for (let fiber = element[key]; fiber; fiber = fiber.return) {
        const editor = fiber.memoizedProps?.value
        if (typeof editor?.getCurrentPageShapes === 'function') { found = { element, editor }; return editor }
      }
    }
    return null
  }
}

/** What is wrong with the round pen button on a page just opened. Needs `findCanvas` in the page. */
export async function penButtonTaps(page, touch) {
  const button = page.locator('.phone-hl-btn:visible').first(), problems = []
  const tool = () => page.evaluate(() => window.__checksCanvas().getCurrentToolId())
  const tap = async () => { if (touch) await button.tap(); else await button.click(); await sleep(900) } // it waits to see whether a second tap is coming
  await button.waitFor()
  for (const from of ['the pointer', 'the pen']) {
    if (from === 'the pen') await page.evaluate(() => { window.__checksCanvas().setCurrentTool('draw') })
    await sleep(500)
    const was = await tool(); await tap(); const now = await tool()
    if (now !== 'highlight') { problems.push(`from ${from} (${was}), a tap left it on ${now}`); continue }
    await tap()
    if (await tool() === 'highlight') problems.push('a second tap didn’t put the highlighter down')
  }
  return problems
}

// Runs in the page. Positions are read by an IntersectionObserver made afresh
// on each frame: its first report carries the geometry the browser is about to
// paint, after resize observers have made their corrections. Reading in the
// animation frame itself would see text mid-move and report jumps nobody sees.
export function installRecorder() {
  if (window.__painted) return
  const panel = () => {
    let best = null
    let area = 0
    for (const log of document.querySelectorAll('.fleet-chat-log-anchored')) {
      const box = log.getBoundingClientRect()
      const seen = Math.max(0, Math.min(box.right, innerWidth) - Math.max(box.left, 0)) * Math.max(0, Math.min(box.bottom, innerHeight) - Math.max(box.top, 0))
      if (seen > area) { area = seen; best = log }
    }
    return best
  }
  const find = mark => {
    const log = panel()
    if (!log) return null
    const words = document.createTreeWalker(log, NodeFilter.SHOW_TEXT, { acceptNode: node => node.data.includes(mark) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP })
    for (let node = words.nextNode(); node; node = words.nextNode()) {
      const element = node.parentElement
      // The one-line summary on a folded card repeats the text it hides.
      if (element.closest('.activity-latest-prose')) continue
      if (element.getClientRects().length) return element
    }
    return null
  }
  const visibleMarks = () => {
    const log = panel()
    if (!log) return []
    const frame = log.getBoundingClientRect()
    const seen = []
    const words = document.createTreeWalker(log, NodeFilter.SHOW_TEXT)
    for (let node = words.nextNode(); node; node = words.nextNode()) {
      const mark = /\bq\d{5}\b/.exec(node.data)?.[0]
      const element = node.parentElement
      if (!mark || element.closest('.activity-latest-prose') || !element.getClientRects().length) continue
      seen.push({ mark, top: element.getBoundingClientRect().top - frame.top })
    }
    return seen
  }
  let latest = 0
  const state = { recording: 0, frames: [], mark: null }
  const frame = recording => {
    if (state.recording !== recording) return
    const log = panel()
    const at = performance.now()
    if (!log) { state.frames.push({ at, panel: false }); requestAnimationFrame(() => frame(recording)); return }
    const mark = state.mark
    // The list draws only the rows near the panel, and holds the space of the
    // others with a spacer above and one below. A spacer inside the panel is
    // blank space. These elements outlive every redraw; rows do not, and a row
    // added while this frame is being laid out would be missed.
    const list = log.querySelector('.fleet-chat-anchored-slice')
    const above = log.querySelector('[data-anchor-spacer="top"]')
    const below = log.querySelector('[data-anchor-spacer="bottom"]')
    // A row can appear or be replaced between requestAnimationFrame and
    // paint. Observe its replacement in time for the same geometry sample.
    // Keep the old target too: its report can arrive after it was detached.
    const targets = new Set()
    let text = null
    const track = () => {
      if (text && log.contains(text) && text.textContent.includes(mark)) return
      // Chromium drops a target's queued measurement when it is
      // unobserved. If layout already ran, keep that complete frame.
      const measured = observer.takeRecords()
      if (measured.length) return record(measured)
      if (text) observer.unobserve(text)
      text = find(mark)
      if (text) { targets.add(text); observer.observe(text) }
    }
    const changes = mark && new MutationObserver(track)
    const record = entries => {
      observer.disconnect()
      if (changes) changes.disconnect()
      if (state.recording !== recording) return
      const time = entries.find(entry => entry.target === log)?.time
      const boxes = new Map(entries.filter(entry => entry.time === time).map(entry => [entry.target, entry.boundingClientRect]))
      const box = boxes.get(log)
      const end = boxes.get(list)
      if (!box || !end) return
      const inside = spacer => { const s = boxes.get(spacer); return s ? Math.max(0, Math.min(s.bottom, box.bottom) - Math.max(s.top, box.top)) : 0 }
      const atEnd = (boxes.get(below)?.height ?? 1) < 1
      // Reading the live DOM here could pair an empty frame with words
      // that are still being laid out for the following frame.
      const textBox = [...targets].map(target => boxes.get(target)).find(rect => rect && (rect.width || rect.height))
      state.frames.push({
        at, panel: true,
        top: textBox ? textBox.top - box.top : null,
        blank: Math.max(inside(above), inside(below), atEnd ? 0 : Math.min(box.height, box.bottom - end.bottom), 0),
        underLastLine: atEnd ? box.bottom - end.bottom : null,
        height: box.height, following: log.hasAttribute('data-chat-tail-pinned'),
      })
    }
    const observer = new IntersectionObserver(record)
    for (const target of [log, list, above, below]) if (target) observer.observe(target)
    if (changes) {
      track()
      changes.observe(log, { childList: true, characterData: true, subtree: true })
    }
    requestAnimationFrame(() => frame(recording))
  }
  window.__painted = {
    panel, find, visibleMarks,
    start: mark => { state.mark = mark; state.frames = []; const recording = ++latest; state.recording = recording; requestAnimationFrame(() => frame(recording)) },
    // A busy page can deliver one frame's report after the next one's.
    stop: () => { state.recording = 0; return state.frames.sort((a, b) => a.at - b.at) },
    count: () => state.frames.length,
    position: mark => {
      const text = find(mark)
      const log = panel()
      return text && log ? text.getBoundingClientRect().top - log.getBoundingClientRect().top : null
    },
    // Playwright cannot scroll a touch page with a finger, so this sends the
    // page the touch events a drag makes and moves the list by the same amount.
    finger: async distance => {
      const log = panel()
      const box = log.getBoundingClientRect()
      const x = box.left + box.width / 2
      let y = box.top + box.height / 2
      const touch = type => {
        const point = { identifier: 1, target: log, clientX: x, clientY: y, pageX: x, pageY: y }
        // WebKit has touch events here but refuses to construct a Touch.
        let finger = point
        try { finger = new Touch(point) } catch { /* the plain point carries the same fields */ }
        const points = type === 'touchend' ? [] : [finger]
        let event
        try { event = new TouchEvent(type, { bubbles: true, cancelable: true, touches: points, targetTouches: points, changedTouches: points }) }
        catch { event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { touches: points, targetTouches: points, changedTouches: points }) }
        log.dispatchEvent(event)
      }
      touch('touchstart')
      const steps = Math.max(1, Math.ceil(Math.abs(distance) / 60))
      for (let step = 0; step < steps; step++) {
        await new Promise(resolve => requestAnimationFrame(resolve))
        y -= distance / steps
        touch('touchmove')
        log.scrollTop += distance / steps
      }
      await new Promise(resolve => requestAnimationFrame(resolve))
      touch('touchend')
    },
  }
}

// The app lays out a new reader's own panels. Keep the chat it made, close the
// rest, and put it where the whole panel is on screen and clear of the tools.
export async function placePanel(page, { panel, mode, mine }) {
  const { x, y, w, h } = panel
  await page.waitForFunction(owner => window.__tldraw_editor__.getCurrentPageShapes()
    .some(shape => shape.type === 'fleet-chat' && shape.props.deviceId === owner && document.querySelector(`[data-shape-id="${shape.id}"] .fleet-chat-log`)), mine, { timeout: 60_000 })
  await page.evaluate(({ size, mode, mine }) => {
    const editor = window.__tldraw_editor__
    const own = editor.getCurrentPageShapes().filter(shape => shape.type.startsWith('fleet-') && shape.props.deviceId === mine)
    // One opened from a reference stays at the message it was opened for.
    const chats = own.filter(shape => shape.type === 'fleet-chat')
    const chat = chats.find(shape => !shape.meta?.homeMessage) || chats[0]
    editor.deleteShapes(own.filter(shape => shape !== chat).map(shape => shape.id))
    editor.updateShape({ id: chat.id, type: chat.type, props: { ...size, filter: [[['dm', 'gardener']]], trafficMode: mode } })
    window.__checksPanel = { id: chat.id }
  }, { size: { w, h }, mode, mine })
  // The app also moves its panels as it settles, so move this one only when it
  // has stopped, and stop when it has stayed put.
  return page.waitForFunction(({ x, y, w }) => {
    const editor = window.__tldraw_editor__
    const held = window.__checksPanel
    const shape = editor.getShape(held.id)
    const drawn = [...document.querySelectorAll(`[data-shape-id="${held.id}"]`)].find(item => item.querySelector('.fleet-chat-log'))
    if (!drawn) return false
    const box = drawn.getBoundingClientRect()
    const still = held.last && Math.abs(held.last[0] - box.left) < 1 && Math.abs(held.last[1] - box.top) < 1
    held.last = [box.left, box.top]
    if (!still) { held.stays = 0; return false }
    const [dx, dy] = [x - box.left, y - box.top]
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return ++held.stays >= 3
    const scale = box.width / w
    editor.updateShape({ id: shape.id, type: shape.type, x: shape.x + dx / scale, y: shape.y + dy / scale })
    held.last = null
    return false
  }, { x, y, w }, { polling: 250, timeout: 20_000 }).then(() => true, () => false)
}

export class Reader {
  /** @param {{browser: import('playwright').Browser, origin: string, project: string, screen: string, seat: string, mode: string, who?: string, place?: 'a document' | 'the front page'}} options */
  static async open({ browser, origin, project, screen, seat, mode, who = 'reader', before = null, place = 'a document' }) {
    const reader = new Reader()
    const { context: contextOptions, panel, engine } = SCREENS[screen]
    Object.assign(reader, { seat, screen, who, touch: engine === 'webkit', arrived: new Set(), pageErrors: [], notes: [], olderPages: 0, held: null })
    reader.context = await browser.newContext(contextOptions)
    const page = reader.page = await reader.context.newPage()
    page.setDefaultTimeout(20_000)
    page.on('pageerror', error => reader.pageErrors.push(String(error?.message || error).slice(0, 300)))
    page.on('console', message => { if (message.text().includes('[chat-scroll]')) reader.notes.push(`${message.text().slice(0, 300)}${reader.doing ? ` (during: ${reader.doing})` : ''}`) })
    await page.addInitScript(device => {
      localStorage.setItem('tlda-device-id', device)
      localStorage.setItem('fleet-hud-expanded', '1')
    }, `checks-${seat}`)
    if (before) await page.addInitScript(before)
    // The page's own connection to the copy's server, passed through untouched.
    // A check can hold back a page of older messages, as a slow network would.
    await page.routeWebSocket(/\/ws\/fleet/, socket => {
      const server = socket.connectToServer()
      socket.onMessage(message => server.send(message))
      server.onMessage(message => {
        const text = String(message)
        const older = text.includes('"filter-events"') && /"requestBefore":"/.test(text)
        const deliver = () => {
          for (const [mark] of text.matchAll(/[qz]\d{5}/g)) reader.arrived.add(mark)
          if (older) reader.olderPages++
          socket.send(message)
        }
        if (older && reader.held) reader.held.push(deliver)
        else deliver()
      })
    })
    Object.assign(reader, { origin, project, mode, panel, place })
    await reader.load()
    return reader
  }

  /** Opens the page, or opens it again if the chat has got stuck. */
  async load() {
    const { page, origin, project, screen, seat, mode, panel } = this
    const who = encodeURIComponent(this.who || 'reader')
    let placed = false
    if (this.place === 'the front page') {
      // It has one chat, always in the same place, and nothing to lay out.
      await page.goto(`${origin}/?pw=1&name=${who}`)
      await page.waitForFunction(() => !window.__tldraw_editor__ && document.querySelector('.fleet-chat-log-anchored'), null, { timeout: 60_000 })
      placed = true
    }
    for (let attempt = 1; !placed; attempt++) {
      await page.goto(`${origin}/?project=${project}&pw=1&name=${who}`)
      await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
      placed = await placePanel(page, { panel, mode, mine: `checks-${seat}` })
      if (!placed && attempt === 3) throw new Error(`The chat panel could not be put on screen (${screen}, ${seat})`)
    }
    await page.evaluate(installRecorder)
    await page.waitForFunction(() => window.__painted.visibleMarks().length > 0, null, { timeout: 30_000 }).catch(async () => {
      const seen = await page.evaluate(id => {
        const editor = window.__tldraw_editor__
        if (!editor) return { address: location.href, text: document.body.innerText.slice(0, 400) }
        const shape = editor.getShape(window.__checksPanel?.id || id)
        return {
          shape: shape && { x: shape.x, y: shape.y, props: shape.props, hidden: editor.isShapeHidden(shape) },
          drawn: !!document.querySelector(`[data-shape-id="${id}"]`), logs: document.querySelectorAll('.fleet-chat-log-anchored').length,
          text: window.__painted.panel()?.textContent.slice(0, 200), kinds: editor.getCurrentPageShapes().map(item => item.type),
          camera: editor.getCamera(), stored: { ...localStorage },
        }
      }, `shape:checks-${seat}`)
      throw new Error(`The chat panel never showed a message (${screen}, ${seat}). On the page: ${JSON.stringify(seen)}`)
    })
    await this.settle()
    // What the end of a chat normally looks like here, to compare against.
    const rest = await this.record(null, () => sleep(300))
    const line = rest.at(-1)
    if (!line?.following || line.underLastLine === null) throw new Error(`The chat did not open at its newest message (${screen}, ${seat}): ${JSON.stringify(line)}`)
    // In narrow Roomy chats the last line rests 40px above the composer.
    // The arrow used to have a separate 32px strip and a 4px gap there.
    const gap = await page.evaluate(() => {
      const log = window.__painted.panel()
      const chat = log.closest('.fleet-chat-shape--roomy')
      if (!chat || !matchMedia('(max-width: 520px)').matches) return null
      const box = log.getBoundingClientRect()
      return 40 * box.height / log.offsetHeight - (chat.querySelector('.conv-composer-capsule').getBoundingClientRect().top - box.bottom)
    })
    if (gap == null ? Math.abs(line.underLastLine) > 10 : Math.abs(line.underLastLine - gap) > 2) {
      throw new Error(`The chat opened with its last line ${Math.round(line.underLastLine)} px from the bottom, expected about ${gap ?? 4} (${screen}, ${seat})`)
    }
    this.restingGap = line.underLastLine
  }

  position(mark) { return this.page.evaluate(m => window.__painted.position(m), mark) }

  async scroll(distance) {
    if (this.touch) return this.page.evaluate(d => window.__painted.finger(d), distance)
    const box = await this.page.evaluate(() => { const b = window.__painted.panel().getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 } })
    await this.page.mouse.move(box.x, box.y)
    await this.page.mouse.wheel(0, distance)
  }

  /** Waits until nothing on screen has moved for a while. */
  async settle(quiet = 400) {
    const deadline = Date.now() + 15_000
    let before = null
    let since = Date.now()
    while (Date.now() < deadline) {
      const now = JSON.stringify((await this.page.evaluate(() => window.__painted.visibleMarks())).map(({ mark, top }) => [mark, Math.round(top)]))
      if (now !== before) { before = now; since = Date.now() } else if (Date.now() - since >= quiet) return
      await sleep(50)
    }
    throw new Error(`The chat never came to rest (${this.screen}, ${this.seat})`)
  }

  /** Scrolls, as a person would, until `mark` sits `fraction` of the way down the panel. */
  async read(mark, fraction = 0.35) {
    const height = await this.page.evaluate(() => window.__painted.panel().clientHeight)
    const deadline = Date.now() + 90_000
    while (Date.now() < deadline) {
      const top = await this.position(mark)
      if (top !== null) {
        const off = top - height * fraction
        if (Math.abs(off) < 24) {
          await this.settle()
          const rested = await this.position(mark)
          if (rested !== null && Math.abs(rested - height * fraction) < 40) return
          continue
        }
        await this.scroll(Math.max(-height * 0.8, Math.min(height * 0.8, off)))
      } else {
        const seen = (await this.page.evaluate(() => window.__painted.visibleMarks())).map(item => item.mark).sort()
        // Marks count up through the conversation, so they say which way to go.
        await this.scroll(!seen.length || mark < seen[0] ? -height * 0.8 : height * 0.8)
      }
      await sleep(90)
    }
    throw new Error(`Could not scroll to ${mark} (${this.screen}, ${this.seat}); on screen: ${(await this.page.evaluate(() => window.__painted.visibleMarks())).map(item => item.mark).join(' ')}`)
  }

  /** Back to the newest message: scrolls down, then presses the arrow if that stalls. */
  async toNewest() {
    const height = await this.page.evaluate(() => window.__painted.panel().clientHeight)
    const following = () => this.page.evaluate(() => window.__painted.panel().hasAttribute('data-chat-tail-pinned'))
    const where = async () => JSON.stringify((await this.page.evaluate(() => window.__painted.visibleMarks())).at(-1))
    const deadline = Date.now() + 90_000
    let before = null
    while (Date.now() < deadline) {
      if (await following()) { await this.settle(); return }
      const now = await where()
      if (now !== before) await this.scroll(height * 0.9)
      else if (await this.page.locator('.fleet-go-bottom:visible').count()) await this.press('.fleet-go-bottom:visible').catch(() => {})
      else await this.scroll(-80)
      before = now
      await sleep(120)
    }
    throw new Error(`Could not get back to the newest message (${this.screen}, ${this.seat})`)
  }

  /**
   * Opens the page again with the recorder already running, as a reload does,
   * and returns every painted frame from the moment the chat appears.
   */
  async recordOpening(mark, ms = 5000) {
    await this.page.addInitScript(`if (sessionStorage.getItem('checks-record')) {
      const mark = sessionStorage.getItem('checks-record')
      sessionStorage.removeItem('checks-record')
      const begin = () => { (${installRecorder.toString()})(); window.__painted.start(mark) }
      if (document.body) begin(); else document.addEventListener('DOMContentLoaded', begin)
    }`)
    await this.page.evaluate(mark => sessionStorage.setItem('checks-record', mark), mark)
    const panel = await this.page.evaluate(() => window.__checksPanel)
    // The app saves where the panels are when a person moves the view, which
    // nobody has here: the check put the panel in place itself. So slide the
    // view a little and back.
    if (this.place === 'a document') for (const by of [6, -6]) {
      await this.page.evaluate(by => { const editor = window.__tldraw_editor__; const { x, y, z } = editor.getCamera(); editor.setCamera({ x: x + by / z, y, z }) }, by)
      await sleep(1000)
    }
    const place = () => this.page.evaluate(() => { const box = window.__painted.panel()?.getBoundingClientRect(); return box && { left: Math.round(box.left), top: Math.round(box.top) } })
    const before = await place()
    await this.page.reload()
    await this.page.waitForFunction(() => window.__painted?.visibleMarks().length > 0, null, { timeout: 60_000 })
    await this.page.waitForTimeout(ms)
    const frames = await this.stopRecording()
    await this.page.evaluate(panel => { window.__checksPanel = panel }, panel)
    const after = await place()
    if (!after || Math.abs(after.left - before.left) > 2 || Math.abs(after.top - before.top) > 2) {
      throw new Error(`The chat came back in another place: it was at ${before.left}, ${before.top} and is ${after ? `at ${after.left}, ${after.top}` : 'gone'}`)
    }
    // Nothing to judge until the first words are painted.
    const first = frames.findIndex(frame => frame.panel && frame.top !== null)
    return first < 0 ? [] : frames.slice(first)
  }

  /** Records every painted frame while `during` runs. */
  async record(mark, during) {
    await this.startRecording(mark)
    try { await during() } finally { this.lastFrames = await this.stopRecording() }
    return this.lastFrames
  }
  async startRecording(mark) {
    await this.page.evaluate(m => window.__painted.start(m), mark)
    await this.page.waitForFunction(() => window.__painted.count() >= 5)
  }
  stopRecording() { return this.page.evaluate(() => window.__painted.stop()) }

  async waitToArrive(mark, ms = 15_000) {
    const deadline = Date.now() + ms
    while (!this.arrived.has(mark)) {
      if (Date.now() > deadline) throw new Error(`${mark} never reached the page (${this.screen}, ${this.seat})`)
      await sleep(20)
    }
  }
  /** Scrolls up a little, and returns the passage then being read. */
  async readNearNewest(distance = 170) {
    await this.scroll(-distance)
    await this.settle()
    const height = await this.page.evaluate(() => window.__painted.panel().clientHeight)
    const seen = (await this.page.evaluate(() => window.__painted.visibleMarks())).filter(item => item.top > 10 && item.top < height * 0.8)
    if (!seen.length) throw new Error(`No text on screen just above the newest message (${this.screen}, ${this.seat})`)
    return seen[0].mark
  }
  holdOlder() { this.held = [] }
  releaseOlder() { const held = this.held || []; this.held = null; for (const deliver of held) deliver(); return held.length }
  async press(selector) {
    const target = this.page.locator(selector).first()
    if (this.touch) await target.tap({ timeout: 5000 }); else await target.click({ timeout: 5000 })
  }
  close() { return this.context.close() }
}

/**
 * What a recording shows, against how it looked just before.
 * `moved` is the furthest the text being read got from where it was, in
 * pixels. `mayMove` is for a step where the reader's own press moves it.
 * `atNewest` is for one where the reader starts at the newest message.
 */
export function judge(frames, { restingGap, mayMove = false, atNewest = false }) {
  const painted = frames.filter(frame => frame.panel)
  const start = painted[0]
  const problems = []
  if (painted.length < 10) problems.push(`only ${painted.length} frames were recorded, too few to judge`)
  if (painted.length < frames.length) problems.push(`the whole panel was missing for ${frames.length - painted.length} frames`)
  if (start?.following && !atNewest) problems.push('the chat was still at its newest message, so nobody was scrolled up')
  if (start && start.top === null) problems.push('the text to follow was not on screen at the start')
  // How long something lasted: each frame stays up until the next one.
  const lasted = is => Math.round(painted.reduce((sum, frame, i) => sum + (is(frame) && painted[i + 1] ? painted[i + 1].at - frame.at : 0), 0))
  const most = value => painted.reduce((top, frame) => Math.max(top, value(frame)), 0)
  const moved = start?.top == null ? 0 : painted.reduce((far, frame) => frame.top !== null && Math.abs(frame.top - start.top) > Math.abs(far) ? frame.top - start.top : far, 0)
  const missing = painted.filter(frame => frame.top === null).length
  if (!mayMove) {
    if (Math.abs(moved) > 1) problems.push(`the text being read moved ${Math.round(Math.abs(moved))} px ${moved > 0 ? 'down' : 'up'}`)
    if (missing) problems.push(`the text being read disappeared for ${lasted(frame => frame.top === null)} ms`)
  }
  const blank = most(frame => frame.blank)
  const blankMs = lasted(frame => frame.blank > 8)
  if (blank > 8) problems.push(`${Math.round(blank)} px of the panel went blank for ${blankMs} ms`)
  const over = frame => frame.underLastLine === null ? 0 : frame.underLastLine - restingGap
  const gap = most(over)
  if (gap > 1) problems.push(`a ${Math.round(gap)} px gap opened below the last line for ${lasted(frame => over(frame) > 1)} ms`)
  return { ok: !problems.length, problems, moved, missing, blank, blankMs, gap, frames: painted.length, at: painted.length ? Math.round(painted.length / ((painted.at(-1).at - start.at) / 1000)) : 0 }
}

/**
 * What a recording shows of a chat that is following its newest message: the
 * last line should stay at the bottom, and the text should only ever move up as
 * messages arrive, never up and then back down. `extra` lists what else to say.
 */
export function judgeFollowing(frames, { restingGap }) {
  const painted = frames.filter(frame => frame.panel)
  const problems = []
  if (painted.length < 10) problems.push(`only ${painted.length} frames were recorded, too few to judge`)
  if (painted.length < frames.length) problems.push(`the whole panel was missing for ${frames.length - painted.length} frames`)
  const lasted = is => Math.round(painted.reduce((sum, frame, i) => sum + (is(frame) && painted[i + 1] ? painted[i + 1].at - frame.at : 0), 0))
  // The furthest the text fell back from the highest it had got.
  let highest = null
  let bounce = 0
  let bounceAt = null
  for (const frame of painted) {
    if (frame.top === null) { highest = null; continue }
    if (highest === null || frame.top < highest) highest = frame.top
    else if (frame.top - highest > bounce) { bounce = frame.top - highest; bounceAt = Math.round(frame.at - painted[0].at) }
  }
  if (bounce > 1) problems.push(`the text moved up and then back down ${Math.round(bounce)} px`)
  const away = frame => frame.underLastLine === null || Math.abs(frame.underLastLine - restingGap) > 2
  const awayMs = lasted(away)
  const last = painted.at(-1)
  if (last && away(last)) problems.push(`it ended ${last.underLastLine === null ? 'with the last line out of sight' : `with the last line ${Math.round(last.underLastLine - restingGap)} px from where it belongs`}`)
  if (last && !last.following) problems.push('it stopped following the newest message')
  const blank = painted.reduce((most, frame) => Math.max(most, frame.blank), 0)
  const blankMs = lasted(frame => frame.blank > 8)
  if (blank > 8) problems.push(`${Math.round(blank)} px of the panel went blank for ${blankMs} ms`)
  return { ok: !problems.length, problems, bounce, bounceAt, awayMs, blank, blankMs, frames: painted.length }
}
