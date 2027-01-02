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

async function pressEnterDuring(text) {
  const { __test, setVoiceTarget, submitWhenVoiceFinal } = await import('../src/voice.mjs')
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  document.body.replaceChildren()
  const textarea = document.body.appendChild(document.createElement('textarea'))
  setVoiceTarget(textarea, { getSendTargets: () => ['fleet:test'], getAgentNames: () => ({ 'fleet:test': 'test' }) })
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
  const epoch = __test.state().speechEpoch
  const hear = (text, flags = {}) => __test.deepgramMessage({ type: 'transcript', epoch, text, is_final: false, speech_final: false, from_finalize: false, ...flags })
  const sent = []
  hear(text)
  assert.equal(submitWhenVoiceFinal(() => sent.push(textarea.value)), true)
  return { hear, sent, done: () => __test.setRecording(false) }
}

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
