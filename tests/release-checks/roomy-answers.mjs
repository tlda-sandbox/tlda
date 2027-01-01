import assert from 'node:assert/strict'
import { Reader, judge, judgeFollowing } from './reader.mjs'
import { checkOtherRecipient } from './roomy-other-recipient.mjs'

// The same document as the Compact card checks, in a fresh browser so the
// choice of look has taken effect and the chat starts with work folded.
export async function checkRoomy({ browser, origin, project, screen, people, report, only }) {
  const reader = await Reader.open({ browser, origin, project, screen, seat: 'one', mode: 'normal' })
  const { page, touch } = reader
  const chat = page.locator('.fleet-chat-shape--roomy:visible').first()
  const log = chat.locator('.fleet-chat-log-anchored')
  const press = el => touch ? el.tap({ timeout: 4000 }) : el.click({ timeout: 4000 })
  const work = mark => log.locator('.roomy-work').filter({ hasText: mark })
  const talk = mark => log.locator('.chat-line').filter({ hasText: mark })
  const wait = (el, timeout = 2500) => el.waitFor({ state: 'visible', timeout })
  const choose = async label => {
    await press(chat.getByRole('button', { name: 'Conversations' }))
    await press(chat.getByRole('menuitemradio', { name: label, exact: true }))
    await reader.settle()
  }
  const step = async (name, body) => {
    name = 'Roomy — ' + name
    if (!name.includes(only)) return
    const outcome = { name, places: [] }
    reader.doing = name
    reader.lastFrames = null
    try {
      await reader.toNewest()
      const result = await body()
      outcome.places.push({ where: 'in the chat', ok: true, problems: [], ...result })
      outcome.ok = outcome.places.every(place => place.ok)
    } catch (error) {
      outcome.ok = false
      outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 1000)
    } finally {
      people.helperStatus('idle')
      people.helperAlive(true)
    }
    if (!outcome.ok) await report.evidence(name, reader, reader.lastFrames)
    report.step(outcome)
  }
  const begin = async () => {
    const question = people.passage(1)
    await people.readerSays(question.text)
    await reader.waitToArrive(question.mark)
    people.helperAlive(true)
    people.helperStatus('thinking')
    await wait(chat.locator('.conv-status').getByText('is working'))
  }
  const write = async () => {
    const line = people.passage(1)
    people.helperWrites(line.text)
    await reader.waitToArrive(line.mark)
    return line.mark
  }

  await step('words arrive inside one work line, then the terminal answer becomes ordinary talk', async () => {
    await begin()
    const note = await write()
    const group = work(note)
    const header = group.locator('.activity-header')
    await wait(header)
    assert.match(await header.innerText(), /is working/)
    assert.equal(await chat.locator('.conv-status').getByText('is working').count(), 0)
    assert.equal(await reader.position(note), null)
    await press(header)
    await wait(group.locator('.activity-detail'))
    const thought = people.passage(1)
    people.helperThinks(thought.text)
    people.startTool('ls beds').finish({ line: 'north' })
    const answer = await write()
    await wait(group.getByText(answer, { exact: false }))
    assert.ok((await group.innerText()).includes(thought.mark))
    assert.ok((await group.innerText()).includes('ls beds'))
    assert.equal(await talk(answer).count(), 0)
    await press(header)
    assert.equal(await reader.position(answer), null)
    people.helperStatus('idle')
    await wait(talk(answer))
    assert.equal(await work(answer).count(), 0)
    assert.match(await header.innerText(), /^Worked/)
    assert.equal(await reader.position(note), null)
  })

  for (const stop of [false, true]) await step(stop ? 'stopping halfway still shows the last words' : 'an answer without tools stays after reload', async () => {
    await begin()
    const answer = await write()
    await wait(work(answer).locator('.activity-header'))
    if (stop) people.helperAlive(false)
    else people.helperStatus('idle')
    await wait(talk(answer))
    await reader.load()
    await wait(talk(answer))
    assert.equal(await work(answer).count(), 0)
  })

  await step('when the end signal never comes, quiet reveals the words and more work leaves them there', async () => {
    await begin()
    const answer = await write()
    await wait(work(answer).locator('.activity-header'))
    assert.equal(await reader.position(answer), null)
    await wait(talk(answer), 6000)
    const thought = people.passage(1)
    people.helperThinks(thought.text)
    await reader.waitToArrive(thought.mark)
    await wait(work(thought.mark).locator('.activity-header'))
    await wait(talk(answer))
    assert.equal(await work(answer).count(), 0)
  })

  await step('a chat reply and closing terminal words give just one answer', async () => {
    await begin()
    const reply = people.passage(1)
    await people.helperSays(reply.text)
    await reader.waitToArrive(reply.mark)
    const closing = await write()
    people.helperStatus('idle')
    await wait(talk(reply.mark))
    await wait(work(closing).locator('.activity-header'))
    assert.equal(await reader.position(closing), null)
    await reader.load()
    await wait(talk(reply.mark))
    assert.equal(await reader.position(closing), null)
    await press(work(closing).locator('.activity-header'))
    await wait(work(closing).locator('.activity-detail'))
    assert.notEqual(await reader.position(closing), null)
  })
  await step('a chat to someone else leaves the terminal answer visible', () => checkOtherRecipient({ reader, people }))

  await step('the answer arrives without moving the words being read', async () => {
    await begin()
    const answer = await write()
    await wait(work(answer).locator('.activity-header'))
    const mark = await reader.readNearNewest()
    const frames = await reader.record(mark, async () => {
      people.helperStatus('idle')
      await wait(talk(answer))
      await reader.settle(700)
    })
    return judge(frames, { restingGap: reader.restingGap })
  })

  for (const fraction of [0.12, 0.82]) await step('the same work line opens and closes near the ' + (fraction < 0.5 ? 'top' : 'bottom'), async () => {
    await begin()
    const note = people.passagesOf(10)
    people.helperWrites(note.text)
    await reader.waitToArrive(note.marks[0])
    const reply = people.passagesOf(10)
    await people.helperSays(reply.text)
    await reader.waitToArrive(reply.marks[0])
    people.helperStatus('idle')
    await reader.read(reply.marks[0], 0.35)
    const group = work(note.marks[0])
    const header = group.locator('.activity-header')
    const detail = group.locator('.activity-detail')
    const y = async () => (await header.boundingBox()).y
    const box = await log.boundingBox()
    const target = box.y + box.height * fraction
    await reader.scroll((await y()) - target)
    await reader.settle()
    const start = await y()
    assert.ok(Math.abs(start - target) < 24, `work line at ${start}, wanted ${target}`)
    for (const open of [true, false]) {
      await press(header)
      await reader.settle(600)
      assert.equal(await detail.isVisible(), open)
      const after = await y()
      assert.ok(Math.abs(start - after) <= 1, `work line moved from ${start} to ${after}`)
    }
  })

  await step('Just talk shows the answer without the work', async () => {
    await choose('Just talk')
    await begin()
    const note = await write()
    people.startTool('ls beds').finish({ line: 'north' })
    const answer = await write()
    people.helperStatus('idle')
    await wait(talk(answer))
    assert.equal(await reader.position(note), null)
    assert.equal(await log.locator('.roomy-work').count(), 0)
  })
  await step('Everything shows terminal words as they arrive and stays at the end', async () => {
    await choose('Everything')
    await begin()
    await reader.settle()
    const last = await page.evaluate(() => window.__painted.visibleMarks().at(-1)?.mark)
    const frames = await reader.record(last, async () => {
      const mark = await write()
      await page.waitForFunction(mark => window.__painted.panel().innerText.includes(mark), mark, { timeout: 1500 })
      await reader.settle(650)
    })
    return judgeFollowing(frames, { restingGap: reader.restingGap })
  })
  report.page([reader])
  await reader.close()
}
