import assert from 'node:assert/strict'
import test from 'node:test'

// A reload never loses unsent text. The draft store holds one draft per
// composer key, and more than one mounted composer can share a key (a chat
// panel rendered in the HUD and in the maximized view). Unload and unmount
// used to write each field's own value over the shared draft, so an empty or
// stale twin flushing last deleted or rolled back what the reader had typed.
test('unload and unmount never delete or roll back a draft another composer holds', async () => {
  const handlesBeforeMount = new Set(process._getActiveHandles())
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  ;(dom.window as any).__TLDA_CONFIG__ = {
    name: 'testing',
    database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    store: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    licenseKey: '',
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Event: dom.window.Event,
    Blob: dom.window.Blob,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36',
      maxTouchPoints: 0,
      sendBeacon: () => true,
      mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) },
    },
  })
  Object.defineProperty(globalThis, 'BroadcastChannel', {
    configurable: true,
    value: class { postMessage() {} close() {} addEventListener() {} removeEventListener() {} },
  })
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const timer = realSetInterval(...args)
    ;(timer as any).unref?.()
    return timer
  }) as typeof setInterval
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })
  const React = await import('react')
  ;(globalThis as any).React = React
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { ChatComposer } = await import('../src/shapes/ChatComposer')
  const stored = (key: string) => JSON.parse(localStorage.getItem('tlda-chat-drafts') || '{}')[key]?.text
  const type = async (ta: HTMLTextAreaElement, text: string) => {
    ta.value = text
    await act(async () => ta.dispatchEvent(new dom.window.Event('input', { bubbles: true })))
  }
  const twins = (key: string) => createElement('div', null,
    createElement(ChatComposer, { key: 'a', sendTargets: ['fleet:recipient'], agentNames: {}, draftKey: key, onSend: async () => true }),
    createElement(ChatComposer, { key: 'b', sendTargets: ['fleet:recipient'], agentNames: {}, draftKey: key, onSend: async () => true }))
  const root = createRoot(document.getElementById('root')!)

  // An empty twin.
  await act(async () => root.render(twins('chat:empty-twin')))
  let [a, b] = [...document.querySelectorAll('textarea')]
  await type(a, 'twenty-nine characters typed.')
  assert.equal(b.value, '')
  dom.window.dispatchEvent(new dom.window.Event('pagehide'))
  assert.equal(stored('chat:empty-twin'), 'twenty-nine characters typed.', 'an empty twin flushing on unload deleted the draft')

  // A stale twin: both restored the same draft, then one of them was edited.
  await act(async () => root.render(createElement('div')))
  await act(async () => root.render(twins('chat:empty-twin')))
  ;[a, b] = [...document.querySelectorAll('textarea')]
  assert.equal(a.value, 'twenty-nine characters typed.')
  assert.equal(b.value, 'twenty-nine characters typed.')
  await type(a, 'twenty-nine characters typed. And more.')
  Object.defineProperty(dom.window.document, 'visibilityState', { configurable: true, get: () => 'hidden' })
  dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
  Object.defineProperty(dom.window.document, 'visibilityState', { configurable: true, get: () => 'visible' })
  assert.equal(stored('chat:empty-twin'), 'twenty-nine characters typed. And more.', 'a stale twin flushing on hide rolled the draft back')

  // Unmounting the twin that holds nothing new leaves the draft alone.
  await act(async () => root.render(createElement('div', null,
    createElement(ChatComposer, { key: 'a', sendTargets: ['fleet:recipient'], agentNames: {}, draftKey: 'chat:empty-twin', onSend: async () => true }))))
  dom.window.dispatchEvent(new dom.window.Event('pagehide'))
  assert.equal(stored('chat:empty-twin'), 'twenty-nine characters typed. And more.', 'unmounting a twin rolled the draft back')

  // Emptying the field by hand still removes the draft.
  a = document.querySelector('textarea')!
  await type(a, '')
  dom.window.dispatchEvent(new dom.window.Event('pagehide'))
  assert.equal(stored('chat:empty-twin'), undefined, 'a field the reader emptied must not come back on reload')

  await act(async () => root.unmount())
  dom.window.close()
  for (const handle of process._getActiveHandles()) {
    if (!handlesBeforeMount.has(handle) && handle.constructor.name === 'MessagePort') {
      ;(handle as { close(): void }).close()
    }
  }
})
