import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// Default composer voice indicator (voice-indicator-mode 'composer'): with a
// visible chat composer on screen, recording state renders in the composer —
// glow ring, bottom-edge meter, mic glyph, ghost/strip status — and the
// floating #voice-hud stays off screen. Hud mode (opt-in) renders the HUD
// while recording. When voice is off, #voice-hud stays hidden in both modes
// unless an active call or radio subtitle needs it. Anything without a visible
// chat composer (removed or zero-size or off-screen target, non-composer
// target, radio subtitle, live call) falls back to the HUD while recording.

let mockGetUserMedia = async () => ({ getAudioTracks: () => [], getTracks: () => [] })
let mockPermissionState = 'granted'
let mockAddModuleError = null

function installBrowserGlobals() {
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: 'https://example.test/?pw=1&project=test',
    pretendToBeVisual: true,
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.location = dom.window.location
  dom.window.__TLDA_CONFIG__ = {
    name: 'voice-composer-indicator-test',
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
      this.state = 'running'
      this.currentTime = 0
      this.audioWorklet = {
        addModule: async () => {
          if (mockAddModuleError) throw mockAddModuleError
        },
      }
    }
    async resume() {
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
const prefs = await import('../src/preferences.ts')
const { __test, setVoiceTarget } = voice

function mockRect(el, box) {
  el.getBoundingClientRect = () => ({ ...box, toJSON() {} })
}

const VISIBLE_BOX = { left: 8, top: 600, right: 392, bottom: 700, width: 384, height: 100, x: 8, y: 600 }
const OFFSCREEN_BOX = { left: 8, top: 2000, right: 392, bottom: 2100, width: 384, height: 100, x: 8, y: 2000 }

function attachComposerTarget() {
  const area = document.createElement('div')
  area.className = 'fleet-chat-input-area'
  const textarea = document.createElement('textarea')
  area.appendChild(textarea)
  document.body.appendChild(area)
  // jsdom has no layout: every rect is zeros until mocked.
  mockRect(area, VISIBLE_BOX)
  setVoiceTarget(textarea, { getSendTargets: () => ['fleet:tlda'], getAgentNames: () => ({ 'fleet:tlda': 'tlda' }) })
  return { area, textarea }
}

function recordingWithComposer() {
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  const mounted = attachComposerTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {}, close() {} })
  return mounted
}

function useComposerMode() {
  prefs.setPref('voice-indicator-mode', 'composer')
}

function useHudMode() {
  prefs.setPref('voice-indicator-mode', 'hud')
}

const hudDisplay = () => document.getElementById('voice-hud')?.style.display
const hudStatusWord = () => document.querySelector('#voice-hud [data-voice-state]')?.dataset?.voiceState

test('composer mode is the default; hud mode renders the floating HUD and no composer indicator', () => {
  assert.equal(prefs.getPref('voice-indicator-mode'), 'composer')
  useHudMode()
  const { area, textarea } = recordingWithComposer()
  try {
    __test.tick()
    assert.equal(hudDisplay(), 'flex')
    assert.equal(hudStatusWord(), 'mic live')
    const snap = __test.indicatorState()
    assert.equal(snap.mode, 'hud')
    assert.equal(snap.target, null)
    assert.equal(snap.glyph, null)
    assert.equal(snap.statusText, null)
    assert.equal(area.style.backgroundImage, '')
    assert.equal(textarea.style.backgroundImage, '')
    // Stopping recording hides the HUD cleanly instead of showing an "off" plaque.
    voice.stopRecording()
    assert.equal(hudDisplay(), 'none')
  } finally {
    area.remove()
    useComposerMode()
    __test.resetForVoiceTest()
  }
})

test('when voice is off, #voice-hud stays hidden even with no composer target (both modes)', () => {
  for (const mode of ['composer', 'hud']) {
    prefs.setPref('voice-indicator-mode', mode)
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    __test.setRecording(true)
    __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {}, close() {} })
    __test.tick()
    assert.equal(hudDisplay(), 'flex', `recording without composer shows HUD in ${mode} mode`)
    voice.stopRecording()
    assert.equal(hudDisplay(), 'none', `stopping voice hides #voice-hud in ${mode} mode instead of painting "off"`)
  }
  useComposerMode()
  __test.resetForVoiceTest()
})

test('composer mode with a visible chat composer hides the HUD and owns the indicator', async () => {
  useComposerMode()
  const { area, textarea } = recordingWithComposer()
  try {
    __test.tick()
    assert.equal(hudDisplay(), 'none')
    const snap = __test.indicatorState()
    assert.equal(snap.mode, 'composer')
    assert.equal(snap.target, textarea)
    assert.equal(snap.glyph, 'mic')
    assert.equal(snap.glyphLabel, 'mic live')
    assert.equal(snap.statusText, null)
    assert.equal(snap.empty, true)
    assert.match(textarea.style.backgroundImage, /linear-gradient/)
    assert.equal(textarea.style.backgroundSize, '100% 2px')
    assert.equal(textarea.style.backgroundPosition, 'left bottom')
    assert.equal(area.style.backgroundImage, '', 'the input area itself is untouched')
    // Audible input flips the glyph to waves, through the live level path.
    __test.setInputLevel(0.5)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(__test.indicatorState().glyph, 'waves')
    assert.equal(__test.indicatorState().glyphLabel, 'hearing you')
    assert.equal(hudDisplay(), 'none')
  } finally {
    area.remove()
    useHudMode()
    __test.resetForVoiceTest()
  }
})

test('paused composer shows the resume status; typing flips ghost to strip semantics', async () => {
  useComposerMode()
  navigator.maxTouchPoints = 5
  const { area, textarea } = recordingWithComposer()
  let hidden = false
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  try {
    hidden = true
    __test.visibilityChange()
    assert.equal(__test.micPausedForTap(), true)
    let snap = __test.indicatorState()
    assert.equal(snap.glyph, 'paused')
    assert.equal(snap.statusText, 'paused — tap to resume')
    assert.equal(snap.statusAction, 'resume')
    assert.equal(snap.empty, true)
    assert.equal(hudDisplay(), 'none')
    // A draft hides ghost text, so the same status becomes the strip line.
    textarea.value = 'a half-typed draft'
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
    snap = __test.indicatorState()
    assert.equal(snap.empty, false)
    assert.equal(snap.statusText, 'paused — tap to resume')
    textarea.value = ''
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
    assert.equal(__test.indicatorState().empty, true)
    hidden = false
  } finally {
    delete document.hidden
    navigator.maxTouchPoints = 0
    area.remove()
    useHudMode()
    __test.resetForVoiceTest()
  }
})

test('tapping the owning composer while paused resumes; hud-mode taps do not', async () => {
  useComposerMode()
  navigator.maxTouchPoints = 5
  const { area, textarea } = recordingWithComposer()
  let requests = 0
  mockGetUserMedia = async () => { requests++; return makeMockStream([makeMockTrack({ label: 'iPhone Microphone' })]) }
  await __test.startDeepgramMic()
  assert.equal(requests, 1)
  let hidden = false
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  try {
    hidden = true
    __test.visibilityChange()
    hidden = false
    __test.visibilityChange()
    textarea.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(requests, 2)
    assert.equal(__test.micPausedForTap(), false)
    // Same tap in hud mode is not a resume gesture.
    useHudMode()
    hidden = true
    __test.visibilityChange()
    assert.equal(__test.micPausedForTap(), true)
    textarea.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(requests, 2)
    assert.equal(__test.micPausedForTap(), true)
    hidden = false
  } finally {
    delete document.hidden
    navigator.maxTouchPoints = 0
    area.remove()
    useHudMode()
    __test.resetForVoiceTest()
  }
})

test('speech still uploading and unanswered speech stay in diagnostics, in both chat layouts', () => {
  useComposerMode()
  const { area } = recordingWithComposer()
  try {
    const relay = { readyState: 1, bufferedAmount: 64000, send() {}, close() {} }
    __test.setRelaySocket(relay)
    __test.tick()
    assert.equal(__test.statusLabel(), 'buffered')
    assert.match(voice.voiceDetails(), /send buffer full/)
    assert.equal(__test.indicatorState().statusText, null)
    assert.equal(__test.indicatorState().glyph, 'mic')
    assert.equal(voice.getVoiceStatusSnapshot().reason, null)
    relay.bufferedAmount = 0
    __test.speechHeardAt(Date.now() - 15000, 2000)
    __test.tick()
    assert.equal(__test.statusLabel(), 'waiting')
    assert.match(voice.voiceDetails(), /no text yet/)
    assert.equal(__test.indicatorState().statusText, null)
    assert.equal(voice.getVoiceStatusSnapshot().reason, null)
    __test.setLastMicFrameTime(Date.now() - 9000)
    __test.tick()
    assert.equal(__test.indicatorState().statusText, null)
    __test.setLastMicFrameTime(Date.now() - 11000)
    __test.tick()
    assert.equal(__test.indicatorState().statusText, 'No mic input')
    assert.equal(voice.getVoiceStatusSnapshot().reason, 'No mic input')
  } finally {
    area.remove()
    useHudMode()
    __test.resetForVoiceTest()
  }
})

test('a dead mic shows the alert glyph with cyclable details', async () => {
  useComposerMode()
  const { area } = recordingWithComposer()
  try {
    const track = makeMockTrack({ label: 'iPhone Microphone' })
    mockGetUserMedia = async () => makeMockStream([track])
    await __test.startDeepgramMic()
    track.muted = true
    track.onmute()
    __test.tick()
    assert.equal(__test.statusLabel(), 'mic dead')
    let snap = __test.indicatorState()
    assert.equal(snap.glyph, 'alert')
    assert.equal(snap.glyphLabel, 'mic dead')
    assert.equal(snap.statusText, 'muted by the OS')
    assert.equal(snap.statusAction, 'details')
    assert.equal(hudDisplay(), 'none')
    assert.equal(__test.activateIndicator(), 'details')
    snap = __test.indicatorState()
    assert.match(snap.statusText || '', /AudioContext running/)
    assert.equal(hudDisplay(), 'none')
  } finally {
    area.remove()
    useHudMode()
    __test.resetForVoiceTest()
  }
})

test('status taps resume when paused, clear transients, and stay quiet when idle', async () => {
  useComposerMode()
  navigator.maxTouchPoints = 5
  const { area } = recordingWithComposer()
  mockGetUserMedia = async () => makeMockStream([makeMockTrack({ label: 'iPhone Microphone' })])
  await __test.startDeepgramMic()
  let hidden = false
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  try {
    hidden = true
    __test.visibilityChange()
    assert.equal(__test.activateIndicator(), 'resumed')
    assert.equal(__test.micPausedForTap(), false)
    await new Promise(resolve => setTimeout(resolve, 20))
    __test.workletMessage({ pcm: new Int16Array(320).buffer })
    // A direct status line becomes the strip's transient toast, and the tap
    // dismisses it back to the live reason.
    voice.clearLastInterim()
    assert.equal(__test.indicatorState().statusText, 'interim cleared')
    assert.equal(__test.indicatorState().statusAction, null)
    assert.equal(hudDisplay(), 'none')
    assert.equal(__test.activateIndicator(), 'cleared')
    assert.equal(__test.indicatorState().statusText, null)
    hidden = false
  } finally {
    delete document.hidden
    navigator.maxTouchPoints = 0
    area.remove()
    useHudMode()
    __test.resetForVoiceTest()
  }
  assert.equal(__test.activateIndicator(), null)
})

test('fallback: removed, zero-size, off-screen, and non-composer targets show the HUD', () => {
  useComposerMode()
  try {
    // Removed from the document.
    {
      const { area, textarea } = recordingWithComposer()
      __test.tick()
      assert.equal(__test.indicatorState().target !== null, true)
      area.remove()
      __test.tick()
      assert.equal(__test.composerTarget(), null)
      assert.equal(hudDisplay(), 'flex')
      assert.equal(__test.indicatorState().target, null)
      assert.equal(textarea.style.backgroundImage, '')
      area.remove()
    }
    // Zero-size box (what jsdom reports without a mocked rect).
    {
      const { area } = recordingWithComposer()
      delete area.getBoundingClientRect
      __test.tick()
      assert.equal(__test.composerTarget(), null)
      assert.equal(hudDisplay(), 'flex')
      area.remove()
    }
    // Scrolled off screen.
    {
      const { area } = recordingWithComposer()
      __test.tick()
      assert.equal(hudDisplay(), 'none')
      mockRect(area, OFFSCREEN_BOX)
      __test.tick()
      assert.equal(__test.composerTarget(), null)
      assert.equal(hudDisplay(), 'flex')
      mockRect(area, VISIBLE_BOX)
      __test.tick()
      assert.equal(hudDisplay(), 'none')
      assert.equal(__test.indicatorState().target !== null, true)
      area.remove()
    }
    // A textarea outside any chat input area (terminal/CodeMirror shape).
    {
      __test.resetForVoiceTest()
      __test.forceDeepgram()
      __test.setRecording(true)
      const bare = document.createElement('textarea')
      document.body.appendChild(bare)
      setVoiceTarget(bare, { getSendTargets: () => ['fleet:tlda'], getAgentNames: () => ({ 'fleet:tlda': 'tlda' }) })
      __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {}, close() {} })
      __test.tick()
      assert.equal(__test.composerTarget(), null)
      assert.equal(hudDisplay(), 'flex')
      bare.remove()
    }
  } finally {
    useHudMode()
    __test.resetForVoiceTest()
  }
})

test('fallback: a radio subtitle forces the HUD until it collapses', async () => {
  useComposerMode()
  prefs.setPref('radio-subtitles-enabled', true)
  prefs.setPref('radio-subtitle-dwell-sec', 0.1)
  const { area } = recordingWithComposer()
  try {
    __test.tick()
    assert.equal(hudDisplay(), 'none')
    const shown = voice.maybeShowRadioSubtitleForIncomingChat(
      { type: 'chat', text: 'some words worth subtitling', from: 'fleet:cedar', recipients: ['fleet:reviewer'] },
      [{ id: 'fleet:cedar', name: 'cedar', friendly_name: 'Cedar' }],
      'fleet:reviewer',
    )
    assert.equal(shown, true)
    assert.equal(__test.composerTarget(), null)
    assert.equal(hudDisplay(), 'flex')
    assert.match(document.getElementById('voice-hud')?.textContent || '', /radio <- Cedar/)
    await new Promise(resolve => setTimeout(resolve, 3400))
    assert.equal(hudDisplay(), 'none')
    assert.equal(__test.indicatorState().target !== null, true)
  } finally {
    prefs.setPref('radio-subtitles-enabled', false)
    prefs.setPref('radio-subtitle-dwell-sec', 15)
    area.remove()
    useHudMode()
    __test.resetForVoiceTest()
  }
})

test('switching the mode flips the surface; idle stop goes dark in both modes', () => {
  useHudMode()
  const { area, textarea } = recordingWithComposer()
  // Mirror the initVoice subscribePref handler: showRecordingHud re-resolves
  // the surface, renderVoiceIndicator syncs React and the meter. (initVoice
  // itself never runs in jsdom; the handler's immediacy is browser-covered.)
  const flipMode = mode => {
    prefs.setPref('voice-indicator-mode', mode)
    voice.restartRecording()
    __test.renderIndicator()
  }
  try {
    __test.tick()
    assert.equal(hudDisplay(), 'flex')
    flipMode('composer')
    assert.equal(hudDisplay(), 'none')
    assert.equal(__test.indicatorState().target, textarea)
    assert.match(textarea.style.backgroundImage, /linear-gradient/)
    flipMode('hud')
    assert.equal(hudDisplay(), 'flex')
    assert.equal(textarea.style.backgroundImage, '')
    // Stopping in composer mode clears everything and shows no 'off' plaque.
    flipMode('composer')
    assert.equal(hudDisplay(), 'none')
    voice.stopRecording()
    assert.equal(hudDisplay(), 'none')
    const snap = __test.indicatorState()
    assert.equal(snap.glyph, null)
    assert.equal(snap.statusText, null)
    assert.equal(textarea.style.backgroundImage, '')
  } finally {
    area.remove()
    useHudMode()
    __test.resetForVoiceTest()
  }
})

test('indicator emissions fire once per change, never per render', () => {
  useComposerMode()
  const { area } = recordingWithComposer()
  try {
    const seen = []
    const off = voice.onVoiceIndicatorChange(snapshot => seen.push(snapshot))
    try {
      __test.renderIndicator()
      assert.equal(seen.length, 1)
      assert.deepEqual(Object.keys(seen[0]).sort(),
        ['empty', 'glyph', 'glyphLabel', 'mode', 'statusAction', 'statusText', 'statusTitle', 'target'])
      __test.renderIndicator()
      __test.renderIndicator()
      assert.equal(seen.length, 1)
      __test.tick()
      assert.equal(seen.length, 1)
    } finally {
      off()
    }
  } finally {
    area.remove()
    useHudMode()
    __test.resetForVoiceTest()
  }
})

test('a mic frame paints the composer meter without reading layout', async () => {
  useComposerMode()
  const { area, textarea } = recordingWithComposer()
  try {
    __test.renderIndicator()
    // The first loud frame flips to "hearing you", which re-resolves the
    // indicator once. The frames after it only paint.
    __test.setInputLevel(0.5)
    await new Promise(resolve => setTimeout(resolve, 5))
    let reads = 0
    const box = area.getBoundingClientRect
    area.getBoundingClientRect = () => { reads++; return box() }
    for (const level of [0.6, 0.4, 0.7]) {
      __test.setInputLevel(level)
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.match(textarea.style.backgroundImage, /linear-gradient/)
    assert.equal(reads, 0, 'the meter frames measured the composer')
  } finally {
    area.remove()
    useHudMode()
    __test.resetForVoiceTest()
  }
})
