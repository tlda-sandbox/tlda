import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.test/', pretendToBeVisual: true })
dom.window.__TLDA_CONFIG__ = { name: 'voice-disconnect-test', database: { http: 'https://example.test', ws: 'wss://example.test' }, store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '' }
for (const name of ['window', 'document', 'location', 'localStorage', 'Event', 'Blob', 'MutationObserver']) globalThis[name] = name === 'window' ? dom.window : dom.window[name]
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true, mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } } })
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
  send(data) { if (typeof data !== 'string') this.sent.push(new Int16Array(data)[0]) }
  close() { this.readyState = 3 }
}

const { __test, setVoiceTarget } = await import('../src/voice.mjs')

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
