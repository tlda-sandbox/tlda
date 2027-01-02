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
import { addMicrophone, addSpeechService, quietLine, VOCABULARY } from './speech.mjs'
import { IOS_USER_AGENT, checkMutedMicRecovery } from './muted-mic.mjs'
import { refuseMicStart } from './stop-dictation.mjs'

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

async function chooseConversation(chat, who) {
  await chat.getByRole('button', { name: 'Conversations' }).tap()
  await chat.locator('.conv-agent-list').getByText(who.name, { exact: true }).tap()
  await chat.getByPlaceholder('Message ' + who.name, { exact: true }).waitFor()
}

// Bring only the older drafts across, so this browser has no remembered chat.
async function prepareFirstRecipient({ browser, contextOptions, url, page, people }) {
  await people.otherWorks({ said: 'How are the bees?', wrote: 'Checking hives', ran: 'ls hives' })
  await people.readerSays('Ready to plant')
  const previous = await browser.newPage(contextOptions)
  try {
    await previous.goto(url)
    const chat = previous.locator('.fleet-chat-shape:visible').first()
    const field = chat.locator('textarea').last()
    await chat.getByPlaceholder('Message ' + HELPER.name, { exact: true }).waitFor()
    await field.fill('Water the beds')
    await chooseConversation(chat, OTHER_HELPER)
    await field.fill('Count the bees')
    const drafts = await previous.waitForFunction(() => {
      const drafts = JSON.parse(localStorage.getItem('tlda-chat-drafts') || '{}')
      const texts = Object.values(drafts).map(draft => draft.text)
      if (!texts.includes('Water the beds') || !texts.includes('Count the bees')) return
      for (const draft of Object.values(drafts)) draft.ts -= 2 * 60 * 60 * 1000
      return JSON.stringify(drafts)
    })
    await page.addInitScript(data => localStorage.setItem('tlda-chat-drafts', data), await drafts.jsonValue())
  } finally {
    await previous.close()
  }

  // Hold the actual lookup until the device has failed to start.
  let pending = []
  await page.routeWebSocket(/\/ws\/fleet/, socket => {
    const server = socket.connectToServer()
    socket.onMessage(message => {
      const request = JSON.parse(String(message))
      if (pending && request.type === 'fleet-search' && request.limit === 1 && request.filterExpression === '!from:fleet:tlda') {
        pending.push(() => server.send(message))
      } else server.send(message)
    })
  })
  return () => {
    if (!pending.length) throw new Error('no recipient lookup')
    for (const deliver of pending) deliver()
    pending = null
  }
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
      if (item.closest('.conv-wave, .conv-draft-dot, .conv-add-btn svg')) continue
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
  const slowStart = 'the front page while the microphone opens slowly'
  const startup = 'the front page during a silent start'
  const twoParts = 'the front page over two recordings'
  if (touch) for (const place of [startup, slowStart, twoParts]) places.push([place, '/?name=reader', true])
  const byButton = 'the front page for three messages with Send'
  const byWord = 'the front page for three messages with the send word'
  const acrossSend = 'the front page for three messages with words during Send'
  const byEnter = 'the front page for three messages with Enter'
  const lateStop = 'the front page when the last words arrive after Stop'
  for (const roomy of [false, true]) places.push([lateStop, '/?name=reader', roomy])
  const sendStop = 'the front page with Send then Stop'
  const stopSend = 'the front page with Stop then Send'
  for (const place of [sendStop, stopSend]) places.push([place, '/?name=reader', true])
  const room = 'the front page in a quiet room'
  for (const place of [byButton, byWord, acrossSend, byEnter, room]) places.push([place, '/?name=reader', true])
  places.push([room, '/?name=reader', false])
  const reconnect = 'the front page after Fleet reconnects'
  if (touch) for (const roomy of [false, true]) places.push([reconnect, '/?name=reader', roomy])
  const firstRecipient = 'the front page when the first recipient arrives after a microphone failure'
  if (touch) places.push([firstRecipient, '/?name=reader', true])
  const switchAfterStop = 'the front page when switching after Stop'
  if (touch) places.push([switchAfterStop, '/?name=reader', false])
  const switchChat = 'the front page while switching chats'
  if (touch) for (const roomy of [false, true]) places.push([switchChat, '/?name=reader', roomy])
  for (const [place, address, roomy, checkMute] of places) {
    const look = roomy ? 'Roomy' : 'Compact'
    const name = checkMute ? `an iOS mute in a paper, ${look}` : `the microphone in ${place}, ${look}`
    if (!name.includes(only)) continue
    const outcome = { name, places: [] }
    const both = place === sendStop || place === stopSend
    const switching = place === switchChat || place === switchAfterStop
    const slowReply = place === acrossSend || both || switching
    await drawChats(server, READER.id, roomy ? 'roomy' : 'compact')
    const context = await browser.newContext(checkMute ? { ...contextOptions, userAgent: IOS_USER_AGENT[screen] } : contextOptions)
    await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
    await addMicrophone(context, { roomLevel: place === startup ? 0 : 0.004 })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    // Speak the default word on the phone and a configured alternative elsewhere.
    const sendWord = screen === 'iphone' ? 'send' : 'yarrows'
    const speech = await addSpeechService(page, {
      vocabulary: place === byWord ? VOCABULARY.map(word => word === 'yarrows' ? sendWord : word) : VOCABULARY,
    })
    const press = async locator => { if (touch) await locator.tap(); else await locator.click() }
    try {
      if (place === reconnect) {
        await people.otherWorks({ said: 'Checking the south hives', wrote: 'Taking notes', ran: 'ls hives' })
        await people.helperSays('Ready to plant')
        await page.addInitScript(() => {
          window.WebSocket = class extends WebSocket {
            constructor(...args) {
              super(...args)
              if (new URL(this.url).pathname === '/ws/fleet') window.__checksFleet = this
            }
          }
        })
      }
      const releaseRecipient = place === firstRecipient
        ? await prepareFirstRecipient({ browser, contextOptions, url: origin + address, page, people })
        : null
      // Give even a busy WebKit time for both taps or the switch before the backstop.
      if (slowReply) await saveSettings(server, READER.id, { 'voice-finalize-wait-ms': 5000 })
      if (switching) {
        // The last case sent to the beekeeper. Start each switch with the gardener.
        await people.readerSays(place === switchAfterStop ? 'Ready to plant' : 'Which bed should I water?')
        await people.otherWorks({ said: 'How are the bees?', wrote: 'Counting the hives', ran: 'ls hives' })
        await people.helperSays('Ready for a slow reply')
      }
      if (place === byWord && sendWord !== 'send') await saveSettings(server, READER.id, { 'voice-submit-words': 'yarrows' })
      await page.goto(`${origin}${address}`)
      await page.waitForFunction(() => document.querySelector('.fleet-chat-shape textarea'), null, { timeout: 60_000 })
      if (place !== firstRecipient) await sleep(4000)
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
      const holdMicOpen = () => page.evaluate(() => {
        const devices = navigator.mediaDevices
        const open = devices.getUserMedia
        window.__micStarts = 0
        devices.getUserMedia = async options => {
          if (options.audio?.sampleRate === 16000 && ++window.__micStarts === 1) {
            await new Promise(resolve => { window.__allowMic = resolve })
          }
          return open.call(devices, options)
        }
      })
      if (place === lateStop || both) {
        const problems = []
        const start = both ? await people.helperSays('What goes into each bed?') : null
        const send = page.locator(panel + ' .conv-send-btn')
        await field.fill('')
        await press(mic)
        if (!await until(speech.connected)) throw new Error('the speech service never connected')
        await sleep(900)
        // A slow tap can give the reply time to arrive. Hold it until after
        // the tap and verify that the service heard the whole phrase first.
        const release = speech.holdReplies()
        const expected = 'carrots daisies'
        try {
          await speech.say(expected.split(' '))
          if (!await until(() => speech.lastResult() === expected, 3000)) {
            throw new Error('the service heard “' + speech.lastResult() + '” before Stop')
          }
          if (place === sendStop) await press(send)
          await press(mic)
          if (place === stopSend) await press(send)
          if (both && await send.getAttribute('aria-busy') !== 'true') throw new Error('missed the pending send')
          const ended = await until(() => page.evaluate(() => window.__checksMicTrack?.readyState === 'ended'), 300)
          if (!ended) problems.push('the microphone track stayed live while waiting for the reply')
          await speech.say(['grapes'])
          await sleep(450)
          const extra = speech.bytesAfterFinalize()
          if (extra == null) problems.push('the service never received Finalize')
          // When Send came first, audio before Stop is still legitimate.
          else if (place !== sendStop && extra) problems.push('the service received ' + extra + ' audio bytes after Finalize')
          if (speech.lastResult() !== expected) problems.push('after Stop the service heard “' + speech.lastResult() + '”')
        } finally { release() }
        if (!await until(async () => !speech.connected() && await mic.getAttribute('aria-pressed') === 'false', 3500)) {
          problems.push('the microphone did not stop')
        }
        if (both) {
          if (!await until(async () => (await people.storedFromReader('carrots')).some(row => row.id > start), 5500)) {
            problems.push('the message never arrived')
          }
          const end = await people.helperSays('All beds checked')
          const { events } = await (await fetch(`${server}/api/events/range?type=chat&start=${start}&end=${end}`)).json()
          const sent = events.filter(e => e.id > start && e.id < end)
          if (!events.some(e => e.id === end) || sent.length !== 1 || sent[0].from !== READER.id ||
              sent[0].recipients?.length !== 1 || sent[0].recipients[0] !== HELPER.id || sent[0].text.toLowerCase() !== expected) {
            problems.push('expected one message to ' + HELPER.name + ', got ' + JSON.stringify(sent.map(e => [e.from, e.recipients, e.text])))
          }
          if (await field.inputValue()) problems.push('the sent draft stayed in the field')
        } else if ((await field.inputValue()).trim().toLowerCase() !== expected) {
          problems.push('after Stop the field held “' + await field.inputValue() + '”')
        }
        outcome.places.push({ where: 'a late transcript', problems, ok: !problems.length })
      } else if (place === room) {
        const errors = []
        const chat = page.locator(panel)
        await field.fill('')
        await holdMicOpen()
        await press(mic)
        await page.waitForFunction(() => window.__micStarts === 1)
        await chat.evaluate(root => {
          window.__quietWarnings = new Set()
          const collect = () => {
            for (const line of root.querySelectorAll('.conv-mic-failure, .fleet-voice-strip')) {
              if (line.textContent.trim()) window.__quietWarnings.add(line.textContent)
            }
          }
          window.__listenForWarning = new MutationObserver(collect)
          window.__listenForWarning.observe(root, { subtree: true, childList: true, characterData: true })
          collect()
          window.__allowMic()
        })
        if (!await until(speech.connected)) throw new Error('the speech service never connected')
        await sleep(900)
        // A false start from the recognizer, with only room noise in the audio.
        speech.speechStarted()
        await sleep(60_000)
        const { warnings, opens } = await page.evaluate(() => {
          window.__listenForWarning.disconnect()
          return { warnings: [...window.__quietWarnings], opens: window.__micStarts }
        })
        if (opens !== 1 || warnings.length || !speech.connected() || await mic.getAttribute('aria-pressed') !== 'true') {
          errors.push(JSON.stringify({ opens, warnings, connected: speech.connected() }))
        }
        if (roomy && !await chat.locator('.conv-wave').evaluate(quietLine)) errors.push('no flat line during quiet')
        // Delayed text stays in diagnostics. Tapping the listening mic
        // must still put every word in the field.
        const warning = chat.locator(roomy ? '.conv-mic-failure' : '.fleet-voice-strip')
        speech.speechStarted()
        const release = speech.holdReplies()
        try {
          await speech.say(['apples', 'baskets'])
          await sleep(2000)
          if (await warning.isVisible()) errors.push('a warning before the recognizer had time to answer')
          if (!await until(() => page.evaluate(() => window.__voiceLogs.some(line => line.includes('voice cause') && line.includes('no text yet'))), 11000)) errors.push('no diagnostic for unanswered speech')
          if (await warning.isVisible()) errors.push('waiting for text appeared in the composer')
        } finally { release() }
        if (roomy) await chat.getByRole('button', { name: 'Stop recording' }).waitFor()
        if (!await until(async () => !await warning.isVisible())) errors.push('warning stayed after words came back')
        await sleep(2500)
        await speech.say(['carrots', 'daisies'])
        await press(mic)
        if (!await until(async () => (await field.inputValue()).trim().toLowerCase() === 'apples baskets carrots daisies')) {
          errors.push('words after the pause: ' + await field.inputValue())
        }
        outcome.places.push({ where: 'one quiet minute, delayed text and talking again', problems: errors, ok: !errors.length })
      } else if (place === byButton || place === byWord || place === acrossSend || place === byEnter) {
        const start = await people.helperSays('What goes into each bed?')
        const send = page.locator(panel + ' .conv-send-btn')
        const key = await field.getAttribute('data-composer-draft-key')
        const messages = [['apples', 'baskets'], ['carrots', place === byWord ? 'baskets' : 'daisies'], ['ferns', 'grapes']]
        const problems = []
        await field.fill('')
        await press(mic)
        if (!await until(speech.connected)) throw new Error('the speech service never connected')
        await sleep(800)
        for (const [i, words] of messages.entries()) {
          if (place === acrossSend && i === 0) {
            // Hold the recognizer's first reply over the tap. The next word
            // is spoken while the button is busy, still on the same input.
            const release = speech.holdReplies()
            try {
              await speech.say(words)
              await press(send)
              if (await send.getAttribute('aria-busy') !== 'true') throw new Error('missed the pending send')
              await speech.say([messages[1][0]])
              await sleep(550)
            } finally {
              release()
            }
          } else {
            const rest = place === acrossSend && i === 1 ? words.slice(1) : words
            // Put the repeated noun and its command inside the 1.5 s echo window.
            const timing = place === byWord && i === 1 ? { wordMs: 120, gapMs: 50 } : undefined
            await speech.say(place === byWord ? [...rest, sendWord] : rest, timing)
            if (place === byEnter) {
              if (i === 0) await page.evaluate(() => document.activeElement?.blur())
              if (i === 1) {
                await field.focus()
                await page.keyboard.press('Shift+Enter')
                if (await field.inputValue() !== '\n') problems.push('Shift+Enter did not insert a newline')
              }
              if (i === 2) await mic.focus()
              await page.keyboard.press('Enter')
            } else if (place !== byWord) await press(send)
          }
          if (!await until(async () => (await people.storedFromReader(words[0])).some(row => row.id > start), 5500)) {
            problems.push(`no message for “${words.join(' ')}”`)
            break
          }
          if (!speech.connected() || await mic.getAttribute('aria-pressed') !== 'true') {
            problems.push(`recording stopped after “${words.join(' ')}”`)
            break
          }
          if (await field.inputValue() || await field.getAttribute('data-composer-draft-key') !== key) {
            problems.push('Send did not leave the same box empty')
          }
        }
        const end = await people.helperSays('All beds checked')
        const { events } = await (await fetch(`${server}/api/events/range?type=chat&start=${start}&end=${end}`)).json()
        const sent = events.filter(e => e.id > start && e.id < end)
        if (!events.some(e => e.id === end) || sent.length !== messages.length ||
            sent.some((e, i) => e.from !== READER.id || e.recipients?.length !== 1 ||
              e.recipients[0] !== HELPER.id || e.text.toLowerCase() !== messages[i].join(' '))) {
          problems.push(`expected three messages to ${HELPER.name}, got ${JSON.stringify(sent.map(e => [e.from, e.recipients, e.text]))}`)
        }
        outcome.places.push({ where: 'three sends on one recording', problems, ok: !problems.length })
      } else if (place === reconnect) {
        const errors = []
        const chat = page.locator(panel)
        const phrase = VOCABULARY.slice(0, 16)
        const wanted = phrase.join(' ')
        const key = await field.getAttribute('data-composer-draft-key')
        const start = await people.helperSays('First round of planting')
        await press(mic)
        await sleep(800)
        await speech.say(phrase.slice(0, 8))
        await page.waitForFunction(({ key, word }) =>
          JSON.parse(localStorage.getItem('tlda-chat-drafts') || '{}')[key]?.text.toLowerCase().includes(word), { key, word: phrase[7] })
        await page.evaluate(() => {
          window.__dropped = window.__checksFleet
          if (window.__dropped?.readyState !== WebSocket.OPEN) throw new Error('no open Fleet connection')
          window.__dropped.close()
        })
        await speech.say(phrase.slice(8))
        await page.waitForFunction(() => window.__dropped.readyState === WebSocket.CLOSED &&
          window.__checksFleet !== window.__dropped && window.__checksFleet.readyState === WebSocket.OPEN)
        await page.waitForFunction(({ key, wanted }) =>
          JSON.parse(localStorage.getItem('tlda-chat-drafts') || '{}')[key]?.text.trim().toLowerCase() === wanted, { key, wanted })
        if (!roomy) await press(mic)
        const openChat = async (box, who) => {
          if (roomy) {
            await press(box.getByRole('button', { name: 'Conversations' }))
            await press(box.locator('.conv-agent-list').getByText(who.name, { exact: true }))
          } else {
            await page.locator('.fleet-filter-btn:visible').first().dispatchEvent('pointerup')
            const row = page.locator('.fleet-filter-choices .fleet-agents-row:visible', { hasText: who.name })
            await press(row.locator('.fleet-agents-row-main').getByText(who.name).first())
          }
        }
        await openChat(chat, OTHER_HELPER)
        await chat.getByText('Checking the south hives', { exact: false }).first().waitFor()
        if (await field.inputValue()) errors.push('the second chat inherited the first draft')
        await field.fill('Count the bees')
        const secondKey = await field.getAttribute('data-composer-draft-key')
        if (key === secondKey) throw new Error('the two recipients share one draft')
        await sleep(700)
        await page.reload()
        const second = page.locator('.fleet-chat-shape:visible').filter({ has: page.locator('textarea:visible') }).first()
        const box = second.locator('textarea:visible').last()
        await box.waitFor()
        if (await box.getAttribute('data-composer-draft-key') !== secondKey) await openChat(second, OTHER_HELPER)
        if (!await until(async () => (await box.inputValue()) === 'Count the bees')) errors.push('B did not keep its own text')
        await openChat(second, HELPER)
        if (!await until(async () => (await box.getAttribute('data-composer-draft-key')) === key &&
            (await box.inputValue()).trim().toLowerCase() === wanted)) errors.push('A did not get its exact text back once')
        const end = await people.helperSays('Second round of planting')
        const { events } = await (await fetch(`${server}/api/events/range?type=chat&start=${start}&end=${end}`)).json()
        if (!events.some(e => e.id === end) || events.some(e => e.id > start && e.from === READER.id)) errors.push('missing marker or unexpected automatic Send')
        outcome.places.push({ where: 'a Fleet drop during speech, another draft and reload', problems: errors, ok: !errors.length })
      } else if (place === slowStart) {
        const chat = page.locator(panel)
        const errors = []
        await field.fill('')
        await holdMicOpen()
        await press(mic)
        await page.waitForFunction(() => window.__micStarts === 1)
        await sleep(2300)
        if (await chat.locator('.conv-mic-failure').isVisible()) errors.push('warning while waiting for permission')
        await press(mic)
        await page.evaluate(() => {
          // Deliver the first timer late, before WebKit can post any audio.
          const source = MediaStreamAudioSourceNode.prototype
          const connect = source.connect
          source.connect = function (...args) {
            source.connect = connect
            const result = connect.apply(this, args)
            queueMicrotask(() => {
              const start = performance.now()
              while (performance.now() - start < 2100) { /* busy page */ }
              window.__openingDelayed = true
            })
            return result
          }
          window.__allowMic()
        })
        await page.waitForFunction(() => window.__openingDelayed)
        await sleep(500)
        await speech.say(['daisies', 'hedges'])
        await chat.getByRole('button', { name: 'Stop recording' }).waitFor()
        if (await page.evaluate(() => window.__micStarts) !== 1) errors.push('a slow opening was interrupted by a retry')
        await press(mic)
        if (!await until(async () => (await field.inputValue()).trim().toLowerCase() === 'daisies hedges')) errors.push('missing words after a slow opening')
        outcome.places.push({ where: 'slow microphone', problems: errors, ok: !errors.length })
      } else if (place === startup) {
        const chat = page.locator(panel)
        const errors = []
        const warning = chat.locator('.conv-mic-failure')
        await field.fill('')
        await holdMicOpen()
        await press(mic)
        await page.waitForFunction(() => window.__micStarts === 1)
        await press(mic)
        await sleep(350)
        if (await mic.getAttribute('aria-label') !== 'Listening' || await mic.getAttribute('aria-pressed') !== 'true'
            || await warning.isVisible() || !await chat.locator('.conv-wave').evaluate(quietLine)) {
          errors.push('a second tap while the microphone opened did not leave it lit, quiet and listening')
        }
        await page.evaluate(() => window.__allowMic())
        await press(chat.locator('.conv-send-btn'))
        if (!await until(async () => (await warning.allTextContents()).includes('Nothing heard yet'), 900)) errors.push('empty Send was silent')
        if (!await until(() => page.evaluate(() => window.__micStarts === 2), 3800)) errors.push('no automatic retry after two seconds of zero samples')
        if ((await warning.allTextContents()).includes('Can’t hear you yet')) errors.push('warning during the automatic retry')
        if (!await chat.locator('.conv-wave').evaluate(quietLine)) errors.push('no flat line for zero samples')
        if (!await until(async () => (await warning.allTextContents()).includes('No mic input. Tap to retry.'), 10500)) {
          errors.push('no way to try again')
        } else {
          if (await warning.evaluate(node => node.scrollWidth > node.clientWidth)) errors.push('clipped retry message')
          await press(mic)
          await page.waitForFunction(() => window.__micStarts === 3)
          await sleep(700)
          await speech.say(['apples', 'baskets'])
          await chat.getByRole('button', { name: 'Stop recording' }).waitFor()
          if (await warning.isVisible()) errors.push('warning persisted after words came back')
          const key = await field.getAttribute('data-composer-draft-key')
          await page.waitForFunction(key => JSON.parse(localStorage.getItem('tlda-chat-drafts') || '{}')[key]?.text.trim().toLowerCase() === 'apples baskets', key)
          await page.reload()
          await page.waitForFunction(key => [...document.querySelectorAll('textarea')].some(box =>
            box.dataset.composerDraftKey === key && box.getBoundingClientRect().width && box.value.trim().toLowerCase() === 'apples baskets'), key)
        }
        outcome.places.push({ where: 'double tap, silence, retry, words and reload', problems: errors, ok: !errors.length })
      } else if (place === twoParts) {
        const chat = page.locator(panel)
        const check = chat.getByRole('button', { name: 'Stop recording' })
        for (const interrupted of [false, true]) {
          const errors = []
          const words = interrupted ? ['carrots', 'ferns'] : ['daisies', 'grapes']
          const start = await people.helperSays('Checking both parts')
          await field.fill('')
          await press(mic)
          await sleep(800)
          await speech.say([words[0]])
          await check.waitFor()
          if (interrupted) {
            // Another tab turns on its mic, taking this recording away.
            await page.evaluate(() => {
              const peer = new BroadcastChannel('fleet-voice-mic')
              peer.postMessage('mic-start')
              peer.close()
            })
            await chat.locator('.conv-mic-btn[aria-pressed="false"]').waitFor()
            if (await chat.locator('.conv-mic-failure, .fleet-voice-strip').count()) errors.push('warning when another tab took the mic')
          } else await press(check)
          if (!await until(async () => (await field.inputValue()).trim().toLowerCase() === words[0], 5000)) errors.push('missing first part')
          await press(mic)
          await sleep(800)
          await speech.say([words[1]])
          await check.waitFor()
          await press(chat.locator('.conv-send-btn'))
          await until(async () => (await people.storedFromReader(words[1])).length > 0)
          await press(chat.getByRole('button', { name: 'Cancel dictation' }))
          const end = await people.helperSays('Both parts checked')
          const { events } = await (await fetch(`${server}/api/events/range?type=chat&start=${start}&end=${end}`)).json()
          const sent = events.filter(e => e.id > start && e.id < end)
          if (!events.some(e => e.id === end) || sent.length !== 1 || sent[0].from !== READER.id ||
              sent[0].text.toLowerCase() !== words.join(' ')) errors.push('both parts did not arrive together in order')
          outcome.places.push({ where: interrupted ? 'after another tab took the mic' : 'after the check', problems: errors, ok: !errors.length })
        }
        await press(mic)
        await sleep(800)
        await speech.say(['radishes'])
        await check.waitFor()
        speech.cut()
        await sleep(8500)
        if (await chat.locator('.conv-mic-failure').count()) throw new Error('warning before ten seconds without a connection')
        await chat.locator('.conv-mic-failure').filter({ hasText: 'Voice disconnected' }).waitFor()
        await page.waitForFunction(key => JSON.parse(localStorage.getItem('tlda-chat-drafts') || '{}')[key]?.text.trim().toLowerCase() === 'radishes',
          await field.getAttribute('data-composer-draft-key'))
        outcome.places.push({ where: 'warning while the mic works but the recognizer is down', problems: [], ok: true })
      } else if (place === firstRecipient) {
        const chat = page.locator(panel)
        if (!(await field.getAttribute('data-composer-draft-key'))?.endsWith('>[]')) throw new Error('a chat was already selected')
        await field.fill('Plant peas')
        await press(field)
        await refuseMicStart(page)
        await press(mic)
        await page.waitForFunction(() => window.__checksStopDictation.read().failures === 1)
        releaseRecipient()
        await chat.getByPlaceholder('Message ' + HELPER.name, { exact: true }).waitFor()
        await chat.getByRole('button', { name: 'Retry microphone' }).waitFor()
        const merged = 'Water the beds\nPlant peas'
        if (await field.inputValue() !== merged) throw new Error('the first recipient did not get both parts of the draft')
        await chooseConversation(chat, OTHER_HELPER)
        if (await mic.getAttribute('aria-pressed') !== 'false') throw new Error('the mic followed a switch to a different person')
        if (await field.inputValue() !== 'Count the bees') throw new Error('the second draft changed')
        await chooseConversation(chat, HELPER)
        const restored = await field.inputValue()
        if (restored !== merged) throw new Error(`the first draft came back as “${restored}”`)
        outcome.places.push({ where: 'switching after the first draft loads', problems: [], ok: true })
      } else if (place === switchAfterStop) {
        const problems = []
        const first = await field.getAttribute('data-composer-draft-key')
        const choose = async who => {
          await page.locator('.fleet-filter-btn:visible').first().dispatchEvent('pointerup')
          const row = page.locator('.fleet-filter-choices .fleet-agents-row:visible', { hasText: who.name })
          await press(row.locator('.fleet-agents-row-main').getByText(who.name).first())
        }
        await field.fill('Water')
        await field.evaluate(box => box.setSelectionRange(box.value.length, box.value.length))
        await press(mic)
        if (!await until(speech.connected)) throw new Error('the speech service never connected')
        await sleep(900)
        const release = speech.holdReplies()
        try {
          await speech.say(['tulips'], { wordMs: 225 })
          if (!await until(() => speech.lastResult() === 'tulips', 3000)) throw new Error('the recognizer did not hear tulips')
          await press(mic)
          const tapped = Date.now()
          await choose(OTHER_HELPER)
          await page.locator(panel).getByText('How are the bees?', { exact: false }).first().waitFor()
          if (first === await field.getAttribute('data-composer-draft-key')) throw new Error('no switch to the second draft')
          if (await field.inputValue()) problems.push('the first draft followed the switch')
          await field.fill('Count the bees')
          if (Date.now() - tapped >= 5000) problems.push('the switch missed the wait for speech')
        } finally { release() }
        const saved = await until(() => page.evaluate(key =>
          JSON.parse(localStorage.getItem('tlda-chat-drafts') || '{}')[key]?.text === 'Water tulips', first), 6000)
        if (!saved) problems.push('the first draft did not keep the delayed word')
        if (!await until(async () => !speech.connected() && await mic.getAttribute('aria-pressed') === 'false', 3000)) {
          problems.push('the stopped recording stayed open in the second chat')
        }
        if (await field.inputValue() !== 'Count the bees') problems.push('the second draft changed after the reply')
        await choose(HELPER)
        if (!await until(async () => await field.getAttribute('data-composer-draft-key') === first)) throw new Error('the first draft did not reopen')
        if (await field.inputValue() !== 'Water tulips') problems.push('after returning the first draft held “' + await field.inputValue() + '”')
        outcome.places.push({ where: 'the two drafts after a delayed final', problems, ok: !problems.length })
      } else if (place === switchChat) {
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
        const checkRecipient = async who => {
          if (!roomy) return
          const button = chat.locator('.conv-picker-trigger')
          if (await button.textContent()) errors.push('A name appeared on the conversation button')
          const placeholder = await field.getAttribute('placeholder')
          if (placeholder !== 'Message ' + who.name) errors.push(`Send to ${who.name} had placeholder “${placeholder}”`)
        }
        await checkRecipient(HELPER)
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
        await checkRecipient(OTHER_HELPER)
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
        await checkMutedMicRecovery({ page, field, mic, press, speech, roomy, people, server })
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
          await press(mic); await sleep(700); await speech.say([word(1), word(2)])
          await page.locator(panel).getByRole('button', { name: 'Stop recording' }).waitFor()
          await press(mic)
          const wanted = `North ${word(1)} ${word(2)} south`
          if (!await until(async () => await field.inputValue() === wanted, 5000)) lost.push(`stopping left “${await field.inputValue()}”, not “${wanted}”`)
          await page.keyboard.press(engine === 'webkit' ? 'Meta+z' : 'Control+z')
          if (!await until(async () => await field.inputValue() === 'North  south', 2000)) { await page.keyboard.press('Control+z'); if (!await until(async () => await field.inputValue() === 'North  south', 2000)) lost.push(`one Undo left “${await field.inputValue()}”`) }
          const ways = [['Send', () => press(page.locator(`${panel} .conv-send-btn`).first())], ['Enter', () => page.keyboard.press('Enter')]]
          for (const [i, [way, send]] of ways.entries()) {
            await field.fill(''); await sleep(400)
            if (await mic.getAttribute('aria-pressed') !== 'true') await press(mic)
            await sleep(900)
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
    if (place === byWord && sendWord !== 'send') await saveSettings(server, READER.id, { 'voice-submit-words': 'send, send it, sent' })
    if (slowReply) await saveSettings(server, READER.id, { 'voice-finalize-wait-ms': 1500 })
  }
  await drawChats(server, READER.id, null)
}
