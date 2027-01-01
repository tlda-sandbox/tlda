// The real capture worklet behind a fake microphone, feeding the real voice
// code: audio reaches the page in chunks, and none of it is lost or cut off.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'

const RATE = 48000
const QUANTUM = 128
const source = readFileSync(new URL('../public/deepgram-capture-worklet.js', import.meta.url), 'utf8')

function newProcessor(post) {
  const scope = { ArrayBuffer, Int16Array, sampleRate: RATE, currentFrame: 0, AudioWorkletProcessor: class { port = { postMessage: post } } }
  let Processor
  vm.runInNewContext(source, Object.assign(scope, { registerProcessor: (_name, ctor) => { Processor = ctor } }))
  const processor = new Processor()
  const quantum = value => {
    processor.process([value === null ? [] : [new Float32Array(QUANTUM).fill(value)]])
    scope.currentFrame += QUANTUM
  }
  return { processor, quantum }
}
const samples = message => [...new Int16Array(message.pcm ?? message)]
const isPcm = message => message.pcm || message.byteLength

test('chunks carry the same samples and clock as single quanta, and a gap is never bridged', () => {
  const single = [], chunked = []
  const a = newProcessor(m => single.push(m)), b = newProcessor(m => chunked.push(m))
  a.processor.port.onmessage({ data: { type: 'capture-clock' } })
  b.processor.port.onmessage({ data: { type: 'capture-clock', chunkMs: 20 } })
  for (let i = 0; i < 100; i++) for (const mic of [a, b]) mic.quantum(i === 50 ? null : (i % 40) / 50)
  b.processor.port.onmessage({ data: { type: 'flush', id: 1 } })

  assert.equal(single.length, 99)
  assert.ok(chunked.filter(isPcm).length <= 15, `${chunked.length} messages`)
  assert.deepEqual(chunked.filter(isPcm).flatMap(samples), single.flatMap(samples))
  // Every chunk ends where one of the single quanta did, so a word's time is unchanged.
  const ends = new Set(single.map(m => m.endTime))
  for (const m of chunked.filter(isPcm)) assert.ok(ends.has(m.endTime), String(m.endTime))
  assert.ok(chunked.some(m => m.endTime === 50 * QUANTUM / RATE), 'audio before the gap is posted at the gap')
  assert.equal(chunked.at(-1).flushed, 1)
})

let mic = null
let workletAnswers = true
const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/?pw=1', pretendToBeVisual: true })
const track = { label: 'Microphone', muted: false, enabled: true, readyState: 'live', getSettings: () => ({ sampleRate: 16000, channelCount: 1 }), stop() {} }
dom.window.__TLDA_CONFIG__ = {
  name: 'voice-mic-chunks-test',
  database: { http: 'https://example.test', ws: 'wss://example.test' },
  store: { http: 'https://example.test', ws: 'wss://example.test' },
  licenseKey: '',
}
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
  userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true,
  permissions: { query: async () => ({ state: 'granted' }) },
  mediaDevices: { getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }), addEventListener() {}, removeEventListener() {} },
} })
const realSetInterval = globalThis.setInterval
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, location: dom.window.location, localStorage: dom.window.localStorage,
  Event: dom.window.Event, Blob: dom.window.Blob, MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: cb => setTimeout(() => cb(Date.now()), 0), cancelAnimationFrame: id => clearTimeout(id),
  setInterval: (...args) => { const timer = realSetInterval(...args); timer?.unref?.(); return timer },
  BroadcastChannel: class { postMessage() {} close() {} },
  fetch: async () => ({ ok: true, json: async () => ({}) }),
  WebSocket: { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 },
  AudioContext: class {
    state = 'running'; currentTime = 0; audioWorklet = { addModule: async () => {} }
    async resume() {} async close() {}
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
  },
  // Messages cross between the page and the audio thread asynchronously.
  AudioWorkletNode: class {
    constructor() {
      const port = this.port = { onmessage: null, postMessage: data => setTimeout(() => { if (workletAnswers || data.type !== 'flush') mic.processor.port.onmessage({ data }) }, 0) }
      mic = newProcessor(data => setTimeout(() => port.onmessage?.({ data }), 0))
    }
    disconnect() {}
  },
})
const { __test, setVoiceTarget, submitWhenVoiceFinal, completeMessageSend } = await import('../src/voice.mjs')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
// For things that must happen: a fixed wait fails when the machine stalls for as long.
async function until(done) { for (let i = 0; i < 400 && !done(); i++) await wait(5) }

async function dictate({ first = true } = {}) {
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  const textarea = document.body.appendChild(document.createElement('textarea'))
  setVoiceTarget(textarea, { getSendTargets: () => ['fleet:test'], getAgentNames: () => ({ 'fleet:test': 'test' }) })
  const sent = []
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send: data => {
    const entry = typeof data === 'string' ? JSON.parse(data).type : new Int16Array(data)
    if (entry !== 'log') sent.push(entry)
  } })
  await __test.startDeepgramMic()
  await wait(5)
  // Ten quanta is one chunk and part of the next.
  for (let i = 0; i < 10; i++) mic.quantum(0.25)
  await until(() => heard(sent) > 0)
  if (first) __test.deepgramMessage({ type: 'transcript', epoch: __test.state().speechEpoch, text: 'last syllable', is_final: false })
  return sent
}
const finish = () => __test.deepgramMessage({ type: 'transcript', epoch: __test.state().speechEpoch, text: 'last syllable.', is_final: true, from_finalize: true })
const heard = sent => sent.filter(x => typeof x !== 'string').reduce((sum, pcm) => sum + pcm.length, 0)
const spoken = Math.ceil(10 * QUANTUM / 3)

test('Send before the first transcript waits through a slow reply and accepts a final alone once', async () => {
  try {
    const audio = await dictate({ first: false })
    const field = [...document.querySelectorAll('textarea')].at(-1)
    field.value = 'Draft'
    for (let i = 0; i < 100; i++) mic.quantum(0.25)
    await until(() => heard(audio) >= 3000)
    const sent = []
    const send = () => sent.push(field.value)
    let pending = 0
    const tap = () => submitWhenVoiceFinal(send, { draftKey: 'chat:first', onPending: () => pending++ })
    assert.equal(tap(), true)
    assert.equal(tap(), true)
    assert.equal(pending, 1)
    const epoch = __test.state().speechEpoch
    const other = () => sent.push('other')
    assert.equal(submitWhenVoiceFinal(other, { draftKey: 'chat:second' }), false)
    completeMessageSend('other', 'chat:second')
    assert.equal(__test.state().speechEpoch, epoch)
    await wait(600)
    assert.deepEqual(sent, [])
    assert.equal(audio.filter(item => item === 'finalize').length, 1)
    finish()
    assert.deepEqual(sent, ['Draft last syllable.'])
  } finally { __test.resetForVoiceTest() }
})

test('Enter sends the last partial chunk before it asks for the final words', async () => {
  let submitted = false
  try {
    const sent = await dictate()
    assert.ok(heard(sent) > 0 && heard(sent) < spoken, 'part of the speech is still in the worklet')
    assert.equal(submitWhenVoiceFinal(() => { submitted = true }), true)
    await until(() => sent.includes('finalize'))
    assert.equal(sent.at(-1), 'finalize')
    assert.equal(sent.filter(x => x === 'finalize').length, 1)
    assert.ok(Math.abs(heard(sent) - spoken) <= 1, `${heard(sent)} of ${spoken} samples`)
    await wait(60)
    assert.equal(sent.filter(x => x === 'finalize').length, 1, 'the fallback does not ask twice')
    finish()
    assert.equal(submitted, true)
  } finally { __test.resetForVoiceTest() }
})

test('a worklet that never answers does not hold up a send', async () => {
  workletAnswers = false
  let submitted = false
  try {
    const sent = await dictate()
    assert.equal(submitWhenVoiceFinal(() => { submitted = true }), true)
    await until(() => sent.includes('finalize'))
    assert.equal(sent.at(-1), 'finalize')
    finish()
    assert.equal(submitted, true)
  } finally { workletAnswers = true; __test.resetForVoiceTest() }
})

// The mic says quanta at one level, then Deepgram finishes the first sentence, then the mic
// goes on. Enter is pressed with only that finished sentence on screen.
async function pressEnterAfterFirstSentence(level, quanta) {
  const audio = await dictate()
  const hear = (text, flags) => __test.deepgramMessage({ type: 'transcript', epoch: __test.state().speechEpoch, text, is_final: false, ...flags })
  hear('Send the note.', { is_final: true })
  for (let i = 0; i < quanta; i++) mic.quantum(level)
  const all = (10 + quanta - 8) * QUANTUM / 3 // all but what may still be in the worklet
  await until(() => heard(audio) >= all)
  const sent = []
  const textarea = [...document.querySelectorAll('textarea')].at(-1)
  return { hear, sent, waited: submitWhenVoiceFinal(() => sent.push(textarea.value)) }
}

test('Enter waits for a last sentence the mic heard and Deepgram has not returned', async () => {
  try {
    const { hear, sent, waited } = await pressEnterAfterFirstSentence(0.05, 100)
    assert.equal(waited, true)
    await wait(200)
    hear('Thanks')
    await wait(400)
    assert.deepEqual(sent, [])
    hear('Thanks.', { is_final: true, from_finalize: true })
    assert.deepEqual(sent, ['Send the note. Thanks.'])
  } finally { __test.resetForVoiceTest() }
})

test('sound that turns out not to be words holds a send only briefly', async () => {
  try {
    const { sent, waited } = await pressEnterAfterFirstSentence(0.05, 100)
    assert.equal(waited, true)
    await until(() => sent.length)
    assert.deepEqual(sent, ['Send the note.'])
  } finally { __test.resetForVoiceTest() }
})

test('with quiet, or only a click, since the last final a send does not wait', async () => {
  try {
    assert.equal((await pressEnterAfterFirstSentence(0.002, 200)).waited, false)
    __test.resetForVoiceTest()
    assert.equal((await pressEnterAfterFirstSentence(0.5, 20)).waited, false)
  } finally { __test.resetForVoiceTest() }
})

test('only sound sent to Deepgram for the current message makes a send wait', async () => {
  const loud = async () => { for (let i = 0; i < 100; i++) mic.quantum(0.05); await wait(50) }
  const firstSentence = () => {
    __test.deepgramMessage({ type: 'transcript', epoch: __test.state().speechEpoch, text: 'Next', is_final: false })
    __test.deepgramMessage({ type: 'transcript', epoch: __test.state().speechEpoch, text: 'Next.', is_final: true })
  }
  try {
    // A hidden tab sends nothing, so nothing is owed for what the mic hears there.
    await dictate(); firstSentence()
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    await loud()
    delete document.hidden
    assert.equal(submitWhenVoiceFinal(() => {}), false)

    // Focusing the same composer again keeps what is owed; a message boundary clears it.
    __test.resetForVoiceTest(); await dictate(); firstSentence(); await loud()
    const textarea = [...document.querySelectorAll('textarea')].at(-1)
    const handle = { getSendTargets: () => ['fleet:test'], getAgentNames: () => ({ 'fleet:test': 'test' }) }
    setVoiceTarget(textarea, handle)
    let submitted = false
    assert.equal(submitWhenVoiceFinal(() => { submitted = true }), true)
    await until(() => submitted)
    __test.resetForVoiceTest(); await dictate(); firstSentence(); await loud()
    __test.advanceSpeechEpoch('send')
    assert.equal(submitWhenVoiceFinal(() => {}), false)
  } finally { delete document.hidden; __test.resetForVoiceTest() }
})
