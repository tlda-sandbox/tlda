import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

let mockGetUserMedia = async () => ({ getAudioTracks: () => [], getTracks: () => [] })
let mockPermissionState = 'granted'
let createdSources = []

function installBrowserGlobals() {
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: 'https://example.test/?pw=1',
    pretendToBeVisual: true,
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.location = dom.window.location
  dom.window.__TLDA_CONFIG__ = {
    name: 'voice-playback-suppression-test',
    database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
    licenseKey: '',
  }
  const deviceChangeListeners = new Set()
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/141.0.0.0 Safari/537.36',
      maxTouchPoints: 0,
      sendBeacon: () => true,
      permissions: {
        query: async () => ({ state: mockPermissionState }),
      },
      mediaDevices: {
        getUserMedia: (...args) => mockGetUserMedia(...args),
        addEventListener(type, fn) { if (type === 'devicechange') deviceChangeListeners.add(fn) },
        removeEventListener(type, fn) { if (type === 'devicechange') deviceChangeListeners.delete(fn) },
        dispatchDeviceChange() { for (const fn of [...deviceChangeListeners]) fn() },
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
      this.state = 'running'
      this.currentTime = 0
      this.audioWorklet = {
        addModule: async () => {},
      }
    }
    async resume() { this.state = 'running' }
    createMediaStreamSource(stream) {
      const node = {
        stream,
        connected: false,
        disconnected: false,
        connect() { this.connected = true },
        disconnect() { this.disconnected = true },
      }
      createdSources.push(node)
      return node
    }
    async close() { this.state = 'closed' }
  }
  globalThis.AudioWorkletNode = class {
    constructor() {
      this.port = { onmessage: null, postMessage() {} }
    }
    disconnect() {}
  }
}

function makeMockTrack(overrides = {}) {
  const settings = overrides.settings ?? { deviceId: 'default', sampleRate: 16000, channelCount: 1, echoCancellation: true }
  const capabilities = overrides.capabilities ?? { echoCancellation: [true, false, 'all', 'remote-only'] }
  const listeners = new Map()
  return {
    label: 'MacBook Air Microphone',
    muted: false,
    enabled: true,
    readyState: 'live',
    onmute: null,
    onunmute: null,
    onended: null,
    stopped: false,
    getSettings() { return settings },
    getCapabilities() { return capabilities },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
    stop() {
      this.stopped = true
      this.readyState = 'ended'
    },
    ...overrides,
  }
}

function makeMockStream(tracks) {
  return {
    getAudioTracks: () => tracks,
    getTracks: () => tracks,
  }
}

installBrowserGlobals()
const voice = await import('../src/voice.mjs')
const policy = await import('../src/micAudioPolicy.ts')
const { __test, setVoiceTarget, voiceInputObservation } = voice

function attachTarget() {
  const textarea = document.createElement('textarea')
  document.body.appendChild(textarea)
  setVoiceTarget(textarea, { getSendTargets: () => ['fleet:tlda'], getAgentNames: () => ({ 'fleet:tlda': 'tlda' }) })
  return textarea
}

test('voice.mjs applies echoCancellation: { exact: "all" } to the actual Deepgram track and swaps live without stopping dictation', async () => {
  __test.resetForVoiceTest()
  policy.resetMicAudioPolicyForTest()
  createdSources = []
  policy.setSuppressPlayback(true)

  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })

  const requestedConstraints = []
  const tracks = []
  mockGetUserMedia = async (constraints) => {
    requestedConstraints.push(constraints.audio)
    const isAll = typeof constraints.audio.echoCancellation === 'object' && constraints.audio.echoCancellation.exact === 'all'
    const track = makeMockTrack({
      settings: { deviceId: 'default', sampleRate: 16000, channelCount: 1, echoCancellation: isAll ? 'all' : true },
    })
    tracks.push(track)
    return makeMockStream([track])
  }

  await __test.startDeepgramMic()
  assert.deepEqual(requestedConstraints[0].echoCancellation, { exact: 'all' })
  assert.equal(voiceInputObservation().playbackSuppression.status, 'active')
  assert.equal(voiceInputObservation().playbackSuppression.applied, 'all')
  assert.equal(tracks[0].stopped, false)

  // Toggle OFF mid-dictation: replaces stream in place with standard processing, keeps recording live, stops old track only after swap.
  policy.setSuppressPlayback(false)
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(requestedConstraints.length, 2)
  assert.equal(requestedConstraints[1].echoCancellation, true)
  assert.equal(voice.isRecording(), true)
  assert.equal(tracks[0].stopped, true, 'old track stopped after replacement succeeded')
  assert.equal(tracks[1].stopped, false, 'new standard track is live')
  assert.equal(createdSources[0].disconnected, true)
  assert.equal(createdSources[1].connected, true)
  assert.equal(voiceInputObservation().playbackSuppression.headline, 'Standard mic processing')

  __test.resetForVoiceTest()
  policy.resetMicAudioPolicyForTest()
})

test('voice.mjs preserves existing live stream if replacement fails during a mid-session toggle', async () => {
  __test.resetForVoiceTest()
  policy.resetMicAudioPolicyForTest()
  createdSources = []
  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })

  const initialTrack = makeMockTrack({ settings: { deviceId: 'default', echoCancellation: true } })
  let calls = 0
  mockGetUserMedia = async () => {
    calls++
    if (calls === 1) return makeMockStream([initialTrack])
    throw Object.assign(new Error('Hardware busy'), { name: 'NotReadableError' })
  }

  await __test.startDeepgramMic()
  assert.equal(initialTrack.stopped, false)

  policy.setSuppressPlayback(true)
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(initialTrack.stopped, false, 'existing working mic track preserved when replacement fails')
  assert.equal(voice.isRecording(), true)
  assert.equal(voiceInputObservation().playbackSuppression.applied, 'standard')

  __test.resetForVoiceTest()
  policy.resetMicAudioPolicyForTest()
})

test('voice.mjs falls back to standard cancellation on sustained digital-zero PCM without looping prompts on restart', async () => {
  __test.resetForVoiceTest()
  policy.resetMicAudioPolicyForTest()
  createdSources = []
  policy.setSuppressPlayback(true)

  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })

  const requestedConstraints = []
  mockGetUserMedia = async (constraints) => {
    requestedConstraints.push(constraints.audio)
    const isAll = typeof constraints.audio.echoCancellation === 'object'
    return makeMockStream([makeMockTrack({
      settings: { deviceId: 'default', echoCancellation: isAll ? 'all' : true },
    })])
  }

  await __test.startDeepgramMic()
  assert.equal(voiceInputObservation().playbackSuppression.status, 'active')

  // Simulate 3 seconds of pure digital-zero PCM (macOS Screen & System Audio Recording blocked).
  __test.noteDeepgramPcmFrameForTest(false, 1000)
  __test.noteDeepgramPcmFrameForTest(false, 4000)
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.equal(requestedConstraints.length, 2)
  assert.equal(requestedConstraints[1].echoCancellation, true, 'fell back to standard cancellation')
  assert.equal(voiceInputObservation().playbackSuppression.status, 'permission-denied')
  assert.equal(voiceInputObservation().playbackSuppression.headline, 'Standard cancellation')
  assert.equal(voice.isRecording(), true)

  // Re-starting mic after fallback must NOT re-request { exact: 'all' }.
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
  requestedConstraints.length = 0
  await __test.startDeepgramMic()
  assert.equal(requestedConstraints.length, 1)
  assert.equal(requestedConstraints[0].echoCancellation, true)

  __test.resetForVoiceTest()
  policy.resetMicAudioPolicyForTest()
})

test('voice.mjs reapplies echoCancellation: { exact: "all" } if default track loses it on devicechange', async () => {
  __test.resetForVoiceTest()
  policy.resetMicAudioPolicyForTest()
  createdSources = []
  policy.setSuppressPlayback(true)

  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })

  const settings = { deviceId: 'default', sampleRate: 16000, channelCount: 1, echoCancellation: 'all' }
  const requestedConstraints = []
  mockGetUserMedia = async (constraints) => {
    requestedConstraints.push(constraints.audio)
    return makeMockStream([makeMockTrack({ settings: requestedConstraints.length === 1 ? settings : { ...settings, echoCancellation: 'all' } })])
  }

  await __test.startDeepgramMic()
  assert.equal(requestedConstraints.length, 1)

  // Simulate OS audio route change dropping echoCancellation from 'all' to true.
  settings.echoCancellation = true
  navigator.mediaDevices.dispatchDeviceChange()
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.equal(requestedConstraints.length, 2, 'devicechange re-requested playback suppression')
  assert.deepEqual(requestedConstraints[1].echoCancellation, { exact: 'all' })

  __test.resetForVoiceTest()
  policy.resetMicAudioPolicyForTest()
})
