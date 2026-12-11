import assert from 'node:assert/strict'
import test from 'node:test'

// A reload of a tab with a temporary identity used to mint another one
// (count-w8kg → oscar-wyuu → big-bird-d8tm on one device): the tab's name was
// written to sessionStorage and never read back. Boot now logs in as it again.
test('a reloaded tab logs back in as its temporary identity', async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/?project=p', pretendToBeVisual: true })
  ;(dom.window as any).__TLDA_CONFIG__ = {
    name: 'testing',
    database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    store: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    licenseKey: '',
  }
  const sent: any[] = []
  const sockets: any[] = []
  class FakeSocket {
    readyState = 0
    onopen: (() => void) | null = null
    onclose: ((e: any) => void) | null = null
    onmessage: ((e: any) => void) | null = null
    onerror: ((e: any) => void) | null = null
    constructor(public url: string) { sockets.push(this) }
    send(data: string) { sent.push(JSON.parse(data)) }
    close() {}
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    WebSocket: FakeSocket,
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Chrome', maxTouchPoints: 0, sendBeacon: () => true } })
  Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, value: class { postMessage() {} close() {} addEventListener() {} removeEventListener() {} } })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: dom.window.sessionStorage })
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const timer = realSetInterval(...args)
    ;(timer as any).unref?.()
    return timer
  }) as typeof setInterval

  // The tab as it was before the reload: no stored identity, a temporary one.
  sessionStorage.setItem('tlda-temporary-identity', 'count-w8kg')
  const fleet = await import('../src/fleet/fleet-data.mjs')
  fleet.connect()
  const socket = sockets.at(-1)
  socket.readyState = 1
  socket.onopen()
  await new Promise(resolve => setTimeout(resolve, 0))
  const login = sent.find(frame => frame.type === 'login')
  assert.ok(login, `boot sent no login; frames: ${JSON.stringify(sent.map(frame => frame.type))}`)
  assert.equal(login.name, 'count-w8kg', 'a reload must resume the tab\'s temporary identity')

  dom.window.close()
  process.exit(0)
})
