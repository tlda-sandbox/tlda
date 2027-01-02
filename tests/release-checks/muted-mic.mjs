import assert from 'node:assert/strict'
import { VOCABULARY } from './speech.mjs'

export const IOS_USER_AGENT = {
  ipad: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
}

// The app still acquires streams, builds its worklet and sends real PCM.
// Only the states that WebKit gets from the OS are controlled here.
export async function checkMutedMicRecovery({ page, field, mic, press, speech, roomy, people, server }) {
  const draft = 'Keep this draft.'
  const words = VOCABULARY.slice(0, 2)
  const muteEnds = []
  const watch = message => {
    const found = message.text().match(/^voice: mic mute ended (\{.*\})$/)
    if (found) muteEnds.push(JSON.parse(found[1]))
  }
  page.on('console', watch)
  await page.evaluate(() => {
    const devices = navigator.mediaDevices
    const getUserMedia = devices.getUserMedia
    const NativeAudioContext = window.AudioContext
    let requests = 0, nextMuted = true, failNext = false
    let newCapture = false, setMuted, setState
    devices.getUserMedia = async wanted => {
      const stream = await getUserMedia.call(devices, wanted)
      if (wanted.audio?.sampleRate !== 16000) return stream
      requests++
      const track = stream.getAudioTracks()[0]
      let muted = nextMuted
      nextMuted = false
      Object.defineProperty(track, 'muted', { get: () => muted })
      setMuted = value => { muted = value; track.dispatchEvent(new Event(value ? 'mute' : 'unmute')) }
      newCapture = true
      return stream
    }
    window.AudioContext = new Proxy(NativeAudioContext, {
      construct(target, args) {
        const created = Reflect.construct(target, args)
        if (!newCapture) return created
        newCapture = false
        let state
        setState = value => { state = value; created.dispatchEvent(new Event('statechange')) }
        Object.defineProperty(created, 'state', {
          get: () => state ?? Reflect.get(NativeAudioContext.prototype, 'state', created),
        })
        if (failNext) {
          failNext = false
          state = 'suspended'
          created.resume = async () => { throw new DOMException('Failed to start the audio device', 'NotReadableError') }
        }
        return created
      },
    })
    window.__mutedMicCheck = {
      requests: () => requests,
      mute: () => { setState('interrupted'); setMuted(true) },
      interrupted: () => setState('interrupted'),
      running: () => setState('running'),
      unmute: () => setMuted(false),
      nextMuted: () => { nextMuted = true },
      nextFails: () => { failNext = true },
      restore: () => {
        devices.getUserMedia = getUserMedia
        window.AudioContext = NativeAudioContext
        delete window.__mutedMicCheck
      },
    }
  })
  const showingMute = page.getByText('mic muted — tap to reopen', { exact: true }).first()
  const withInput = page.getByRole('button', { name: /^(Listening|Stop dictation|Stop recording)$/ })
  const stopped = page.getByRole('button', { name: /^(Start dictation|Record)$/ })
  const act = name => page.evaluate(name => window.__mutedMicCheck[name](), name)
  const waitForRequests = count => page.waitForFunction(count => window.__mutedMicCheck.requests() === count, count, { timeout: 6500 })
  const expectUnchanged = async count => {
    assert.equal(await act('requests'), count)
    assert.equal(await field.inputValue(), draft)
    assert.ok(speech.connected(), 'dictation stays connected')
  }
  const waitForMuteEnd = async count => {
    const deadline = Date.now() + 4000
    while (muteEnds.length < count && Date.now() < deadline) await page.waitForTimeout(100)
    assert.equal(muteEnds.length, count)
  }
  try {
    await field.fill(draft)
    await press(field)
    await field.evaluate(box => box.setSelectionRange(box.value.length, box.value.length))
    await press(mic)
    await showingMute.waitFor()
    await waitForRequests(2)
    await mic.and(withInput).waitFor()
    await waitForMuteEnd(1)
    await expectUnchanged(2)
    if (roomy) {
      await speech.say(['willows'])
      await mic.and(page.getByRole('button', { name: 'Stop recording' })).waitFor()
    }

    await act('mute')
    await showingMute.waitFor()
    await page.waitForTimeout(2300)
    await expectUnchanged(2)
    await act('unmute')
    await act('running')
    await mic.and(withInput).waitFor()
    await waitForMuteEnd(2)

    await act('mute')
    await showingMute.waitFor()
    await act('nextMuted')
    await act('running')
    await page.waitForTimeout(1000)
    await expectUnchanged(2)
    await waitForRequests(3)
    await page.waitForTimeout(3200)
    await expectUnchanged(3)
    await act('unmute')
    await mic.and(withInput).waitFor()
    await waitForMuteEnd(3)

    await act('mute')
    await showingMute.waitFor()
    await act('running')
    await page.waitForTimeout(3200)
    await expectUnchanged(3)
    await act('interrupted')
    await press(mic)
    await waitForRequests(4)
    await mic.and(withInput).waitFor()
    await waitForMuteEnd(4)
    await expectUnchanged(4)
    await speech.say(words)
    if (roomy) {
      await mic.and(page.getByRole('button', { name: 'Stop recording' })).waitFor()
      await press(mic)
    }
    await page.waitForFunction(({ box, words }) => box.value.toLowerCase().includes(words.join(' ')), {
      box: await field.elementHandle(), words: roomy ? ['willows', ...words] : words,
    })
    assert.ok((await field.inputValue()).startsWith(draft), 'recovery preserves the original text in the chosen composer')
    if (!roomy) await press(mic)
    await mic.and(stopped).waitFor()

    await field.fill(draft)
    await press(mic)
    await waitForRequests(5)
    await mic.and(withInput).waitFor()
    await act('mute')
    await showingMute.waitFor()
    await act('nextFails')
    await press(mic)
    await waitForRequests(6)
    await page.getByText('mic unavailable — tap again to stop', { exact: true }).first().waitFor()
    await press(mic)
    await mic.and(stopped).waitFor()
    await waitForMuteEnd(5)
    assert.equal(await field.inputValue(), draft)
    assert.equal(await act('requests'), 6)
    assert.deepEqual(muteEnds.map(event => event.reason), ['reopened', 'unmuted', 'reopened', 'tap', 'stopped'])
    assert.ok(muteEnds.every(event => event.durationMs >= 0))

    if (roomy) {
      // Nothing typed and no second utterance to turn the sound meter back on.
      const start = await people.helperSays('Checking the mic before another mute')
      await field.fill('')
      await press(mic)
      await waitForRequests(7)
      await mic.and(withInput).waitFor()
      await page.waitForTimeout(700)
      await speech.say(['quinces'])
      await mic.and(page.getByRole('button', { name: 'Stop recording' })).waitFor()
      await act('mute')
      await showingMute.waitFor()
      await press(page.locator('[data-checks-mic] .conv-send-btn'))
      const deadline = Date.now() + 5000
      while (Date.now() < deadline && !(await people.storedFromReader('quinces')).some(row => row.id > start)) {
        await page.waitForTimeout(100)
      }
      const end = await people.helperSays('Finished checking Send during mute')
      const { events } = await (await fetch(`${server}/api/events/range?type=chat&start=${start}&end=${end}`)).json()
      assert.ok(events.some(event => event.id === end))
      assert.deepEqual(events.filter(event => event.id > start && event.id < end).map(event => event.text.toLowerCase()), ['quinces'])
      assert.equal(await field.inputValue(), '')
      // A mute turns the green mic off. Sending must still keep the same
      // session so unmuting it brings the input back without a new tap.
      await mic.and(page.getByRole('button', { name: 'Retry microphone' })).waitFor()
      assert.equal(await mic.getAttribute('aria-pressed'), 'false')
      assert.ok(speech.connected())
      await act('unmute')
      await act('running')
      await mic.and(withInput).waitFor()
      await waitForMuteEnd(6)
      assert.equal(await act('requests'), 7)
      assert.equal(await mic.getAttribute('aria-pressed'), 'true')
      await speech.say(['radishes'])
      await mic.and(page.getByRole('button', { name: 'Stop recording' })).waitFor()
      await press(page.locator('[data-checks-mic]').getByRole('button', { name: 'Cancel dictation' }))
      await mic.and(stopped).waitFor()
    }
  } finally {
    page.off('console', watch)
    await act('restore')
  }
}
