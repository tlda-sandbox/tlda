// Turning on the microphone leaves the message, controls and transcript in place.
//
// The row used to give way to a bar of moving waves, and the button beside it
// jumped (Dec 31). So every frame is read, from before the press until after
// the stop: where each part of the chat is, and in Roomy how it is painted. In
// Compact your words appear as you say them and the box's ring takes a color,
// so there only places and sizes are held to.
import { createDocument, drawChats, saveSettings } from './app-copy.mjs'
import { HELPER, openPeople, OTHER_HELPER, READER } from './people.mjs'
import { SCREENS } from './reader.mjs'
import { addMicrophone, addSpeechService, VOCABULARY } from './speech.mjs'
import { IOS_USER_AGENT, checkMutedMicRecovery } from './muted-mic.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await check()) return true
  return false
}

export const id = 'microphone'
export const title = 'Dictation leaves the message, controls and transcript in place'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: { label: 'standard settings' } }

export async function prepare({ copy, appDir, dir }) {
  const project = await createDocument(copy.origin)
  // With only one, the front page goes straight to it.
  await createDocument(copy.origin, 'shed-notes')
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  for (let i = 0; i < 3; i++) await people.helperSays(people.passagesOf(2).text)
  return { project, people, close: () => people.close() }
}

const MIC = '.fleet-composer-mic-toggle, .conv-mic-btn'

// Runs in the page: what changed, frame by frame, outside the microphone.
export function watchChat({ panel, mic, paint }) {
  const root = document.querySelector(panel)
  const name = item => `${item.tagName.toLowerCase()}${typeof item.className === 'string' && item.className ? '.' + item.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`
  const read = () => {
    const parts = new Map(), from = root.getBoundingClientRect()
    for (const item of [root, ...root.querySelectorAll('*'), ...document.querySelectorAll('#voice-hud')]) {
      // A finger on a chat brings up its panel buttons, whatever it presses.
      if (item.closest(mic) || item.closest('.fleet-btn-group')) continue
      // The trace and cancel glyph change. Their field and button still count.
      if (item.closest('.conv-wave, .conv-add-btn svg')) continue
      const box = item.getBoundingClientRect()
      const style = getComputedStyle(item)
      if (!box.width || !box.height || style.visibility === 'hidden' || style.opacity === '0') continue
      const at = [box.left - from.left, box.top - from.top, box.width, box.height].map(Math.round).join()
      const look = paint ? [style.color, style.backgroundColor, style.boxShadow.replace(/rgba\(0, 0, 0, 0\)[^,]*(,|$)/g, ''), style.borderColor, style.opacity,
        item.tagName === 'TEXTAREA' ? `${item.value}|${item.placeholder}` : [...item.childNodes].filter(node => node.nodeType === 3).map(node => node.data).join('')].join(' ') : ''
      parts.set(item, { name: name(item), at, look })
    }
    return parts
  }
  const first = read(), changes = [], seen = new Set(), began = performance.now()
  let on = true, frames = 0
  const say = (key, text) => { if (!seen.has(key)) { seen.add(key); changes.push(`${Math.round(performance.now() - began)} ms: ${text}`) } }
  const frame = () => {
    if (!on) return
    frames++
    const now = read()
    for (const [item, was] of first) {
      const is = now.get(item)
      if (!is) say(`${was.name} gone`, `${was.name} went away`)
      else if (is.at !== was.at) say(`${was.name} moved`, `${was.name} went from ${was.at} to ${is.at}`)
      else if (is.look !== was.look) say(`${was.name} look`, `${was.name} went from “${was.look.slice(0, 90)}” to “${is.look.slice(0, 90)}”`)
    }
    for (const [item, is] of now) if (!first.has(item)) say(`${is.name} new`, `${is.name} appeared at ${is.at}`)
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
  window.__micWatch = { stop: () => { on = false; return { changes, frames } } }
}

export async function run({ browser, origin: server, browserOrigin: origin, project, screen, people, report, only = '' }) {
  const { context: contextOptions, engine } = SCREENS[screen], touch = engine === 'webkit'
  const paper = `/?project=${project}&name=reader&fleetLayout=2x2`
  const places = [false, true].flatMap(roomy => [
    ['the front page', '/?name=reader', roomy],
    ['a paper', paper, roomy],
    ['the inbox in a paper', paper, roomy],
    ...(touch ? [['a paper', paper, roomy, true]] : []),
  ])
  const switchChat = 'the front page while switching chats'
  if (touch) for (const roomy of [false, true]) places.push([switchChat, '/?name=reader', roomy])
  for (const [place, address, roomy, checkMute] of places) {
    const look = roomy ? 'Roomy' : 'Compact'
    const name = checkMute ? `an iOS mute in a paper, ${look}` : `the microphone in ${place}, ${look}`
    if (!name.includes(only)) continue
    const outcome = { name, places: [] }
    await drawChats(server, READER.id, roomy ? 'roomy' : 'compact')
    const context = await browser.newContext(checkMute ? { ...contextOptions, userAgent: IOS_USER_AGENT[screen] } : contextOptions)
    await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
    await addMicrophone(context)
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    const speech = await addSpeechService(page)
    const press = async locator => { if (touch) await locator.tap(); else await locator.click() }
    try {
      if (place === switchChat) {
        // Give even a busy WebKit time to switch before the send backstop.
        await saveSettings(server, READER.id, { 'voice-finalize-wait-ms': 5000 })
        await people.otherWorks({ said: 'How are the bees?', wrote: 'Counting the hives', ran: 'ls hives' })
        await people.helperSays('Ready for a slow reply')
      }
      await page.goto(`${origin}${address}`)
      await page.waitForFunction(() => document.querySelector('.fleet-chat-shape textarea'), null, { timeout: 60_000 })
      await sleep(4000)
      const panel = await page.evaluate(async ({ inbox, front }) => {
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
        if (inbox) {
          const row = [...document.querySelectorAll('.fleet-inbox-row, .fleet-inbox-thread')].find(item => item.getBoundingClientRect().width)
          if (row) for (const type of ['pointerdown', 'pointerup', 'click']) row.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 5, isPrimary: true }))
          await wait(2500)
        }
        const chats = [...document.querySelectorAll('.fleet-chat-shape')].filter(item => item.getBoundingClientRect().width && item.querySelector('textarea') && !!item.closest('.fleet-inbox-conv-panel') === inbox)
        const chat = chats.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)[0]
        if (!chat) return null
        chat.setAttribute('data-checks-mic', '')
        // A chat in a paper can stand off the side; bring it in, as a person does.
        if (!front) {
          const box = chat.getBoundingClientRect(), editor = window.__tldraw_editor__, camera = editor.getCamera()
          if (box.left < 60 || box.right > innerWidth) editor.setCamera({ ...camera, x: camera.x + (Math.min(80, innerWidth - box.width) - box.left) / camera.z })
          await wait(800)
        }
        return '[data-checks-mic]'
      }, { inbox: place.includes('inbox'), front: place.includes('front') })
      if (!panel) throw new Error('no chat was there to speak into')
      const field = page.locator(`${panel} textarea`).last(), mic = page.locator(`${panel} :is(${MIC})`).first()
      if (place === switchChat) {
        // Until the second send, hold the first word at the speech service.
        // A repeated tap belongs to the first draft, a tap in another chat doesn't.
        const errors = []
        const start = await people.helperSays('Which flowers?')
        await field.fill('Water')
        await field.evaluate(box => box.setSelectionRange(box.value.length, box.value.length))
        await press(mic)
        if (!await until(speech.connected)) throw new Error('the speech service never connected')
        await sleep(900)
        const release = speech.holdReplies()
        await speech.say(['tulips'], { wordMs: 225 })
        const chat = page.locator(panel)
        const send = chat.locator('.conv-send-btn, .fleet-chat-send-hint').first()
        const tapped = Date.now()
        await press(send)
        if (await send.getAttribute('aria-busy') !== 'true') errors.push('no sign that Send was waiting for the word')
        const box = await send.boundingBox()
        await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
        if (roomy) {
          await press(chat.getByRole('button', { name: 'Conversations' }))
          await press(chat.locator('.conv-agent-list').getByText(OTHER_HELPER.name, { exact: true }))
        } else {
          await page.locator('.fleet-filter-btn:visible').first().dispatchEvent('pointerup')
          const row = page.locator('.fleet-filter-choices .fleet-agents-row:visible', { hasText: OTHER_HELPER.name })
          await press(row.locator('.fleet-agents-row-main').getByText(OTHER_HELPER.name).first())
        }
        await chat.getByText('How are the bees?', { exact: false }).first().waitFor()
        const reply = roomy ? 'Check the south hives' : 'Check the north hives'
        await field.fill(reply)
        await press(send)
        if (!await until(async () => (await people.storedFromReader(reply)).length > 0, 2500)) {
          errors.push('the second message did not go while the first was waiting')
        }
        if (Date.now() - tapped >= 5000) errors.push('the switch missed the wait for speech')
        release()
        await sleep(Math.max(1000, 5500 - (Date.now() - tapped)))
        const end = await people.helperSays('End of slow reply')
        const response = await fetch(`${server}/api/events/range?type=chat&start=${start}&end=${end}`)
        const { events } = await response.json()
        if (!events.some(e => e.id === end)) throw new Error('the server did not return the end marker')
        const sent = events.filter(e => e.id > start && e.id < end)
        const left = await field.inputValue()
        const received = (who, text) => sent.some(e => e.from === READER.id && e.text === text
          && e.recipients?.length === 1 && e.recipients[0] === who.id)
        if (sent.length !== 2 || !received(HELPER, 'Water tulips') || !received(OTHER_HELPER, reply) || left) {
          errors.push(`expected “Water tulips” to ${HELPER.name} and “${reply}” to ${OTHER_HELPER.name}, got ${JSON.stringify(sent.map(e => [e.from, e.recipients, e.text]))}, box held “${left}”`)
        }
        outcome.places.push({ where: 'sending a second chat before the first word comes back', problems: errors, ok: !errors.length })
      } else if (checkMute) {
        await checkMutedMicRecovery({ page, field, mic, press, speech, roomy })
        outcome.places.push({ where: 'recovering from an iOS mute', problems: [], ok: true })
      } else {
        const problems = []
        // In Compact the words go into the box as you speak, and the first of them
        // would bring up what any typing does (the scissors), so it starts with one.
        for (const [when, draft] of [roomy ? ['the first press, with nothing written', ''] : ['the first press, with a word written', 'So'], ['the second press, with three lines written', 'The north bed is dry.\nThe south bed is not.\nOn']]) {
          await field.fill(draft); await sleep(1500)
          const micLooks = () => mic.evaluate(item => { const style = getComputedStyle(item); return `${style.color} on ${style.backgroundColor}` })
          const before = await micLooks()
          await page.evaluate(watchChat, { panel, mic: MIC, paint: roomy })
          await press(mic)
          await sleep(700)
          await speech.say([VOCABULARY[3], VOCABULARY[7]])
          await sleep(1500)
          const { changes, frames } = await page.evaluate(() => window.__micWatch.stop())
          if (frames < 20) problems.push(`${when}: only ${frames} frames were seen, too few to tell`)
          problems.push(...changes.slice(0, 8).map(change => `${when}, after ${change}`), ...changes.length > 8 ? [`${when}: and ${changes.length - 8} more`] : [])
          await press(page.locator(`${panel} :is(${MIC}, .conv-dict-finish-btn):visible`).last())
          if (!await until(async () => (await field.inputValue()).includes(VOCABULARY[7]), 6000)) problems.push(`${when}: after stopping, the box holds “${await field.inputValue()}”, without the words said`)
          await sleep(800)
          // A finger leaves nothing behind it; a mouse is still over the button.
          if (touch && await micLooks() !== before) problems.push(`${when}: after stopping, the microphone was ${await micLooks()}, not ${before} as at first`)
        }
        outcome.places.push({ where: 'outside the microphone', problems, ok: !problems.length })
        // The words are held back until you stop, so every way of stopping has to bring them.
        if (roomy) {
          const lost = [], word = i => VOCABULARY[i]
          await field.fill('North  south'); await field.evaluate(box => { box.focus(); box.setSelectionRange(6, 6) })
          await press(mic); await sleep(700); await speech.say([word(1), word(2)]); await press(mic)
          const wanted = `North ${word(1)} ${word(2)} south`
          if (!await until(async () => await field.inputValue() === wanted, 5000)) lost.push(`stopping left “${await field.inputValue()}”, not “${wanted}”`)
          await page.keyboard.press(engine === 'webkit' ? 'Meta+z' : 'Control+z')
          if (!await until(async () => await field.inputValue() === 'North  south', 2000)) { await page.keyboard.press('Control+z'); if (!await until(async () => await field.inputValue() === 'North  south', 2000)) lost.push(`one Undo left “${await field.inputValue()}”`) }
          const ways = [['Send', () => press(page.locator(`${panel} .conv-send-btn`).first())], ...touch ? [] : [['Enter', () => page.keyboard.press('Enter')]]]
          for (const [i, [way, send]] of ways.entries()) {
            await field.fill(''); await sleep(400)
            await press(mic); await sleep(900)
            await speech.say([word(10 + i)])
            if (way === 'Enter') await field.focus()
            await send()
            if (!await until(async () => (await people.storedFromReader(word(10 + i))).length > 0, 8000)) lost.push(`${way} while listening did not send “${word(10 + i)}”`)
          }
          outcome.places.push({ where: 'what was said', problems: lost, ok: !lost.length })
        }
      }
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(item => item.ok)
    if (!outcome.ok) await report.evidence(name, { page }, checkMute
      ? await page.evaluate(() => window.__voiceLogs?.slice()).catch(() => null)
      : null)
    report.step(outcome)
    await context.close()
  }
  await drawChats(server, READER.id, null)
}
