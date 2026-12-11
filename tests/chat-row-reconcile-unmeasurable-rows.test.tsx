// A chat whose rows cannot be measured (a hidden HUD panel, display:none, a
// row detached mid-render) costs nothing per activity tick, and its rows are
// measured once they can be.
//
// Skip's tab locked up (client 1c3b7e6, 2026-12-11): getBoundingClientRect
// 33% self time and fitKatexDisplayEquations 16% while agents' activity
// arrived at ~19 messages/s. reconcileRowHeights put every row it could not
// measure back into the dirty set "to retry next pass", so every such row was
// re-measured and re-fitted on every items change, forever. The per-row
// ResizeObserver already reports a row when it becomes measurable.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'xterm') return { url: 'data:text/javascript,export class Terminal {}', shortCircuit: true }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
    return nextLoad(url, context)
  },
})

const VIEWPORT_H = 600
const ROW_H = 100
const ROWS = 400

test('unmeasurable rows are not re-measured on every items change', async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  ;(dom.window as any).__TLDA_CONFIG__ = {
    name: 'testing',
    database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    store: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    licenseKey: '',
  }

  // Initial observations are delivered on the next turn, the way the browser
  // reports a newly observed element at its next rendering opportunity.
  const pending: Array<() => void> = []
  class TestResizeObserver {
    cb: ResizeObserverCallback
    els = new Set<Element>()
    constructor(cb: ResizeObserverCallback) { this.cb = cb }
    observe(el: Element) {
      observers.add(this)
      if (this.els.has(el)) return
      this.els.add(el)
      // Rows only; the viewport observer keeps the clientHeight it read at mount.
      if (!el.hasAttribute('data-chat-item-key')) return
      pending.push(() => {
        if (this.els.has(el)) this.cb([{ target: el } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver)
      })
    }
    unobserve(el: Element) { this.els.delete(el) }
    disconnect() { this.els.clear() }
  }
  const observers = new Set<TestResizeObserver>()
  // The browser reports an observed row again when its size changes, e.g. when
  // a hidden panel is shown.
  const reportResize = (els: Element[]) => {
    for (const observer of observers) {
      const seen = els.filter(el => observer.els.has(el))
      if (seen.length) observer.cb(seen.map(el => ({ target: el, borderBoxSize: [{ blockSize: realHeights.get(el.getAttribute('data-chat-item-key') ?? '') ?? 0, inlineSize: 400 }] }) as unknown as ResizeObserverEntry), observer as unknown as ResizeObserver)
    }
  }
  const flushObservers = () => { for (const run of pending.splice(0)) run() }

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Event: dom.window.Event,
    Blob: dom.window.Blob,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: TestResizeObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true },
  })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const timer = realSetInterval(...args)
    ;(timer as any).unref?.()
    return timer
  }) as typeof setInterval

  const keys = Array.from({ length: ROWS }, (_, i) => `m${i}`)
  const html = new Map<string, string>(keys.map(key => [key, `body ${key}`]))
  const realHeights = new Map<string, number>(keys.map(key => [key, ROW_H]))
  // Fresh objects on every call, as FleetChat's rawItems rebuild produces.
  const buildItems = () => keys.map(key => ({ key, html: html.get(key)! }))

  let rowRectReads = 0
  Object.defineProperty(dom.window.Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: Element) {
      const key = this.getAttribute?.('data-chat-item-key')
      if (key) rowRectReads++
      const h = realHeights.get(key ?? '') ?? 0
      return { x: 0, y: 0, top: 0, left: 0, bottom: h, right: 400, width: 400, height: h, toJSON: () => ({}) }
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.classList?.contains('fleet-chat-log-anchored') ? VIEWPORT_H : 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) { return realHeights.get(this.getAttribute?.('data-chat-item-key') ?? '') ?? 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      const at = keys.indexOf(this.getAttribute?.('data-chat-item-key') ?? '')
      let top = 0
      for (let i = 0; i < at; i++) top += realHeights.get(keys[i]) ?? 0
      return top
    },
  })

  const React = await import('react')
  ;(globalThis as any).React = React
  const { act, createElement, createRef } = React
  const { createRoot } = await import('react-dom/client')
  const { AnchoredChatList } = await import('../src/shapes/FleetChatShape.tsx')

  const root = createRoot(document.getElementById('root')!)
  const listRef = createRef<any>()
  const render = () => root.render(createElement(AnchoredChatList as any, {
    ref: listRef,
    items: buildItems(),
    resetKey: 'unmeasurable-rows',
    // 25 KaTeX displays per row, as the inbox rows on his tab carried.
    renderItem: (item: { key: string, html: string }) => createElement('div', { className: 'test-row-body' }, item.html,
      ...Array.from({ length: 25 }, (_, i) => createElement('div', { key: i, className: 'katex-display' }, createElement('span', { className: 'katex' }, 'x')))),
    onStartReached: () => false,
  }))
  let displayWidthReads = 0
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList?.contains('katex-display')) displayWidthReads++
      return 400
    },
  })
  const settle = async () => {
    for (let i = 0; i < 4; i++) await act(async () => { flushObservers(); await new Promise(resolve => setTimeout(resolve, 0)) })
  }
  await act(async () => render())
  await settle()
  await act(async () => { listRef.current.scrollToTail() })
  await settle()
  const rows = [...document.querySelectorAll('[data-chat-item-key]')]
  console.log(`rendered rows=${rows.length} of ${ROWS}`)
  assert.ok(rows.length >= 10, 'the window must render a real number of rows for the count to mean anything')

  // The panel is hidden: no row has a size any more, and the browser says so.
  for (const key of keys) realHeights.set(key, 0)
  await act(async () => { reportResize(rows) })
  await settle()

  // Activity keeps arriving: ten ticks, each changing one row.
  let worst = 0
  let worstFits = 0
  for (let tick = 0; tick < 10; tick++) {
    const key = keys[keys.length - 1 - (tick % 3)]
    html.set(key, `body ${key} tick ${tick}`)
    rowRectReads = 0
    displayWidthReads = 0
    await act(async () => render())
    await settle()
    worst = Math.max(worst, rowRectReads)
    worstFits = Math.max(worstFits, displayWidthReads)
  }
  console.log(`hidden panel: worst per tick: row rect reads=${worst}, KaTeX display width reads=${worstFits} (rendered rows=${rows.length})`)
  assert.ok(worst <= 1, `one changed item measured ${worst} unmeasurable rows`)
  assert.ok(worstFits <= 25, `one changed item fitted ${worstFits} KaTeX displays (one row holds 25)`)

  // Shown again: the browser reports each row's size, and the rows are measured.
  for (const key of keys) realHeights.set(key, ROW_H)
  await act(async () => { reportResize(rows) })
  await settle()
  const slice = document.querySelector('.fleet-chat-anchored-slice') as HTMLElement
  const scroller = document.querySelector('.fleet-chat-log-anchored') as HTMLElement
  const translate = Number(/translateY\((-?[\d.]+)px\)/.exec(slice.style.transform)?.[1])
  const modelTop = scroller.scrollTop - translate
  const lastRow = document.querySelector(`[data-chat-item-key="${keys[keys.length - 1]}"]`) as HTMLElement
  assert.equal(lastRow.offsetTop + lastRow.offsetHeight - modelTop, VIEWPORT_H, 'once shown, the rows are measured and the newest sits on the panel bottom')

  await act(async () => root.unmount())
  dom.window.close()
})
