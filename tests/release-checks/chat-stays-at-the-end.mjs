// When you're at the bottom of a chat you stay there, including when you
// switch chats. When you're not, the down arrow shows and takes you back.
import { prepare as prepareChat, SETTINGS as CHAT_SETTINGS } from './chat-does-what-you-ask.mjs'
import { OTHER_HELPER } from './people.mjs'
import { judgeFollowing, Reader } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 15_000) => {
  const deadline = Date.now() + ms
  let last
  while (!(last = await check())) { if (Date.now() > deadline) return last; await sleep(50) }
  return last
}

export const id = 'end'
export const title = 'At the bottom of a chat you stay there, and when you’re not, the down arrow takes you back'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = CHAT_SETTINGS
export const prepare = prepareChat

export async function run({ browser, browserOrigin: origin, project, screen, settings, people, theirs, report, only = '', place, skip = [] }) {
  const { mode } = SETTINGS[settings]
  const reader = await Reader.open({ browser, origin, project, screen, seat: 'one', mode, place })
  const { page, touch } = reader
  const field = page.locator('.fleet-chat-shape:visible textarea').last()
  const target = page.locator('.fleet-chat-send-hint:visible, .conv-send-btn:visible').first()
  const arrow = page.locator('.fleet-go-bottom:visible')
  const lastMark = () => page.evaluate(() => window.__painted.visibleMarks().at(-1)?.mark)
  const pointAt = agent => page.evaluate(agent => {
    window.__tldraw_editor__.updateShape({ id: window.__checksPanel.id, type: 'fleet-chat', props: { filter: [[['dm', agent]]] } })
  }, agent)

  const step = async (name, body) => {
    if (!name.includes(only) || skip.some(words => name.includes(words))) return
    const outcome = { name, places: [] }
    let frames = null
    reader.doing = name
    try {
      const seen = await body(async during => {
        const mark = await lastMark()
        frames = await reader.record(mark, async () => { await during(); await sleep(1200) })
        return judgeFollowing(frames, { restingGap: reader.restingGap })
      })
      outcome.places = [].concat(seen).map(place => ({ where: 'at the newest message', ...place }))
      outcome.ok = outcome.places.every(place => place.ok)
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 400); outcome.ok = false }
    if (!outcome.ok) await report.evidence(name, reader, frames || outcome.places.map(place => place.recorded))
    for (const place of outcome.places) delete place.recorded
    report.step(outcome)
    reader.doing = `getting back to the end after: ${name}`
    try { await reader.toNewest() } catch (error) { report.note(error.message); await reader.load() }
  }

  // Reaching the page isn't enough: staying put is easy when nothing is shown.
  // A card can arrive folded, with only its latest line showing.
  const shown = async (verdict, mark) => await page.evaluate(mark => window.__painted.panel().innerText.includes(mark), mark) ? verdict
    : { ...verdict, ok: false, problems: [...(verdict.problems || []), 'it reached the page but never showed in the chat'] }

  for (const [what, send] of [
    ['a short message', () => { const m = people.passage(1); return people.helperSays(m.text).then(() => m.mark) }],
    ['a long message', () => { const m = people.passagesOf(12); return people.helperSays(m.text).then(() => m.marks[11]) }],
    ['an image', () => { const m = people.passage(1); return people.sendImage(m.text).then(() => m.mark) }],
    ['what the agent writes in its terminal', () => { const m = people.passagesOf(3); people.helperWrites(m.text); return m.marks[2] }],
  ]) {
    await step(`${what} arrives`, async record => {
      let mark
      const verdict = await record(async () => { mark = await send(); await reader.waitToArrive(mark) })
      return shown(verdict, mark)
    })
  }

  await step('ten messages arrive in a row', record => record(async () => {
    let mark
    for (let i = 0; i < 10; i++) { const m = people.passagesOf(1 + i % 3); mark = m.marks.at(-1); await people.helperSays(m.text); await sleep(80 + (i % 4) * 90) }
    await reader.waitToArrive(mark)
  }))

  await step('you send a message', record => record(async () => {
    const message = people.passage(1)
    await field.fill(message.text)
    if (touch) await target.tap(); else await target.click()
    await reader.waitToArrive(message.mark)
  }))

  await step('you switch to another chat and back', async () => {
    const results = []
    for (const [agent, mark] of [[OTHER_HELPER.name, theirs.said.mark], ['gardener', await lastMark()]]) {
      await pointAt(agent)
      const shown = await until(async () => await reader.position(mark) !== null)
      await reader.settle()
      const frames = await reader.record(mark, () => sleep(400))
      const verdict = judgeFollowing(frames, { restingGap: reader.restingGap })
      if (!shown) { verdict.ok = false; verdict.problems.push('the newest message was not on screen') }
      if (await arrow.count()) { verdict.ok = false; verdict.problems.push('the down arrow shows, though the newest message is in view') }
      results.push({ ...verdict, where: `after switching to ${agent}` })
    }
    return results
  })

  await step('the down arrow shows when you scroll up, and takes you back', async () => {
    const problems = []
    if (await arrow.count()) problems.push('the arrow shows at the newest message')
    await reader.scroll(-700)
    await reader.settle()
    if (!await until(async () => await arrow.count() > 0, 3000)) return { ok: false, problems: [...problems, 'no arrow after scrolling up'] }
    const offset = await arrow.first().evaluate(el => {
      const button = el.getBoundingClientRect()
      const chat = el.closest('.fleet-chat-shape').getBoundingClientRect()
      return button.left + button.width / 2 - chat.left - chat.width / 2
    })
    if (Math.abs(offset) >= 1) problems.push(`the arrow is ${offset}px from the center of the chat`)
    const newest = people.passagesOf(4)
    await people.helperSays(newest.text)
    await reader.waitToArrive(newest.marks[3])
    if (touch) await arrow.first().tap(); else await arrow.first().click()
    if (!await until(async () => await page.evaluate(() => window.__painted.panel().hasAttribute('data-chat-tail-pinned')), 5000)) problems.push('pressing it did not go back to the newest message')
    await reader.settle()
    if (await reader.position(newest.marks[3]) === null) problems.push('the newest message is not on screen after pressing it')
    if (await arrow.count()) problems.push('the arrow stayed after pressing it')
    return { ok: !problems.length, problems }
  })

  // Last, because the page lays its panels out afresh when it opens.
  await step('opening the page again lands on the newest message', async () => {
    const newest = people.passage(1)
    await people.helperSays(newest.text)
    await reader.waitToArrive(newest.mark)
    const frames = await reader.recordOpening(newest.mark)
    const verdict = judgeFollowing(frames, { restingGap: reader.restingGap })
    if (verdict.awayMs > 50) { verdict.ok = false; verdict.problems.push(`the last line was out of place for ${verdict.awayMs} ms after the words first showed`) }
    return { ...verdict, where: 'as it opens', recorded: frames }
  })

  report.page([reader])
  await reader.close()
}
