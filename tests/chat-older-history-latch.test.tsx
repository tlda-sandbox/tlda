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
    value(this: HTMLElement) {
      const h = this.offsetHeight
      return { x: 0, y: 0, top: 0, left: 0, bottom: h, right: 400, width: 400, height: h, toJSON: () => ({}) }
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.classList?.contains('fleet-chat-log-anchored') ? VIEWPORT_H : 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList.contains('long-message')) return 675
      return this.hasAttribute('data-chat-item-key') ? 26 : 0
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      let top = 0
      for (let el = this.previousElementSibling as HTMLElement | null; el; el = el.previousElementSibling as HTMLElement | null) {
        top += el.offsetHeight || Number.parseFloat(el.style.height) || 0
      }
      return top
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
  // Assert the immediate state in the same turn, before the departure timer can fire.
  act(() => {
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

async function loadFleetData() {
  // The buffer reads the server config and starts a census interval at import.
  Object.assign(window, { __TLDA_CONFIG__: {
    name: 'test', database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    store: { http: 'https://tlda.test', ws: 'wss://tlda.test' }, licenseKey: '',
  } })
  const nativeSetInterval = globalThis.setInterval
  globalThis.setInterval = (() => ({})) as unknown as typeof setInterval
  return import('../src/fleet/fleet-data.ts').finally(() => { globalThis.setInterval = nativeSetInterval })
}

test('returning to a measured chat keeps the rows above a long folded activity', async () => {
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { MessageList } = await import('../src/MessageList.tsx')
  const { applyFilterEvents, getFilteredFleetEvents, setFleetEventBufferPinned, clearFleetEventBuffer, chatTailWindowHandler } =
    await loadFleetData()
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

test('scrolling back to the bottom of a chat-only DM keeps messages older than 500 hidden events', async () => {
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { MessageList } = await import('../src/MessageList.tsx')
  const { chatOnlyTrafficHidesEvent } = await import('../shared/filter-semantics.mjs')
  const { applyFilterEvents, getFilteredFleetEvents, setFleetEventBufferPinned, clearFleetEventBuffer, chatTailWindowHandler } =
    await loadFleetData()
  const bufferKey = 'chat:hidden-tail'
  const filter = [[['dm', 'agent']]]
  const read = () => getFilteredFleetEvents(filter, { bufferKey, matchesFilter: () => true })
  const messageIds = () => read().filter(e => !chatOnlyTrafficHidesEvent(e)).map(e => e._dbId!)
  const onTailWindowChange = chatTailWindowHandler(bufferKey)
  const events = Array.from({ length: 514 }, (_, i) => ({
    _dbId: i + 1, type: i < 12 ? 'chat' : 'activity', timestamp: new Date(i * 1000).toISOString(),
  }))
  const root = createRoot(document.getElementById('root')!)
  const modes: boolean[] = []
  const render = () => act(async () => {
    const rows = messageIds().map(key => ({ key }))
    if (!rows.length) rows.push({ key: '__empty__' })
    root.render(createElement(MessageList, {
      items: [...rows, { key: '__status__' }], resetKey: JSON.stringify(filter), onTailWindowChange,
      itemClassName: item => typeof item.key === 'number' ? 'long-message' : '',
      renderItem: item => createElement('div', null, item.key),
      onStartReached: (_size, readerPull) => !!readerPull,
      onTailModeChange: pinned => {
        modes.push(pinned)
        setFleetEventBufferPinned(bufferKey, pinned)
      },
    }))
  })
  const scroll = (delta: number) => act(async () => {
    const scroller = document.querySelector('.fleet-chat-log-anchored') as HTMLElement
    noteReaderWheel(scroller)
    scroller.scrollTop += delta
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
  })
  const passage = () => {
    const slice = document.querySelector<HTMLElement>('.fleet-chat-anchored-slice')!
    const scroller = slice.closest<HTMLElement>('.fleet-chat-log-anchored')!
    const shift = Number.parseFloat(slice.style.transform.slice('translateY('.length)) - scroller.scrollTop
    const row = Array.from(slice.querySelectorAll<HTMLElement>('[data-chat-item-key]'))
      .find(el => shift + el.offsetTop + el.offsetHeight > 0)
    assert.ok(row && shift + row.offsetTop < VIEWPORT_H && Number(row.dataset.chatItemKey))
    return { key: row.dataset.chatItemKey, top: shift + row.offsetTop }
  }
  try {
    assert.equal(read().length, 0)
    applyFilterEvents(bufferKey, events.slice(12, 512))
    await render()
    assert.ok(document.querySelector('[data-chat-item-key="__empty__"]'))
    await scroll(-200)
    assert.deepEqual(modes, [false])
    applyFilterEvents(bufferKey, events.slice(9, 12))
    await render()
    assert.ok(document.querySelector('[data-chat-item-key="12"]'))
    await scroll(-900)
    const before = passage()
    applyFilterEvents(bufferKey, events.slice(0, 9))
    await render()
    assert.deepEqual(passage(), before)
    applyFilterEvents(bufferKey, [events[512]])
    await render()
    assert.deepEqual(passage(), before)
    assert.equal(read().length, 513)
    await scroll(10_000)
    assert.deepEqual(modes, [false, true])
    // Two long messages cover the last two screens. Older ones can be refetched.
    assert.deepEqual(messageIds(), [11, 12])
    applyFilterEvents(bufferKey, [events[513]])
    await render()
    assert.equal(document.querySelector('[data-chat-item-key="__empty__"]'), null)
    assert.ok(document.querySelector('[data-chat-item-key="12"]'))
  } finally {
    await act(async () => root.unmount())
    clearFleetEventBuffer(bufferKey)
  }
})

test('Chat only reaches an older DM on open and retains its hidden activity on switching back', async t => {
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { MessageList } = await import('../src/MessageList.tsx')
  const { chatOnlyTrafficHidesEvent } = await import('../shared/filter-semantics.mjs')
  const {
    getFilteredFleetEvents, oldestBufferedEventCursor, chatTailWindowHandler, clearFleetEventBuffer,
    requestEarlierBufferedChatHistory, emptyChatOnlyState,
  } = await loadFleetData()
  const { receiveFilterEvents } = await import('../src/fleet/fleet-data.mjs')
  const { subscribeChat, setChatSubscriptionTransport, dispatchFilterEvents, chatHistoryBoundary, resubscribeAll } = await import('../src/fleet/chat-subscription.mjs')
  const bufferKey = 'chat:first-open'
  const filter = [[['dm', 'worker']]]
  const read = () => getFilteredFleetEvents(filter, { bufferKey, matchesFilter: () => true })
  const requests: { subId: string, before?: string, beforeId?: number, window: number }[] = []
  setChatSubscriptionTransport((_op, payload) => requests.push(payload))
  const subscribe = () => subscribeChat(filter, 100, (rows, meta) => receiveFilterEvents(bufferKey, rows, meta), { correlationKey: bufferKey })
  let dispose = subscribe()
  const onTailWindowChange = chatTailWindowHandler(bufferKey)
  let root = createRoot(document.getElementById('root')!)
  t.after(async () => {
    await act(async () => root.unmount())
    dispose()
    setChatSubscriptionTransport(null)
    clearFleetEventBuffer(bufferKey)
  })
  const modes: boolean[] = []
  const render = (chatOnly: boolean) => act(async () => {
    const events = read()
    const rows = events.filter(e => !chatOnlyTrafficHidesEvent(e)).map(e => ({ key: e._dbId! }))
    if (!chatOnly && events.some(e => e._activity)) rows.push({ key: 'activity:db3' })
    const empty = chatOnly && rows.length === 0
    if (empty) rows.push({ key: '__empty__' })
    const boundary = chatHistoryBoundary(bufferKey, oldestBufferedEventCursor(bufferKey))
    root.render(createElement(MessageList, {
      items: [...rows, { key: '__status__' }], resetKey: JSON.stringify(filter), onTailWindowChange,
      historyBoundary: empty ? emptyChatOnlyState(bufferKey, boundary).historyBoundary : boundary,
      initialHistoryWindow: 100, renderItem: item => createElement('div', null, item.key),
      onStartReached: (window, pull) => requestEarlierBufferedChatHistory(bufferKey, window, pull, empty),
      onTailModeChange: pinned => modes.push(pinned),
    }))
  })
  await render(true)
  let bytes = 0
  for (let i = 0; i < requests.length; i++) {
    assert.ok(i < 10, 'automatic loading stops')
    assert.equal(emptyChatOnlyState(bufferKey).status, 'loading')
    const { subId, before, beforeId, window } = requests[i]
    const last = (beforeId ?? 2141) - 1
    const first = Math.max(1, last - window + 1)
    const events = Array.from({ length: last - first + 1 }, (_, n) => ({
      id: first + n, timestamp: new Date((first + n) * 1000).toISOString(),
      type: first + n > 2 ? 'activity' : 'chat', from_id: 'worker', text: 'progress',
    }))
    const data = {
      subId, events, reason: 'history', requestBefore: before ?? null, requestBeforeId: beforeId ?? null,
      hasMore: first > 1, nextCursor: first > 1 ? events[0].timestamp : null, nextCursorId: first > 1 ? first : null, truncated: false,
    }
    bytes += Buffer.byteLength(JSON.stringify({ event: 'filter-events', data }))
    dispatchFilterEvents(data)
    await render(true)
  }
  t.diagnostic(`${requests.length} history requests, ${bytes} serialized response bytes`)
  assert.ok(document.querySelector('[data-chat-item-key="2"]'))
  assert.equal(document.querySelector('[data-chat-item-key="__empty__"]'), null)
  assert.deepEqual(requests.map(r => r.window), [100, 100, 200, 400, 500, 500, 500])
  await render(false)
  assert.ok(document.querySelector('[data-chat-item-key="activity:db3"]'))
  assert.deepEqual(read().map(e => e._dbId), Array.from({ length: 2140 }, (_, i) => i + 1))
  await render(true)
  assert.equal(document.querySelector('[data-chat-item-key="activity:db3"]'), null)
  assert.ok(document.querySelector('[data-chat-item-key="2"]'))
  assert.deepEqual(modes, [], 'loading history never leaves follow')
  assert.equal(requests.length, 7)

  // Mounting again can start with a full retained buffer, before the
  // subscription is active. Its newest page does not move the oldest key.
  await act(async () => root.unmount())
  dispose()
  assert.equal(read().length, 500)
  root = createRoot(document.getElementById('root')!)
  await render(true)
  dispose = subscribe()
  const subId = requests.at(-1)!.subId
  dispatchFilterEvents({ subId, events: [], requestBeforeId: null, hasMore: true, bootId: 1 })
  await render(true)
  assert.equal(requests.at(-1)!.beforeId, 1641)

  // Lose that request to a restart. The catch-up has no newer events and
  // says nothing about the older page that was in flight.
  await resubscribeAll({ newestHeld: () => new Date(2140000).toISOString() })
  dispatchFilterEvents({ subId, catchUp: true, events: [], requestBeforeId: null, hasMore: false, bootId: 2 })
  await render(true)
  const resumed = requests.at(-1)!
  assert.equal(resumed.beforeId, 1641)
  dispatchFilterEvents({ subId, events: [], requestBefore: resumed.before, requestBeforeId: resumed.beforeId, hasMore: false })
  await render(true)
  assert.equal(emptyChatOnlyState(bufferKey).status, 'end')
  assert.equal(requests.at(-1), resumed)
})
