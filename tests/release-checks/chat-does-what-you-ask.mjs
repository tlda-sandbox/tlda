// The chat actions people use constantly: older messages keep coming, the
// target sends on every tap, a chat pointed at someone else keeps its settings,
// and things dragged into a chat land where they should.
import { createDocument, saveSettings } from './app-copy.mjs'
import { SETTINGS as CHAT_SETTINGS, compactPrefs, writeHistory } from './chat-holds-still.mjs'
import { openPeople, OTHER_HELPER, READER } from './people.mjs'
import { Reader } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 15_000) => {
  const deadline = Date.now() + ms
  let last
  while (!(last = await check())) { if (Date.now() > deadline) return last; await sleep(100) }
  return last
}

export const id = 'actions'
export const title = 'Chat does what you ask: older messages, sending, switching and dragging'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = CHAT_SETTINGS

export async function prepare({ copy, appDir, dir, settings }) {
  const project = await createDocument(copy.origin)
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  // Every agent, whatever project it is in: these two are in none.
  await saveSettings(copy.origin, READER.id, { ...compactPrefs(SETTINGS[settings].prefs), 'fleet-agents-default-scope': 'all' })
  const oldest = people.passage()
  await people.helperSays(oldest.text)
  for (let i = 0; i < 3; i++) await writeHistory(people)
  const theirs = { said: people.passage(), wrote: people.passage(), ran: 'inspect-hives --all' }
  await people.otherWorks({ said: theirs.said.text, wrote: theirs.wrote.text, ran: theirs.ran })
  return { project, people, oldest, theirs, close: () => people.close() }
}

// Runs in the page: a finger or mouse press, a drag through points, a release.
// Playwright has no touch drag, so on touch screens these events are made here.
export async function dragInPage({ from, path, touch }) {
  const pointer = (type, { x, y }, target) => target.dispatchEvent(new PointerEvent(type, {
    bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, pointerId: 41, isPrimary: true,
    pointerType: touch ? 'touch' : 'mouse', button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' ? 0 : 1,
  }))
  const frame = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 20)))
  const start = document.elementFromPoint(from.x, from.y)
  pointer('pointerdown', from, start)
  let at = from
  for (const next of path) {
    for (let step = 1; step <= 12; step++) {
      const point = { x: at.x + (next.x - at.x) * step / 12, y: at.y + (next.y - at.y) * step / 12 }
      pointer('pointermove', point, document.elementFromPoint(point.x, point.y) || document.body)
      await frame()
    }
    at = next
    for (let i = 0; i < 8; i++) await frame()
  }
  window.__checksDrag = { end: () => pointer('pointerup', at, document.elementFromPoint(at.x, at.y) || document.body), move: point => { at = point; pointer('pointermove', point, document.elementFromPoint(point.x, point.y) || document.body) } }
}

export async function run({ browser, browserOrigin: origin, project, screen, settings, people, oldest, theirs, report, only = '', place, skip = [] }) {
  const { mode } = SETTINGS[settings]
  const reader = await Reader.open({ browser, origin, project, screen, seat: 'one', mode, place })
  const { page, touch } = reader
  const field = page.locator('.fleet-chat-shape:visible textarea').last()
  const target = page.locator('.fleet-chat-send-hint:visible, .conv-send-btn:visible').first()
  const chat = () => page.evaluate(() => {
    const editor = window.__tldraw_editor__
    if (!editor) return null // the front page's chat isn't on a canvas
    const shape = editor.getShape(window.__checksPanel.id)
    return { filter: JSON.stringify(shape.props.filter), mode: shape.props.trafficMode, chats: editor.getCurrentPageShapes().filter(item => item.type === 'fleet-chat').length }
  })
  const reset = () => page.evaluate(mode => {
    const editor = window.__tldraw_editor__
    if (!editor) return
    const { id } = window.__checksPanel
    editor.updateShape({ id, type: 'fleet-chat', props: { filter: [[['dm', 'gardener']]], trafficMode: mode } })
  }, mode)
  const centre = async locator => { const box = await locator.boundingBox(); if (!box) throw new Error('what should be dragged, or where to, is not on screen'); return { x: box.x + box.width / 2, y: box.y + box.height / 2 } }
  const drag = async (from, ...path) => {
    if (touch) return page.evaluate(dragInPage, { from, path, touch })
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    for (const point of path) { await page.mouse.move(point.x, point.y, { steps: 12 }); await sleep(250) }
  }
  const moveTo = point => touch ? page.evaluate(p => window.__checksDrag.move(p), point) : page.mouse.move(point.x, point.y, { steps: 6 })
  const drop = () => touch ? page.evaluate(() => window.__checksDrag.end()) : page.mouse.up()

  const step = async (name, body) => {
    if (!name.includes(only) || skip.some(words => name.includes(words))) return
    const outcome = { name, places: [] }
    try {
      const problems = await body()
      outcome.places.push({ where: 'in the chat', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 400) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) await report.evidence(name, reader, await chat().catch(() => null))
    report.step(outcome)
    await page.keyboard.press('Escape').catch(() => {})
    await reset()
    await field.fill('').catch(() => {})
    await sleep(500)
  }

  await step('scrolling up keeps bringing in older messages', async () => {
    const height = await page.evaluate(() => window.__painted.panel().clientHeight)
    // Stuck and slow are different: give up only when nothing older has come
    // into view for a while, however long the whole way up takes.
    const started = Date.now()
    let top = null
    let since = Date.now()
    while (await reader.position(oldest.mark) === null) {
      const now = (await page.evaluate(() => window.__painted.visibleMarks()))[0]?.mark ?? null
      if (now !== top) { top = now; since = Date.now() }
      if (Date.now() - since > 25_000 || Date.now() - started > 480_000) {
        const why = Date.now() - since > 25_000 ? 'nothing older appeared for 25 seconds' : 'it was still going after 8 minutes'
        return [`scrolling up got to ${top} after ${reader.olderPages} pages of older messages and never reached the first message: ${why}`]
      }
      await reader.scroll(-height * 0.9)
      await sleep(70)
    }
    if (reader.olderPages < 3) return [`only ${reader.olderPages} pages of older messages had to load, too few to test this`]
    return []
  })
  await reader.toNewest().catch(() => reader.load())

  await step('tapping the target sends, every time', async () => {
    const problems = []
    for (let i = 1; i <= 12; i++) {
      const message = people.passage(1)
      await field.fill(message.text)
      // Now and then a phone drops a touch without telling the page it ended.
      const lost = i % 4 === 0
      if (lost) await target.evaluate(button => button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 77, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 })))
      if (touch) await target.tap(); else await target.click()
      const cleared = await until(async () => await field.inputValue() === '', 5000)
      const where = `tap ${i} of 12${lost ? ', after a touch that never ended,' : ''}`
      if (!cleared) { problems.push(`${where} left the message in the box`); await field.fill('') ; continue }
      const stored = await until(async () => { const rows = await people.storedFromReader(message.mark); return rows.length ? rows : null }, 10_000)
      if (!stored) problems.push(`${where} emptied the box but the message was never stored`)
      else if (stored.length > 1) problems.push(`${where} sent the message ${stored.length} times`)
    }
    return problems
  })

  await step('pointing a chat at someone else keeps its settings', async () => {
    const before = await chat()
    await page.locator('.fleet-filter-btn:visible').first().dispatchEvent('pointerup')
    const search = page.locator('.fleet-filter-choices-search:visible').first()
    await search.fill(OTHER_HELPER.name)
    const row = page.locator('.fleet-filter-choices .fleet-agents-row:visible', { hasText: OTHER_HELPER.name }).locator('.fleet-agents-row-main').first()
    const name = row.getByText(OTHER_HELPER.name).first()
    if (touch) await name.tap(); else await name.click()
    const problems = []
    if (!await until(async () => (await reader.position(theirs.said.mark)) !== null)) return [`${OTHER_HELPER.name}'s messages never appeared; the chat now shows ${(await chat()).filter}`]
    await sleep(1000)
    const after = await chat()
    if (after.mode !== before.mode) problems.push(`the chat was showing “${before.mode}” traffic and changed to “${after.mode}”`)
    if (after.chats !== before.chats) problems.push('it opened another chat instead')
    const tools = await page.evaluate(ran => window.__painted.panel().textContent.includes(ran), theirs.ran)
    if (mode === 'quiet' && tools) problems.push('tool calls appeared, though this chat hides them')
    if (mode === 'normal' && !tools) problems.push('tool calls disappeared, though this chat shows them')
    if (await page.evaluate(mark => !window.__painted.panel().textContent.includes(mark), theirs.wrote.mark)) problems.push('what the agent wrote in its terminal is missing')
    // And it sends to the new person.
    // Compact says who beside the box; Roomy says it in the empty box.
    const sendsTo = `${await target.textContent()} ${await field.getAttribute('placeholder') ?? ''}`.trim()
    if (!sendsTo.includes(OTHER_HELPER.name)) problems.push(`the message box still sends to “${sendsTo}”`)
    return problems
  })

  await step('a timestamp dropped in the message box becomes a reference', async () => {
    const message = people.passage()
    const sent = await people.helperSays(message.text)
    await reader.waitToArrive(message.mark)
    await reader.settle()
    const time = page.locator('.chat-line:visible', { hasText: message.mark }).locator('.chat-ts').first()
    await drag(await centre(time), await centre(field))
    await drop()
    await until(async () => await field.inputValue() !== '', 5000)
    const got = await field.inputValue()
    if (!got) return ['nothing was put in the message box']
    if (!got.includes(String(sent))) return [`the message box holds “${got.slice(0, 80)}”, which doesn't refer to message ${sent}`]
    return []
  })

  await step('an image dropped in the message box is attached', async () => {
    const message = people.passage(1)
    await field.fill(`${message.text} `)
    const bytes = [...people.picture(320, 200)]
    await field.evaluate((box, bytes) => {
      const data = new DataTransfer()
      data.items.add(new File([new Uint8Array(bytes)], 'hive-map.png', { type: 'image/png' }))
      const at = box.getBoundingClientRect()
      for (const type of ['dragenter', 'dragover', 'drop']) box.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data, clientX: at.x + 20, clientY: at.y + 8 }))
    }, bytes)
    if (!await until(async () => /hive-map/.test(await field.inputValue()), 15_000)) return [`the message box holds “${(await field.inputValue()).slice(-100)}”, with no image`]
    if (touch) await target.tap(); else await target.click()
    const shown = await until(() => page.evaluate(mark => {
      const line = [...window.__painted.panel().querySelectorAll('.chat-line')].find(item => item.textContent.includes(mark))
      const image = line?.querySelector('img')
      return image?.complete && image.naturalWidth === 320
    }, message.mark), 15_000)
    return shown ? [] : ['the sent message never showed the image']
  })

  await step('a picture opens when you press it, and closes when you press again', async () => {
    const problems = []
    const message = people.passage(1)
    await people.sendImage(message.text, { width: 640, height: 200 })
    const picture = page.locator('.fleet-chat-log img:visible').last()
    if (!await until(async () => await reader.position(message.mark) !== null && await picture.evaluate(img => img.complete && img.naturalHeight === 200).catch(() => false), 15_000)) return ['the picture never arrived']
    await sleep(1000)
    const opened = page.locator('.chat-lightbox img:visible')
    const press = async at => { if (touch) await page.touchscreen.tap(at.x, at.y); else await page.mouse.click(at.x, at.y) }
    const at = await centre(picture)
    await press(at)
    if (!await until(async () => await opened.count(), 3000)) problems.push('pressing it did not open it')
    else {
      await sleep(1000)
      if (!await opened.count()) problems.push('it closed by itself')
      else { await press(at); if (!await until(async () => !await opened.count(), 3000)) problems.push('pressing again did not close it') }
    }
    return problems
  })

  // Escape in a chat interrupts its agent, but only with nothing open over the chat.
  if (!touch) await step('Escape closes what is open over the chat, and does not interrupt the agent', async () => {
    const problems = []
    const message = people.passage(1)
    await people.sendImage(message.text, { width: 640, height: 200 })
    if (!await until(async () => await reader.position(message.mark) !== null, 15_000)) return ['the picture never arrived']
    await sleep(1000)
    await page.evaluate(() => {
      const send = WebSocket.prototype.send
      window.__checksInterrupts = 0
      WebSocket.prototype.send = function (data) { if (/"type":"(soft-)?interrupt"/.test(data)) window.__checksInterrupts++; return send.call(this, data) }
    })
    const interrupts = () => page.evaluate(() => window.__checksInterrupts)
    const things = [
      ['a picture', page.locator('.fleet-chat-log img:visible').last(), '.chat-lightbox'],
      ['the menu on an agent’s name', page.locator('.fleet-chat-log .agent-mode-glyph:visible').last(), '.agent-mode-picker'],
    ]
    for (const [what, thing, opens] of things) {
      const before = await interrupts()
      await thing.click()
      const open = page.locator(opens).filter({ visible: true })
      if (!await until(async () => await open.count(), 3000)) { problems.push(`pressing ${what} did not open it`); continue }
      await page.keyboard.press('Escape')
      if (!await until(async () => !await open.count(), 3000)) { problems.push(`Escape did not close ${what}`); await page.locator('.chat-lightbox:visible').click().catch(() => {}) }
      await sleep(1000)
      if (await interrupts() !== before) problems.push(`Escape with ${what} open interrupted the agent`)
    }
    // With nothing open it still does.
    const before = await interrupts()
    await page.keyboard.press('Escape')
    if (!await until(async () => await interrupts() > before, 3000)) problems.push('Escape with nothing open did not interrupt the agent')
    return problems
  })

  if (screen !== 'iphone') await step('a name dropped on a chat filters that chat', async () => {
    // The agents panel is where names are dragged from.
    const before = await chat()
    await page.evaluate(() => {
      const editor = window.__tldraw_editor__
      const shape = editor.getShape(window.__checksPanel.id)
      editor.createShape({ id: 'shape:checks-names', type: 'fleet-agents', x: shape.x + shape.props.w + 40, y: shape.y, props: { w: 420, h: 400, userId: shape.props.userId, deviceId: shape.props.deviceId } })
    })
    try {
      const name = page.locator('[data-shape-id="shape:checks-names"]:visible .fleet-agents-row', { hasText: OTHER_HELPER.name }).getByText(OTHER_HELPER.name).first()
      await name.waitFor({ state: 'visible' })
      const panel = await page.evaluate(() => { const b = window.__painted.panel().getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 } })
      await drag(await centre(name), panel)
      const zone = page.locator('.fleet-filter-dm-zone:visible').first()
      await zone.waitFor({ state: 'visible', timeout: 5000 }).catch(() => { throw new Error('dragging a name over the chat never offered to filter it') })
      await moveTo(await centre(zone))
      await sleep(300)
      await drop()
      const problems = []
      if (!await until(async () => (await chat()).filter.includes(OTHER_HELPER.name), 5000)) problems.push(`the chat's filter stayed ${(await chat()).filter}`)
      else if (!await until(async () => (await reader.position(theirs.said.mark)) !== null)) problems.push(`${OTHER_HELPER.name}'s messages never appeared`)
      const after = await chat()
      if (after.chats !== before.chats) problems.push(`it made ${after.chats - before.chats} new chat${after.chats - before.chats > 1 ? 's' : ''} instead of only filtering this one`)
      if (after.mode !== before.mode) problems.push(`the chat was showing “${before.mode}” traffic and changed to “${after.mode}”`)
      return problems
    } catch (error) {
      await report.evidence('a name dropped, before the names panel closed', reader, await page.locator('.fleet-agents-shape:visible').allTextContents().catch(() => null))
      throw error
    } finally {
      await page.evaluate(() => window.__tldraw_editor__.deleteShapes(['shape:checks-names'])).catch(() => {})
    }
  })

  report.page([reader])
  await reader.close()
}
