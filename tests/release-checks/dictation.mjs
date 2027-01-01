// What you say goes into the message you're writing: all of it, once, in order.
//
// The steps come from what went wrong: clicking into another chat and having
// words go nowhere (Nov 13), losing words while touching nothing (Dec 2), and
// a message sent without its last sentence (Dec 25).
import { createDocument, drawChats } from './app-copy.mjs'
import { HELPER, openPeople, OTHER_HELPER, READER } from './people.mjs'
import { SCREENS } from './reader.mjs'
import { VOCABULARY, addMicrophone, addSpeechService } from './speech.mjs'
import { checkFailedMicStop } from './stop-dictation.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 10_000) => {
  const deadline = Date.now() + ms
  let last
  while (!(last = await check())) { if (Date.now() > deadline) return last; await sleep(100) }
  return last
}

export const id = 'voice'
export const title = 'What you say goes into the message you’re writing'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: { label: 'standard settings' } }

export async function prepare({ copy, appDir, dir }) {
  const project = await createDocument(copy.origin)
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  for (let i = 0; i < 3; i++) await people.helperSays(people.passagesOf(2).text)
  return { project, people, close: () => people.close() }
}

const spoken = text => (text.toLowerCase().match(/[a-z]+/g) ?? []).filter(word => VOCABULARY.includes(word))
const list = words => words.length ? `“${words.join(' ')}”` : 'nothing'

export async function run({ browser, origin: server, browserOrigin: origin, project, screen, people, report, only = '', place = 'a document' }) {
  const front = place === 'the front page' // which has one chat, on no canvas
  const { context: contextOptions, engine } = SCREENS[screen]
  const touch = engine === 'webkit'
  const pageErrors = []
  const context = await browser.newContext(contextOptions)
  await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
  await addMicrophone(context)
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
  let committedLosses = 0
  let transcriptFinals = 0
  page.on('console', message => {
    const line = message.text()
    if (line.startsWith('voice: COMMITTED TEXT LOST')) committedLosses++
    if (line.startsWith('voice: assembly: append final')) transcriptFinals++
  })
  const speech = await addSpeechService(page)
  // Words appear as you say them in Compact; a phone starts on Roomy.
  await drawChats(server, READER.id, 'compact')
  const press = async locator => { if (touch) await locator.tap(); else await locator.click() }
  await page.goto(front ? `${origin}/?name=reader` : `${origin}/?project=${project}&name=reader${screen === 'iphone' ? '' : '&fleetLayout=3-col'}`)
  await page.waitForFunction(front => !!window.__tldraw_editor__ !== front && document.querySelector('.fleet-chat-shape textarea'), front, { timeout: 60_000 })
  await sleep(5000)
  // A phone's chat starts beside the page; slide it in, as a person does.
  if (!front) await page.evaluate(() => {
    const box = [...document.querySelectorAll('.fleet-chat-shape')].map(item => item.getBoundingClientRect()).filter(item => item.width).sort((a, b) => a.x - b.x)[0]
    if (box.x >= 0 && box.x + box.width <= innerWidth) return
    const editor = window.__tldraw_editor__, camera = editor.getCamera()
    editor.setCamera({ ...camera, x: camera.x - (box.x - 5) / camera.z })
  })
  await sleep(2000)

  // By name, left to right: using a chat brings it forward, which changes their
  // order in the page.
  const names = front ? ['the only one'] : await page.evaluate(() => [...document.querySelectorAll('.fleet-hud [data-shape-type="fleet-chat"]')]
    .map(item => ({ id: item.dataset.shapeId, box: item.getBoundingClientRect() }))
    .filter(({ box }) => box.width && box.x >= 0 && box.right <= innerWidth && box.bottom <= innerHeight)
    .sort((a, b) => a.box.x - b.box.x || a.box.y - b.box.y).map(({ id }) => id))
  if (!names.length) throw new Error('no chat was on screen')
  const chat = i => front ? page.locator('.fleet-chat-shape:visible').first() : page.locator(`.fleet-hud [data-shape-id="${names[i]}"]`).first()
  const boxOf = i => chat(i).locator('textarea').last()
  const inBox = async i => spoken(await boxOf(i).inputValue())
  const sent = async i => spoken(await chat(i).innerText())
  const recording = () => page.locator('.fleet-composer-mic-toggle[aria-label="Stop dictation"]:visible, .fleet-composer-mic-toggle[aria-pressed="true"]:visible').count()
  let next = 0
  const words = count => Array.from({ length: count }, () => VOCABULARY[next++ % VOCABULARY.length])
  /** Whether `wanted` runs through `text` in one piece. */
  const has = (text, wanted) => text.join(' ').includes(wanted.join(' '))
  /** What is wrong with the words in a box, once they have had time to arrive. */
  const shows = async (i, wanted, where) => {
    await until(async () => (await inBox(i)).join(' ') === wanted.join(' '), 6000)
    const got = await inBox(i)
    return got.join(' ') === wanted.join(' ') ? [] : [`${where} had ${list(got)}, and not ${list(wanted)}`]
  }
  const sayAndCommit = async said => {
    const before = transcriptFinals
    await speech.say(said)
    if (!await until(() => transcriptFinals > before, 6000)) throw new Error('no final arrived for the spoken draft')
  }
  const lostWhile = (before, action) => committedLosses === before ? [] : [`a committed-text warning appeared ${action}`]

  const step = async (name, body, where = 'in the message box') => {
    if (!name.includes(only)) return
    const outcome = { name, places: [] }
    try {
      speech.restore()
      await boxOf(0).fill('')
      await press(boxOf(0)); await sleep(300)
      if (!await recording()) { await press(chat(0).locator('.fleet-composer-mic-toggle')); if (!await until(async () => speech.connected() && await recording(), 8000)) throw new Error('dictation never started') }
      await sleep(1500)
      const problems = await body()
      outcome.places.push({ where, problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) await report.evidence(name, { page }, await page.evaluate(() => window.__voiceLogs?.slice(-120) ?? null).catch(() => null))
    report.step(outcome)
  }

  for (const [name, hold] of [['a second tap stops dictation after another microphone failure', false], ['stopping dictation releases a late microphone without touching the draft', true]]) {
    if (!name.includes(only)) continue
    const outcome = { name, places: [] }
    try {
      await checkFailedMicStop({ page, field: boxOf(0), mic: chat(0).locator('.fleet-composer-mic-toggle'), press, speech, hold, stopByStatus: hold })
      outcome.places.push({ where: 'in the message box', ok: true, problems: [] })
    } catch (error) {
      outcome.error = error.message
      await report.evidence(name, { page }, await page.evaluate(() => window.__voiceLogs?.slice(-120)))
    }
    outcome.ok = !outcome.error
    report.step(outcome)
  }

  await step('what you say turns up once and in order', async () => {
    const said = words(8)
    await speech.say(said)
    return shows(0, said, 'the box')
  })

  await step('pressing Enter straight after speaking sends the last words too', async () => {
    const said = words(6)
    await speech.say(said, { gapMs: 20 })
    await sleep(150) // about as fast as a person can
    await page.keyboard.press('Enter')
    await until(async () => has(await sent(0), said), 5000)
    const problems = has(await sent(0), said) ? [] : [`the message didn’t have all of ${list(said)}; the box had ${list(await inBox(0))}`]
    await sleep(2000)
    const left = await inBox(0)
    return [...problems, ...left.length ? [`${list(left)} was left in the box`] : []]
  })

  await step('talking straight on after you send loses none of your words', async () => {
    const [first, second] = [words(5), words(5)], said = [...first, ...second]
    const before = (await sent(0)).length
    await speech.say(first)
    await sleep(150)
    await page.keyboard.press('Enter')
    await speech.say(second)
    // The sound of the last word or two may still be on its way at Enter, and
    // then they start the next message. That is as good as the app can know;
    // losing them, or having them twice, is not.
    const split = async () => { const box = await inBox(0); return { box, sent: said.slice(0, Math.max(0, said.length - box.length)) } }
    const whole = async () => { const { box, sent: went } = await split(); return box.join(' ') === said.slice(-box.length).join(' ') && box.length >= second.length && box.length <= second.length + 2 && has(await sent(0), went) }
    if (await until(whole, 8000)) return []
    const { box } = await split()
    const went = (await sent(0)).slice(before)
    return [`of ${list(said)}, the message had ${list(went.slice(0, went.length - box.length))} and the box had ${list(box)}`]
  })

  await step('sending and deleting text leave no committed-text warning', async () => {
    const before = committedLosses
    const [sentWords, deletedWords, nextWords] = [words(4), words(3), words(3)]
    await sayAndCommit(sentWords)
    await page.keyboard.press('Enter')
    const accepted = await until(async () => {
      const stored = await people.storedFromReader(sentWords.slice(1).join(' '))
      return stored.some(row => has(spoken(row.text || row.content || row.snippet || ''), sentWords))
    }, 8000)
    if (!accepted) return ['the server did not store the dictated message']

    await sayAndCommit(deletedWords)
    const problems = await shows(0, deletedWords, 'the new draft')
    await boxOf(0).focus()
    await boxOf(0).evaluate(box => box.select())
    await page.keyboard.press('Backspace')
    if (await boxOf(0).inputValue() !== '') problems.push('Backspace did not clear the selected draft')
    await sleep(500)
    await sayAndCommit(nextWords)
    problems.push(...await shows(0, nextWords, 'the draft after deletion'))
    return [...problems, ...lostWhile(before, 'after an accepted send or a deletion')]
  })

  if (names.length > 1) {
    await step('clicking into another chat while you talk puts your words there', async () => {
      await boxOf(1).fill('') // this puts the cursor there, so go back
      await press(boxOf(0)); await sleep(800)
      const [first, second, third] = [words(4), words(5), words(3)]
      // At once, as people do: the last word may not have been recognised yet.
      await speech.say(first)
      await press(boxOf(1)); await sleep(300)
      await speech.say(second)
      await press(boxOf(0)); await sleep(300)
      await speech.say(third)
      const problems = [...await shows(0, [...first, ...third], 'the first chat’s box'), ...await shows(1, second, 'the second chat’s box')]
      await boxOf(1).fill('')
      return problems
    }, 'in the message boxes')

    await step('switching chats keeps both drafts without a committed-text warning', async () => {
      await boxOf(1).fill('')
      await press(boxOf(0))
      const before = committedLosses
      const [first, second] = [words(4), words(3)]
      await sayAndCommit(first)
      const problems = await shows(0, first, 'the first chat before switching')
      const firstDraft = await boxOf(0).inputValue()
      await press(boxOf(1))
      await sayAndCommit(second)
      problems.push(...await shows(1, second, 'the second chat'))
      await press(boxOf(0))
      if (await boxOf(0).inputValue() !== firstDraft) problems.push('the first draft changed while the second chat had dictation')
      return [...problems, ...lostWhile(before, 'while switching chats')]
    }, 'in both chats')
  }

  if (!front && screen !== 'iphone') await step('switching between a chat and a note keeps both drafts without a committed-text warning', async () => {
    const before = committedLosses
    const [first, second] = [words(4), words(3)]
    await sayAndCommit(first)
    const problems = await shows(0, first, 'the chat before switching')
    const chatDraft = await boxOf(0).inputValue()
    const noteId = 'shape:dictation-switch-note'
    await page.evaluate(id => {
      const editor = window.__tldraw_editor__
      const at = editor.screenToPage({ x: innerWidth * 0.72, y: innerHeight * 0.45 })
      editor.createShape({ id, type: 'math-note', x: at.x, y: at.y, props: { w: 200, h: 100, text: '' } })
      editor.setEditingShape(id)
    }, noteId)
    const note = page.locator(`[data-shape-id="${noteId}"] .cm-content`)
    try {
      await note.waitFor()
      if (!await until(() => speech.connected(), 8000)) throw new Error('dictation did not reach the note')
      await sayAndCommit(second)
      if (!await until(async () => spoken(await note.innerText()).join(' ') === second.join(' '), 6000)) {
        problems.push('the note did not contain the words dictated into it')
      }
      const noteDraft = await note.innerText()
      await press(boxOf(0))
      if (await boxOf(0).inputValue() !== chatDraft) problems.push('dictating in the note changed the chat draft')
      await page.evaluate(id => { window.__tldraw_editor__.setEditingShape(id) }, noteId)
      if (await note.innerText() !== noteDraft) problems.push('returning to the note changed its draft')
      return [...problems, ...lostWhile(before, 'while switching between chat and note')]
    } finally {
      await page.evaluate(id => {
        const editor = window.__tldraw_editor__
        editor.setEditingShape(null)
        editor.deleteShapes([id])
      }, noteId)
    }
  }, 'in the chat and the note')

  // In a document a chat's filter button is on a layer of its own; there the step above switches.
  if (front) await step('pointing the chat at another agent while you talk leaves your words with the first', async () => {
    const pointAt = async name => {
      await chat(0).locator('.fleet-filter-btn').first().dispatchEvent('pointerup')
      await page.locator('.fleet-filter-choices-search:visible').first().fill(name)
      const row = page.locator('.fleet-filter-choices .fleet-agents-row:visible', { hasText: name }).locator('.fleet-agents-row-main').first()
      await press(row.getByText(name).first())
      await until(async () => (await chat(0).locator('.fleet-chat-send-hint').first().textContent()).includes(name), 8000)
    }
    await pointAt(HELPER.name); await press(boxOf(0)); await sleep(300)
    const [first, second] = [words(5), words(3)]
    await speech.say(first)
    await pointAt(OTHER_HELPER.name)
    const problems = await shows(0, [], `the box to ${OTHER_HELPER.name}`)
    await speech.say(second); await sleep(600)
    problems.push(...await shows(0, second, `the box to ${OTHER_HELPER.name}`))
    await pointAt(HELPER.name)
    problems.push(...await shows(0, first, `the box to ${HELPER.name}`))
    await pointAt(OTHER_HELPER.name); await boxOf(0).fill(''); await pointAt(HELPER.name)
    return problems
  })

  await step('leaving tlda and coming back, you can keep talking', async () => {
    const [first, second] = [words(4), words(4)]
    await speech.say(first); await sleep(900)
    const show = state => page.evaluate(state => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => state === 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event(state === 'hidden' ? 'blur' : 'focus'))
    }, state)
    await show('hidden'); await sleep(5000); await show('visible'); await sleep(1500)
    if (!await recording()) return ['dictation had stopped']
    await speech.say(second)
    return shows(0, [...first, ...second], 'the box')
  })

  await step('losing the connection for a moment loses none of your words', async () => {
    const said = words(14)
    const talking = speech.say(said, { wordMs: 220, gapMs: 120 })
    await sleep(1500); speech.cut(); await sleep(1500); speech.restore()
    await talking
    await until(async () => (await inBox(0)).length >= said.length, 12_000)
    return shows(0, said, 'the box')
  })

  await step('the speech service restarting loses none of your words', async () => {
    const said = words(14)
    const talking = speech.say(said, { wordMs: 220, gapMs: 120 })
    await sleep(1500); speech.restart()
    await talking
    await until(async () => (await inBox(0)).length >= said.length, 12_000)
    return shows(0, said, 'the box')
  })

  await step('typing between sentences keeps both', async () => {
    const [first, second] = [words(3), words(3)]
    await speech.say(first); await sleep(1000)
    await page.keyboard.type(' near the gate ', { delay: 30 })
    await sleep(500)
    await speech.say(second)
    const problems = await shows(0, [...first, ...second], 'the box')
    const text = (await boxOf(0).inputValue()).toLowerCase().replace(/\s+/g, ' ')
    return [...problems, ...text.includes('near the gate') ? [] : [`what was typed was not whole: “${text}”`]]
  })

  report.page([{ pageErrors, notes: [] }])
  await context.close()
  await drawChats(server, READER.id, null)
}
