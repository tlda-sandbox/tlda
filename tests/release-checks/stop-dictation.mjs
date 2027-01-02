import assert from 'node:assert/strict'
import { VOCABULARY } from './speech.mjs'

/** The browser refuses two starts, or holds the second input until after Stop. */
export async function refuseMicStart(page, hold = false) {
  await page.evaluate(hold => {
    const devices = navigator.mediaDevices
    const open = devices.getUserMedia
    const NativeAudioContext = window.AudioContext
    const tracks = [], contexts = []
    let requests = 0, failures = 0, release = null, newContext = false
    const openDictation = async wanted => {
      const stream = await open.call(devices, wanted)
      tracks.push(...stream.getAudioTracks())
      for (const track of stream.getAudioTracks()) {
        Object.defineProperty(track, 'muted', { configurable: true, value: true })
      }
      newContext = true
      return stream
    }
    devices.getUserMedia = wanted => {
      if (wanted.audio?.sampleRate !== 16000) return open.call(devices, wanted)
      if (++requests === 2 && hold) {
        return new Promise(resolve => { release = async () => resolve(await openDictation(wanted)) })
      }
      return openDictation(wanted)
    }
    window.AudioContext = new Proxy(NativeAudioContext, {
      construct(target, args) {
        const context = Reflect.construct(target, args)
        if (!newContext) return context
        newContext = false
        contexts.push(context)
        let closed = false
        Object.defineProperty(context, 'state', { get: () => closed ? 'closed' : 'suspended' })
        context.resume = async () => {
          failures++
          throw new DOMException('Failed to start the audio device', 'NotReadableError')
        }
        const close = context.close.bind(context)
        context.close = async () => { await close(); closed = true }
        return context
      },
    })
    window.__checksStopDictation = {
      read: () => ({ requests, failures, pending: !!release, tracks: tracks.map(track => track.readyState), contexts: contexts.map(context => context.state) }),
      release: async () => {
        await release()
        release = null
        for (const track of tracks) {
          Object.defineProperty(track, 'muted', { value: false })
          track.dispatchEvent(new Event('unmute'))
        }
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('focus'))
      },
      restore: () => {
        devices.getUserMedia = open
        window.AudioContext = NativeAudioContext
        delete window.__checksStopDictation
      },
    }
  }, hold)
}

export async function checkFailedMicStop({ page, field, mic, press, speech, hold, stopByStatus = false }) {
  const draft = 'Keep this draft.'
  await field.fill(draft)
  await press(field)
  await refuseMicStart(page, hold)
  try {
    await press(mic)
    await page.waitForFunction(() => window.__checksStopDictation.read().failures === 1)
    await page.getByText('mic unavailable — tap to retry', { exact: true }).first().waitFor()
    await press(mic)
    const stopHint = 'mic unavailable — tap again to stop'
    const stop = stopByStatus
      ? page.getByRole('button', { name: stopHint, exact: true }).first()
      : mic.and(page.getByRole('button', { name: 'Stop dictation', exact: true }))
    if (!stopByStatus) await page.getByText(stopHint, { exact: true }).first().waitFor()
    await stop.waitFor()
    await page.waitForFunction(hold => {
      const state = window.__checksStopDictation.read()
      return hold ? state.pending : state.failures === 2
    }, hold)
    // A device prompt can stay open longer than the previous two-second window.
    if (hold) await page.waitForTimeout(2200)
    await press(stop)
    await mic.and(page.getByRole('button', { name: /^(Start dictation|Record)$/ })).waitFor({ timeout: 1500 })
    if (hold) await page.evaluate(() => window.__checksStopDictation.release())
    await page.waitForFunction(() => {
      const state = window.__checksStopDictation.read()
      return state.tracks.length === 2 && state.tracks.every(track => track === 'ended') &&
        state.contexts.every(context => context === 'closed')
    }, null, { timeout: 3000 })
    await speech.say([VOCABULARY[0], VOCABULARY[1]])
    assert.equal(await field.inputValue(), draft)
    assert.match(await mic.getAttribute('aria-label'), /^(Start dictation|Record)$/)
    assert.equal(speech.connected(), false, 'the dictation connection must stay closed')
    const state = await page.evaluate(() => window.__checksStopDictation.read())
    assert.equal(state.requests, 2, 'a stale unmute or foreground event must never open another input')
    assert.equal(state.contexts.length, hold ? 1 : 2, 'a late stream must be stopped before creating its context')
  } finally {
    // A failed observation must not leave the synthetic pending device or its
    // recorder in the next case on this same page.
    if (await mic.getAttribute('aria-pressed') === 'true') await press(mic)
    if (await page.evaluate(() => window.__checksStopDictation.read().pending)) await page.evaluate(() => window.__checksStopDictation.release())
    await page.evaluate(() => window.__checksStopDictation.restore())
  }
}
