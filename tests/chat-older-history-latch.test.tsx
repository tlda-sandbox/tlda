/**
 * Scrolling up asks for older history once per arrival at the top: the latch
 * that stops a request storm resets when the first rendered row changes. A page
 * holding only events the panel does not render (agent diagnostics in a human
 * reader's chat, quiet DM traffic) changes no rendered row, so the latch stayed
 * set and a reader at the top could never ask for anything older again.
 *
 * The buffer's boundary moves whatever renders. This test holds the rendered
 * rows fixed, moves the boundary as an older page would, and counts requests.
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test, { before } from 'node:test'

// The reader's wheel moved the list: recorded the way CanvasClipPanel records a
// wheel it routes into the list, so the scroll that follows is the reader's.
const noteReaderWheel = (el: Element) => (el as HTMLElement & { __tldaNoteWheelIntent?: (deltaY: number, deltaMode: number, deltaX?: number) => void }).__tldaNoteWheelIntent?.(0, 0, 0)

// The component imports its stylesheet the way the bundler expects. Node has
// no loader for that, so stand one in: the test is about the rendered DOM,
// not the styling, and without this the import fails before any assertion.
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
    return nextLoad(url, context)
  },
})

const ESTIMATE = 80
const VIEWPORT_H = 600

// Few short rows: the mount lands at the top and the first request fires there.
const items = Array.from({ length: 4 }, (_, i) => ({ key: `r${i}` }))

before(async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Event: dom.window.Event,
    Blob: dom.window.Blob,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true },
  })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })
  Object.defineProperty(dom.window.Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: Element) {
      const h = this.getAttribute?.('data-chat-item-key') ? 26 : 0
      return { x: 0, y: 0, top: 0, left: 0, bottom: h, right: 400, width: 400, height: h, toJSON: () => ({}) }
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.classList?.contains('fleet-chat-log-anchored') ? VIEWPORT_H : 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.getAttribute?.('data-chat-item-key') ? 26 : 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      const at = items.findIndex(item => item.key === this.getAttribute?.('data-chat-item-key'))
      return at < 0 ? 0 : at * 26
    },
  })

  const React = await import('react')
  ;(globalThis as any).React = React
})

test('an older page that renders nothing new still lets a reader at the top ask for more', async () => {
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { MessageList } = await import('../src/MessageList.tsx')

  const requests: number[] = []
  const props = (historyBoundary: string) => ({
    items,
    resetKey: 'history-latch-test',
    renderItem: (item: { key: string }) => createElement('div', null, item.key),
    onStartReached: (window: number) => { requests.push(window); return true },
    initialHistoryWindow: 5,
    historyBoundary,
  })
  const root = createRoot(document.getElementById('root')!)
  await act(async () => { root.render(createElement(MessageList as any, props('2026-11-13T10:00:00.000Z'))) })
  // The list is shorter than the panel, so the reader sits at the hard top,
  // where a further upward gesture moves nothing and re-evaluates nothing.
  const afterMount = requests.length

  // An older page arrives holding only unrendered events: same rows, older boundary.
  await act(async () => { root.render(createElement(MessageList as any, props('2026-11-13T09:00:00.000Z'))) })
  assert.equal(requests.length, afterMount + 1, 'the arrival of an older page lets the reader at the top ask for the next one')

  // And again for the page after that: each older page re-arms exactly once.
  await act(async () => { root.render(createElement(MessageList as any, props('2026-11-13T08:00:00.000Z'))) })
  assert.equal(requests.length, afterMount + 2, 'every older page re-arms the request')

  // A rerender with the boundary unchanged asks for nothing: no request storm.
  await act(async () => { root.render(createElement(MessageList as any, props('2026-11-13T08:00:00.000Z'))) })
  assert.equal(requests.length, afterMount + 2, 'an unchanged boundary does not ask again')

  await act(async () => root.unmount())
})

test('a panel opened on an empty buffer pages from the first boundary it is given', async () => {
  const React = await import('react')
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { MessageList } = await import('../src/MessageList.tsx')

  // Filtering to a DM clears the buffer: no rows, no boundary. The mount-time
  // request has nothing to ask from, so it issues nothing.
  const requests: number[] = []
  let boundary: string | null = null
  const props = (rows: { key: string }[]) => ({
    items: rows,
    resetKey: 'first-boundary-test',
    renderItem: (item: { key: string }) => createElement('div', null, item.key),
    onStartReached: (window: number) => { requests.push(window); return boundary !== null },
    initialHistoryWindow: 5,
    historyBoundary: boundary,
  })
  const root = createRoot(document.getElementById('root')!)
  await act(async () => { root.render(createElement(MessageList as any, props([]))) })
  const afterMount = requests.length

  // The first page arrives and does not fill the viewport — here it held
  // nothing renderable, only the server's cursor. Nobody can scroll a list
  // with nothing in it, so the panel must ask for the next page by itself.
  boundary = '2026-11-13T10:00:00.000Z'
  await act(async () => { root.render(createElement(MessageList as any, props([]))) })
  assert.equal(requests.length, afterMount + 1, 'the first boundary re-arms the request')

  // A genuinely empty conversation ends: no boundary change, no request.
  await act(async () => { root.render(createElement(MessageList as any, props([]))) })
  assert.equal(requests.length, afterMount + 1, 'nothing more is asked once the boundary stops moving')

  await act(async () => root.unmount())
})

test('pushing upward when all visible rows fit can page past a full pinned buffer', async () => {
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { MessageList } = await import('../src/MessageList.tsx')
  const root = createRoot(document.getElementById('root')!)
  let pinned = true
  let pulls = 0
  await act(async () => root.render(createElement(MessageList, {
    items: [{ key: 'short' }],
    resetKey: 'short',
    renderItem: () => createElement('div', null, 'short'),
    onTailModeChange: (tail: boolean) => { pinned = tail },
    onStartReached: (_size, readerPull) => {
      if (!readerPull) return false
      pulls++
      return true
    },
    historyBoundary: '2026-11-13T10:00:00.000Z',
  })))
  const scroller = document.querySelector('.fleet-chat-log-anchored') as HTMLElement
  assert.equal(pinned, true)
  assert.equal(pulls, 0)
  await act(async () => {
    noteReaderWheel(scroller)
    scroller.scrollTop -= 200
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
  })
  assert.equal(pulls, 1)
  assert.equal(pinned, false, 'keep the requested page when it arrives')
  await act(async () => root.unmount())
})

test('departing the tail requests older rows only after the buffer stops trimming them', async () => {
  const { act, createElement, createRef } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { MessageList } = await import('../src/MessageList.tsx')
  const items = Array.from({ length: 100 }, (_, i) => ({ key: `departure-${i}` }))
  Object.defineProperty(window.HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      let top = 0
      for (let el = this.previousElementSibling as HTMLElement | null; el; el = el.previousElementSibling as HTMLElement | null) {
        top += el.hasAttribute('data-chat-item-key') ? 26 : Number.parseFloat(el.style.height) || 0
      }
      return top
    },
  })
  let pinned = true
  const requests: boolean[] = []
  const ref = createRef<any>()
  const root = createRoot(document.getElementById('root')!)
  await act(async () => root.render(createElement(MessageList as any, {
    ref, items, resetKey: 'departure-test',
    renderItem: (item: { key: string }) => createElement('div', null, item.key),
    historyBoundary: '2026-11-18T03:10:37.274Z',
    onTailModeChange: (tail: boolean) => { pinned = tail },
    // A fast reply while pinned would immediately lose its older rows to the
    // tail trim. Its boundary stays unchanged, so it cannot re-arm the latch.
    onStartReached: () => { requests.push(pinned); return true },
  })))
  for (let i = 0; i < 6; i++) {
    await act(async () => ref.current.scrollToTail())
    if (ref.current.isAtTail()) break
  }
  assert.equal(ref.current.isAtTail(), true, 'control starts at the tail')
  requests.length = 0
  const scroller = document.querySelector('.fleet-chat-log-anchored') as HTMLElement
  await act(async () => {
    noteReaderWheel(scroller)
    scroller.scrollTop -= 100_000
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
  })
  assert.equal(ref.current.isAtTail(), false, `gesture leaves the tail: sensor=${scroller.scrollTop}, rows=${scroller.innerHTML.slice(0,200)}`)
  assert.equal(pinned, true, 'the existing departure settle delay is preserved')
  assert.deepEqual(requests, [], 'do not fetch rows while the departure still trims them')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)) })
  assert.equal(pinned, false)
  assert.deepEqual(requests, [false], 'settling departure re-arms history even with an unchanged boundary')

  for (let i = 0; i < 6; i++) {
    await act(async () => ref.current.scrollToTail())
    if (ref.current.isAtTail()) break
  }
  requests.length = 0
  await act(async () => {
    noteReaderWheel(scroller)
    scroller.scrollTop -= 100_000
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    ref.current.scrollToTail()
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)) })
  assert.equal(pinned, true, 'a bounce back to the tail still cancels departure')
  assert.deepEqual(requests, [], 'the cancelled departure does not request history later')

  await act(async () => {
    noteReaderWheel(scroller)
    scroller.scrollTop -= 100_000
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    assert.equal(ref.current.scrollToKey('departure-0'), true)
  })
  assert.equal(pinned, false, 'a directed jump can leave follow during the settle')
  assert.deepEqual(requests, [false], 'the directed jump also fetches after unpinning')
  await act(async () => root.unmount())
})

test('returning to a measured chat keeps the rows above a long folded activity', async () => {
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { MessageList } = await import('../src/MessageList.tsx')
  // The buffer reads the server config and starts a census interval at import.
  Object.assign(window, { __TLDA_CONFIG__: {
    name: 'test', database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    store: { http: 'https://tlda.test', ws: 'wss://tlda.test' }, licenseKey: '',
  } })
  const nativeSetInterval = globalThis.setInterval
  globalThis.setInterval = (() => ({})) as unknown as typeof setInterval
  const { applyFilterEvents, getFilteredFleetEvents, setFleetEventBufferPinned, clearFleetEventBuffer, chatTailWindowHandler } =
    await import('../src/fleet/fleet-data.ts').finally(() => { globalThis.setInterval = nativeSetInterval })
  const bufferKey = 'chat:measured-fold'
  const onTailWindowChange = chatTailWindowHandler(bufferKey)
  const read = () => getFilteredFleetEvents(null, { bufferKey, matchesFilter: () => true })
  read()
  const events = Array.from({ length: 535 }, (_, i) => ({
    _dbId: i + 1, type: i < 35 ? 'chat' : 'activity', timestamp: '2026-01-01T00:00:00Z',
  }))
  applyFilterEvents(bufferKey, events.slice(35))
  const items = [...events.slice(0, 35).map(e => ({ key: e._dbId })), { key: 'activity:db36' }, { key: '__status__' }]
  const root = createRoot(document.getElementById('root')!)
  try {
    const render = (rows: typeof items) => act(async () => root.render(createElement(MessageList, {
      items: rows, resetKey: bufferKey, onTailWindowChange,
      renderItem: item => createElement('div', null, item.key),
    })))
    await render(items.slice(35))
    applyFilterEvents(bufferKey, events.slice(0, 35))
    assert.equal(read().length, 535, 'the short list can receive history while pinned')
    await render(items)
    assert.equal(read().length, 535, 'estimated heights cannot evict an incoming page before measurement')
    setFleetEventBufferPinned(bufferKey, false)
    setFleetEventBufferPinned(bufferKey, true)
    assert.equal(read().filter(e => e.type === 'chat').length, 35, '37 short rows occupy less than two screens')
    await act(async () => root.unmount())
    assert.equal(read().length, 500, 'unmount releases the measured window')
  } finally {
    clearFleetEventBuffer(bufferKey)
  }
})
