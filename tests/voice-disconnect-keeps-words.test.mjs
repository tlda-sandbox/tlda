import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { captureRecordingTranscript } from '../src/recording/recordingTranscript.ts'
import { VoiceAudioClock } from '../shared/voice-audio-clock.mjs'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.test/', pretendToBeVisual: true })
dom.window.__TLDA_CONFIG__ = { name: 'voice-disconnect-test', database: { http: 'https://example.test', ws: 'wss://example.test' }, store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '' }
for (const name of ['window', 'document', 'location', 'localStorage', 'Event', 'Blob', 'MutationObserver']) globalThis[name] = name === 'window' ? dom.window : dom.window[name]
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true, mediaDevices: { getUserMedia: async () => ({ getTracks: () => [], getAudioTracks: () => [] }) } } })
globalThis.requestAnimationFrame = callback => setTimeout(() => callback(Date.now()), 0)
globalThis.cancelAnimationFrame = id => clearTimeout(id)
globalThis.BroadcastChannel = class { postMessage() {} close() {} }
globalThis.fetch = async () => ({ ok: true, json: async () => ({}) })
const realSetInterval = globalThis.setInterval
globalThis.setInterval = (...args) => { const timer = realSetInterval(...args); timer?.unref?.(); return timer }
const sockets = []
globalThis.WebSocket = class {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3
  readyState = 0; bufferedAmount = 0
  constructor() { sockets.push(this) }
  sent = []
  timed = []
  send(data) {
    if (typeof data !== 'string') this.sent.push(new Int16Array(data)[0])
    else {
      const msg = JSON.parse(data)
      if (msg.type === 'start') this.transcriptOnly = msg.transcriptOnly
      if (msg.type === 'timed_audio') {
        this.timed.push(msg)
        this.sent.push(Buffer.from(msg.audio, 'base64').readInt16LE())
      }
    }
  }
  close() { this.readyState = 3 }
}

const { __test, setVoiceTarget, subscribeRecordingTranscript } = await import('../src/voice.mjs')

function dictate() {
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  document.body.replaceChildren()
  const textarea = document.body.appendChild(document.createElement('textarea'))
  setVoiceTarget(textarea, { getSendTargets: () => ['fleet:test'], getAgentNames: () => ({ 'fleet:test': 'test' }) })
  __test.connectBridge()
  const relay = sockets.at(-1)
  relay.readyState = 1
  relay.onopen()
  const epoch = () => __test.state().speechEpoch
  const from = socket => (type, more = {}) => socket.onmessage({ data: JSON.stringify({ type, epoch: epoch(), ...more }) })
  from(relay)('epoch_ready')
  return { textarea, relay, from, hear: (socket, text, final = false) => from(socket)('transcript', { text, is_final: final, speech_final: final }) }
}
const reconnect = () => { __test.connectBridge(); const relay = sockets.at(-1); relay.readyState = 1; relay.onopen(); return relay }

test('words on screen stay when the voice connection closes', () => {
  const { textarea, relay, from, hear } = dictate()
  try {
    hear(relay, 'We start here.', true)
    hear(relay, 'apples baskets carrots daisies')
    assert.equal(textarea.value, 'We start here. apples', 'the rest are still being shown one at a time')
    relay.readyState = 3
    relay.onclose({ code: 1011 })
    assert.equal(textarea.value, 'We start here. apples baskets carrots daisies')

    const next = reconnect()
    from(next)('epoch_ready')
    hear(next, 'empties')
    hear(next, 'empties ferns', true)
    assert.equal(textarea.value, 'We start here. apples baskets carrots daisies empties ferns')
  } finally { __test.setRecording(false) }
})

test('words on screen stay when only Deepgram drops and the bridge finds it again', () => {
  const { textarea, relay, from, hear } = dictate()
  try {
    hear(relay, 'apples baskets')
    from(relay)('epoch_ready')
    hear(relay, 'carrots')
    hear(relay, 'carrots daisies', true)
    assert.equal(textarea.value, 'apples baskets carrots daisies')
  } finally { __test.setRecording(false) }
})

test('when the bridge says it lost speech, the words on screen stay and the sound goes again', () => {
  const { textarea, relay, from, hear } = dictate()
  try {
    hear(relay, 'apples baskets')
    __test.sendAudioChunk(new Int16Array(320).fill(7).buffer)
    from(relay)('epoch_loss', { reason: 'connect-failed' })
    hear(relay, 'apples baskets carrots')
    assert.equal(textarea.value, 'apples baskets', 'a late answer from the lost session is said again by the next one')
    __test.sendAudioChunk(new Int16Array(320).fill(8).buffer)
    from(relay)('epoch_ready')
    assert.deepEqual(relay.sent, [7, 7, 8])
    hear(relay, 'carrots', true)
    assert.equal(textarea.value, 'apples baskets carrots')
  } finally { __test.setRecording(false) }
})

test('after an edit, a new connection’s words are not taken for ones already deleted', () => {
  const { textarea, relay, from, hear } = dictate()
  try {
    hear(relay, 'apples')
    textarea.value = ''
    textarea.setSelectionRange(0, 0)
    __test.enterEdit('test')
    relay.readyState = 3
    relay.onclose({ code: 1011 })
    const next = reconnect()
    from(next)('epoch_ready')
    hear(next, 'apples baskets', true)
    assert.equal(textarea.value, 'apples baskets')
  } finally { __test.setRecording(false) }
})

test('a sticky recording replays provisional words with their capture times until a timed final', () => {
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  const sticky = captureRecordingTranscript(0, subscribeRecordingTranscript, 0)
  const receive = message => __test.deepgramMessage({ epoch: __test.state().speechEpoch, ...message })
  const open = () => {
    const relay = reconnect()
    receive({ type: 'hello', recordingTranscript: 1 })
    receive({ type: 'epoch_ready' })
    receive({ type: 'status', status: 'connected', recordingTranscript: 1 })
    return relay
  }
  const disconnect = relay => { relay.readyState = 3; relay.onclose({ code: 1011 }) }
  const words = (relay, count) => {
    const clock = new VoiceAudioClock('sticky')
    for (const frame of relay.timed) clock.append(Buffer.from(frame.audio, 'base64').length, frame)
    return clock.words([{ word: 'apples', start: 0, end: .02 }, { word: 'baskets', start: .02, end: .04 }].slice(0, count))
  }
  try {
    const first = open()
    for (const tag of [1, 2]) __test.sendAudioChunk(new Int16Array(320).fill(tag).buffer)
    receive({ type: 'transcript', text: 'apples', words: words(first, 1), is_final: false, answeredPcmBytes: 640 })
    assert.deepEqual(sticky.snapshot().segments, [])
    disconnect(first)
    const next = open()
    assert.deepEqual(next.sent, [1, 2])
    assert.deepEqual(next.timed, first.timed)
    assert.equal(next.transcriptOnly, true)
    receive({ type: 'transcript', text: 'apples baskets', words: words(next, 2), is_final: true, answeredPcmBytes: 1280 })
    assert.deepEqual(sticky.snapshot().segments.map(s => s.text), ['apples', 'baskets'])
    disconnect(next)
    assert.deepEqual(open().sent, [], 'saved speech must not be recognized again')
  } finally { sticky.cancel() }
})

test('a sticky observing active chat does not replay words kept in the composer', () => {
  const { relay, from, textarea } = dictate()
  const sticky = captureRecordingTranscript(0, subscribeRecordingTranscript, 0)
  try {
    assert.equal(relay.transcriptOnly, false)
    from(relay)('status', { status: 'connected', recordingTranscript: 1 })
    for (const tag of [1, 2]) __test.sendAudioChunk(new Int16Array(320).fill(tag).buffer)
    assert.equal(relay.timed.length, 2)
    from(relay)('transcript', { text: 'apples', words: [{ id: 'a', text: 'apples', startMs: 0, endMs: 20 }], is_final: false, answeredPcmBytes: 640 })
    relay.readyState = 3
    relay.onclose({ code: 1011 })
    const next = reconnect()
    from(next)('hello', { recordingTranscript: 1 })
    from(next)('epoch_ready')
    assert.deepEqual(next.sent, [2])
    assert.equal(textarea.value, 'apples')
  } finally { sticky.cancel(); __test.setRecording(false) }
})

for (const final of [false, true]) {
  test(`a late ${final ? 'final' : 'guess'} covers only the sound through its last word`, () => {
    const { textarea, relay, from, hear } = dictate()
    const say = tag => __test.sendAudioChunk(new Int16Array(320).fill(tag).buffer)
    try {
      say(1); say(2); say(3); say(4)
      from(relay)('transcript', { text: 'apples', is_final: final, answeredPcmBytes: 1280 })
      relay.readyState = 3
      relay.onclose({ code: 1011 })
      assert.equal(textarea.value, 'apples')
      say(5)
      const next = reconnect()
      from(next)('epoch_ready')
      assert.deepEqual(next.sent, [3, 4, 5])
      // The new socket starts at zero. A recognizer restart on it does not.
      from(next)('transcript', { text: 'baskets', is_final: final, answeredPcmBytes: 640 })
      from(next)('epoch_loss')
      from(next)('epoch_ready')
      assert.deepEqual(next.sent, [3, 4, 5, 4, 5])
      from(next)('transcript', { text: 'carrots', is_final: final, answeredPcmBytes: 2560 })
      next.readyState = 3
      next.onclose({ code: 1011 })
      const last = reconnect()
      from(last)('epoch_ready')
      assert.deepEqual(last.sent, [5])
      hear(last, 'daisies', true)
      assert.equal(textarea.value, 'apples baskets carrots daisies')
    } finally { __test.setRecording(false) }
  })
}

test('sound the recognizer never answered is sent again, and only that', () => {
  const { relay, from, hear } = dictate()
  const say = tag => __test.sendAudioChunk(new Int16Array(320).fill(tag).buffer)
  try {
    say(1); say(2)
    hear(relay, 'apples')
    say(3); say(4)
    relay.readyState = 3
    relay.onclose({ code: 1011 })
    say(5)
    const next = reconnect()
    from(next)('epoch_ready')
    say(6)
    assert.deepEqual([relay.sent, next.sent], [[1, 2, 3, 4], [3, 4, 5, 6]])

    __test.advanceSpeechEpoch('send')
    from(next)('epoch_ready')
    next.readyState = 3
    next.onclose({ code: 1011 })
    const last = reconnect()
    from(last)('epoch_ready')
    assert.deepEqual(last.sent, [], 'what was said before a message was sent does not go into the next one')
  } finally { __test.setRecording(false) }
})
