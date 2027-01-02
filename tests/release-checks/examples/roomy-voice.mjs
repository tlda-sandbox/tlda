// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/roomy-voice.mjs
import assert from 'node:assert/strict'
import { createDocument, drawChats } from './app-copy.mjs'
import { HELPER, READER } from './people.mjs'
import { installRecorder, Reader } from './reader.mjs'
import { addMicrophone, addSpeechService, quietLine } from './speech.mjs'

export default async function check({ page, context, screen, copy, origin, people, save, shot }) {
  await createDocument(copy.origin, 'orchard')
  await drawChats(copy.origin, READER.id, 'roomy')
  await people.readerSays('How are the trees?')
  for (let i = 0; i < 8; ++i) await people.helperSays(people.passagesOf(2).text)
  await addMicrophone(context)
  const speech = await addSpeechService(page)
  const press = item => screen === 'laptop' ? item.click() : item.tap()
  const wait = ms => page.waitForTimeout(ms)
  await page.goto(origin + '/?pw=1&name=reader&scheme=' + (screen === 'ipad' ? 'dark' : 'light'))
  await page.evaluate(installRecorder)
  const chat = page.locator('.index-top-chat .fleet-chat-shape--roomy').first()
  const field = chat.getByPlaceholder('Message ' + HELPER.name, { exact: true })
  const mic = chat.locator('.conv-mic-btn')
  const wave = chat.locator('.conv-wave')
  await field.waitFor({ timeout: 45000 })
  const icon = await mic.locator('svg').innerHTML()
  const color = () => mic.evaluate(el => getComputedStyle(el).color)
  const idle = await color()
  const layout = () => chat.locator('.conv-composer-capsule, .conv-slot-btn, textarea:visible')
    .evaluateAll(elements => elements.map(el => el.getBoundingClientRect().toJSON()))
  const start = async () => {
    await press(mic)
    for (let i = 0; i < 80 && !speech.connected(); ++i) await wait(100)
    assert.ok(speech.connected(), 'No connection to the speech service')
    await wait(650)
    assert.ok(await wave.evaluate(quietLine))
    assert.equal(await field.evaluate(el => getComputedStyle(el, '::placeholder').opacity), '0')
  }
  const readings = []
  try {
    const width = { iphone: 375, ipad: 1200, laptop: 1440 }[screen]
    await page.setViewportSize({ width, height: page.viewportSize().height })
    await field.fill('Keep these words.')
    await start()
    const green = await color()
    assert.notEqual(green, idle)
    await wait(600)
    await press(mic)
    await wave.waitFor({ state: 'detached' })
    assert.equal(await field.inputValue(), 'Keep these words.')
    assert.equal(await color(), idle)
    await wait(1000)
    for (const [name, draft] of [
      ['empty', ''], ['line', 'The north bed is dry.'],
      ['five', 'Monday, rain.\nTuesday, sun.\nWednesday, sun.\nThursday, dry.\nFriday, still dry.'],
    ]) {
      await field.fill(draft)
      await wait(800)
      const before = await layout()
      await shot(name)
      await start()
      assert.equal(await color(), green)
      // The audio clock includes a final 130ms gap after the last word.
      const speaking = speech.say(['apples', 'baskets', 'carrots'], { wordMs: 320, gapMs: 130 })
        .then(() => page.evaluate(() => performance.now() - 130))
      await wait(850)
      await shot(name + '-speaking')
      const quietAt = await speaking
      const trace = await wave.evaluate(el => {
        const { x, width, height } = el.getBoundingClientRect()
        const box = el.closest('.conv-composer-capsule').getBoundingClientRect()
        const bars = Array.from(el.children, bar => bar.getBoundingClientRect().height)
        return { width, height, offset: x + width / 2 - box.x - box.width / 2,
          opacity: getComputedStyle(el).opacity, range: Math.max(...bars) - Math.min(...bars) }
      })
      readings.push({ name, width, trace, before })
      console.log(screen, name, trace)
      assert.equal(trace.opacity, '1')
      assert.ok(trace.range > 0 && Math.abs(trace.offset) < 1)
      assert.equal(trace.height, draft ? 8 : 16)
      assert.deepEqual(await layout(), before)
      const quiet = await wave.evaluate(async (el, start) => {
        let pauseAt
        while (performance.now() - start < 10000) {
          const elapsed = Math.round(performance.now() - start)
          if (!el.hasAttribute('data-speaking')) pauseAt ??= elapsed
          if (pauseAt && Array.from(el.children).every(bar => bar.getBoundingClientRect().height === 0)) {
            return { pauseAt, flatAt: elapsed }
          }
          await new Promise(requestAnimationFrame)
        }
        throw new Error('The last word did not travel off the end of the trace')
      }, quietAt)
      readings.at(-1).quiet = quiet
      console.log(screen, name, 'quiet in ms', quiet)
      assert.ok(quiet.pauseAt >= 1200 && quiet.flatAt >= 7000 && quiet.flatAt < 10000)
      await chat.locator('.conv-draft-dot').waitFor()
      assert.ok(await wave.evaluate(quietLine))
      assert.equal(await mic.getAttribute('aria-pressed'), 'true')
      assert.equal(await color(), green)
      assert.equal(await mic.locator('svg').innerHTML(), icon)
      assert.equal(await field.inputValue(), draft)
      assert.deepEqual(await layout(), before)
      if (draft) await press(chat.getByLabel('Cancel dictation'))
      else {
        await shot('pause')
        await speech.say(['daisies'])
        await chat.locator('.conv-wave[data-speaking]').waitFor({ timeout: 2000 })
        await wait(650)
        await press(mic)
      }
      await wait(1500)
      assert.equal(await chat.locator('.conv-draft-dot').count(), 0)
      if (draft) assert.equal(await field.inputValue(), draft)
      else assert.equal((await field.inputValue()).toLowerCase().match(/[a-z]+/g)?.join(' '), 'apples baskets carrots daisies')
    }

    if (screen === 'laptop') {
      await page.setViewportSize({ width: 1900, height: page.viewportSize().height })
      await field.fill('')
      await wait(700)
      await shot('wide-empty')
      await start()
      await speech.say(['apples', 'baskets', 'carrots'])
      await shot('wide-speaking')
      const box = await chat.locator('.conv-composer-capsule').boundingBox()
      const bars = await wave.boundingBox()
      assert.ok(Math.abs(box.x + box.width / 2 - bars.x - bars.width / 2) < 1)
      await press(chat.getByLabel('Cancel dictation'))
      await page.setViewportSize({ width, height: page.viewportSize().height })
      await wait(1000)
    }
    await field.fill('')
    await wait(800)
    const before = await layout()
    const last = chat.locator('.fleet-chat-log-anchored .chat-line').last()
    const tail = await last.boundingBox()
    const warning = chat.locator('.conv-mic-failure')
    const measure = async name => {
      await shot(name)
      const line = await warning.boundingBox()
      const right = before[0].right - line.x - line.width
      const gap = before[0].top - line.y - line.height
      readings.push({ name, text: await warning.innerText(), line, right, gap, tail })
      console.log(screen, name, readings.at(-1))
      assert.ok(right >= 0 && right < 24 && gap > 0 && gap < 10)
      assert.ok(line.y >= tail.y + tail.height)
      assert.deepEqual(await last.boundingBox(), tail)
      assert.deepEqual(await layout(), before)
    }
    await start()
    speech.speechStarted()
    const answer = speech.holdReplies()
    await speech.say(['daisies', 'hedges'])
    await page.waitForFunction(() => window.__tldaVoiceTest.statusLabel() === 'waiting', null, { timeout: 18000 })
    assert.equal(await warning.count(), 0)
    await shot('waiting')
    answer()
    await warning.waitFor({ state: 'hidden' })
    await press(chat.getByLabel('Cancel dictation'))
    await wait(1400)

    // The stream opens normally but supplies only zeros until the user retries.
    await page.evaluate(() => {
      const devices = navigator.mediaDevices
      const open = devices.getUserMedia
      devices.getUserMedia = async options => {
        const stream = await open.call(devices, options)
        for (const track of stream.getAudioTracks()) track.enabled = false
        return stream
      }
      window.restoreMic = () => { devices.getUserMedia = open }
    })
    await press(mic)
    const retry = warning.getByRole('button')
    await wait(8500)
    assert.equal(await retry.count(), 0)
    await retry.waitFor({ timeout: 18000 })
    await measure('retry')
    assert.equal(await color(), idle)
    const reader = Object.assign(new Reader(), { page, touch: screen !== 'laptop' })
    await reader.scroll(-450)
    const arrow = chat.locator('.conv-to-bottom')
    await arrow.waitFor()
    await wait(500)
    await shot('retry-with-arrow')
    const button = await retry.boundingBox()
    const down = await arrow.boundingBox()
    assert.ok(button.x >= down.x + down.width || button.x + button.width <= down.x)
    assert.ok(await warning.evaluate(el => getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)'))
    assert.ok(await retry.evaluate(el => {
      const { x, width, bottom } = el.getBoundingClientRect()
      return [1, 43].every(offset => el.contains(document.elementFromPoint(x + width / 2, bottom - offset)))
    }), 'Retry needs a 44px tap area')
    await page.evaluate(() => window.restoreMic())
    await press(retry)
    await warning.waitFor({ state: 'hidden' })
    await wait(1000)
    await speech.say(['apples', 'baskets'])
    await chat.getByRole('button', { name: 'Stop recording' }).waitFor()
    assert.equal(await color(), green)
    await press(mic)
    await wait(1500)
    assert.equal((await field.inputValue()).toLowerCase().trim(), 'apples baskets')
  } finally { save('voice.json', readings) }
}
