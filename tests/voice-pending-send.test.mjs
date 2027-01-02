import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

function installBrowserGlobals() {
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: 'https://example.test/?pw=1',
    pretendToBeVisual: true,
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.location = dom.window.location
  dom.window.__TLDA_CONFIG__ = {
    name: 'voice-pending-send-test',
    database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
    licenseKey: '',
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36',
      maxTouchPoints: 0,
      sendBeacon: () => true,
      mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) },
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
  return dom
}

test('Enter during an interim shows every interim word, asks Deepgram to finalize, and sends the finished utterance', async () => {
  installBrowserGlobals()
  globalThis.WebSocket = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }
  const voice = await import('../src/voice.mjs')
  const { __test, setVoiceTarget, submitWhenVoiceFinal } = voice

  try {
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    __test.setRecording(true)
    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    setVoiceTarget(textarea, {
      getSendTargets: () => ['fleet:test'],
      getAgentNames: () => ({ 'fleet:test': 'test' }),
    })
    const controls = []
    __test.setRelaySocket({
      readyState: 1,
      bufferedAmount: 0,
      send(payload) { if (typeof payload === 'string') controls.push(JSON.parse(payload)) },
    })

    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'First clause second clause', is_final: false })
    // The trickle has shown only the first word so far.
    assert.equal(textarea.value, 'First')

    let submitted = null
    assert.equal(submitWhenVoiceFinal(() => { submitted = textarea.value }), true)
    assert.equal(textarea.value, 'First clause second clause')
    assert.ok(controls.some(m => m.type === 'finalize'), JSON.stringify(controls))
    assert.equal(submitted, null)

    // A segment final for the first clause does not finish the utterance.
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'First clause,', is_final: true, speech_final: false })
    assert.equal(submitted, null)
    assert.equal(textarea.value, 'First clause, second clause')

    // The Finalize's answer does.
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'second clause.', is_final: true, speech_final: false, from_finalize: true })
    assert.equal(submitted, 'First clause, second clause.')
  } finally {
    __test.setRecording(false)
  }
})

for (const sequence of ['stop', 'stop then send', 'send then stop', 'stop then switch', 'stop then restart']) {
  test('a late transcript in Compact: ' + sequence, async () => {
    const { __test, setVoiceTarget, submitWhenVoiceFinal, toggleRecording, stopRecording } = await import('../src/voice.mjs')
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    __test.setRecording(true)
    const field = document.body.appendChild(document.createElement('textarea'))
    const draftKey = 'chat-a'
    field.dataset.composerDraftKey = draftKey
    setVoiceTarget(field, { getSendTargets: () => ['fleet:a'] })
    const controls = []
    const relay = {
      readyState: 1, bufferedAmount: 0,
      send(payload) { if (typeof payload === 'string') controls.push(JSON.parse(payload).type) },
      close() {},
    }
    __test.setRelaySocket(relay)
    const epoch = __test.state().speechEpoch
    __test.speechHeardAt(Date.now(), 220)
    const sent = []
    const send = () => submitWhenVoiceFinal(() => sent.push(field.value), { draftKey })
    try {
      if (sequence === 'send then stop') assert.equal(send(), true)
      toggleRecording(field)
      const listening = __test.state().recording
      if (sequence === 'stop then send') {
        assert.equal(send(), true)
        assert.equal(send(), true)
      }
      if (sequence === 'stop then switch') {
        field.dataset.composerDraftKey = 'chat-b'
        setVoiceTarget(field, { getSendTargets: () => ['fleet:b'] })
      }
      if (sequence === 'stop then restart') {
        stopRecording()
        __test.setRecording(true)
        __test.setRelaySocket(relay)
      }
      __test.deepgramMessage({ type: 'transcript', epoch, text: 'carrots daisies', is_final: true, from_finalize: true })
      assert.equal(listening, true, 'the recognizer still owes the last words')
      assert.equal(controls.filter(type => type === 'finalize').length, 1)
      assert.equal(__test.state().recording, sequence.endsWith('restart'), 'only a new recording should stay open')
      assert.deepEqual(sent, sequence.includes('send') ? ['carrots daisies'] : [])
      if (sequence === 'stop') assert.equal(field.value, 'carrots daisies')
    } finally {
      __test.setRecording(false)
      field.remove()
    }
  })
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function pressEnterDuring(text, audioBytes = 0, options = {}) {
  const { __test, setVoiceTarget, submitWhenVoiceFinal } = await import('../src/voice.mjs')
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  document.body.replaceChildren()
  const textarea = document.body.appendChild(document.createElement('textarea'))
  setVoiceTarget(textarea, { getSendTargets: () => ['fleet:test'], getAgentNames: () => ({ 'fleet:test': 'test' }) })
  const relay = { readyState: 1, bufferedAmount: 0, send() {} }
  __test.setRelaySocket(relay)
  const epoch = __test.state().speechEpoch
  const hear = (text, flags = {}) => __test.deepgramMessage({ type: 'transcript', epoch, text, is_final: false, speech_final: false, from_finalize: false, ...flags })
  const sent = []
  hear(text)
  if (audioBytes) __test.sendAudioChunk(new ArrayBuffer(audioBytes))
  assert.equal(submitWhenVoiceFinal(() => sent.push(textarea.value), options), true)
  return { hear, sent, relay, textarea, done: () => __test.setRecording(false) }
}

test('an early Finalize answer cannot send the first part of a sentence', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { hear, sent, done } = await pressEnterDuring('I think I', 32000)
  try {
    t.mock.timers.tick(87)
    hear('I think I', { is_final: true, from_finalize: true, finalizedPcmBytes: 16000 })
    assert.deepEqual(sent, [])
    t.mock.timers.tick(75)
    hear('need the rest', { is_final: true, finalizedPcmBytes: 30000 })
    t.mock.timers.tick(600)
    assert.deepEqual(sent, [])
    hear('of it.', { is_final: true, finalizedPcmBytes: 32000 })
    assert.deepEqual(sent, ['I think I need the rest of it.'])
  } finally { done() }
})

test('the last clause can take longer than the old timeout', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { hear, sent, textarea, done } = await pressEnterDuring('The first', 32000)
  try {
    hear('The first.', { is_final: true, from_finalize: true, finalizedPcmBytes: 16000 })
    hear('The second', { finalizedPcmBytes: null })
    t.mock.timers.tick(2100)
    assert.deepEqual(sent, [])
    assert.equal(textarea.value, 'The first. The second')
    hear('The second is here.', { is_final: true, finalizedPcmBytes: 32000 })
    assert.deepEqual(sent, ['The first. The second is here.'])
  } finally { done() }
})

test('a bridge without positions still completes a marked final', async () => {
  const { hear, sent, done } = await pressEnterDuring('Old bridge', 32000)
  try {
    hear('Old bridge.', { is_final: true, from_finalize: true })
    assert.deepEqual(sent, ['Old bridge.'])
  } finally { done() }
})

test('a from_finalize slightly short of recorded bytes settles quickly instead of hanging', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { hear, sent, done } = await pressEnterDuring('Still waiting', 32000)
  try {
    // Deepgram answered Finalize, but its segment timestamp sits slightly short
    // of the browser PCM count (or lacks a position). Settle quickly instead of
    // hanging for 3-10 seconds or refusing to send.
    hear('Still waiting.', { is_final: true, from_finalize: true, finalizedPcmBytes: 30000 })
    assert.deepEqual(sent, [])
    t.mock.timers.tick(700)
    assert.deepEqual(sent, ['Still waiting.'])
  } finally { done() }
})

test('a socket reconnect during a pending send still delivers arrived words promptly', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  let held = 0
  const { sent, relay, done } = await pressEnterDuring('All of these words', 32000, { onUnsent: () => held++ })
  try {
    relay.readyState = 3
    t.mock.timers.tick(1500)
    assert.equal(held, 0)
    assert.deepEqual(sent, ['All of these words'])
  } finally { done() }
})

test('unanswered sound with no interim never sends the typed draft by itself', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { __test, setVoiceTarget, submitWhenVoiceFinal } = await import('../src/voice.mjs')
  // Sound durations for Enter presses with no interim or spoken words back yet.
  for (const [ms] of [[3200], [320], [448], [10432], [491], [149], [235], [320]]) {
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    __test.setRecording(true)
    const field = document.body.appendChild(document.createElement('textarea'))
    field.value = 'The draft'
    setVoiceTarget(field, { getSendTargets: () => ['fleet:test'] })
    __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
    __test.deepgramMessage({ type: 'hello', finalPositions: 1 })
    __test.sendAudioChunk(new ArrayBuffer(32 * ms))
    __test.speechHeardAt(Date.now(), ms)
    let held = 0
    assert.equal(submitWhenVoiceFinal(() => assert.fail('partial send'), {
      draftKey: 'a', onUnsent: () => held++,
    }), true)
    t.mock.timers.tick(1499)
    assert.equal(held, 0)
    t.mock.timers.tick(50)
    assert.equal(held, 1)
    assert.equal(field.value, 'The draft')
    field.remove()
  }
  __test.resetForVoiceTest()
})

test('trailing silence after speech does not hold up Enter once speech is finalized', async () => {
  const { __test, setVoiceTarget, submitWhenVoiceFinal } = await import('../src/voice.mjs')
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  document.body.replaceChildren()
  const textarea = document.body.appendChild(document.createElement('textarea'))
  setVoiceTarget(textarea, { getSendTargets: () => ['fleet:test'], getAgentNames: () => ({ 'fleet:test': 'test' }) })
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
  __test.deepgramMessage({ type: 'hello', finalPositions: 1 })
  const epoch = __test.state().speechEpoch
  __test.sendAudioChunk(new ArrayBuffer(16000))
  __test.speechHeardAt(Date.now() - 500, 500)
  // Silence chunks sent after speech ended:
  __test.sendAudioChunk(new ArrayBuffer(16000))
  __test.deepgramMessage({ type: 'transcript', epoch, text: 'Already final.', is_final: true, speech_final: true, finalizedPcmBytes: 16000 })
  const sent = []
  const deferred = submitWhenVoiceFinal(() => sent.push(textarea.value))
  if (!deferred) sent.push(textarea.value)
  assert.deepEqual(sent, ['Already final.'])
  __test.setRecording(false)
})

test('a final for silence can finish a pending send only after its audio is covered', async () => {
  const { __test } = await import('../src/voice.mjs')
  const { hear, sent, done } = await pressEnterDuring('All done', 32000)
  try {
    hear('All done.', { is_final: true, from_finalize: true, finalizedPcmBytes: 16000 })
    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'finalized', epoch: epoch - 1, finalizedPcmBytes: 32000 })
    assert.deepEqual(sent, [])
    __test.deepgramMessage({ type: 'finalized', epoch, finalizedPcmBytes: 32000 })
    assert.deepEqual(sent, ['All done.'])
  } finally { done() }
})

for (const [kind, flags] of [['segment', {}], ['natural end of an earlier utterance', { speech_final: true }]]) {
  test(`a final for an earlier sentence does not send before the last is heard: ${kind}`, async () => {
    const { hear, sent, done } = await pressEnterDuring('Send the note.')
    try {
      // As it happened: Enter, the earlier sentence's final, then the rest, then the answer.
      hear('Send the note.', { is_final: true, ...flags })
      await wait(140)
      hear('The weights are bounded.')
      await wait(450)
      assert.deepEqual(sent, [])
      hear('The weights are bounded, and done.', { is_final: true, from_finalize: true })
      assert.deepEqual(sent, ['Send the note. The weights are bounded, and done.'])
    } finally { done() }
  })

  test(`a final with nothing after it sends soon, without the full wait: ${kind}`, async () => {
    const { hear, sent, done } = await pressEnterDuring('Send the note.')
    try {
      const started = Date.now()
      hear('Send the note.', { is_final: true, ...flags })
      while (!sent.length && Date.now() - started < 3000) await wait(5)
      assert.deepEqual(sent, ['Send the note.'])
      assert.ok(Date.now() - started < 1200, `${Date.now() - started} ms`)
    } finally { done() }
  })
}

test('an answer that comes without its mark still sends once, with all the words', async () => {
  const { hear, sent, done } = await pressEnterDuring('Send the note.')
  try {
    hear('Send the note.', { is_final: true })
    hear('Thanks')
    hear('Thanks.', { is_final: true })
    await wait(1700)
    assert.deepEqual(sent, ['Send the note. Thanks.'])
  } finally { done() }
})

test('words that are never finished still go when the wait runs out', async () => {
  const { hear, sent, done } = await pressEnterDuring('Send the note.')
  try {
    hear('Send the note.', { is_final: true })
    hear('The weights')
    await wait(1600)
    assert.deepEqual(sent, ['Send the note. The weights'])
  } finally { done() }
})

/** Presses Enter with `text` on screen, and sends for real when the wait ends. */
async function sendWhileTalking(text) {
  const { __test, setVoiceTarget, submitWhenVoiceFinal, completeMessageSend } = await import('../src/voice.mjs')
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  document.body.replaceChildren()
  const textarea = document.body.appendChild(document.createElement('textarea'))
  setVoiceTarget(textarea, { getSendTargets: () => ['fleet:test'], getAgentNames: () => ({ 'fleet:test': 'test' }) })
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
  const before = __test.state().speechEpoch
  const hear = (epoch, text, flags = {}) => __test.deepgramMessage({ type: 'transcript', epoch, text, is_final: false, speech_final: false, from_finalize: false, ...flags })
  const sent = []
  hear(before, text)
  submitWhenVoiceFinal(() => {
    const submitted = textarea.value
    sent.push(submitted)
    textarea.value = ''
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    completeMessageSend(submitted)
  })
  return { textarea, sent, before, after: () => __test.state().speechEpoch, hear, done: () => __test.setRecording(false) }
}
const answer = { is_final: true, from_finalize: true }

test('later words also present in the submitted sentence begin a fresh draft', async () => {
  const { textarea, sent, before, after, hear, done } = await sendWhileTalking("I don't know if I")
  try {
    hear(before, "I don't know if I", { ...answer, finalizedPcmBytes: 12000 })
    assert.deepEqual(sent, ["I don't know if I"])
    hear(after(), "don't know.", { ...answer, finalizedPcmBytes: 16000 })
    assert.equal(textarea.value, "don't know.")
  } finally { done() }
})

test('words said between Enter and the send start the next message', async () => {
  const { textarea, sent, before, after, hear, done } = await sendWhileTalking('apples baskets')
  try {
    hear(before, 'apples baskets', answer)
    assert.deepEqual(sent, ['apples baskets'])
    // The bridge asks Deepgram to finish as the message changes, and labels the answer with the old one.
    hear(before, 'carrots daisies', answer)
    assert.equal(textarea.value, 'carrots daisies')
    hear(after(), 'empties')
    hear(after(), 'empties ferns', { is_final: true, speech_final: true })
    assert.equal(textarea.value, 'carrots daisies empties ferns')
  } finally { done() }
})

test('an answer that only repeats what was sent stays out of the next message', async () => {
  const { textarea, before, hear, done } = await sendWhileTalking('apples baskets')
  try {
    hear(before, 'apples baskets', answer)
    hear(before, 'Baskets.', answer)
    assert.equal(textarea.value, '')
  } finally { done() }
})

test('when a send could not wait for its final, a late revision of it stays out of the next message', async () => {
  const { textarea, sent, before, hear, done } = await sendWhileTalking('the weight is bounded')
  try {
    while (!sent.length) await wait(50)
    hear(before, 'The weights are bounded.', answer)
    assert.equal(textarea.value, '')
  } finally { done() }
})
