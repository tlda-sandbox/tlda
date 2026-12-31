// tlda's front page, the list of projects, has the same chat, dictation and
// settings as a document, so they have to pass the same steps there.
import { createDocument } from './app-copy.mjs'
import * as doesWhatYouAsk from './chat-does-what-you-ask.mjs'
import * as holdsStill from './chat-holds-still.mjs'
import * as staysAtTheEnd from './chat-stays-at-the-end.mjs'
import * as dictation from './dictation.mjs'
import * as doubleTapZoom from './double-tap-zoom.mjs'
import { Reader } from './reader.mjs'
import * as settingsStayPut from './settings-stay-put.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export const id = 'front'
export const title = 'Chat, dictation and settings work on the front page as they do in a document'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: holdsStill.SETTINGS.standard }

export async function prepare(options) {
  // Enough projects for the page to scroll. With only one, it goes straight to that.
  for (const room of ['kitchen', 'shed', 'cellar', 'attic', 'porch', 'garage', 'pantry', 'study']) await createDocument(options.copy.origin, `${room}-notes`)
  const prepared = await doesWhatYouAsk.prepare(options)
  // It opens a chat with whoever spoke last.
  await prepared.people.helperSays(prepared.people.passage().text)
  return prepared
}

// These change a panel on a canvas, which this page doesn't have, or are about
// the server and not the page.
const skip = ['pointing a chat at someone else', 'a name dropped on a chat', 'you switch to another chat', 'another device', 'new chats start']

export async function run(options) {
  await doubleTapZoom.run(options)
  for (const check of [doesWhatYouAsk, staysAtTheEnd, holdsStill, dictation, settingsStayPut]) await check.run({ ...options, place: 'the front page', skip })
  if (options.screen === 'laptop') await scrolling(options)
}

async function scrolling({ browser, browserOrigin: origin, project, screen, report, only = '' }) {
  const name = 'scrolling moves the chat or the list, whichever the pointer is over'
  if (!name.includes(only)) return
  const reader = await Reader.open({ browser, origin, project, screen, seat: 'scroller', mode: 'normal', place: 'the front page' })
  const { page } = reader, outcome = { name, places: [] }
  const look = () => page.evaluate(() => {
    const row = [...document.querySelectorAll('input.picker-search')].at(-1).getBoundingClientRect(), chat = window.__painted.panel().getBoundingClientRect()
    return { list: row.top, chat: Object.fromEntries(window.__painted.visibleMarks().map(({ mark, top }) => [mark, top])), over: { chat: [chat.left + chat.width / 2, chat.top + chat.height / 2], list: [row.left + row.width / 2, Math.min(innerHeight - 60, row.bottom + 150)] } }
  })
  const went = (before, after) => { const by = Object.keys(after.chat).filter(mark => mark in before.chat).map(mark => after.chat[mark] - before.chat[mark]).sort((a, b) => a - b); return { chat: Math.round(by[by.length >> 1] ?? NaN), list: Math.round(after.list - before.list) } }
  try {
    const problems = []
    await page.mouse.move(...(await look()).over.chat); await page.mouse.wheel(0, -300); await sleep(1000)
    for (const [spot, other, by] of [['chat', 'list', -120], ['list', 'chat', 100], ['chat', 'list', 120], ['chat', 'list', -90], ['list', 'chat', -100]]) {
      await page.mouse.move(...(await look()).over[spot]); await sleep(600)
      const before = await look(); await page.mouse.wheel(0, by); await sleep(700); const moved = went(before, await look())
      if (Math.abs(moved[spot] + by) > 6) problems.push(`scrolling ${by} px over the ${spot} moved it ${-moved[spot]}`)
      if (Math.abs(moved[other]) > 2) problems.push(`scrolling over the ${spot} moved the ${other}`)
    }
    outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
  } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
  outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
  if (!outcome.ok) await report.evidence(name, reader, await look().catch(() => null))
  report.step(outcome)
  await reader.close()
}
