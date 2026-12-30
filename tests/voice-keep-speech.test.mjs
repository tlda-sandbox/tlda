import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// Nothing a person says is ever silently dropped. Every way said speech is
// lost now says so, in the log and the mic details: queued speech retired at a
// message boundary, a final said while someone was editing, and queued speech
// from an older epoch found when the queue drains. A tap is not a message
// boundary, so it discards nothing. Queued speech is carried over and lands at
// the cursor.

let mockGetUserMedia = async () => ({ getAudioTracks: () => [], getTracks: () => [] })
let mockPermissionState = 'granted'
let mockAddModuleError = null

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
const { __test, setVoiceTarget } = voice

function attachTarget() {
  const textarea = document.createElement('textarea')
  document.body.appendChild(textarea)
  setVoiceTarget(textarea, { getSendTargets: () => ['fleet:tlda'], getAgentNames: () => ({ 'fleet:tlda': 'tlda' }) })
  return textarea
}

function recordingWithRelay() {
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
}

const pending = () => document.getElementById('voice-pending')

function recognize(text, final = false, epoch = __test.state().speechEpoch) {
  __test.deepgramMessage({ type: 'transcript', epoch, text, is_final: final, speech_final: final })
}

test('an unreadable relay message leaves the draft and next transcript intact', () => {
  recordingWithRelay()
  const ta = __test.state().activeTextarea
  recognize('Start.', true)
  __test.deepgramMessage(undefined)
  assert.match(__test.causeDetails(), /Unreadable recognizer message/)
  assert.equal(ta.value, 'Start.')
  recognize('next', true)
  assert.equal(ta.value, 'Start. next')
  __test.resetForVoiceTest()
})

const waitPastTypingPause = () => new Promise(resolve => setTimeout(resolve, 500))

test('editing successive live words keeps the whole edited prefix out of later hypotheses', async () => {
  for (const space of ['', ' ']) {
    recordingWithRelay()
    const ta = __test.state().activeTextarea
    recognize('Start.', true)
    recognize('one')
    ta.value = 'Start.'
    __test.enterEdit({ type: 'input', isTrusted: true, inputType: 'deleteContentBackward' })
    if (space) {
      ta.value += space
      __test.enterEdit({ type: 'input', isTrusted: true, inputType: 'insertText', data: space })
    }
    recognize('one')
    assert.equal(ta.value, 'Start.' + space)
    recognize('one two')
    assert.equal(ta.value, 'Start.' + space, 'carried speech waits until typing pauses')
    await waitPastTypingPause()
    assert.equal(ta.value, 'Start. two')
    ta.value = 'Start. edited'
    __test.enterEdit({ type: 'input', isTrusted: true, inputType: 'insertText' })
    recognize('one two three')
    await waitPastTypingPause()
    assert.equal(ta.value, 'Start. edited three')
    recognize('One two three.', true)
    recognize('one one.', true)
    assert.equal(ta.value, 'Start. edited three. one one.')
    __test.resetForVoiceTest()
  }
})

test('a carried final can retract the last live word without reviving deleted words', async () => {
  recordingWithRelay()
  const ta = __test.state().activeTextarea
  recognize('one')
  ta.value = ''
  __test.enterEdit({ type: 'input', isTrusted: true })
  recognize('one two')
  await waitPastTypingPause()
  assert.equal(ta.value, 'two')
  recognize('one', true)
  assert.equal(ta.value, '')
  recognize('one one', true)
  assert.equal(ta.value, 'one one')
  __test.resetForVoiceTest()
})

test('typing across a carried transcript keeps both intact without interleaving', async () => {
  recordingWithRelay()
  const ta = __test.state().activeTextarea
  const typeChar = (ch) => {
    const pos = ta.selectionStart ?? ta.value.length
    ta.value = ta.value.slice(0, pos) + ch + ta.value.slice(ta.selectionEnd ?? pos)
    ta.selectionStart = ta.selectionEnd = pos + ch.length
    __test.enterEdit({ type: 'input', isTrusted: true, inputType: 'insertText', data: ch })
  }
  recognize('apples')
  for (const ch of ' near t') typeChar(ch)
  recognize('apples baskets carrots', true)
  assert.equal(ta.value, 'apples near t', 'speech does not splice mid-word while typing')
  for (const ch of 'he gate ') typeChar(ch)
  assert.equal(ta.value, 'apples near the gate ')
  await waitPastTypingPause()
  assert.equal(ta.value, 'apples near the gate baskets carrots')
  recognize('daisies empties ferns', true)
  assert.equal(ta.value, 'apples near the gate baskets carrots daisies empties ferns')
  __test.resetForVoiceTest()
})

test('deleting committed plus interim speech does not resurrect it 450ms later on cumulative Finalize', async () => {
  for (const inputType of ['deleteContentForward', 'deleteContentBackward']) {
    recordingWithRelay()
    const ta = __test.state().activeTextarea
    const e0 = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch: e0, text: 'tulips', is_final: true, speech_final: false })
    __test.deepgramMessage({ type: 'transcript', epoch: e0, text: 'tulips urns violets willows yarrows', is_final: false, speech_final: false })
    // Wait for trickle to finish showing the full interim on screen before clearing.
    for (let i = 0; i < 60 && ta.value !== 'tulips urns violets willows yarrows'; i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(ta.value, 'tulips urns violets willows yarrows')
    ta.value = ''
    ta.selectionStart = ta.selectionEnd = 0
    __test.enterEdit({ type: 'input', isTrusted: true, inputType })
    const e1 = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch: e1, text: 'tulips urns violets willows yarrows', is_final: true, speech_final: false, from_finalize: true })
    await waitPastTypingPause()
    assert.equal(ta.value, '', `${inputType} must not resurrect deleted speech`)
    __test.deepgramMessage({ type: 'transcript', epoch: e1, text: 'apples baskets', is_final: true, speech_final: true })
    assert.equal(ta.value, 'apples baskets', 'subsequent fresh speech still arrives')
    __test.resetForVoiceTest()
  }
})

test('a growing browser composition can overlap both the last committed word and the live word', () => {
  recordingWithRelay()
  const ta = __test.state().activeTextarea
  recognize('And', true)
  recognize('you')
  ta.dispatchEvent(new window.CompositionEvent('compositionstart'))
  ta.value += 'and '
  recognize('you know,', true)
  assert.equal(ta.value, 'And youand ')
  ta.value += 'you '
  ta.dispatchEvent(new window.CompositionEvent('compositionend', { data: 'and you ' }))
  assert.equal(ta.value, 'And you know,')
  __test.resetForVoiceTest()
})

test('an independent composition may repeat a dictated word, even when the final arrives during the edit', () => {
  for (const [typed, final, continuation] of [
    [' go', null, ''],
    [' go', 'go', ''],
    [' go home', 'go now', ' now'],
    [' go home', 'go home', ''],
    ['go', 'go', ''],
    ['go home', null, ''],
    ['go home', 'go now', ' now'],
  ]) {
    recordingWithRelay()
    const ta = __test.state().activeTextarea
    recognize('And', true)
    recognize('go')
    ta.dispatchEvent(new window.CompositionEvent('compositionstart'))
    ta.value += typed
    if (final) recognize(final, true)
    ta.dispatchEvent(new window.CompositionEvent('compositionend', { data: typed }))
    assert.equal(ta.value, 'And go' + typed + continuation, JSON.stringify({ typed, final }))
    __test.resetForVoiceTest()
  }
})

test('independent IME text survives and a deferred final cannot cross a send or retarget', () => {
  for (const boundary of ['commit', 'send', 'retarget']) {
    recordingWithRelay()
    const ta = __test.state().activeTextarea
    recognize('Here', true)
    ta.dispatchEvent(new window.CompositionEvent('compositionstart'))
    ta.value += ' 日本'
    recognize('separate words', true)
    if (boundary === 'send') {
      ta.value = ''
      voice.completeMessageSend('Here 日本')
    }
    if (boundary === 'retarget') attachTarget()
    ta.dispatchEvent(new window.CompositionEvent('compositionend', { data: ' 日本' }))
    assert.equal(ta.value, boundary === 'send' ? '' : boundary === 'commit' ? 'Here 日本 separate words' : 'Here 日本')
    if (boundary === 'retarget') assert.equal(__test.state().activeTextarea.value, '')
    __test.resetForVoiceTest()
  }
})

test('browser composition owns its live range until commit, including overlapping dictation', () => {
  recordingWithRelay()
  const ta = __test.state().activeTextarea
  recognize('Start.', true)
  recognize('And')
  ta.dispatchEvent(new window.CompositionEvent('compositionstart'))
  const start = ta.value.length
  ta.value += 'and you'
  recognize('And', true)
  recognize('you know')
  assert.equal(ta.value.slice(start), 'and you')
  ta.value = ta.value.slice(0, start) + 'and you know'
  ta.dispatchEvent(new window.CompositionEvent('compositionend', { data: 'and you know' }))
  recognize('you know what.', true)
  assert.equal(ta.value, 'Start. and you know what.')
  recognize('Next.', true)
  assert.equal(ta.value, 'Start. and you know what. Next.')
  __test.resetForVoiceTest()
})

test('a tap in the composer keeps queued speech, and its text lands at the cursor the tap set', async () => {
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  const textarea = attachTarget()
  const sent = []
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send(data) { sent.push(data) } })
  const first = __test.state().speechEpoch
  __test.deepgramMessage({ type: 'transcript', epoch: first, text: 'first second', is_final: true })
  assert.equal(textarea.value, 'first second')
  // 30 s are queued behind a recognizer that has not yet taken them.
  __test.queueSpeech(30)
  // He taps between the two words.
  textarea.selectionStart = textarea.selectionEnd = 'first'.length
  __test.enterEdit({ type: 'click', isTrusted: true })
  const next = __test.state().speechEpoch
  assert.equal(next, first + 1)
  assert.equal(__test.backlogSeconds(), 30, 'nothing is discarded')
  assert.equal(__test.pendingSpeechText(), null)
  // The bridge accepts the new epoch; the carried speech goes out under it.
  const before = sent.filter(data => typeof data !== 'string').length
  __test.deepgramMessage({ type: 'epoch_ready', epoch: next })
  assert.equal(__test.backlogSeconds(), 0)
  assert.ok(sent.filter(data => typeof data !== 'string').length > before, 'the carried audio was sent')
  // Its text comes back at once, inside the edit-suppress window, and lands at the cursor.
  __test.deepgramMessage({ type: 'transcript', epoch: next, text: 'and then', is_final: true })
  assert.match(textarea.value, /^first ?and then ?second$/)
  assert.equal(__test.pendingSpeechText(), null)
  __test.resetForVoiceTest()
})

test('a message boundary still clears queued speech, and says how much', async () => {
  recordingWithRelay()
  __test.queueSpeech(8)
  __test.advanceSpeechEpoch('send')
  assert.equal(__test.backlogSeconds(), 0)
  assert.equal(__test.pendingSpeechText(), '~8 s not transcribed — queued speech discarded (send)')
  __test.resetForVoiceTest()
})

test('a final said while he was editing is reported, not silently dropped', async () => {
  recordingWithRelay()
  __test.enterEdit({ type: 'input', isTrusted: true })
  const epoch = __test.state().speechEpoch
  __test.deepgramMessage({ type: 'transcript', epoch, text: 'please keep these five words', is_final: true, from_finalize: true })
  assert.match(__test.pendingSpeechText() || '', /^~2 s not transcribed — "please keep these five words" said while you were editing$/)
  __test.resetForVoiceTest()
})

test('a tap mid-utterance tells the bridge it is an edit, and the utterance it finishes is written once, at the cursor', async () => {
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  const textarea = attachTarget()
  const control = []
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send(data) { if (typeof data === 'string') control.push(JSON.parse(data)) } })
  const first = __test.state().speechEpoch
  __test.deepgramMessage({ type: 'transcript', epoch: first, text: 'Done.', is_final: true })
  __test.deepgramMessage({ type: 'transcript', epoch: first, text: 'so the point', is_final: false })
  // Interim words are shown a few at a time.
  for (let i = 0; i < 100 && textarea.value !== 'Done. so the point'; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(textarea.value, 'Done. so the point')
  textarea.selectionStart = textarea.selectionEnd = textarea.value.length
  __test.enterEdit({ type: 'click', isTrusted: true })
  const next = __test.state().speechEpoch
  assert.deepEqual(control.at(-1), { type: 'speech_epoch', epoch: next, edit: true })
  __test.deepgramMessage({ type: 'epoch_ready', epoch: next })
  // The bridge finishes the utterance under the new epoch, inside the edit-suppress window.
  __test.deepgramMessage({ type: 'transcript', epoch: next, text: 'so the point is clear', is_final: true })
  assert.match(textarea.value, /^Done\. so the point ?is clear$/, 'the words already showing are not written twice')
  assert.equal(__test.pendingSpeechText(), null)
  // A send is a message boundary, not an edit.
  __test.advanceSpeechEpoch('send')
  assert.deepEqual(control.at(-1), { type: 'speech_epoch', epoch: __test.state().speechEpoch })
  __test.resetForVoiceTest()
})

test('queued speech from an older epoch is reported when the queue drains', async () => {
  const { PcmBacklog } = await import('../src/voice-indicator.mjs')
  const backlog = new PcmBacklog()
  backlog.push(1, new ArrayBuffer(32000))
  backlog.push(2, new ArrayBuffer(16000))
  const sent = []
  backlog.drain(2, chunk => { sent.push(chunk.byteLength); return true })
  assert.deepEqual(sent, [16000])
  assert.equal(backlog.lastStaleBytes, 32000, 'the second of older speech is counted, so the caller can say it was lost')
})
