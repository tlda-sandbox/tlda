import assert from 'node:assert/strict'
import { Reader, judge, judgeFollowing } from './reader.mjs'
import { checkOtherRecipient } from './roomy-other-recipient.mjs'

// The same document as the Compact card checks, in a fresh browser so the
// choice of look has taken effect and the chat starts with work folded.
export async function checkRoomy({ browser, origin, project, screen, people, report, only }) {
  const reader = await Reader.open({ browser, origin, project, screen, seat: 'one', mode: 'quiet' })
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
    await wait(log.locator('.roomy-thinking'))
    assert.equal(await log.locator('[data-chat-item-key="__status__"]').count(), 0)
    return question.mark
  }
  const write = async () => {
    const line = people.passage(1)
    people.helperWrites(line.text)
    await reader.waitToArrive(line.mark)
    return line.mark
  }

  // The arrow floats where it was, and text scrolls behind it.
  await step('the down arrow floats over the chat without taking a row', async () => {
    const arrow = chat.locator('.conv-to-bottom')
    const narrow = await page.evaluate(() => matchMedia('(max-width: 520px)').matches)
    assert.equal(await arrow.count(), 0)
    if (narrow) {
      const box = await log.boundingBox()
      const field = await chat.locator('.conv-composer-capsule').boundingBox()
      assert.ok(Math.abs(field.y - box.y - box.height) <= 1, 'The log clips above the message box')
      await reader.scroll(-28)
      await reader.settle(600)
      assert.equal(await log.getAttribute('data-chat-tail-pinned'), null, 'Still following after scrolling up')
      assert.equal(await arrow.count(), 0, 'The space below the last message brought up the arrow')
    }
    await reader.scroll(-140)
    await wait(arrow)
    const rect = await arrow.boundingBox()
    const box = await log.boundingBox()
    assert.ok(Math.abs(rect.y + rect.height - box.y - box.height) <= 1, 'The arrow moved away from the bottom edge')
    await press(arrow)
    await reader.settle()
    assert.equal(await arrow.count(), 0)
    assert.ok(await log.evaluate(el => el.hasAttribute('data-chat-tail-pinned')))
  })

  await step('words arrive inside one work line, then the terminal answer becomes ordinary talk', async () => {
    const question = await begin()
    await reader.settle()
    const before = await reader.position(question)
    const note = await write()
    const group = work(note)
    const header = group.locator('.activity-header')
    await wait(header)
    await reader.settle()
    const after = await reader.position(question)
    assert.ok(before !== null && after !== null && Math.abs(before - after) <= 1,
      `The first activity moved the question from ${before} to ${after}`)
    assert.ok((await header.innerText()).includes(note))
    assert.equal(await log.locator('.roomy-thinking').count(), 0)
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
    // A mounted answer can be clipped below the panel. Check before the
    // next step scrolls back to the end and hides a missed return.
    await reader.settle()
    const end = await talk(answer).evaluate(line => {
      const panel = line.closest('.fleet-chat-log-anchored')
      return {
        following: panel.hasAttribute('data-chat-tail-pinned'),
        gap: panel.getBoundingClientRect().bottom - line.getBoundingClientRect().bottom,
      }
    })
    assert.ok(end.following && end.gap >= -1,
      `After closing work the answer ended ${end.gap}px above the panel bottom, following=${end.following}`)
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
    const collapse = work(closing).locator(':scope > .fold-collapse-shell > .semantic-operation-collapse')
    await wait(collapse)
    const clearance = await work(closing).evaluate(el => {
      const btn = el.querySelector(':scope > .fold-collapse-shell > .semantic-operation-collapse')
      const inner = el.querySelector(':scope > .activity-detail > .activity-detail-inner')
      return btn && inner ? inner.getBoundingClientRect().left - btn.getBoundingClientRect().right : null
    })
    assert.ok(clearance !== null && clearance >= -1, `Roomy floating Collapse overlaps expanded detail (${clearance}px)`)
    await press(collapse)
    await reader.settle()
    assert.equal(await reader.position(closing), null)
  })
  await step('a chat to someone else leaves the terminal answer visible', () => checkOtherRecipient({ reader, people }))

  // #13055762: “a worked row just appeared above text that rxisted causing a shift”
  // Agents often answer first, then finish up. The work stays below that
  // answer, in the space reserved on Send, including after idle and reload.
  for (const distance of [0, 160, 1800]) await step('work after an answer stays below it, ' +
    (distance ? distance + 'px up' : 'at the end'), async () => {
    const question = people.passage().mark, first = people.passage().mark, second = people.passage().mark
    await chat.locator('textarea').last().fill(question + ' Ready?')
    await press(chat.locator('.conv-send-btn'))
    await reader.waitToArrive(question)
    await people.helperSays(first + ' Yes.')
    await wait(talk(first))
    await reader.settle()
    const mark = distance ? await reader.readNearNewest(distance) : first
    const initial = await reader.position(mark)
    assert.ok(initial != null && initial > 0 && initial < (await log.boundingBox()).height)
    const command = 'cat beds-' + first, burst = people.passage().mark
    const group = work(command)
    const header = group.locator('.activity-header')
    const below = async () => {
      const answer = await talk(first).boundingBox()
      const line = await header.boundingBox()
      assert.ok(line && answer && line.y >= answer.y + answer.height - 1,
        `Later work at ${line?.y} appeared above the answer ending at ${answer && answer.y + answer.height}`)
    }
    const frames = await reader.record(mark, async () => {
      people.helperAlive(true)
      people.helperStatus('thinking')
      const one = people.startTool(command, { command, description: 'Check the beds' })
      if (!distance) {
        await wait(header.locator('.roomy-live'))
        assert.match(await header.innerText(), /beds/i)
        await below()
      }
      one.finish({ line: 'ready' })
      for (let i = 0; i < 4; i++) people.startTool('ls ' + burst + '-' + i).finish({ line: 'clear' })
      await reader.waitToArrive(burst)
      await reader.settle()
      people.helperStatus('idle')
      if (!distance) {
        await wait(header.filter({ hasText: 'Worked' }))
        await below()
      }
      await reader.settle()
      await people.helperSays(second + ' Done.')
      await reader.waitToArrive(second)
      await reader.settle()
    })
    assert.ok(frames.length > 10)
    const moved = Math.max(...frames.map(frame => frame.top == null ? Infinity : Math.abs(frame.top - initial)))
    assert.ok(moved <= 1 && frames.every(frame => frame.following === !distance),
      `Reading ${mark} at ${initial}, moved ${moved}px or changed follow state`)
    if (!distance && screen === 'iphone') {
      // One more line goes beyond the space reserved on Send. Follow it
      // in the same frame, with no second movement as the list settles.
      const extra = people.passage().mark
      const growth = await reader.record(first, async () => {
        await people.helperSays(extra + ' Ready.')
        await reader.waitToArrive(extra)
        await wait(talk(extra))
        await reader.settle(600)
      })
      const end = growth.at(-1)
      assert.ok(end?.top != null && end.top < initial - 1 && end.underLastLine != null &&
        Math.abs(end.underLastLine - reader.restingGap) <= 2, 'The next line did not reach the resting position')
      let advanced = false
      for (const frame of growth) {
        if (frame.top != null && Math.abs(frame.top - end.top) <= 1) advanced = true
        assert.ok(frame.following && frame.top != null && Math.abs(frame.top - (advanced ? end.top : initial)) <= 1,
          `The answer moved in more than one step from ${initial} to ${end.top}, via ${frame.top}`)
      }
    }
    if (distance) await reader.toNewest()
    for (const reload of [false, true]) {
      if (reload) await reader.load()
      await wait(talk(second))
      await wait(header.filter({ hasText: 'Worked' }))
      await below()
      const line = await header.boundingBox()
      assert.ok((await talk(second).boundingBox()).y >= line.y + line.height - 8)
      assert.ok((await group.textContent()).includes('ls ' + burst + '-3'))
    }
    await press(header)
    await wait(group.locator('.activity-detail'))
    assert.ok((await group.innerText()).includes(command))
    await press(header)
    return { moved, frames: frames.length }
  })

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

  await step('ending a turn cancels the next work sentence without moving the reader', async () => {
    await begin()
    const note = await write()
    const header = work(note).locator('.activity-header')
    await wait(header.locator('.roomy-live'))
    const next = people.passage(1)
    people.helperThinks(next.text)
    await reader.waitToArrive(next.mark)
    await wait(work(next.mark).locator('.roomy-live'))
    const mark = await reader.readNearNewest()
    const frames = await reader.record(mark, async () => {
      assert.ok((await header.innerText()).includes(note), 'the first sentence should still be showing')
      people.helperStatus('idle')
      await wait(header.filter({ hasText: /^\s*Worked/ }))
      // Check every paint past the five-second deadline, including a brief revival.
      await log.evaluate((root, note) => new Promise((resolve, reject) => {
        const end = performance.now() + 5500
        const check = () => {
          const group = [...root.querySelectorAll('.roomy-work')].find(el => el.textContent.includes(note))
          const label = group?.querySelector('.activity-header')?.innerText.trim()
          if (!label?.startsWith('Worked') || root.querySelector('.roomy-live')) {
            reject(new Error('Work after idle was ' + (label || 'missing')))
          } else if (performance.now() >= end) resolve()
          else requestAnimationFrame(check)
        }
        check()
      }), note)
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

  await step('a sent question holds still through repeated starts, stops and a short answer', async () => {
    const question = people.passage(1)
    await chat.locator('textarea').last().fill(question.mark + ' How many seedlings came up?')
    // Start before Send. Waiting for the server first misses a dip while
    // the optimistic message is taking its saved id.
    const sending = await reader.record(question.mark, async () => {
      await press(chat.locator('.conv-send-btn'))
      await reader.waitToArrive(question.mark)
      await reader.settle()
    })
    const first = sending.findIndex(frame => frame.top != null)
    assert.ok(first >= 0 && sending.length - first > 1, 'No question to follow through Send')
    for (const frame of sending.slice(first)) {
      assert.ok(frame.top != null && Math.abs(frame.top - sending[first].top) <= 1,
        `During Send the question moved from ${sending[first].top} to ${frame.top} at ${frame.at}`)
    }
    const prompt = await talk(question.mark).boundingBox()
    const box = await log.boundingBox()
    const room = box.y + box.height - prompt.y - prompt.height
    assert.ok(room > 90 && room < box.height / 3 + 30, `Room below question was ${room}px`)
    const start = reader.notes.length
    const frames = await reader.record(question.mark, async () => {
      for (let i = 0; i < 3; i++) {
        people.helperStatus('thinking')
        if (!i) await wait(log.locator('.roomy-thinking'))
        const cmd = 'cat rows-' + i
        const step = people.startTool(cmd, { command: cmd, description: 'Check row ' + i })
        await wait(log.locator('.roomy-live'))
        step.finish({ line: 'Six seedlings.' })
        await reader.settle(350)
        people.helperStatus('idle')
        await wait(log.locator('.roomy-work').filter({ hasText: cmd }).locator('.activity-header').filter({ hasText: 'Worked' }))
        await reader.settle(350)
      }
      await people.helperSays('Six in each row.')
      await wait(talk('Six in each row.'))
      await reader.settle()
    })
    assert.ok(frames.length > 10)
    for (const frame of frames) {
      assert.ok(frame.following && frame.top != null && Math.abs(frame.top - frames[0].top) <= 1,
        `Question moved from ${frames[0].top} to ${frame.top} at ${frame.at}`)
    }
    assert.deepEqual(reader.notes.slice(start).filter(line => line.includes('arrival-reversal')), [])
    const long = people.passagesOf(10)
    const follow = await reader.record(question.mark, async () => {
      await people.helperSays(long.text)
      await reader.waitToArrive(long.marks.at(-1))
      await reader.settle(650)
    })
    const last = follow.at(-1)
    assert.ok(last.following && last.underLastLine != null && Math.abs(last.underLastLine - reader.restingGap) <= 2)
    const mark = await reader.readNearNewest()
    const read = await reader.record(mark, async () => {
      const next = people.passagesOf(10)
      await people.helperSays(next.text)
      await reader.waitToArrive(next.marks.at(-1))
      await reader.settle(650)
    })
    return judge(read, { restingGap: reader.restingGap })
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
