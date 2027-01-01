/**
 * Principled MessageList scroll physics & semantic-card retention tests:
 *   1. Pure 3-case physical law (`anchoredScrollPhysics.mjs`): above grows/shrinks,
 *      below grows/shrinks, straddling row bottom append = 0px, above-viewport
 *      growth = +delta, zero-net-height internal shift (+80 above / -80 below),
 *      CSS-scale normalization, iOS touch/momentum attribution, and clamping.
 *   2. Mounted MessageList inside a tall straddling live activity row:
 *      bottom appends, below-marker shrinks, above-marker growth (commit +
 *      ResizeObserver), zero-net-height internal shift (+80 / -80), and
 *      hidden display:none descendants — asserting <= 0.5 CSS px marker drift.
 *   3. Zoomed canvas (scale = 0.75 & 1.5): getBoundingClientRect() vs
 *      ResizeObserver borderBoxSize coordinate unity (0px fake jump).
 *   4. Merged tlda/thread card retention in ChatMessageRow: updating
 *      _semanticInspectedPages / generatedAt keeps the same DOM node and React
 *      root without unmounting or flashing a layout-shifting "loading..." row.
 *   5. iOS touch scroll after pointercancel, no scrollTop write while touch is
 *      held on arrival, and smooth upward scroll after below-viewport shrink.
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import {
  captureStraddleSubBlockAnchor,
  classifyRowHeightDelta,
  clampScrollGestureTop,
  cssHeightFromRowRect,
  detectCssScale,
  isScrollInputAttributed,
  shouldClampOffTailViewportResize,
} from '../src/shapes/anchoredScrollPhysics.mjs'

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

const noteReaderWheel = (el: Element) => (
  el as HTMLElement & { __tldaNoteWheelIntent?: (deltaY: number, deltaMode: number, deltaX?: number) => void }
).__tldaNoteWheelIntent?.(0, 0, 0)

test('anchoredScrollPhysics pure 3-case law, zoom scale, clamping, and input attribution', () => {
  // Case 1: strictly above viewport top -> absorbs full +/- delta
  assert.equal(classifyRowHeightDelta({ rowTop: 0, previousHeight: 200, nextHeight: 350, modelTop: 500 }), 150)
  assert.equal(classifyRowHeightDelta({ rowTop: 0, previousHeight: 200, nextHeight: 80, modelTop: 500 }), -120)

  // Case 2: starts at or below viewport top -> 0 shift
  assert.equal(classifyRowHeightDelta({ rowTop: 500, previousHeight: 200, nextHeight: 600, modelTop: 500 }), 0)
  assert.equal(classifyRowHeightDelta({ rowTop: 700, previousHeight: 400, nextHeight: 100, modelTop: 500 }), 0)

  // Case 3: straddling row -> shifts ONLY by straddleDelta
  assert.equal(classifyRowHeightDelta({ rowTop: 300, previousHeight: 800, nextHeight: 1200, modelTop: 600, straddleDelta: 0 }), 0)
  assert.equal(classifyRowHeightDelta({ rowTop: 300, previousHeight: 800, nextHeight: 1200, modelTop: 600, straddleDelta: 180 }), 180)
  assert.equal(classifyRowHeightDelta({ rowTop: 300, previousHeight: 800, nextHeight: 650, modelTop: 600, straddleDelta: -150 }), -150)

  // Zero-net-height internal shift (+80px above, -80px below): outer height
  // delta is 0, yet visible sub-block moved +80px -> must shift +80px.
  assert.equal(classifyRowHeightDelta({ rowTop: 300, previousHeight: 800, nextHeight: 800, modelTop: 600, straddleDelta: 80 }), 80)

  // Pressed row stays under the reader's hand
  assert.equal(classifyRowHeightDelta({ rowTop: 0, previousHeight: 200, nextHeight: 400, modelTop: 500, pressed: true }), 0)

  // iOS touch-held survives pointercancel; momentum continues across >500ms glides
  assert.equal(isScrollInputAttributed({ now: 2000, touchHeld: true, pointerHeld: false, lastTouchAt: 1000 }), true)
  assert.equal(isScrollInputAttributed({ now: 2000, lastTouchAt: 1000, lastUserScrollAt: 1920 }), true)
  assert.equal(isScrollInputAttributed({ now: 2000, lastTouchAt: 1000, lastUserScrollAt: 1500 }), false)

  // Upward scroll never snaps down to a shrunk tailTop; downward scroll clamps
  assert.equal(clampScrollGestureTop({ previousTop: 4000, delta: -20, tailTop: 3600, gestureUp: true }), 3980)
  assert.equal(clampScrollGestureTop({ previousTop: 3500, delta: 200, tailTop: 3600, gestureUp: false }), 3600)

  // Off-tail viewport resize clamp guard
  assert.equal(shouldClampOffTailViewportResize({ nextTailTop: 0, tailRendered: false, inputActive: true }), true)
  assert.equal(shouldClampOffTailViewportResize({ nextTailTop: 1200, tailRendered: false, inputActive: false }), false)
  assert.equal(shouldClampOffTailViewportResize({ nextTailTop: 1200, tailRendered: true, inputActive: true }), false)
  assert.equal(shouldClampOffTailViewportResize({ nextTailTop: 1200, tailRendered: true, inputActive: false }), true)

  // CSS scale normalization
  const scaledEl = { offsetHeight: 600, offsetWidth: 400, getBoundingClientRect: () => ({ height: 450, width: 300 }) }
  assert.equal(detectCssScale(scaledEl), 0.75)
  assert.equal(cssHeightFromRowRect({ offsetHeight: 200, offsetWidth: 400 }, { height: 150, width: 300 }, 0.75), 200)
})

type SubBlock = { id: string; height: number; hidden?: boolean }

async function setupStraddleDomHarness(initialZoom = 1) {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  Object.assign(dom.window, {
    __TLDA_CONFIG__: {
      name: 'testing',
      database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
      store: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
      licenseKey: '',
    },
  })

  let viewportHeight = 600
  let zoom = initialZoom
  let rowObserverCb: ResizeObserverCallback | null = null
  const observedRows = new Set<Element>()
  let reporting = false
  const watchedDuringReport: string[] = []

  class ControlledResizeObserver {
    cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) { this.cb = cb }
    observe(el: Element) {
      if (el.hasAttribute('data-chat-item-key')) {
        rowObserverCb = this.cb
        observedRows.add(el)
        if (reporting) watchedDuringReport.push(el.getAttribute('data-chat-item-key')!)
      }
    }
    unobserve(el: Element) { observedRows.delete(el) }
    disconnect() { observedRows.clear() }
  }

  const pendingWsReplies: Array<() => void> = []
  let mockSearchResults: Array<Record<string, unknown>> = []
  let deferSearchReplies = false
  class MockWebSocket {
    static OPEN = 1
    readyState = 1
    onopen: (() => void) | null = null
    onmessage: ((e: { data: string }) => void) | null = null
    onclose: (() => void) | null = null
    onerror: (() => void) | null = null
    constructor() {
      queueMicrotask(() => { this.onopen?.() })
    }
    send(raw: string) {
      const msg = JSON.parse(raw)
      const respond = () => {
        if (!msg.id) return
        if (msg.type === 'fleet-search') {
          this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: { results: mockSearchResults } }) })
        } else {
          this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: { agents: [], tasks: [], items: [] } }) })
        }
      }
      if (msg.type === 'fleet-search' && deferSearchReplies) {
        pendingWsReplies.push(respond)
      } else {
        queueMicrotask(respond)
      }
    }
    close() { this.readyState = 3 }
  }

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: dom.window.MouseEvent,
    Blob: dom.window.Blob,
    MutationObserver: dom.window.MutationObserver,
    WebSocket: MockWebSocket,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: ControlledResizeObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.assign(dom.window, { WebSocket: MockWebSocket })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 5, sendBeacon: () => true },
  })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const timer = realSetInterval(...args)
    if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref()
    return timer
  }) as typeof setInterval
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...rest: unknown[]) => {
    const timer = realSetTimeout(fn, delay, ...rest)
    if (typeof delay === 'number' && delay >= 5000 && typeof (timer as { unref?: () => void }).unref === 'function') {
      ;(timer as { unref: () => void }).unref()
    }
    return timer
  }) as typeof setTimeout
  const RealBroadcastChannel = globalThis.BroadcastChannel
  if (RealBroadcastChannel) {
    globalThis.BroadcastChannel = class extends RealBroadcastChannel {
      constructor(name: string) {
        super(name)
        if (typeof (this as { unref?: () => void }).unref === 'function') (this as { unref: () => void }).unref()
      }
    }
  }

  const blockHeights = new Map<string, number>()
  const blockHidden = new Set<string>()
  const rowSimpleHeights = new Map<string, number>()
  let currentItems: Array<{ key: string; html?: string; blocks?: SubBlock[] }> = []

  const rowCssHeight = (key: string): number => {
    const item = currentItems.find(it => it.key === key)
    if (item?.blocks) {
      let total = 0
      for (const b of item.blocks) {
        if (!blockHidden.has(b.id) && !b.hidden) total += blockHeights.get(b.id) ?? b.height
      }
      return total
    }
    return rowSimpleHeights.get(key) ?? 100
  }

  const rowCssTop = (key: string): number => {
    let top = 0
    for (const it of currentItems) {
      if (it.key === key) return top
      top += rowCssHeight(it.key)
    }
    return top
  }

  const sliceTranslateY = (): number => {
    const slice = document.querySelector('.fleet-chat-anchored-slice') as HTMLElement | null
    const m = /translateY\((-?[\d.]+)px\)/.exec(slice?.style.transform || '')
    return m ? Number(m[1]) : 0
  }

  const scrollerEl = () => document.querySelector('.fleet-chat-log-anchored') as HTMLElement | null

  // Compute realistic painted rect in zoomed viewport px relative to scroller top=0.
  Object.defineProperty(dom.window.Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: Element) {
      if (this.classList?.contains('fleet-chat-log-anchored') || this.classList?.contains('fleet-chat-scroll-sensor')) {
        const height = (this.classList.contains('fleet-chat-log-anchored')
          ? viewportHeight : parseFloat((this as HTMLElement).style.height)) * zoom
        return { x: 0, y: 0, top: 0, left: 0, bottom: height, right: 400 * zoom, width: 400 * zoom, height, toJSON: () => ({}) }
      }
      const scroller = scrollerEl()
      const scrollTop = scroller?.scrollTop ?? 0
      const translate = sliceTranslateY()
      const rowKey = this.getAttribute?.('data-chat-item-key')
      if (rowKey) {
        const topCss = translate + rowCssTop(rowKey) - scrollTop
        const hCss = rowCssHeight(rowKey)
        return {
          x: 0, y: topCss * zoom, top: topCss * zoom, left: 0,
          bottom: (topCss + hCss) * zoom, right: 400 * zoom,
          width: 400 * zoom, height: hCss * zoom, toJSON: () => ({}),
        }
      }
      const toolId = this.classList?.contains('semantic-search-operation') ? 'results'
        : this.classList?.contains('code-card-bash') ? 'code'
        : this.getAttribute?.('data-tool-id') ?? this.getAttribute?.('data-block-id')
      if (toolId) {
        const parentRow = this.closest('[data-chat-item-key]')
        const pKey = parentRow?.getAttribute('data-chat-item-key') ?? ''
        const item = currentItems.find(it => it.key === pKey)
        if (!item?.blocks || blockHidden.has(toolId)) {
          return { x: 0, y: 0, top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, toJSON: () => ({}) }
        }
        let offset = 0
        let hCss = 0
        for (const b of item.blocks) {
          const hidden = blockHidden.has(b.id) || b.hidden
          const bh = hidden ? 0 : (blockHeights.get(b.id) ?? b.height)
          if (b.id === toolId) { hCss = bh; break }
          offset += bh
        }
        const topCss = translate + rowCssTop(pKey) + offset - scrollTop
        return {
          x: 0, y: topCss * zoom, top: topCss * zoom, left: 0,
          bottom: (topCss + hCss) * zoom, right: 400 * zoom,
          width: 400 * zoom, height: hCss * zoom, toJSON: () => ({}),
        }
      }
      if (this.classList?.contains('tool-run-card') || this.classList?.contains('chat-line') || this.classList?.contains('message-root')) {
        const parentRow = this.closest('[data-chat-item-key]')
        const pKey = parentRow?.getAttribute('data-chat-item-key') ?? ''
        const topCss = translate + rowCssTop(pKey) - scrollTop
        const hCss = rowCssHeight(pKey)
        return {
          x: 0, y: topCss * zoom, top: topCss * zoom, left: 0,
          bottom: (topCss + hCss) * zoom, right: 400 * zoom,
          width: 400 * zoom, height: hCss * zoom, toJSON: () => ({}),
        }
      }
      return { x: 0, y: 0, top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, toJSON: () => ({}) }
    },
  })

  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.classList?.contains('fleet-chat-log-anchored') ? Math.round(viewportHeight) : 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList?.contains('fleet-chat-log-anchored')) return Math.round(viewportHeight)
      if (this.classList?.contains('fleet-chat-scroll-sensor')) return Math.round(parseFloat(this.style.height))
      const key = this.getAttribute?.('data-chat-item-key')
      return key ? rowCssHeight(key) : 0
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList?.contains('fleet-chat-log-anchored') || this.hasAttribute?.('data-chat-item-key')) return 400
      return 0
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      const key = this.getAttribute?.('data-chat-item-key')
      return key ? rowCssTop(key) : 0
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.classList?.contains('fleet-chat-log-anchored')) return 0
      const sensor = this.querySelector<HTMLElement>('.fleet-chat-scroll-sensor')
      return Number.parseFloat(sensor?.style.height || '0') || 0
    },
  })

  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement, createRef } = React
  const { createRoot } = await import('react-dom/client')
  const { MessageList } = await import('../src/MessageList.tsx')
  const { ChatMessageRow } = await import('../src/shapes/FleetChatShape.tsx')

  const reportRowResize = (key: string) => {
    const el = document.querySelector(`[data-chat-item-key="${key}"]`) as HTMLElement
    assert.ok(rowObserverCb && el, `row ${key} must be observed`)
    const entry = { target: el, borderBoxSize: [{ blockSize: rowCssHeight(key), inlineSize: 400 }] } as unknown as ResizeObserverEntry
    reporting = true
    try { rowObserverCb([entry], {} as ResizeObserver) } finally { reporting = false }
  }

  return {
    dom,
    React,
    act,
    createElement,
    createRef,
    createRoot,
    MessageList: MessageList as unknown as React.ComponentType<Record<string, unknown>>,
    ChatMessageRow: ChatMessageRow as unknown as React.ComponentType<Record<string, unknown>>,
    get VIEWPORT_H() { return Math.round(viewportHeight) },
    setViewportHeight: (height: number) => { viewportHeight = height },
    setZoom: (z: number) => { zoom = z },
    getZoom: () => zoom,
    setMockSearchResults: (rows: Array<Record<string, unknown>>) => { mockSearchResults = rows },
    setDeferSearchReplies: (defer: boolean) => { deferSearchReplies = defer },
    flushSearchReplies: () => { for (const fn of pendingWsReplies.splice(0)) fn() },
    blockHeights,
    blockHidden,
    rowSimpleHeights,
    setItems: (next: typeof currentItems) => { currentItems = next },
    reportRowResize,
    fireRowResize: async (key: string) => { await act(async () => reportRowResize(key)) },
    watchedDuringReport: () => watchedDuringReport,
    isWatched: (key: string) => observedRows.has(document.querySelector(`[data-chat-item-key="${key}"]`)!),
    readModelTop: () => {
      const scroller = scrollerEl()!
      return scroller.scrollTop - sliceTranslateY()
    },
    paintedCssY: (selector: string) => {
      const scroller = scrollerEl()!
      const el = document.querySelector(selector) as HTMLElement
      assert.ok(el, `element ${selector} must exist`)
      return (el.getBoundingClientRect().top - scroller.getBoundingClientRect().top) / zoom
    },
    cleanup: async (root: ReturnType<typeof createRoot>) => {
      await act(async () => root.unmount())
      dom.window.close()
    },
  }
}

test('straddling live activity row holds visible sub-block at 0px across bottom appends, above growth, zero-net-height (+80/-80) shifts, and zoom != 1', async () => {
  for (const zoom of [1, 0.75, 1.5]) {
    const h = await setupStraddleDomHarness(zoom)
    const root = h.createRoot(document.getElementById('root')!)
    const listRef = h.createRef<{ scrollToTail: () => void; isAtTail: () => boolean }>()
    try {
      const blocks: SubBlock[] = [
        { id: 't0', height: 100 },
        { id: 't1', height: 100 },
        { id: 't2-hidden', height: 0, hidden: true },
        { id: 't3', height: 100 },
        { id: 't4-marker', height: 150 },
        { id: 't5', height: 150 },
        { id: 't6', height: 150 },
      ]
      for (const b of blocks) {
        h.blockHeights.set(b.id, b.height)
        if (b.hidden) h.blockHidden.add(b.id)
      }
      const buildActivityHtml = (list: SubBlock[], rev: number) =>
        `<div class="chat-activity-card"><div class="activity-detail"><div class="activity-detail-inner"><div class="tool-run-card" data-card-id="c0"><div class="tool-run-body">`
        + list.map(b => `<div class="tool-line" data-tool-id="${b.id}" style="${b.hidden ? 'display:none' : ''}">rev ${rev} ${b.id}</div>`).join('')
        + `</div></div></div></div></div>`

      let rev = 1
      const makeItems = () => [
        { key: 'above0', html: 'above0' },
        { key: 'above1', html: 'above1' },
        { key: 'live-activity', html: buildActivityHtml(blocks, rev), blocks: [...blocks] },
        { key: 'below0', html: 'below0' },
        { key: 'below1', html: 'below1' },
      ]
      h.rowSimpleHeights.set('above0', 120)
      h.rowSimpleHeights.set('above1', 360)
      h.rowSimpleHeights.set('below0', 200)
      h.rowSimpleHeights.set('below1', 200)

      const render = () => {
        const items = makeItems()
        h.setItems(items)
        root.render(h.createElement(h.MessageList, {
          ref: listRef,
          items,
          resetKey: `straddle-zoom-${zoom}`,
          renderItem: (item: { key: string; html: string }) => h.createElement('div', {
            dangerouslySetInnerHTML: { __html: item.html },
          }),
          onStartReached: () => false,
        }))
      }

      await h.act(async () => render())
      await h.act(async () => { listRef.current!.scrollToTail() })
      // Fire initial ResizeObserver at CSS px (unscaled) to verify zero fake zoom diff.
      await h.fireRowResize('live-activity')

      const scroller = document.querySelector('.fleet-chat-log-anchored') as HTMLElement
      // Scroll up so viewport top sits 50px inside `t4-marker` (inside `live-activity`).
      // above0(120) + above1(360) = 480; t0(100)+t1(100)+t3(100) = 300 -> t4-marker starts at 780.
      const targetModelTop = 830
      const tailBefore = h.readModelTop()
      await h.act(async () => {
        noteReaderWheel(scroller)
        scroller.scrollTop += targetModelTop - tailBefore
        scroller.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: true }))
      })
      await h.act(async () => { await new Promise(resolve => setTimeout(resolve, 300)) })
      assert.equal(listRef.current!.isAtTail(), false)

      const baselineY = h.paintedCssY('[data-tool-id="t4-marker"]')
      assert.ok(Math.abs(baselineY - (-50)) <= 1, `zoom=${zoom}: expected marker at -50 CSS px, got ${baselineY}`)

      // 1. Append 3 new tool lines to the BOTTOM of the straddling live activity row (+450px).
      rev++
      blocks.push({ id: 't7', height: 150 }, { id: 't8', height: 150 }, { id: 't9', height: 150 })
      for (const id of ['t7', 't8', 't9']) h.blockHeights.set(id, 150)
      await h.act(async () => render())
      assert.ok(
        Math.abs(h.paintedCssY('[data-tool-id="t4-marker"]') - baselineY) <= 0.5,
        `zoom=${zoom}: bottom append to straddling row must hold marker at ${baselineY}, got ${h.paintedCssY('[data-tool-id="t4-marker"]')}`,
      )
      // Subsequent ResizeObserver (in CSS px) must also produce 0px drift at zoom != 1!
      await h.fireRowResize('live-activity')
      assert.ok(
        Math.abs(h.paintedCssY('[data-tool-id="t4-marker"]') - baselineY) <= 0.5,
        `zoom=${zoom}: ResizeObserver after commit must match CSS px with 0px drift`,
      )

      // 2. Shrink a block BELOW the marker inside the straddling row (-100px via ResizeObserver).
      h.blockHeights.set('t6', 50)
      await h.fireRowResize('live-activity')
      assert.ok(
        Math.abs(h.paintedCssY('[data-tool-id="t4-marker"]') - baselineY) <= 0.5,
        `zoom=${zoom}: shrink below marker inside straddling row must hold marker still`,
      )

      // 3. Grow a block ABOVE the marker inside the SAME straddling row (+240px via commit).
      rev++
      h.blockHeights.set('t1', 340)
      await h.act(async () => render())
      assert.ok(
        Math.abs(h.paintedCssY('[data-tool-id="t4-marker"]') - baselineY) <= 0.5,
        `zoom=${zoom}: growth above marker inside straddling row must shift modelTop by +240px and hold marker still`,
      )

      // 4. Zero-net-height internal shift (dot's stillness fixture): grow t0 above
      //    marker by +80 CSS px and shrink t5 below marker by -80 CSS px in the same
      //    semantic refresh so outer row height delta is 0px!
      rev++
      h.blockHeights.set('t0', 180) // +80
      h.blockHeights.set('t5', 70)  // -80
      await h.act(async () => render())
      assert.ok(
        Math.abs(h.paintedCssY('[data-tool-id="t4-marker"]') - baselineY) <= 0.5,
        `zoom=${zoom}: zero-net-height internal shift (+80 above / -80 below) must hold marker within 0.5px, got ${h.paintedCssY('[data-tool-id="t4-marker"]')}`,
      )

      // 5. Row strictly above (within overscan) grows (+300px) and shrinks (-100px) -> 0px drift.
      h.rowSimpleHeights.set('above1', 660)
      await h.fireRowResize('above1')
      assert.ok(Math.abs(h.paintedCssY('[data-tool-id="t4-marker"]') - baselineY) <= 0.5)
      h.rowSimpleHeights.set('above1', 560)
      await h.fireRowResize('above1')
      assert.ok(Math.abs(h.paintedCssY('[data-tool-id="t4-marker"]') - baselineY) <= 0.5)

      // 6. Row strictly below grows (+500px) and shrinks (-400px) -> 0px drift.
      h.rowSimpleHeights.set('below0', 700)
      await h.fireRowResize('below0')
      assert.ok(Math.abs(h.paintedCssY('[data-tool-id="t4-marker"]') - baselineY) <= 0.5)
      h.rowSimpleHeights.set('below0', 300)
      await h.fireRowResize('below0')
      assert.ok(Math.abs(h.paintedCssY('[data-tool-id="t4-marker"]') - baselineY) <= 0.5)
    } finally {
      await h.cleanup(root)
    }
  }
})

type HistoryItem = { key: string; html: string; blocks: SubBlock[] }

function mountHistory(h: Awaited<ReturnType<typeof setupStraddleDomHarness>>) {
  const root = h.createRoot(document.getElementById('root')!)
  const requests: number[] = []
  const render = (items: HistoryItem[], historyBoundary: string) => {
    root.render(h.createElement(h.MessageList, {
      items, historyBoundary, resetKey: 'same-conversation',
      onStartReached: (size: number) => { requests.push(size); return true },
      renderItem: (item: HistoryItem) => h.createElement('div', {
        // Change the mock layout with the DOM, after the old row detaches.
        ref: (el: HTMLDivElement | null) => { if (el) h.setItems(items) },
        dangerouslySetInnerHTML: { __html: item.html },
      }),
    }))
  }
  return { root, requests, render }
}

test('older history joining a tool completion to its start across another sender', async t => {
  const h = await setupStraddleDomHarness(0.75)
  const { foldToolCompletions } = await import('../src/fleet/activity-duplicate.mjs')
  const { renderActivityGroup, renderThreadRows } = await import('../src/fleet/activity-render.mjs')
  const ctx = { agentLabel: () => 'Agent', getNickClass: () => '', getAgents: () => [] }
  const event = (_dbId: number, from = 'a', call = _dbId) => ({
    from, _activity: true, _dbId, _toolCallId: 't:' + call, _toolName: 'Bash', _toolArg: 'echo ' + call,
    _toolStatus: _dbId === 30 ? 'completed' : 'started',
  })
  const rows = (events: ReturnType<typeof event>[]) => {
    const groups: (typeof events)[] = []
    for (const e of foldToolCompletions(events)) {
      if (groups.at(-1)?.[0].from !== e.from) groups.push([])
      groups.at(-1)!.push(e)
    }
    return groups.map(group => ({
      key: 'activity:db' + group[0]._dbId, html: renderActivityGroup(group, ctx),
      blocks: group.map(e => ({ id: e._toolCallId, height: e._dbId === 5 ? 900 : e._dbId === 40 ? 1600 : 220 })),
    }))
  }
  const page = [event(30), event(40)]
  for (const scenario of ['earlier owner', 'nested only', 'duplicate', 'hidden',
    'second tool', 'second offscreen', 'second duplicate before', 'second duplicate after', 'second quoted', 'second hidden']) {
    await t.test(scenario, async () => {
      const { root, requests, render } = mountHistory(h)
      try {
        const original = rows(page)
        const quote = renderThreadRows([{ activity: page[1] }], ctx)
        if (scenario === 'second offscreen') original[0].blocks[0].height = 800
        if (scenario === 'second duplicate before') original[0].html += quote
        await h.act(async () => render(original, '30'))
        const log = document.querySelector<HTMLElement>('.fleet-chat-log-anchored')!
        const marker = '[data-tool-id="t:30"]'
        await h.act(async () => {
          noteReaderWheel(log)
          log.scrollTop += 170 - h.readModelTop()
          log.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: true }))
        })
        const sensor = log.scrollTop
        assert.equal(h.paintedCssY(marker), -170)
        const second = '[data-tool-id="t:40"]'
        if (scenario.startsWith('second')) assert.equal(h.paintedCssY(second), scenario === 'second offscreen' ? 630 : 50)
        const next = rows([event(5, 'b'), event(10), event(20, 'a', 30), event(25, 'b'), ...page])
        assert.deepEqual(next.map(row => row.key), ['activity:db5', 'activity:db10', 'activity:db25', 'activity:db40'])
        if (scenario === 'nested only' || scenario.startsWith('second')) next[1] = rows([event(10)])[0]
        if (scenario === 'second duplicate after') next[3].html += quote
        if (scenario === 'second quoted') next[3].html = quote
        if (scenario === 'second hidden') {
          next[3] = rows([event(40), event(50)])[0]
          next[3].blocks[0].height = 0
        }
        if (scenario === 'duplicate' || scenario === 'nested only') {
          next[3].html += renderThreadRows([{ activity: page[0] }], ctx)
          next[3].blocks.unshift({ id: 't:30', height: 220 })
        }
        if (scenario === 'hidden') next[1].blocks[1].height = 0
        requests.length = 0
        await h.act(async () => render(next, '5'))
        assert.equal(log.scrollTop, sensor)
        if (scenario === 'earlier owner') {
          assert.equal(h.readModelTop(), 900 + 220 + 170)
          assert.equal(h.paintedCssY(marker), -170)
          assert.equal(requests.length, 0)
          h.blockHeights.set('t:10', 300)
          await h.fireRowResize('activity:db10')
          assert.equal(h.paintedCssY(marker), -170)
        } else if (scenario === 'second tool') {
          assert.equal(h.paintedCssY(second), 50)
          assert.equal(requests.length, 0)
        } else {
          assert.equal(h.readModelTop(), 170)
        }
      } finally {
        h.blockHeights.clear()
        await h.act(async () => root.unmount())
      }
    })
  }
  h.dom.window.close()
})

test('older history joining the first activity group preserves the visible passage across a new group key', async t => {
  const h = await setupStraddleDomHarness(0.75)
  const { renderActivityGroup } = await import('../src/fleet/activity-render.mjs')
  const ctx = { agentLabel: () => 'Agent', getNickClass: () => '', getAgents: () => [] }
  const group = (blocks: SubBlock[], tool = false) => {
    const events = blocks.map(({ id }) => ({
      from: 'fleet:agent', _activity: true, _dbId: Number(id.slice(2)),
      ...(id === 's:20' ? { _toolCallId: id, _toolName: 'tlda/search', _toolInput: { query: 'match' } }
        : tool ? { _toolCallId: id, _toolName: 'Bash', _toolArg: 'echo ' + id } : { _isText: true, _text: 'Repeated text' }),
    }))
    return { key: 'activity:db' + events[0]._dbId, html: renderActivityGroup(events, ctx), blocks }
  }
  const passage = { id: 't:30', height: 220 }
  const rest = { id: 't:40', height: 1600 }
  const older = { id: 't:20', height: 900 }
  for (const scenario of ['merged', 'separate row then merged', 'beyond overscan', 'held touch', 'tool',
    'at head', 'delayed growth at head', 'delayed growth near head', 'delayed growth after tall prefix',
    'fractional viewport', 'fractional viewport zoomed',
    'short page', 'missing', 'missing beyond overscan', 'no survivor', 'no survivor beyond overscan',
    'ambiguous', 'ambiguous before', 'pinned']) {
    await t.test(scenario, async () => {
      const { root, requests, render } = mountHistory(h)
      try {
        const fractional = scenario.startsWith('fractional')
        h.setViewportHeight(fractional ? 554.890625 : 600)
        h.setZoom(scenario === 'fractional viewport' ? 1 : 0.75)
        const delayed = scenario.startsWith('delayed')
        const tool = scenario === 'tool' || delayed
        const before = scenario === 'ambiguous before' ? [passage, rest, passage] : [passage, rest]
        // The first passage starts below the card header. Once older activity
        // joins it, a different block covers the viewport's top edge.
        const inset = delayed ? 39.61 : 0
        const header = { id: 'header', height: inset }
        const results = { id: 'results', height: 676 }
        const original = group(before, tool)
        if (delayed) original.blocks.unshift(header)
        await h.act(async () => render([original], '30'))
        const log = document.querySelector<HTMLElement>('.fleet-chat-log-anchored')!
        const marker = tool ? '[data-tool-id="t:30"]' : '[data-block-id="t:30"]'
        const offset = scenario.endsWith('at head') ? 0 : delayed ? 20 : 170
        const expectedY = inset - offset
        const checkPosition = (phase: string) => {
          const drift = h.paintedCssY(marker) - expectedY
          assert.ok(Math.abs(drift) < 0.01, `passage drifted ${drift}px ${phase}`)
        }
        if (scenario !== 'pinned') {
          await h.act(async () => {
            noteReaderWheel(log)
            log.scrollTop += offset - h.readModelTop()
            log.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: true }))
          })
          if (scenario === 'held touch') {
            log.dispatchEvent(new h.dom.window.Event('touchstart', { bubbles: true }))
          } else {
            await h.act(async () => { await new Promise(resolve => setTimeout(resolve, 300)) })
            assert.equal(log.hasAttribute('data-chat-tail-pinned'), false)
          }
          checkPosition('before prepend')
        }
        const sensor = log.scrollTop
        const survivor = '[data-block-id="t:40"]'
        const missing = scenario.startsWith('missing')
        const survivorY = missing ? h.paintedCssY(survivor) : null
        if (missing) assert.equal(survivorY, 50, 'the next passage is already in view')
        requests.length = 0
        // Growth below the passage must not count toward the correction.
        const olderHeight = scenario === 'short page' ? 90 : fractional ? 59_704.83 : older.height
        const first = delayed ? { id: 's:20', height: 24 } : { ...older, height: olderHeight }
        const blocks = [first, passage, { ...rest, height: rest.height + 115 }]
        if (missing) blocks.splice(1, 1)
        if (scenario.startsWith('no survivor')) blocks.splice(1, 2, { ...rest, id: 't:50' })
        if (scenario === 'ambiguous') blocks.push(passage)
        const next = [group(blocks, tool)]
        if (delayed) next[0].blocks.splice(0, 1, header, first, results)
        const prefix = scenario === 'delayed growth after tall prefix' ? 13_218.95
          : scenario === 'separate row then merged' || scenario === 'delayed growth near head' ? 125 : 0
        if (prefix) next.unshift(group([{ id: 't:10', height: prefix }]))
        if (scenario.endsWith('beyond overscan')) {
          for (let id = 19; id >= 1; id--) {
            next.unshift(group([{ id: 't:' + id, height: 80 }]), { key: String(id), html: 'Separate message', blocks: [{ id: 'm:' + id, height: 80 }] })
          }
        }
        await h.act(async () => render(next, '20'))
        if (scenario === 'pinned') {
          assert.equal(log.hasAttribute('data-chat-tail-pinned'), true)
          assert.equal(h.readModelTop(), 220 + 1600 + 900 + 115 - h.VIEWPORT_H)
          return
        }
        assert.equal(log.scrollTop, sensor)
        if (missing) {
          const position = () => log.querySelector(survivor) ? h.paintedCssY(survivor) : null
          assert.deepEqual({ y: position(), requests }, { y: survivorY, requests: [] })
          await h.fireRowResize('activity:db20')
          assert.equal(position(), survivorY)
          return
        }
        if (scenario.startsWith('ambiguous') || scenario.startsWith('no survivor')) {
          assert.equal(h.readModelTop(), 170, 'keep the replacement offset without a unique passage')
          if (scenario === 'no survivor beyond overscan') {
            assert.equal(h.paintedCssY('[data-block-id="t:2"]'), -10, 'remount the fallback window')
          }
          return
        }
        checkPosition('after prepend')
        assert.equal(requests.length, scenario === 'short page' ? 1 : 0, 'prefetch once only if the reader is still near the head')
        await h.fireRowResize('activity:db20')
        checkPosition('after remeasurement')
        if (delayed) {
          const result = log.querySelector(marker)!.previousElementSibling!
          assert.ok(result.matches('.semantic-search-operation') && result.querySelector('.semantic-operation-body'))
          const row = result.closest('[data-chat-item-key]')
          const edge = captureStraddleSubBlockAnchor(row, h.readModelTop() - prefix, h.getZoom())
          assert.equal(edge?.[0].value, result.getAttribute('data-semantic-key'), 'the search result now covers the edge')
          if (prefix) {
            h.blockHeights.set('t:10', prefix + 60)
            await h.fireRowResize('activity:db10')
            checkPosition('after a separate row above grew')
          }
          for (const growth of [52.86, 1466.03, 2932.07]) {
            h.blockHeights.set(results.id, results.height + growth)
            h.blockHeights.set(rest.id, rest.height + growth / 2)
            await h.fireRowResize('activity:db20')
            assert.equal(log.scrollTop, sensor)
            checkPosition(`after ${growth}px of delayed growth above it`)
          }
          await h.act(async () => {
            noteReaderWheel(log)
            log.scrollTop -= 100
            log.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: true }))
          })
          const newTop = h.readModelTop()
          h.blockHeights.set(results.id, results.height + 3200)
          await h.fireRowResize('activity:db20')
          assert.equal(h.readModelTop(), newTop, 'reader moved into the earlier block so its bottom grows downward')
        }
        if (scenario === 'held touch') {
          await h.act(async () => {
            log.scrollTop -= 60
            log.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: true }))
          })
          assert.equal(h.paintedCssY(marker), -110)
        }
      } finally {
        h.blockHeights.clear()
        await h.act(async () => root.unmount())
      }
    })
  }
  h.dom.window.close()
})

test('older history joining a code card uses only a visible keyed tool below the edge', async t => {
  const h = await setupStraddleDomHarness()
  const { renderActivityGroup } = await import('../src/fleet/activity-render.mjs')
  const ctx = { agentLabel: () => 'Agent', getNickClass: () => '', getAgents: () => [], highlightSyntax: (s: string) => s }
  for (const scenario of ['visible', 'below viewport', 'hidden on arrival']) {
    await t.test(scenario, async () => {
      const root = h.createRoot(document.getElementById('root')!)
      const offset = 238.19
      const render = (prepend: boolean) => {
        const line = { id: 't:25', height: 22.39 }
        const code = { id: 'code', height: scenario === 'below viewport' ? 1000 : 400.08 }
        const tool = { id: 't:30', height: 22.39, hidden: prepend && scenario === 'hidden on arrival' }
        const blocks = [line, code, tool, { id: 't:40', height: 1600 }]
        if (prepend) blocks.unshift({ id: 't:20', height: 60_971.11 })
        const events = blocks.filter(b => b !== code).map(({ id }) => ({
          from: 'fleet:agent', _activity: true, _dbId: Number(id.slice(2)), _toolCallId: id,
          _toolName: 'Bash', _toolArg: 'echo ' + id,
          _toolInput: id === line.id ? { command: 'echo ' + 'output '.repeat(100) } : undefined,
        }))
        const items = [{ key: 'activity:db' + events[0]._dbId, blocks }]
        root.render(h.createElement(h.MessageList, {
          items, historyBoundary: String(events[0]._dbId), resetKey: 'same-conversation',
          renderItem: () => h.createElement('div', {
            ref: (el: HTMLDivElement | null) => { if (el) h.setItems(items) },
            dangerouslySetInnerHTML: { __html: renderActivityGroup(events, ctx) },
          }),
        }))
      }
      try {
        await h.act(async () => render(false))
        const log = document.querySelector<HTMLElement>('.fleet-chat-log-anchored')!
        await h.act(async () => {
          noteReaderWheel(log)
          log.scrollTop += offset - h.readModelTop()
          log.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: true }))
        })
        await h.act(async () => { await new Promise(resolve => setTimeout(resolve, 300)) })
        const marker = '[data-tool-id="t:30"]'
        const edge = captureStraddleSubBlockAnchor(log.querySelector('[data-chat-item-key]'), offset)
        assert.equal(edge?.[0].kind, 'after')
        assert.equal(edge?.[1].value, 't:30')
        const initialY = h.paintedCssY(marker)
        assert.equal(initialY < h.VIEWPORT_H, scenario !== 'below viewport')
        await h.act(async () => render(true))
        if (scenario === 'visible') {
          const drift = h.paintedCssY(marker) - initialY
          assert.ok(Math.abs(drift) < 0.01, `the tool below the code moved ${drift}px`)
        } else {
          assert.ok(Math.abs(h.readModelTop() - offset) < 0.01, 'keep the offset without a visible match')
        }
      } finally {
        await h.act(async () => root.unmount())
      }
    })
  }
  h.dom.window.close()
})

test('ChatMessageRow retains merged semantic thread card by semanticKey without unmounting or collapsing', async () => {
  const h = await setupStraddleDomHarness(1)
  const root = h.createRoot(document.getElementById('root')!)
  try {
    const expandedRowsRef = { current: new Set<string>() }
    const semanticKey = JSON.stringify({ kind: 'thread', agent: 'fleet:abc' })
    const makeHtml = (pages: number, ts: string) => {
      const desc = {
        kind: 'thread',
        semanticKey,
        generatedAt: ts,
        inspected: { limit: 20, offset: 0 },
        view: { agent: 'fleet:abc', _semanticInspectedPages: Array.from({ length: pages }, (_, i) => ({ limit: 20, offset: i * 20 })) },
      }
      const attr = JSON.stringify(desc).replace(/"/g, '&quot;')
      const keyAttr = semanticKey.replace(/"/g, '&quot;')
      return `<div class="chat-activity-card"><div class="semantic-operation-body" data-semantic-key="${keyAttr}" data-semantic-operation="${attr}"></div></div>`
    }

    const renderRow = (html: string) => root.render(
      h.createElement(
        'div',
        { className: 'fleet-chat-log fleet-chat-log-anchored' },
        h.createElement(h.ChatMessageRow, {
          html,
          postProcess: (s: string) => s,
          itemKey: 'row-thread-merge',
          expandedRowsRef,
          semanticRenderCtx: { viewerIsHuman: true, agentLabel: (id: string) => id },
          hostShapeId: 'shape:chat-1',
          semanticOperationPageSize: 10,
          activityAutoFoldSeconds: 0,
          editor: {},
        }),
      ),
    )

    h.setMockSearchResults([
      { id: 101, source: 'fleet', timestamp: '2026-12-06T12:00:00Z', from: 'skip', to: 'agent-a', text: 'first thread message' },
      { id: 102, source: 'fleet', timestamp: '2026-12-06T12:00:01Z', from: 'agent-a', to: 'skip', text: 'second thread message' },
    ])
    await h.act(async () => {
      renderRow(makeHtml(1, '2026-12-06T12:00:00Z'))
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    const firstBody = document.querySelector('.semantic-operation-body') as HTMLElement
    assert.ok(firstBody, 'initial semantic-operation-body must mount')
    assert.ok(firstBody.textContent?.includes('first thread message'), 'initial thread HTML must render')

    // Defer page-2 network reply to verify zero "loading..." banner or collapse mid-refresh!
    h.setDeferSearchReplies(true)
    h.setMockSearchResults([
      { id: 101, source: 'fleet', timestamp: '2026-12-06T12:00:00Z', from: 'skip', to: 'agent-a', text: 'first thread message' },
      { id: 102, source: 'fleet', timestamp: '2026-12-06T12:00:01Z', from: 'agent-a', to: 'skip', text: 'second thread message' },
      { id: 103, source: 'fleet', timestamp: '2026-12-06T12:00:05Z', from: 'agent-a', to: 'skip', text: 'third merged message' },
    ])
    // Re-render with a merged repeat tlda/thread call (different generatedAt & _semanticInspectedPages, same semanticKey).
    await h.act(async () => {
      renderRow(makeHtml(2, '2026-12-06T12:00:05Z'))
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    const secondBody = document.querySelector('.semantic-operation-body') as HTMLElement
    assert.equal(secondBody, firstBody, 'merged repeat semantic call must retain the exact DOM host and React root')
    assert.ok(
      secondBody.dataset.semanticOperation?.includes('2026-12-06T12:00:05Z'),
      'retained semantic host must update its dataset.semanticOperation to the fresh descriptor',
    )
    assert.ok(secondBody.textContent?.includes('first thread message'), 'existing thread HTML must stay rendered while page 2 loads')
    assert.equal(
      secondBody.querySelector('.semantic-operation-status'),
      null,
      'background refresh of an already-rendered thread card must NOT insert a layout-shifting "loading..." status row',
    )

    // Complete page-2 reply and verify the updated merged rows land smoothly.
    await h.act(async () => {
      h.flushSearchReplies()
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    assert.ok(secondBody.textContent?.includes('third merged message'), 'merged page-2 thread rows must render into the retained host')
  } finally {
    await h.cleanup(root)
  }
})

test('iOS touch scroll survives pointercancel, arrival never writes scrollTop while touch is held, and upward scroll after shrink moves smoothly', async () => {
  const h = await setupStraddleDomHarness(1)
  const root = h.createRoot(document.getElementById('root')!)
  const listRef = h.createRef<{ scrollToTail: () => void; isAtTail: () => boolean }>()
  try {
    const items = Array.from({ length: 20 }, (_, i) => ({ key: `m${i}`, html: `msg ${i}` }))
    for (const it of items) h.rowSimpleHeights.set(it.key, 120)
    const render = () => {
      h.setItems([...items])
      root.render(h.createElement(h.MessageList, {
        ref: listRef,
        items: [...items],
        resetKey: 'ios-touch',
        renderItem: (item: { key: string; html: string }) => h.createElement('div', null, item.html),
        onStartReached: () => false,
      }))
    }
    await h.act(async () => render())
    await h.act(async () => { listRef.current!.scrollToTail() })

    const scroller = document.querySelector('.fleet-chat-log-anchored') as HTMLElement
    assert.equal(listRef.current!.isAtTail(), true)

    // 1. Touch down + pointerdown, then iOS fires pointercancel when taking over scroll.
    let scrollTopWrites = 0
    const rawDesc = Object.getOwnPropertyDescriptor(h.dom.window.Element.prototype, 'scrollTop')
    let backingTop = scroller.scrollTop
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => backingTop,
      set: (v: number) => {
        scrollTopWrites++
        backingTop = v
        rawDesc?.set?.call(scroller, v)
      },
    })

    await h.act(async () => {
      scroller.dispatchEvent(new h.dom.window.Event('touchstart', { bubbles: true }))
      scroller.dispatchEvent(new h.dom.window.MouseEvent('pointerdown', { bubbles: true }))
      h.dom.window.dispatchEvent(new h.dom.window.Event('pointercancel', { bubbles: true }))
    })

    // Arrival while touch is held must NOT write scrollTop under the finger.
    scrollTopWrites = 0
    items.push({ key: 'm20', html: 'new arrival while finger held' })
    h.rowSimpleHeights.set('m20', 120)
    await h.act(async () => render())
    assert.equal(scrollTopWrites, 0, 'live arrival while touch is held must not write scrollTop')

    // Even after >500ms with finger still held (after pointercancel), scrolling up must move modelTop!
    const topBeforeUp = h.readModelTop()
    await h.act(async () => {
      await new Promise(resolve => setTimeout(resolve, 550))
      backingTop -= 120
      scroller.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: true }))
    })
    assert.equal(h.readModelTop(), topBeforeUp - 120, 'held touch after pointercancel must remain attributed past 500ms')
    await h.act(async () => {
      scroller.dispatchEvent(new h.dom.window.Event('touchend', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 300))
    })
    assert.equal(listRef.current!.isAtTail(), false)

    // 2. Shrink bottom rows below the off-tail reader so tailTop drops below modelTop,
    //    then scroll UP by 20px: modelTop must decrease by 20px (no jump-clamp to tailTop).
    h.rowSimpleHeights.set('m19', 20)
    h.rowSimpleHeights.set('m20', 20)
    await h.fireRowResize('m19')
    await h.fireRowResize('m20')
    const topAfterShrink = h.readModelTop()
    await h.act(async () => {
      noteReaderWheel(scroller)
      backingTop -= 20
      scroller.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: true }))
    })
    assert.equal(
      h.readModelTop(),
      topAfterShrink - 20,
      'upward scroll after below-viewport shrink must move smoothly by -20px without clamping to shrunk tailTop',
    )
  } finally {
    await h.cleanup(root)
  }
})

test('a downward HUD wheel at the native limit follows a shortened chat without a scroll event', async () => {
  const h = await setupStraddleDomHarness()
  const { scrollFleetChatWheel } = await import('../src/overlays/fleet-hud-wheel')
  const root = h.createRoot(document.getElementById('root')!)
  const listRef = h.createRef<{ scrollToTail: () => void }>()
  const items = [...Array.from({ length: 12 }, (_, i) => ({ key: `m${i}` })), { key: '__status__' }]
  const followChanges: boolean[] = []
  try {
    for (const item of items) h.rowSimpleHeights.set(item.key, 120)
    h.rowSimpleHeights.set('__status__', 30)
    h.setItems(items)
    await h.act(async () => root.render(h.createElement(h.MessageList, {
      ref: listRef,
      items,
      resetKey: 'clamped-hud-wheel',
      renderItem: (item: { key: string }) => h.createElement('div', null, item.key),
      onTailModeChange: (following: boolean) => followChanges.push(following),
    })))
    await h.act(async () => listRef.current!.scrollToTail())

    const scroller = document.querySelector<HTMLElement>('.fleet-chat-log-anchored')!
    const nativeMax = () => scroller.scrollHeight - scroller.clientHeight
    let nativeTop = scroller.scrollTop
    let nativeWrites = 0
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => nativeTop,
      set: (top: number) => {
        nativeWrites++
        nativeTop = Math.max(0, Math.min(top, nativeMax()))
      },
    })
    const hudWheel = (deltaX: number, deltaY: number) => h.act(async () => {
      scrollFleetChatWheel(scroller, new h.dom.window.WheelEvent('wheel', { deltaX, deltaY }), 'chat')
    })
    assert.equal(scroller.hasAttribute('data-chat-tail-pinned'), true)
    await hudWheel(0, -80)
    await h.act(async () => {
      scroller.dispatchEvent(new h.dom.window.Event('scroll'))
      await new Promise(resolve => setTimeout(resolve, 300))
    })
    assert.equal(scroller.hasAttribute('data-chat-tail-pinned'), false)

    const parkedTop = h.readModelTop()
    h.rowSimpleHeights.set('m10', 40)
    h.rowSimpleHeights.set('m11', 40)
    await h.fireRowResize('m10')
    await h.fireRowResize('m11')
    const status = scroller.querySelector<HTMLElement>('[data-chat-item-key="__status__"]')!
    assert.equal(h.readModelTop(), parkedTop, 'idle contraction preserves the reading position')
    assert.equal(status.getBoundingClientRect().bottom, h.VIEWPORT_H - 80)
    assert.equal(scroller.scrollTop, nativeMax(), 'the shortened list is at its native limit')

    await hudWheel(140, 20)
    assert.equal(h.readModelTop(), parkedTop, 'a horizontal pan cannot recover the tail')

    h.rowSimpleHeights.set('__status__', 150)
    await hudWheel(0, 180)
    assert.equal(h.readModelTop(), parkedTop, 'live growth before its observer report invalidates the old tail')
    assert.equal(scroller.hasAttribute('data-chat-tail-pinned'), false)
    h.rowSimpleHeights.set('__status__', 30)

    const clampedNativeTop = scroller.scrollTop
    const writesBeforePush = nativeWrites
    const changesBeforePush = followChanges.length
    await hudWheel(0, 180)
    assert.equal(nativeWrites, writesBeforePush + 1, 'only the wheel adapter may attempt a native write')
    assert.equal(scroller.scrollTop, clampedNativeTop, 'the downward wheel did not move the native scroller')
    assert.equal(scroller.hasAttribute('data-chat-tail-pinned'), true, 'the clamped wheel still re-engages follow')
    assert.equal(status.getBoundingClientRect().bottom, h.VIEWPORT_H)

    await h.act(async () => scroller.dispatchEvent(new h.dom.window.Event('scroll')))
    assert.deepEqual(followChanges.slice(changesBeforePush), [true], 'a same-position scroll cannot reapply the wheel')
    assert.equal(status.getBoundingClientRect().bottom, h.VIEWPORT_H)
  } finally {
    await h.cleanup(root)
  }
})

// The footer looked too tall, but it was blank space: a row near the end
// folded while the chat was scrolled up, and nothing below it was left to fill
// the panel.
async function mountCollapsibleChat(h: Awaited<ReturnType<typeof setupStraddleDomHarness>>, scrolledUp: number) {
  const { isChatRowAction } = await import('../src/shapes/chatControlTouch.mjs')
  const root = h.createRoot(document.getElementById('root')!)
  const listRef = h.createRef<{ scrollToTail: () => void }>()
  const items = [...Array.from({ length: 12 }, (_, i) => ({ key: `m${i}` })), { key: '__status__' }]
  for (const item of items) h.rowSimpleHeights.set(item.key, 120)
  h.rowSimpleHeights.set('m11', 500)
  h.rowSimpleHeights.set('__status__', 30)
  h.setItems(items)
  await h.act(async () => root.render(h.createElement(h.MessageList, {
    ref: listRef,
    items,
    resetKey: 'reader-collapse',
    isRowAction: isChatRowAction,
    renderItem: (item: { key: string }) => h.createElement('button', { className: 'semantic-operation-collapse' }, item.key),
  })))
  await h.act(async () => listRef.current!.scrollToTail())
  const scroller = document.querySelector<HTMLElement>('.fleet-chat-log-anchored')!
  await h.act(async () => {
    noteReaderWheel(scroller)
    scroller.scrollTop -= scrolledUp
    scroller.dispatchEvent(new h.dom.window.Event('scroll'))
    await new Promise(resolve => setTimeout(resolve, 300))
  })
  assert.equal(scroller.hasAttribute('data-chat-tail-pinned'), false, 'the reader has left the bottom')
  return {
    root,
    scroller,
    gap: () => h.VIEWPORT_H - document.querySelector('[data-chat-item-key="__status__"]')!.getBoundingClientRect().bottom,
    collapse: async (key: string, height: number) => {
      const button = document.querySelector(`[data-chat-item-key="${key}"] button`)!
      await h.act(async () => {
        button.dispatchEvent(new h.dom.window.MouseEvent('pointerdown', { bubbles: true }))
        button.dispatchEvent(new h.dom.window.MouseEvent('pointerup', { bubbles: true }))
      })
      h.rowSimpleHeights.set(key, height)
      await h.fireRowResize(key)
    },
  }
}

for (const [name, height] of [['a large', 40], ['a small', 340]] as const) {
  test(`collapsing the last card while scrolled up leaves no gap below the last line: ${name} fold`, async () => {
    const h = await setupStraddleDomHarness()
    const chat = await mountCollapsibleChat(h, 100)
    try {
      await chat.collapse('m11', height)
      assert.equal(chat.gap(), 0, 'the last line sits on the bottom of the panel')
      assert.equal(chat.scroller.hasAttribute('data-chat-tail-pinned'), true, 'the last line is in view, so the chat follows again')
    } finally {
      await h.cleanup(chat.root)
    }
  })
}

for (const timing of ['before', 'together', 'after', 'scrolled'] as const) {
  test(`closing work at the bottom follows the answer unless the reader moved (${timing})`, async () => {
    const h = await setupStraddleDomHarness()
    const root = h.createRoot(document.getElementById('root')!)
    const history = Array.from({ length: 12 }, (_, i) => ({ key: 'line' + i }))
    h.rowSimpleHeights.set('answer', 39)
    const render = async (open: boolean, answer: boolean) => {
      h.rowSimpleHeights.set('work', open ? 320 : 52)
      const items = [...history, { key: 'work', html: String(open) }, ...(answer ? [{ key: 'answer' }] : [])]
      h.setItems(items)
      await h.act(async () => root.render(h.createElement(h.MessageList, {
        items, resetKey: 'work-at-bottom', isRowAction: () => true,
        renderItem: (item: { key: string }) => item.key === 'work'
          ? h.createElement('button', { 'data-follow-on-collapse': '', 'aria-expanded': open }, 'Worked')
          : item.key,
      })))
    }
    try {
      await render(false, false)
      const scroller = document.querySelector<HTMLElement>('.fleet-chat-log-anchored')!
      const toggle = () => h.act(async () => { scroller.querySelector('button')!.click() })
      const following = () => scroller.hasAttribute('data-chat-tail-pinned')
      const initial = h.readModelTop()
      assert.ok(following())
      await toggle()
      await render(true, false)
      assert.equal(h.readModelTop(), initial, 'the open header stays under the hand')
      assert.equal(following(), false)
      if (timing === 'before') await render(true, true)
      if (timing === 'scrolled') await h.act(async () => {
        noteReaderWheel(scroller)
        scroller.scrollTop -= 30
        scroller.dispatchEvent(new h.dom.window.Event('scroll'))
      })
      const reading = h.readModelTop()
      await toggle()
      await render(false, timing !== 'after')
      if (timing === 'after') await render(false, true)
      if (timing === 'scrolled') {
        assert.equal(reading, initial - 30)
        assert.equal(h.readModelTop(), reading)
        assert.equal(following(), false)
      } else {
        assert.equal(h.readModelTop(), initial + 39)
        assert.ok(following())
      }
    } finally {
      await h.cleanup(root)
    }
  })
}

test('folding a card taller than the drawn rows draws the ones above it before the paint', async () => {
  const h = await setupStraddleDomHarness()
  const root = h.createRoot(document.getElementById('root')!)
  const listRef = h.createRef<{ scrollToTail: () => void }>()
  const items = Array.from({ length: 13 }, (_, i) => ({ key: `m${i}` }))
  for (const item of items) h.rowSimpleHeights.set(item.key, 120)
  h.rowSimpleHeights.set('m11', 3000)
  h.setItems(items)
  await h.act(async () => root.render(h.createElement(h.MessageList, {
    ref: listRef, items, resetKey: 'tall-fold', renderItem: (item: { key: string }) => item.key,
  })))
  await h.act(async () => listRef.current!.scrollToTail())
  const drawn = () => [...document.querySelectorAll('[data-chat-item-key]')].map(row => row.getAttribute('data-chat-item-key'))
  try {
    assert.deepEqual(drawn(), ['m11', 'm12'], 'the card fills everything that is drawn')
    let before: (string | null)[] = []
    await h.act(async () => {
      h.rowSimpleHeights.set('m11', 40)
      // The browser paints as soon as the size report returns.
      h.reportRowResize('m11')
      before = drawn()
    })
    const top = document.querySelector(`[data-chat-item-key="${before[0]}"]`)!.getBoundingClientRect().top
    assert.ok(top <= 0, `the first drawn row starts ${top} px down the panel`)
    assert.equal(document.querySelector('[data-chat-item-key="m12"]')!.getBoundingClientRect().bottom, h.VIEWPORT_H)
    assert.deepEqual(h.watchedDuringReport(), [], 'a row is not watched from inside the size report')
    await h.act(async () => { await new Promise(resolve => setTimeout(resolve, 40)) })
    assert.deepEqual(drawn().filter(key => !h.isWatched(key!)), [], 'and every drawn row is watched after it')
  } finally {
    await h.cleanup(root)
  }
})

test('collapsing a card with the last line still below the panel holds the reader\'s place', async () => {
  const h = await setupStraddleDomHarness()
  const chat = await mountCollapsibleChat(h, 500)
  try {
    const top = h.readModelTop()
    await chat.collapse('m11', 440)
    assert.equal(h.readModelTop(), top)
    assert.ok(chat.gap() < 0, 'the last line is below the panel')
    assert.equal(chat.scroller.hasAttribute('data-chat-tail-pinned'), false)
  } finally {
    await h.cleanup(chat.root)
  }
})

for (const redrawOnReturn of [false, true]) test(`live activity due to auto-fold waits for a scrolled-up reader, then folds together${redrawOnReturn ? ' in a redraw' : ''}`, async () => {
  const h = await setupStraddleDomHarness()
  const { renderActivityGroup } = await import('../src/fleet/activity-render.mjs')
  const root = h.createRoot(document.getElementById('root')!)
  const expandedRowsRef = { current: new Set<string>() }
  const ctx = {
    agentLabel: (id: string) => id, getNickClass: () => '', getAgents: () => [], getTasks: () => [],
    renderMarkdown: (text: string) => text, highlightSyntax: (text: string) => text, langFromFilePath: () => '',
  }
  const live = Date.now()
  const card = (agent: string, foldId: string, extra: object[] = []) => renderActivityGroup([
    ...extra,
    { from: agent, _isText: true, _dbId: `${agent}-text`, _text: Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n'), _liveActivityReceivedAt: live },
  ], ctx, { proseFoldId: foldId })
  const postProcess = (s: string) => s
  const editor = {}
  let semanticRenderCtx = { viewerIsHuman: true }
  const render = (pinned: boolean, firstCard: string) => h.act(async () => {
    root.render(h.createElement('div', {
      className: 'fleet-chat-log fleet-chat-log-anchored',
      'data-chat-tail-pinned': pinned ? '' : undefined,
    }, [firstCard, card('b', 'db2')].map((html, i) => h.createElement(h.ChatMessageRow, {
      key: i, html, postProcess, itemKey: `row-${i}`, expandedRowsRef,
      semanticRenderCtx, hostShapeId: 'shape:chat-1',
      semanticOperationPageSize: 10, activityAutoFoldSeconds: 1, editor,
    }))))
  })
  const collapsed = () => [...document.querySelectorAll('.activity-prose-fold')].map(el => el.classList.contains('collapsed'))
  const buttons = () => document.querySelectorAll('.activity-fold-keep-open').length
  try {
    await render(false, card('a', 'db1'))
    assert.deepEqual(collapsed(), [false, false])
    await h.act(async () => { await new Promise(resolve => setTimeout(resolve, 1200)) })
    assert.deepEqual(collapsed(), [false, false], 'nothing folds under the reader when the time is up')
    assert.equal(buttons(), 2, 'the button beside the text stays, so the text does not wrap again')
    const count = document.querySelector<HTMLElement>('.activity-fold-keep-open > span')!
    assert.equal(count.style.visibility, 'hidden', 'the finished countdown is blank but keeps its width')

    // Older history joins the first group: new content, new first event.
    const older = { from: 'a', _isText: true, _dbId: 'a-older', _text: 'older' }
    await render(false, card('a', 'db0', [older]))
    assert.deepEqual(collapsed(), [false, false], 'a redraw after the deadline does not fold it either')

    if (redrawOnReturn) semanticRenderCtx = { viewerIsHuman: true }
    await render(true, card('a', 'db0', [older]))
    await h.act(async () => {})
    assert.deepEqual(collapsed(), [true, true], 'both fold as soon as the chat follows again')
    await render(false, card('a', 'db0', [older, { ...older, _dbId: 'a-older-2' }]))
    assert.deepEqual(collapsed(), [true, true], 'a folded card stays folded')
  } finally {
    await h.cleanup(root)
  }
})

// An ordinary message is mostly text with no paragraph elements around it:
// lines in one text node, broken by the odd table or image. Growth out of
// sight above the reader's line must not move that line.
for (const zoom of [1, 0.75]) test(`a long ordinary message holds the reader's line when it grows out of sight, zoom ${zoom}`, async () => {
  const LINE = 20
  const h = await setupStraddleDomHarness(zoom)
  // Lay text out as pre-wrap does: one line per newline, stacked in its block.
  h.dom.window.Range.prototype.getBoundingClientRect = function (this: Range) {
    const node = this.startContainer as Text
    const block = node.parentElement!.closest('[data-block-id]')
    const box = block?.getBoundingClientRect()
    if (!box?.height) return { top: 0, bottom: 0, height: 0 } as DOMRect
    const lineOf = (offset: number) => node.data.slice(0, offset).split('\n').length - 1
    const top = box.top + lineOf(this.startOffset) * LINE * zoom
    const bottom = box.top + (lineOf(Math.max(this.startOffset, this.endOffset - 1)) + 1) * LINE * zoom
    return { top, bottom, height: bottom - top } as DOMRect
  }
  const root = h.createRoot(document.getElementById('root')!)
  const listRef = h.createRef<{ scrollToTail: () => void }>()
  const lines = (name: string, n: number) => Array.from({ length: n }, (_, i) => `${name} line ${i}, ${i * 7} rows`)
  let intro = lines('intro', 10), body = lines('body', 60), imageHeight = LINE, version = 0
  h.rowSimpleHeights.set('last', 900)
  const render = () => {
    const blocks = [{ id: 'intro', height: intro.length * LINE }, { id: 'image', height: imageHeight }, { id: 'body', height: body.length * LINE }]
    for (const b of blocks) h.blockHeights.set(b.id, b.height)
    const html = `<div class="chat-line"><span>10:24 PM V${++version}</span> <span data-block-id="intro">${intro.join('\n')}</span>`
      + `<img data-block-id="image"><span data-block-id="body">${body.join('\n')}</span></div>`
    const items = [{ key: 'before' }, { key: 'message', html, blocks }, { key: 'last' }]
    h.setItems(items)
    root.render(h.createElement(h.MessageList, {
      ref: listRef, items, resetKey: 'ordinary-message',
      renderItem: (item: { key: string; html?: string }) => h.createElement('div', {
        className: 'message-root', dangerouslySetInnerHTML: { __html: item.html ?? item.key },
      }),
    }))
  }
  const y = (line: string) => h.paintedCssY('[data-block-id="body"]') + body.indexOf(line) * LINE
  const near = (actual: number, expected: number, message: string) => assert.ok(Math.abs(actual - expected) <= 0.5, `${message}: ${actual}, not ${expected}`)
  try {
    await h.act(async () => render())
    await h.act(async () => listRef.current!.scrollToTail())
    await h.fireRowResize('message')
    const scroller = document.querySelector('.fleet-chat-log-anchored') as HTMLElement
    // before 100, intro 200, image 20: body starts at 320. Stop 5px into its line 20.
    const edge = body[20], later = body[35]
    await h.act(async () => {
      noteReaderWheel(scroller)
      scroller.scrollTop += 320 + 20 * LINE + 5 - h.readModelTop()
      scroller.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 300))
    })
    near(y(edge), -5, 'the reader stops inside the message')

    imageHeight = 320
    h.blockHeights.set('image', imageHeight)
    await h.fireRowResize('message')
    near(y(edge), -5, 'an image loads out of sight above')

    intro = [...lines('added', 6), ...intro]
    await h.act(async () => render())
    near(y(edge), -5, 'the sender adds lines at the start')

    body = [...body.slice(0, 5), 'a line in the middle', 'and another', ...body.slice(5, 50), 'the end, rewritten']
    await h.act(async () => render())
    near(y(edge), -5, 'the sender edits above and below the reader at once')

    // The line at the edge is itself rewritten, so a later one is the guide.
    body = ['one more', ...body.map(line => line === edge ? 'the edge line, rewritten at length' : line)]
    await h.act(async () => render())
    near(y(later), 15 * LINE - 5, 'text further down holds when the line at the edge was rewritten')

    // The edge falls in the space under the image, where there is no text.
    await h.act(async () => {
      noteReaderWheel(scroller)
      scroller.scrollTop += h.paintedCssY('[data-block-id="image"]') + 40
      scroller.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 300))
    })
    const firstY = y(body[0])
    assert.ok(firstY > 0, 'the text starts below the edge')
    intro = [...lines('more', 4), ...intro]
    await h.act(async () => render())
    near(y(body[0]), firstY, 'the next line is the guide when the edge falls between blocks')

    // Growth on screen pushes what is below it down, and nothing above moves.
    const at = body.indexOf(later), above = body[at - 3], aboveY = y(above)
    body = [...body.slice(0, at), 'new on screen', ...body.slice(at)]
    await h.act(async () => render())
    near(y(above), aboveY, 'growth in view leaves the text above it')

    // A message rewritten from end to end: there is nothing to hold on to.
    const top = h.readModelTop()
    intro = lines('other', 40), body = lines('different', 60)
    await h.act(async () => render())
    near(h.readModelTop(), top, 'with no certain match the list stays where it was')

    // A very short last line at the edge, and an edit that rewrites everything
    // before it but ends with the same word. Holding the end is right: the
    // messages below, which fill the panel, do not move.
    body = [...lines('body', 30), 'Yes.']
    await h.act(async () => render())
    await h.act(async () => {
      noteReaderWheel(scroller)
      scroller.scrollTop += y('Yes.') + 5
      scroller.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 300))
    })
    near(y('Yes.'), -5, 'the reader stops at the last line of the message')
    const below = () => h.paintedCssY('[data-chat-item-key="last"]')
    for (const [what, next] of [
      ['longer', [...lines('rewritten', 45), 'Yes.']],
      ['shorter', [...lines('cut', 12), 'Yes.']],
      ['longer, with the word at the end of another line', [...lines('again', 40), 'He said so too. Yes.']],
    ] as const) {
      const belowY = below()
      body = [...next]
      await h.act(async () => render())
      near(below(), belowY, `what is below holds when the message is rewritten ${what}`)
    }

    // Added after the reader's line, ending with the same word again. The
    // growth is on screen, so the line stays and what follows moves down.
    body = [...lines('body', 30), 'Yes.']
    await h.act(async () => render())
    await h.act(async () => {
      noteReaderWheel(scroller)
      scroller.scrollTop += y('Yes.') + 5
      scroller.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 300))
    })
    body = [...body, ...lines('added after', 6), 'Yes.']
    await h.act(async () => render())
    near(y('Yes.'), -5, 'a short line holds when the sender adds more after it')
  } finally {
    await h.cleanup(root)
  }
})

async function mountPlainChat(h: Awaited<ReturnType<typeof setupStraddleDomHarness>>, resetKey: string) {
  const root = h.createRoot(document.getElementById('root')!)
  const listRef = h.createRef<{ scrollToTail: () => void }>()
  const render = (count: number) => h.act(async () => {
    const items = Array.from({ length: count }, (_, i) => ({ key: `m${i}` }))
    for (const item of items) h.rowSimpleHeights.set(item.key, 120)
    h.setItems(items)
    root.render(h.createElement(h.MessageList, {
      ref: listRef, items, resetKey, renderItem: (item: { key: string }) => h.createElement('div', null, item.key),
    }))
  })
  await render(30)
  await h.act(async () => listRef.current!.scrollToTail())
  const scroller = document.querySelector<HTMLElement>('.fleet-chat-log-anchored')!
  const scrollBy = (step: number) => h.act(async () => {
    noteReaderWheel(scroller)
    scroller.scrollTop += step
    scroller.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: true }))
  })
  return { root, scroller, scrollBy, render }
}

test('a slow scroll moves the words as far as a fast one, by finger or by trackpad', async () => {
  const h = await setupStraddleDomHarness()
  const { scrollFleetChatWheel } = await import('../src/overlays/fleet-hud-wheel')
  const { root, scroller, scrollBy } = await mountPlainChat(h, 'slow-scroll')
  try {
    await scrollBy(-600)
    for (const way of [-1, 1]) {
      const from = h.readModelTop()
      for (let i = 0; i < 20; i++) await scrollBy(way * 0.5)
      assert.equal(h.readModelTop() - from, way * 10, 'by finger, half a pixel at a time')
    }

    // Chrome places a scroller on whole pixels when a script sets it.
    let nativeTop = scroller.scrollTop
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => nativeTop, set: (top: number) => { nativeTop = Math.round(top) } })
    for (const [step, steps] of [[-0.5, 20], [0.5, 20], [-0.3, 30], [0.3, 30]]) {
      const from = h.readModelTop()
      for (let i = 0; i < steps; i++) {
        await h.act(async () => {
          scrollFleetChatWheel(scroller, new h.dom.window.WheelEvent('wheel', { deltaY: step }), 'chat')
          scroller.dispatchEvent(new h.dom.window.Event('scroll'))
        })
      }
      assert.ok(Math.abs(h.readModelTop() - from - step * steps) <= 1, `by trackpad, ${step} px at a time: moved ${h.readModelTop() - from} of ${step * steps}`)
    }
  } finally {
    await h.cleanup(root)
  }
})

test('the scroller goes back to the middle once the reader pauses, never under a finger, and nothing moves', async () => {
  const h = await setupStraddleDomHarness()
  const { ANCHORED_SENSOR_MID } = await import('../src/MessageList.tsx')
  const { root, scroller, scrollBy, render } = await mountPlainChat(h, 'drift')
  const pause = (ms: number) => h.act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })
  const touch = (type: string) => h.act(async () => { scroller.dispatchEvent(new h.dom.window.Event(type, { bubbles: true })) })
  try {
    // Pushing past the oldest message moves the scroller and not the words.
    await touch('touchstart')
    await scrollBy(-60_000)
    const drifted = scroller.scrollTop, words = h.paintedCssY('[data-chat-item-key="m0"]')
    assert.ok(drifted < ANCHORED_SENSOR_MID - 50_000)
    await pause(700)
    assert.equal(scroller.scrollTop, drifted, 'not while a finger rests on it')
    await touch('touchend')
    await pause(700)
    assert.equal(scroller.scrollTop, ANCHORED_SENSOR_MID)
    assert.equal(h.paintedCssY('[data-chat-item-key="m0"]'), words)

    await scrollBy(-60_000)
    await pause(300)
    await scrollBy(-10)
    await pause(300)
    assert.notEqual(scroller.scrollTop, ANCHORED_SENSOR_MID, 'a glide that is still going is left alone')
    await pause(400)
    assert.equal(scroller.scrollTop, ANCHORED_SENSOR_MID)

    // Messages arrive before the pause is over.
    const toTheEnd = () => scroller.scrollHeight - h.VIEWPORT_H - scroller.scrollTop
    for (const [finger, count] of [[false, 35], [true, 40]] as const) {
      if (finger) await touch('touchstart')
      await scrollBy(-60_000)
      await pause(100)
      await render(count)
      if (finger) { await pause(600); await touch('touchend') }
      const [left, at] = [toTheEnd(), h.paintedCssY('[data-chat-item-key="m0"]')]
      await pause(700)
      assert.equal(scroller.scrollTop, ANCHORED_SENSOR_MID)
      assert.deepEqual([toTheEnd(), h.paintedCssY('[data-chat-item-key="m0"]')], [left, at], `${count} messages, ${finger ? 'a finger resting' : 'no finger'}`)
    }
  } finally {
    await h.cleanup(root)
  }
})
