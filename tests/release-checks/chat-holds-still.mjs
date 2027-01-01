// While you're scrolled up in a chat, nothing moves, goes blank or opens a gap.
//
// Three readers have the same chat open and are scrolled up to different
// places. Things happen in the conversation, and every painted frame of all
// three is recorded. A step also has to show that the thing really happened: a
// message that never arrived is a failure, not stillness.
import { createDocument, saveSettings } from './app-copy.mjs'
import { openPeople, READER } from './people.mjs'
import { judge, Reader } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export const id = 'chat'
export const screens = ['laptop', 'ipad', 'iphone']
export const title = 'While you’re scrolled up in chat, nothing moves, goes blank or opens a gap'

/** Settings a check runs under. `mode` is what the chat panel shows. */
export const SETTINGS = {
  // A person who has changed their chat settings: cards fold themselves after a
  // minute, tool output folds at 8 lines, thinking never folds, larger text.
  changed: {
    label: 'changed settings', mode: 'quiet', autoFoldSeconds: 60,
    prefs: {
      'activity-auto-fold-seconds': 60, 'fleet-chat-default-mode': 'dm-quiet', 'fleet-unread-rail-mode': 'all',
      'fold-bash-lines': 8, 'fold-diff-lines': 8, 'fold-md-lines': 8, 'fold-reasoning-lines': 0, 'fold-write-lines': 8,
      'semantic-operation-page-size': 16,
      'readability-profiles': { default: { railAspect: 0.6, nudgeStrength: 2, fontSize: 17, focus: 'discussion-thinking', contentOpacity: 0.85, backgroundOpacity: 0.55, chromeOpacity: 1, lineHeight: 1.5 } },
    },
  },
  standard: { label: 'standard settings', mode: 'normal', autoFoldSeconds: 0, prefs: {} },
}

// These steps exercise Compact's card controls and normal/quiet traffic.
// Keep the reader's other settings, including the changed type size on phones.
export function compactPrefs(prefs) {
  const profile = prefs['readability-profiles']?.default
  return { ...prefs, 'readability-profiles': { default: { ...profile, chatLook: 'compact' } } }
}

/** Enough conversation that a chat opens with older messages still to load. */
export async function writeHistory(people) {
  for (let turn = 0; turn < 60; turn++) {
    await people.readerSays(people.passagesOf(1, 1 + turn % 2).text)
    if (turn % 3 === 0) {
      people.startTool(`ls beds/${turn}`).finish({ line: 'north\nsouth\ncold-frame' })
      people.helperWrites(people.passagesOf(2 + turn % 4).text)
      await sleep(30)
    }
    await people.helperSays(people.passagesOf(turn % 7 === 0 ? 9 : 1 + turn % 3).text)
    if (turn % 20 === 10) await people.sendImage(people.passagesOf(1).text)
  }
}

export async function prepare({ copy, appDir, dir, settings }) {
  const project = await createDocument(copy.origin)
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  await saveSettings(copy.origin, READER.id, compactPrefs(SETTINGS[settings].prefs))
  await writeHistory(people)
  return { project, people, close: () => people.close() }
}

export async function run({ browser, browserOrigin: origin, project, screen, settings, people, report, only = '', place, skip = [] }) {
  const { mode, autoFoldSeconds } = SETTINGS[settings]
  const readers = await Promise.all(['one', 'two', 'three'].map(seat => Reader.open({ browser, origin, project, screen, seat, mode, place })))
  const [first, second, third] = readers

  // Puts each reader at their place, records all three while `happen` runs and
  // for a second after, and reports the worst of them.
  const step = async (name, places, happen, { mayMove = false, atNewest = false, knownFault = false, confirm = null } = {}) => {
    const watched = places.map(([reader, mark, where]) => ({ reader, mark, where }))
    const outcome = { name, knownFault, places: [] }
    try {
      await Promise.all(watched.map(({ reader, mark }) => reader.startRecording(mark)))
      let failure = null
      try { await happen(); await sleep(1000) } catch (error) { failure = error }
      for (const item of watched) {
        const frames = await item.reader.stopRecording()
        const verdict = judge(frames, { restingGap: item.reader.restingGap, mayMove, atNewest })
        outcome.places.push({ where: item.where, ...verdict })
        if (!verdict.ok) {
          item.reader.evidence = frames
          await report.evidence(`${name} ${item.where}`, item.reader, frames)
        }
      }
      if (failure) throw failure
      if (confirm) await confirm()
    } catch (error) { outcome.error = error.message.split('\n')[0] }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    report.step(outcome)
  }
  const everywhere = async places => { for (const [reader, mark, , fraction] of places) await reader.read(mark, fraction) }
  // Each step stands alone: one that cannot be set up is reported as such, and
  // the rest still run.
  const attempt = async (name, body, options = {}) => {
    if (!name.includes(only) || skip.some(words => name.includes(words))) return
    for (const reader of readers) reader.doing = name
    try { await body() } catch (error) { report.step({ name, ok: false, places: [], error: `could not set this up: ${error.message.split('\n')[0].slice(0, 400)}`, ...options }) }
  }
  // Between steps everyone goes back to the newest message. A chat too stuck
  // for that is opened again, so one failure doesn't spoil the steps after it.
  const everyoneToNewest = () => Promise.all(readers.map(async reader => {
    if (reader.doing) reader.doing = `getting back to the end after: ${reader.doing}`
    try { await reader.toNewest() } catch (error) { report.note(`${error.message}; opened the page again`); await reader.load() }
  }))
  // An activity card keeps its countdown for a while after its last arrival.
  let lastCardAt = 0
  const card = passages => { lastCardAt = Date.now(); people.helperWrites(passages.text) }
  const earlierCardsFold = () => sleep(Math.max(0, lastCardAt + autoFoldSeconds * 1000 + 2000 - Date.now()))
  const allArrive = mark => Promise.all(readers.map(reader => reader.waitToArrive(mark)))

  await attempt('older messages load', async () => {
    // Scroll up until the page asks for more, with the answer held back.
    first.holdOlder()
    const height = await first.page.evaluate(() => window.__painted.panel().clientHeight)
    // Stuck and slow are different: a busy machine takes minutes over the same
    // scrolls. Give up when the text has stopped moving.
    const started = Date.now()
    let top = null, since = Date.now()
    while (!first.held.length) {
      const now = JSON.stringify((await first.page.evaluate(() => window.__painted.visibleMarks()))[0] ?? null)
      if (now !== top) { top = now; since = Date.now() }
      if (Date.now() - since > 25_000 || Date.now() - started > 480_000) throw new Error(`scrolling up never asked for older messages; the top of the chat was ${top}, and had stayed there for ${Math.round((Date.now() - since) / 1000)} s`)
      await first.scroll(-height * 0.8)
      await sleep(120)
    }
    await first.settle()
    const seen = (await first.page.evaluate(() => window.__painted.visibleMarks())).filter(item => item.top > 20 && item.top < height * 0.8)
    if (!seen.length) throw new Error('no text was on screen where the older messages were due')
    const before = first.olderPages
    await step('older messages load', [[first, seen[0].mark, 'near the oldest message loaded']], async () => {
      first.releaseOlder()
      await sleep(1500)
    }, { confirm: () => { if (first.olderPages <= before) throw new Error('no older messages arrived') } })
  })
  first.releaseOlder()
  await everyoneToNewest()

  await attempt('new messages arrive', async () => {
    const long = people.passagesOf(9)
    await people.helperSays(long.text)
    const near = people.passagesOf(3)
    await people.helperSays(near.text)
    await allArrive(near.marks[2])
    await Promise.all(readers.map(reader => reader.toNewest()))
    const places = [[first, long.marks[5], 'partway through a long message'], [second, long.marks[1], 'near the start of a long message']]
    await everywhere(places)
    places.push([third, await third.readNearNewest(), 'just above the newest message'])
    const last = people.passagesOf(1)
    await step('new messages arrive', places, async () => {
      await people.helperSays(people.passagesOf(1, 1).text); await sleep(250)
      await people.helperSays(people.passagesOf(10).text); await sleep(250)
      await people.sendImage(people.passagesOf(1).text); await sleep(250)
      await people.helperSays(last.text)
      await allArrive(last.marks[0])
    })
  })
  await everyoneToNewest()

  await attempt('a message above, out of sight, gets longer', async () => {
    const above = people.passagesOf(3)
    const id = await people.helperSays(above.text)
    const between = people.passagesOf(2)
    await people.readerSays(between.text)
    const reading = people.passagesOf(16)
    await people.helperSays(reading.text)
    await allArrive(reading.marks[15])
    const places = [[first, reading.marks[3], 'one message further down', 0.3], [second, reading.marks[8], 'two screens further down', 0.3]]
    await everywhere(places)
    const longer = people.passagesOf(8, 2, 'z')
    await step('a message above, out of sight, gets longer', places, async () => {
      await people.amend(id, `${longer.text}\n\n${above.text}`)
      await Promise.all([first, second].map(reader => reader.waitToArrive(longer.marks[7])))
    }, {
      confirm: async () => {
        await first.read(above.marks[0], 0.6)
        if (await first.position(longer.marks[7]) === null) throw new Error('the longer version was never shown')
      },
    })
  })
  await everyoneToNewest()

  await attempt('the message you’re reading gets longer above your place', async () => {
    const reading = people.passagesOf(12)
    const id = await people.helperSays(reading.text)
    const after = people.passagesOf(8)
    await people.helperSays(after.text)
    await allArrive(after.marks[7])
    await first.read(reading.marks[8], 0.35)
    const longer = people.passagesOf(5, 2, 'z')
    await step('the message you’re reading gets longer above your place', [[first, reading.marks[8], 'partway through the message']], async () => {
      await people.amend(id, `${longer.text}\n\n${reading.text}`)
      await first.waitToArrive(longer.marks[4])
    }, {
      confirm: async () => {
        await first.read(reading.marks[0], 0.7)
        if (await first.position(longer.marks[4]) === null) throw new Error('the longer version was never shown')
      },
    })
  })
  await everyoneToNewest()

  await attempt('a card grows below what you’re reading', async () => {
    const above = people.passagesOf(3)
    await people.helperSays(above.text)
    const written = people.passagesOf(9)
    card(written)
    await allArrive(written.marks[8])
    await openCard(readers, written.marks[0])
    const places = [[first, written.marks[2], 'inside the card'], [second, above.marks[1], 'just above the card'], [third, written.marks[5], 'further down the card']]
    await everywhere(places)
    const last = people.passagesOf(5)
    await step('a card grows below what you’re reading', places, async () => {
      for (let i = 0; i < 3; i++) { card(people.passagesOf(4)); await sleep(300) }
      card(last)
      await allArrive(last.marks[4])
    })
  })
  await everyoneToNewest()

  await attempt('a tool call above, out of sight, finishes', async () => {
    const watcher = await Reader.open({ browser, origin, project, screen, seat: 'four', mode: 'normal', place })
    try {
      const intro = people.passagesOf(2)
      card(intro)
      const tool = people.startTool('check-beds --all')
      const written = people.passagesOf(14)
      card(written)
      await watcher.waitToArrive(written.marks[13])
      await openCard([watcher], written.marks[0])
      await watcher.read(written.marks[5], 0.35)
      const line = Array.from({ length: 7 }, (_, i) => `bed ${i + 1}: watered`).join('\n')
      const shown = () => watcher.page.evaluate(() => [...window.__painted.panel().querySelectorAll('.tool-run-card')].some(item => item.textContent.includes('bed 1: watered')))
      await step('a tool call above, out of sight, finishes', [[watcher, written.marks[5], 'further down the same card']], async () => {
        tool.finish({ line })
        await sleep(1200)
      }, { confirm: async () => { await watcher.read(written.marks[0], 0.6); if (!await shown()) throw new Error('the tool call’s result never showed on the page') } })
    } finally { await watcher.close() }
  })
  await everyoneToNewest()

  if (autoFoldSeconds) await attempt('a card folds by itself', async () => {
    if (screen === 'iphone') {
      report.note('Previous automatic fold shifted text 29 px up (seen once, on iPhone, d543441b3, not reproduced in six runs).')
    }
    await earlierCardsFold()
    const before = people.passagesOf(4)
    await people.helperSays(before.text)
    const written = people.passagesOf(16)
    card(written)
    await allArrive(written.marks[15])
    const due = Date.now() + autoFoldSeconds * 1000
    const after = people.passagesOf(7)
    await people.helperSays(after.text)
    await allArrive(after.marks[6])
    for (const reader of readers) await reader.settle()
    const places = [[first, written.marks[8], 'inside the card'], [second, after.marks[1], 'just below the card', 0.3], [third, before.marks[1], 'above the card']]
    await everywhere(places)
    if (Date.now() > due - 4000) throw new Error('getting into place took longer than the card’s countdown')
    for (const reader of [first, second]) {
      if (!await cardIsOpen(reader)) throw new Error('the card was not open before its time was up')
    }
    await step('a card folds by itself', places, async () => { await sleep(due - Date.now() + 2500) }, {
      // A card may fold at its time or wait for the reader to come back. Either
      // way it has to have folded once they are at the newest message.
      confirm: async () => {
        for (const reader of readers) {
          await reader.toNewest()
          await reader.read(after.marks[0], 0.5)
          if (!await cardIsFolded(reader, written.marks[8])) throw new Error('the card never folded, even back at the newest message')
        }
      },
    })
  })
  await everyoneToNewest()

  // Near its end the messages above a tall card aren't drawn, and folding it
  // brings them into view: they have to be there in the same paint.
  const collapses = {
    'near the end': async () => { await first.toNewest(); return first.readNearNewest() },
    'at the newest message': async written => { await first.toNewest(); await first.settle(); return (await first.page.evaluate(() => window.__painted.visibleMarks())).map(item => item.mark).findLast(mark => written.marks.includes(mark)) },
    'halfway through it': async written => { await first.read(written.marks[7], 0.4); return written.marks[7] },
  }
  for (const [where, goThere] of Object.entries(collapses)) {
    const name = `you collapse a card ${where}`
    await attempt(name, async () => {
      const written = people.passagesOf(14)
      card(written)
      const after = people.passagesOf(1)
      await people.helperSays(after.text)
      await allArrive(after.marks[0])
      await openCard([first], written.marks[0])
      const reading = await goThere(written)
      if (!written.marks.includes(reading)) throw new Error('the reader was not inside the card')
      await step(name, [[first, reading, 'in the card']], async () => {
        await collapseCard(first, reading)
        await sleep(600)
      }, {
        mayMove: true,
        atNewest: where === 'at the newest message',
        confirm: async () => { if (!await cardIsFolded(first, reading)) throw new Error('pressing Collapse did not fold the card') },
      })
    })
    await everyoneToNewest()
  }

  report.page(readers)
  await Promise.all(readers.map(reader => reader.close()))
}

const cardSelector = '.chat-activity-card.activity-prose-fold'
const cardIsOpen = reader => reader.page.evaluate(selector => [...window.__painted.panel().querySelectorAll(selector)].some(card => !card.classList.contains('collapsed')), cardSelector)
const cardIsFolded = (reader, mark) => reader.page.evaluate(({ selector, mark }) =>
  [...window.__painted.panel().querySelectorAll(selector)].findLast(card => card.textContent.includes(mark))?.classList.contains('collapsed') === true, { selector: cardSelector, mark })

/** Opens the card holding `mark` for each reader, if it is not open already. */
async function openCard(readers, mark) {
  for (const reader of readers) {
    await reader.settle()
    const deadline = Date.now() + 30_000
    while (await reader.position(mark) === null) {
      if (Date.now() > deadline) throw new Error('could not open the activity card')
      const found = await reader.page.evaluate(({ selector, mark }) => {
        const card = [...window.__painted.panel().querySelectorAll(selector)].findLast(item => item.textContent.includes(mark))
        document.querySelectorAll('[data-checks-target]').forEach(item => item.removeAttribute('data-checks-target'))
        if (card?.classList.contains('collapsed')) { card.querySelector(':scope > .activity-header').setAttribute('data-checks-target', ''); return true }
        return false
      }, { selector: cardSelector, mark })
      if (found) await reader.press('[data-checks-target]')
      else await reader.scroll(-150)
      await sleep(300)
    }
  }
}

async function collapseCard(reader, mark) {
  await reader.page.evaluate(({ selector, mark }) => {
    const card = [...window.__painted.panel().querySelectorAll(selector)].findLast(item => item.textContent.includes(mark))
    card.querySelector(':scope > .fold-collapse-shell .semantic-operation-collapse').setAttribute('data-checks-target', 'collapse')
  }, { selector: cardSelector, mark })
  await reader.press('[data-checks-target="collapse"]')
}
