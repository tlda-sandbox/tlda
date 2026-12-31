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
    name: 'voice-interim-spacing-test',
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

// The interim is shown a word at a time on a timer; wait for the field, not a clock.
async function waitForValue(textarea, expected) {
  for (let i = 0; textarea.value !== expected && i < 300; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(textarea.value, expected)
}

test('a Deepgram interim after committed words is written with a space, and its final replaces it cleanly', async () => {
  installBrowserGlobals()
  const voice = await import('../src/voice.mjs')
  const { __test, setVoiceTarget } = voice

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

    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'like, abstract', is_final: true, speech_final: false })
    assert.equal(textarea.value, 'like, abstract')

    __test.deepgramMessage({ type: 'transcript', epoch, text: 'some of these things', is_final: false })
    await waitForValue(textarea, 'like, abstract some of these things')

    __test.deepgramMessage({ type: 'transcript', epoch, text: 'some of these things.', is_final: true, speech_final: true })
    assert.equal(textarea.value, 'like, abstract some of these things.')
  } finally {
    __test.setRecording(false)
  }
})

test('speaking into a note that already has words starts with a space, and an empty one does not', async () => {
  installBrowserGlobals()
  const { __test, setVoiceAccumulator } = await import('../src/voice.mjs')
  for (const [before, said, after] of [['apples', ['baskets', 'carrots'], 'apples baskets carrots'], ['', ['baskets'], 'baskets'], ['apples\n', ['baskets'], 'apples\nbaskets']]) {
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    let text = before
    try {
      setVoiceAccumulator({
        applyEdit: (from, to, insert) => { text = text.slice(0, from) + insert + text.slice(to) },
        getCursor: () => text.length,
        getCharBefore: () => text.slice(-1),
        label: 'note',
      })
      __test.setRecording(true)
      for (const word of said) __test.deepgramMessage({ type: 'transcript', epoch: __test.state().speechEpoch, text: word, is_final: true, speech_final: true })
      assert.equal(text, after)
    } finally {
      __test.setRecording(false)
    }
  }
})
