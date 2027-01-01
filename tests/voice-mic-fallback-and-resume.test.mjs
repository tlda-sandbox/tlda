import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// Two ways the app's own mic path lost the mic where other apps keep it.
//  - S11: a saved microphone that is not connected failed every start with
//    OverconstrainedError and read "mic dead"; the device's default mic now
//    stands in, with a note, and the saved choice is kept.
//  - iPhone: iOS ends a hidden page's mic and grants it again only from a tap;
//    the app reopened it on return by itself, was refused, and read "mic dead".
//    A touch device now pauses capture when the page leaves the screen and
//    waits for a tap.

let mockGetUserMedia = async () => ({ getAudioTracks: () => [], getTracks: () => [] })
let mockPermissionState = 'granted'
let mockAddModuleError = null
let mockResumeError = null
const mockContexts = []

function installBrowserGlobals() {
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: 'https://example.test/?pw=1',
    pretendToBeVisual: true,
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.location = dom.window.location
  dom.window.__TLDA_CONFIG__ = {
    name: 'voice-mic-dead-liveness-test',
    database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
    licenseKey: '',
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36',
      maxTouchPoints: 0,
      sendBeacon: () => true,
      permissions: {
        query: async () => ({ state: mockPermissionState }),
      },
      mediaDevices: {
        getUserMedia: (...args) => mockGetUserMedia(...args),
      },
    },
    configurable: true,
  })
  globalThis.localStorage = dom.window.localStorage
  globalThis.Event = dom.window.Event
  globalThis.Blob = dom.window.Blob
  globalThis.MutationObserver = dom.window.MutationObserver
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0)
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = (...args) => {
    const timer = realSetInterval(...args)
    timer?.unref?.()
    return timer
  }
  globalThis.BroadcastChannel = class {
    postMessage() {}
    close() {}
  }
  globalThis.fetch = async () => ({ ok: true, json: async () => ({}) })
  globalThis.WebSocket = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }
  globalThis.AudioContext = class {
    constructor() {
      this.state = mockResumeError ? 'suspended' : 'running'
      mockContexts.push(this)
      this.currentTime = 0
      this.audioWorklet = {
        addModule: async () => {
          if (mockAddModuleError) throw mockAddModuleError
        },
      }
    }
    async resume() {
      if (mockResumeError) throw mockResumeError
      this.state = 'running'
    }
    createMediaStreamSource() {
      return {
        connect() {},
        disconnect() {},
      }
    }
    async close() {
      this.state = 'closed'
    }
  }
  globalThis.AudioWorkletNode = class {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage() {},
      }
    }
    disconnect() {}
  }
  return dom
}

function makeMockTrack(overrides = {}) {
  const settings = overrides.settings ?? { sampleRate: 16000, channelCount: 1 }
  const track = {
    label: 'MacBook Air Microphone (Built-in)',
    muted: false,
    enabled: true,
    readyState: 'live',
    onmute: null,
    onunmute: null,
    onended: null,
    stopped: false,
    getSettings() {
      return settings
    },
    stop() {
      this.stopped = true
      this.readyState = 'ended'
    },
    ...overrides,
  }
  return track
}

function makeMockStream(tracks) {
  return {
    getAudioTracks: () => tracks,
    getTracks: () => tracks,
  }
}


installBrowserGlobals()
const voice = await import('../src/voice.mjs')
const { __test, setVoiceTarget, toggleRecording, voiceInputObservation } = voice

function attachTarget() {
  const textarea = document.createElement('textarea')
  document.body.appendChild(textarea)
  setVoiceTarget(textarea, { getSendTargets: () => ['fleet:tlda'], getAgentNames: () => ({ 'fleet:tlda': 'tlda' }) })
  return textarea
}

function overconstrained() {
  return Object.assign(new Error('Requested device not found'), { name: 'OverconstrainedError' })
}

test('an audio-device startup rejection recovers on unmute, a visible page, or the next tap', async t => {
  for (const trigger of ['unmute', 'page visible', 'tap']) {
    await t.test(trigger, async () => {
      __test.resetForVoiceTest()
      __test.forceDeepgram()
      __test.setRecording(true)
      const input = attachTarget()
      input.value = 'Keep this draft'
      __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
      const failedTrack = makeMockTrack({ label: 'Wireless Mic Rx', muted: true })
      const newTrack = makeMockTrack()
      let requests = 0
      mockGetUserMedia = async () => {
        if (++requests === 1) return makeMockStream([failedTrack])
        assert.equal(failedTrack.stopped, true, 'release the failed track before asking for another')
        return makeMockStream([newTrack])
      }
      mockResumeError = new DOMException('Failed to start the audio device', 'NotReadableError')
      try {
        await __test.startDeepgramMic()
        const failedContext = mockContexts.at(-1)
        assert.equal(failedContext.state, 'closed')
        assert.equal(__test.statusLabel(), 'mic dead')
        assert.equal(voice.getVoiceStatusSnapshot().retryMic, true)
        assert.match(__test.reasonShort(), /mic unavailable.*tap to retry/)

        mockResumeError = null
        if (trigger === 'unmute') {
          failedTrack.muted = false
          failedTrack.onunmute()
        } else if (trigger === 'page visible') {
          Object.defineProperty(document, 'hidden', { configurable: true, value: true })
          __test.visibilityChange()
          Object.defineProperty(document, 'hidden', { configurable: true, value: false })
          __test.visibilityChange()
        } else {
          toggleRecording()
        }
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(requests, 2)
        assert.equal(voice.getVoiceStatusSnapshot().retryMic, false)
        assert.equal(__test.livenessStatus(), 'no-input')
        assert.notEqual(mockContexts.at(-1), failedContext)
        __test.workletMessage({ pcm: new Int16Array(320).buffer })
        assert.equal(__test.livenessStatus(), 'live')
        assert.equal(input.value, 'Keep this draft')
      } finally {
        delete document.hidden
        mockResumeError = null
        input.remove()
        __test.resetForVoiceTest()
      }
    })
  }
})

test('a second tap stops a failed retry and disposes a track that arrives after stop', async () => {
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  const input = attachTarget()
  input.value = 'Keep this draft'
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, close() {}, send() {} })
  const muted = makeMockTrack({ muted: true })
  const late = makeMockTrack()
  let requests = 0
  let release
  mockGetUserMedia = async () => {
    if (++requests === 1) return makeMockStream([muted])
    return new Promise(resolve => { release = () => resolve(makeMockStream([late])) })
  }
  mockResumeError = new DOMException('Failed to start the audio device', 'NotReadableError')
  try {
    await __test.startDeepgramMic()
    const contextCount = mockContexts.length
    toggleRecording()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(typeof release, 'function')
    assert.match(__test.reasonShort(), /tap again to stop/)
    assert.equal(__test.activateIndicator(), 'stopped')
    assert.equal(voice.isRecording(), false)
    release()
    await new Promise(resolve => setImmediate(resolve))
    late.onunmute?.()
    __test.visibilityChange()
    assert.equal(late.stopped, true)
    assert.equal(mockContexts.length, contextCount)
    assert.equal(requests, 2)
    assert.equal(voice.isRecording(), false)
    assert.equal(input.value, 'Keep this draft')
  } finally {
    mockResumeError = null
    input.remove()
    __test.resetForVoiceTest()
  }
})

test('a saved microphone that is not connected gives way to the default mic, with a note, never "mic dead"', async () => {
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
  __test.setSessionVoiceInput('dji-wireless-rx')
  mockPermissionState = 'granted'
  const requests = []
  mockGetUserMedia = async constraints => {
    requests.push(constraints.audio.deviceId?.exact ?? null)
    if (constraints.audio.deviceId?.exact) throw overconstrained()
    return makeMockStream([makeMockTrack({ label: 'Tablet microphone', settings: { deviceId: 'default', sampleRate: 16000, channelCount: 1 } })])
  }
  await __test.startDeepgramMic()
  assert.deepEqual(requests, ['dji-wireless-rx', null], 'the saved mic first, then the default')
  assert.notEqual(__test.statusLabel(), 'mic dead')
  assert.equal(voiceInputObservation().error, null)
  assert.match(voiceInputObservation().fallback, /saved mic not connected — using Tablet microphone/)
  assert.equal(voice.preferredVoiceInput(), '', 'nothing was chosen on this device in the test; the fallback did not choose one either')
  __test.resetForVoiceTest()
})

test('the saved choice is kept and used again when its device is present', async () => {
  __test.resetForVoiceTest()
  voice.chooseVoiceInput('dji-wireless-rx')
  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
  __test.setSessionVoiceInput(voice.preferredVoiceInput())
  mockGetUserMedia = async () => { throw overconstrained() }
  // The default refused too: a real failure still reads as one.
  await __test.startDeepgramMic()
  assert.equal(__test.statusLabel(), 'mic dead')
  assert.equal(voice.preferredVoiceInput(), 'dji-wireless-rx', 'the saved choice is untouched')
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
  __test.setSessionVoiceInput(voice.preferredVoiceInput())
  mockGetUserMedia = async constraints => makeMockStream([makeMockTrack({ label: 'Wireless Mic Rx', settings: { deviceId: constraints.audio.deviceId?.exact, sampleRate: 16000, channelCount: 1 } })])
  await __test.startDeepgramMic()
  assert.equal(voiceInputObservation().active?.label, 'Wireless Mic Rx')
  assert.equal(voiceInputObservation().fallback, null)
  voice.chooseVoiceInput('')
  __test.resetForVoiceTest()
})

test('on a touch device, leaving the screen pauses capture, and coming back does not reopen the mic without a tap', async () => {
  __test.resetForVoiceTest()
  navigator.maxTouchPoints = 5
  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
  let requests = 0
  mockGetUserMedia = async () => { requests++; return makeMockStream([makeMockTrack({ label: 'iPhone Microphone' })]) }
  await __test.startDeepgramMic()
  assert.equal(requests, 1)
  let hidden = false
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  try {
    hidden = true
    __test.visibilityChange()
    assert.equal(__test.micPausedForTap(), true)
    assert.equal(__test.statusLabel(), 'paused')
    hidden = false
    __test.visibilityChange()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(requests, 1, 'no getUserMedia on return without a tap')
    assert.equal(__test.statusLabel(), 'paused')
    assert.notEqual(__test.statusLabel(), 'mic dead')
    // The tap resumes capture, and recording was never stopped.
    toggleRecording()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(requests, 2)
    assert.equal(__test.micPausedForTap(), false)
    assert.equal(voice.isRecording(), true)
  } finally {
    delete document.hidden
    navigator.maxTouchPoints = 0
    __test.resetForVoiceTest()
  }
})

test('tapping the paused HUD resumes the mic like the mic button; taps otherwise change nothing', async () => {
  __test.resetForVoiceTest()
  navigator.maxTouchPoints = 5
  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
  let requests = 0
  mockGetUserMedia = async () => { requests++; return makeMockStream([makeMockTrack({ label: 'iPhone Microphone' })]) }
  await __test.startDeepgramMic()
  assert.equal(requests, 1)
  const hud = () => document.getElementById('voice-hud')
  const reasonRow = () => document.querySelector('#voice-hud [data-voice-reason]')
  const statusRow = () => document.querySelector('#voice-hud [data-voice-state]')
  const tap = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  let hidden = false
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  try {
    hidden = true
    __test.visibilityChange()
    assert.equal(__test.micPausedForTap(), true)
    __test.tick()
    // The banner names the tap and takes it: pointer events on, finger cursor.
    assert.equal(__test.reasonShort(), 'tap to resume')
    assert.equal(reasonRow()?.textContent, 'tap to resume')
    assert.equal(hud().style.pointerEvents, 'auto')
    assert.equal(hud().style.cursor, 'pointer')
    hidden = false
    __test.visibilityChange()
    // Tapping the banner's status line resumes capture; recording never stopped.
    tap(statusRow())
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(requests, 2)
    assert.equal(__test.micPausedForTap(), false)
    assert.equal(voice.isRecording(), true)
    assert.equal(hud().style.pointerEvents, 'none', 'a live HUD stays transparent to touches')
    // Tapping the reason line while paused resumes too — it does not step
    // through the mic details the way it does when recording is live.
    hidden = true
    __test.visibilityChange()
    __test.tick()
    assert.equal(__test.micPausedForTap(), true)
    tap(reasonRow())
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(requests, 3)
    assert.equal(__test.micPausedForTap(), false)
    // A tap on a live HUD changes nothing and asks for no mic.
    tap(statusRow())
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(requests, 3)
    assert.equal(__test.micPausedForTap(), false)
    assert.equal(voice.isRecording(), true)
  } finally {
    delete document.hidden
    navigator.maxTouchPoints = 0
    __test.resetForVoiceTest()
  }
})

test('a mic request the platform refuses without a tap asks for a tap, not "mic dead"; a real denial still reads "mic dead"', async () => {
  for (const [permission, expected] of [['prompt', 'paused'], ['denied', 'mic dead']]) {
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    __test.setRecording(true)
    attachTarget()
    __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
    mockPermissionState = permission
    mockGetUserMedia = async () => { throw Object.assign(new Error('not allowed'), { name: 'NotAllowedError' }) }
    await __test.startDeepgramMic()
    assert.equal(__test.statusLabel(), expected, permission)
  }
  mockPermissionState = 'granted'
  __test.resetForVoiceTest()
})

test('a desktop browser keeps capture when the tab is hidden, as before', async () => {
  __test.resetForVoiceTest()
  navigator.maxTouchPoints = 0
  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
  mockGetUserMedia = async () => makeMockStream([makeMockTrack()])
  await __test.startDeepgramMic()
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
  try {
    __test.visibilityChange()
    assert.equal(__test.micPausedForTap(), false)
  } finally {
    delete document.hidden
    __test.resetForVoiceTest()
  }
})
