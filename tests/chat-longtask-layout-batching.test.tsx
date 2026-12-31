/**
 * Regression & layout-read-count contracts for the Browser Hot Spots top 3:
 *   1. FleetChatShape.place (101s) — closed folds mount zero React roots, zero
 *      ResizeObservers, zero scroll listeners, and trigger zero layout reads;
 *      open folds batch reads per scroller in one rAF with zero offsetParent
 *      reads and skip offscreen folds.
 *   2. MessageList.reconcileRowHeights (83s) — commit measurements run
 *      strictly before DOM writes (no read-after-write thrash), and
 *      ResizeObserver uses borderBoxSize directly while skipping no-op initial
 *      observations.
 *   3. MessageList.tailTop (68s) — last-row flow geometry is cached across
 *      repeated reads in a commit, during scroll, and across unchanged
 *      re-renders, and .fleet-chat-log-anchored isolates layout via CSS
 *      containment.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import postcss from 'postcss'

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
const ROWS = 60

test('.fleet-chat-log-anchored isolates layout invalidation with contain: size layout style', () => {
  const css = readFileSync(new URL('../src/MessageList.css', import.meta.url), 'utf8')
  const root = postcss.parse(css)
  let contain = ''
  root.walkRules(rule => {
    if (rule.parent?.type === 'atrule') return
    if (!rule.selectors.includes('.fleet-chat-log-anchored')) return
    rule.walkDecls('contain', decl => { contain = decl.value })
  })
  assert.equal(contain, 'size layout style')
})

test('closed folds incur zero layout reads and zero ResizeObservers; opening one fold batches placement once per scroller', async () => {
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

  const activeObservers = new Set<{ els: Set<Element> }>()
  class TrackingResizeObserver {
    els = new Set<Element>()
    cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb
      activeObservers.add(this)
    }
    observe(el: Element) { this.els.add(el) }
    unobserve(el: Element) { this.els.delete(el) }
    disconnect() { this.els.clear(); activeObservers.delete(this) }
  }

  const rafQueue: FrameRequestCallback[] = []
  let rafId = 0
  const flushRaf = () => {
    const batch = rafQueue.splice(0)
    for (const cb of batch) cb(Date.now())
  }

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: dom.window.MouseEvent,
    Blob: dom.window.Blob,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: TrackingResizeObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) => { rafQueue.push(cb); return ++rafId },
    cancelAnimationFrame: () => {},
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
    if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref()
    return timer
  }) as typeof setInterval
  const RealBroadcastChannel = globalThis.BroadcastChannel
  if (RealBroadcastChannel) {
    globalThis.BroadcastChannel = class extends RealBroadcastChannel {
      constructor(name: string) {
        super(name)
        if (typeof (this as { unref?: () => void }).unref === 'function') (this as { unref: () => void }).unref()
      }
    }
  }

  let offsetParentReads = 0
  let scrollerRectReads = 0
  let shellRectReads = 0
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() {
      offsetParentReads++
      return document.body
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.classList?.contains('fleet-chat-log') ? VIEWPORT_H : 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.classList?.contains('semantic-operation-collapse') ? 20 : 0 },
  })
  Object.defineProperty(dom.window.Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: Element) {
      if (this.classList?.contains('fleet-chat-log')) {
        scrollerRectReads++
        return { x: 0, y: 0, top: 0, left: 0, bottom: VIEWPORT_H, right: 400, width: 400, height: VIEWPORT_H, toJSON: () => ({}) }
      }
      if (this.classList?.contains('fold-collapse-shell')) {
        shellRectReads++
        const open = !this.parentElement?.classList.contains('collapsed')
        const h = open ? 900 : 0
        return { x: 0, y: -100, top: -100, left: 0, bottom: -100 + h, right: 400, width: 400, height: h, toJSON: () => ({}) }
      }
      if (this.classList?.contains('semantic-operation-collapse')) {
        return { x: 0, y: 0, top: 0, left: 0, bottom: 52, right: 20, width: 20, height: 52, toJSON: () => ({}) }
      }
      return { x: 0, y: 0, top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, toJSON: () => ({}) }
    },
  })

  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  // FleetChatShape starts voice on import. Finish its first initialization
  // while this window is open, before the test can tear it down.
  const { initVoice } = await import('../src/voice.mjs')
  await initVoice()
  const { ChatMessageRow } = await import('../src/shapes/FleetChatShape.tsx')

  const foldsHtml = Array.from({ length: 20 }, (_, i) => (
    `<div class="activity-prose-fold fold-collapsible collapsed" data-fold-id="f${i}">`
    + `<div class="semantic-operation-expanded-shell fold-collapse-shell" data-fold-kind="activity-prose"></div>`
    + `<button type="button" class="activity-header" aria-expanded="false">Header ${i}</button>`
    + `<div class="activity-detail">Body ${i}</div>`
    + `</div>`
  )).join('')

  const host = document.getElementById('root')!
  const root = createRoot(host)
  const expandedRowsRef = { current: new Set<string>() }
  const RowComponent = ChatMessageRow as unknown as React.ComponentType<Record<string, unknown>>
  await act(async () => {
    root.render(
      createElement(
        'div',
        { className: 'fleet-chat-log fleet-chat-log-anchored' },
        createElement(RowComponent, {
          html: foldsHtml,
          postProcess: (s: string) => s,
          itemKey: 'row-folds',
          expandedRowsRef,
          semanticRenderCtx: {},
          hostShapeId: 'shape:chat-1',
          semanticOperationPageSize: 10,
          activityAutoFoldSeconds: 0,
          editor: {},
        }),
      ),
    )
  })
  flushRaf()

  const buttons = host.querySelectorAll('.semantic-operation-collapse')
  assert.equal(buttons.length, 20, 'every fold mounts its native collapse button')
  assert.equal(activeObservers.size, 0, 'closed folds allocate zero ResizeObservers')
  assert.equal(offsetParentReads, 0, 'closed folds never read offsetParent')
  assert.equal(scrollerRectReads, 0, 'closed folds never read scroller rect')
  assert.equal(shellRectReads, 0, 'closed folds never read shell rect')

  // Scrolling while all 20 folds are closed performs zero layout reads.
  const scroller = host.querySelector('.fleet-chat-log') as HTMLElement
  scroller.dispatchEvent(new dom.window.Event('scroll'))
  flushRaf()
  assert.equal(offsetParentReads + scrollerRectReads + shellRectReads, 0, 'scrolling with closed folds reads zero geometry')

  // Opening 1 fold activates one shared observer and positions only that fold.
  const firstHeader = host.querySelector('.activity-header') as HTMLButtonElement
  firstHeader.click()
  assert.equal(activeObservers.size, 1, 'opening a fold activates one shared scroller ResizeObserver')
  flushRaf()
  assert.equal(offsetParentReads, 0, 'placing open fold never reads offsetParent')
  assert.equal(scrollerRectReads, 1, 'scroller rect read once for the open fold')
  assert.equal(shellRectReads, 1, 'only the 1 open shell is measured, not the 19 closed ones')
  const firstBtn = buttons[0] as HTMLButtonElement
  assert.equal(firstBtn.style.top, '390px', 'open fold control centers in viewport')

  // Closing the fold tears down the observer and stops scroll-time layout reads.
  firstBtn.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true }))
  assert.equal(activeObservers.size, 0, 'closing the last open fold tears down ResizeObserver')
  scrollerRectReads = 0
  shellRectReads = 0
  scroller.dispatchEvent(new dom.window.Event('scroll'))
  flushRaf()
  assert.equal(scrollerRectReads + shellRectReads, 0, 'scrolling after close performs zero geometry reads')

  await act(async () => { root.unmount() })
  dom.window.close()
})

test('MessageList batches reads before writes, caches tailTop, skips no-op ResizeObserver callbacks, and avoids scroll-down layout reads', async () => {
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

  let rowObserverCb: ResizeObserverCallback | null = null
  const observedRows = new Set<Element>()
  class ControlledResizeObserver {
    cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) { this.cb = cb }
    observe(el: Element) {
      if (el.hasAttribute('data-chat-item-key')) {
        rowObserverCb = this.cb
        observedRows.add(el)
      }
    }
    unobserve(el: Element) { observedRows.delete(el) }
    disconnect() { observedRows.clear() }
  }

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Event: dom.window.Event,
    Blob: dom.window.Blob,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: ControlledResizeObserver,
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
    if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref()
    return timer
  }) as typeof setInterval
  const RealBroadcastChannel = globalThis.BroadcastChannel
  if (RealBroadcastChannel) {
    globalThis.BroadcastChannel = class extends RealBroadcastChannel {
      constructor(name: string) {
        super(name)
        if (typeof (this as { unref?: () => void }).unref === 'function') (this as { unref: () => void }).unref()
      }
    }
  }

  let keys = Array.from({ length: ROWS }, (_, i) => `m${i}`)
  const html = new Map<string, string>(keys.map(k => [k, `msg ${k}`]))
  const realHeights = new Map<string, number>(keys.map(k => [k, ROW_H]))
  const buildItems = () => keys.map(key => ({ key, html: html.get(key)! }))

  const ops: string[] = []
  let rowRectReads = 0
  let offsetTopReads = 0
  let scrollHeightReads = 0
  let recording = false

  Object.defineProperty(dom.window.Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: Element) {
      const key = this.getAttribute?.('data-chat-item-key')
      if (key) {
        rowRectReads++
        if (recording) ops.push(`READ:rect:${key}`)
      }
      const h = realHeights.get(key ?? '') ?? 0
      return { x: 0, y: 0, top: 0, left: 0, bottom: h, right: 400, width: 400, height: h, toJSON: () => ({}) }
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.classList?.contains('fleet-chat-log-anchored') ? VIEWPORT_H : 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.classList?.contains('fleet-chat-log-anchored')) return 0
      scrollHeightReads++
      const sensor = this.querySelector<HTMLElement>('.fleet-chat-scroll-sensor')
      return Number.parseFloat(sensor?.style.height || '0') || 0
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) { return realHeights.get(this.getAttribute?.('data-chat-item-key') ?? '') ?? 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      const key = this.getAttribute?.('data-chat-item-key') ?? ''
      if (key) {
        offsetTopReads++
        if (recording) ops.push(`READ:offsetTop:${key}`)
      }
      const at = keys.indexOf(key)
      let top = 0
      for (let i = 0; i < at; i++) top += realHeights.get(keys[i]) ?? 0
      return top
    },
  })

  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement, createRef } = React
  const { createRoot } = await import('react-dom/client')
  const { MessageList } = await import('../src/MessageList.tsx')

  const root = createRoot(document.getElementById('root')!)
  const listRef = createRef<{ scrollToTail: () => void; isAtTail: () => boolean }>()
  const ListComponent = MessageList as unknown as React.ComponentType<Record<string, unknown>>
  const render = () => root.render(createElement(ListComponent, {
    ref: listRef,
    items: buildItems(),
    resetKey: 'perf-batch',
    renderItem: (item: { key: string, html: string }) => createElement('div', null, item.html),
    onStartReached: () => false,
  }))
  await act(async () => render())
  await act(async () => { listRef.current.scrollToTail() })

  const scroller = document.querySelector('.fleet-chat-log-anchored') as HTMLElement
  const sensor = document.querySelector('.fleet-chat-scroll-sensor') as HTMLElement
  const slice = document.querySelector('.fleet-chat-anchored-slice') as HTMLElement

  // Instrument sensor.style.height and slice.style.transform writes to verify
  // no layout reads follow DOM writes inside the same commit.
  const heightDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(sensor.style), 'height')
  if (heightDesc?.set) {
    Object.defineProperty(sensor.style, 'height', {
      configurable: true,
      get() { return heightDesc.get!.call(this) },
      set(v: string) {
        if (recording) ops.push('WRITE:sensorHeight')
        heightDesc.set!.call(this, v)
      },
    })
  }
  const transformDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(slice.style), 'transform')
  if (transformDesc?.set) {
    Object.defineProperty(slice.style, 'transform', {
      configurable: true,
      get() { return transformDesc.get!.call(this) },
      set(v: string) {
        if (recording) ops.push('WRITE:sliceTransform')
        transformDesc.set!.call(this, v)
      },
    })
  }

  // 1. Unchanged re-render: zero row rect reads and zero tailTop offsetTop reads.
  rowRectReads = 0
  offsetTopReads = 0
  await act(async () => render())
  assert.equal(rowRectReads, 0, 'unchanged re-render measures zero rows')
  assert.equal(offsetTopReads, 0, 'unchanged re-render hits cached tailTop with zero offsetTop reads')

  // 2. One-item arrival: reads precede writes in the commit, and tailTop reads
  // offsetTop at most once per layout state rather than on every effect.
  const nextKey = `m${ROWS}`
  keys = [...keys, nextKey]
  html.set(nextKey, 'newly arrived message')
  realHeights.set(nextKey, 140)
  rowRectReads = 0
  offsetTopReads = 0
  ops.length = 0
  recording = true
  await act(async () => render())
  recording = false

  assert.equal(rowRectReads, 1, 'arrival measures only the single new row')
  assert.ok(offsetTopReads <= 2, `arrival should read offsetTop at most once per render pass, got ${offsetTopReads}`)
  // Check that within the initial arrival commit, all reads precede the first write.
  const firstWrite = ops.findIndex(op => op.startsWith('WRITE:'))
  const firstRead = ops.findIndex(op => op.startsWith('READ:'))
  assert.ok(firstRead >= 0 && firstWrite > firstRead, `expected reads before writes, got ${JSON.stringify(ops)}`)
  assert.equal(listRef.current.isAtTail(), true, 'still pinned at tail after arrival')

  // 3. ResizeObserver no-op initial observation (borderBoxSize matches recorded height):
  // zero getBoundingClientRect reads and zero offsetTop reads.
  const lastEl = document.querySelector(`[data-chat-item-key="${nextKey}"]`) as HTMLElement
  assert.ok(rowObserverCb && lastEl)
  rowRectReads = 0
  offsetTopReads = 0
  await act(async () => {
    rowObserverCb!([{ target: lastEl, borderBoxSize: [{ blockSize: 140, inlineSize: 400 }] } as unknown as ResizeObserverEntry], {} as ResizeObserver)
  })
  assert.equal(rowRectReads, 0, 'no-op ResizeObserver observation reads zero rects')
  assert.equal(offsetTopReads, 0, 'no-op ResizeObserver observation reads zero offsetTop')

  // 4. ResizeObserver real height growth uses borderBoxSize without calling getBoundingClientRect.
  realHeights.set(nextKey, 260)
  rowRectReads = 0
  offsetTopReads = 0
  await act(async () => {
    rowObserverCb!([{ target: lastEl, borderBoxSize: [{ blockSize: 260, inlineSize: 400 }] } as unknown as ResizeObserverEntry], {} as ResizeObserver)
  })
  assert.equal(rowRectReads, 0, 'ResizeObserver growth uses borderBoxSize without forcing getBoundingClientRect')
  // 1 read in the observer callback + at most 1 read if the growth shifted topSpacerHeight/visibleItems on re-render.
  assert.ok(offsetTopReads <= 2, `ResizeObserver growth reads offsetTop at most once per layout state, got ${offsetTopReads}`)
  assert.equal(listRef.current.isAtTail(), true, 'tail stays pinned after ResizeObserver growth')

  // 5. Scrolling down within the rendered window reads zero offsetTop and zero scrollHeight.
  // First scroll up slightly so we have room to scroll down.
  const startScrollTop = scroller.scrollTop
  await act(async () => {
    scroller.scrollTop = startScrollTop - 80
    scroller.dispatchEvent(new dom.window.Event('scroll'))
  })
  offsetTopReads = 0
  scrollHeightReads = 0
  await act(async () => {
    scroller.scrollTop = startScrollTop - 40
    scroller.dispatchEvent(new dom.window.Event('scroll'))
  })
  assert.equal(offsetTopReads, 0, 'downward scroll within rendered window hits cached tailTop')
  assert.equal(scrollHeightReads, 0, 'downward scroll skips upward-clamp scrollHeight read')

  await act(async () => { root.unmount() })
  dom.window.close()
})

test('MessageList keeps trailing __status__ flush across arrivals, in-place growth, ResizeObserver oscillation, and bottom scroll without snap-back', async () => {
  const { JSDOM } = await import('jsdom')
  // A visible tab: jsdom reports document.hidden unless it pretends to paint.
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://tlda.test/?project=testing', pretendToBeVisual: true })
  const PADDING_Y = 4
  const realHeights = new Map<string, number>()
  let rowObserverCb: ResizeObserverCallback | null = null

  class TailResizeObserver {
    cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) { this.cb = cb }
    observe(target: Element) {
      if ((target as HTMLElement).hasAttribute?.('data-chat-item-key')) rowObserverCb = this.cb
    }
    unobserve() {}
    disconnect() {}
  }

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: dom.window.MouseEvent,
    ResizeObserver: TailResizeObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'getComputedStyle', {
    configurable: true,
    value: (el: Element) => {
      const base = dom.window.getComputedStyle(el)
      if (el.classList?.contains('fleet-chat-log')) {
        return new Proxy(base, {
          get(target, prop) {
            if (prop === 'paddingTop' || prop === 'paddingBottom') return `${PADDING_Y}px`
            return Reflect.get(target, prop)
          },
        })
      }
      return base
    },
  })

  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.classList?.contains('fleet-chat-log') ? VIEWPORT_H + PADDING_Y * 2 : 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      const key = this.getAttribute?.('data-chat-item-key')
      if (key) return realHeights.get(key) ?? 80
      if (this.classList?.contains('fleet-chat-log')) return VIEWPORT_H + PADDING_Y * 2
      return 0
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      const key = this.getAttribute?.('data-chat-item-key')
      if (!key) return 0
      const slice = this.parentElement
      if (!slice) return 0
      let top = 0
      for (const child of Array.from(slice.children) as HTMLElement[]) {
        if (child === this) return top
        const childKey = child.getAttribute('data-chat-item-key')
        if (childKey) top += realHeights.get(childKey) ?? 80
        else top += Number.parseFloat(child.style.height || '0') || 0
      }
      return top
    },
  })
  Object.defineProperty(dom.window.Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: Element) {
      const key = this.getAttribute?.('data-chat-item-key')
      if (key) {
        const h = realHeights.get(key) ?? 80
        return { x: 0, y: 0, top: 0, left: 0, bottom: h, right: 400, width: 400, height: h, toJSON: () => ({}) }
      }
      if (this.classList?.contains('fleet-chat-log')) {
        return { x: 0, y: 0, top: 0, left: 0, bottom: VIEWPORT_H + PADDING_Y * 2, right: 400, width: 400, height: VIEWPORT_H + PADDING_Y * 2, toJSON: () => ({}) }
      }
      return { x: 0, y: 0, top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, toJSON: () => ({}) }
    },
  })

  const React = await import('react')
  const { act } = React
  const { createRoot } = await import('react-dom/client')
  const { MessageList } = await import('../src/MessageList.tsx')

  const keys: string[] = []
  const htmlByKey = new Map<string, string>()
  for (let i = 0; i < 18; i++) {
    const k = `m${i}`
    keys.push(k)
    htmlByKey.set(k, `message ${i}`)
    realHeights.set(k, 80)
  }
  keys.push('__status__')
  htmlByKey.set('__status__', 'status')
  realHeights.set('__status__', 28)

  const listRef: { current: any } = { current: null }
  const root = createRoot(dom.window.document.getElementById('root')!)
  const render = () => {
    const items = keys.map(k => ({ key: k, html: htmlByKey.get(k) || '', ...(k === '__status__' ? { _status: true } : {}) }))
    root.render(
      React.createElement(MessageList, {
        ref: listRef,
        items,
        resetKey: 'tail-pin',
        renderItem: (item: any) => React.createElement('div', null, item.html),
      }),
    )
  }

  await act(async () => render())
  const scroller = dom.window.document.querySelector('.fleet-chat-log-anchored') as HTMLDivElement
  const slice = dom.window.document.querySelector('.fleet-chat-anchored-slice') as HTMLDivElement
  assert.ok(scroller && slice)

  const parseTranslateY = (transform: string) => {
    const m = /translateY\((-?[\d.]+)px\)/.exec(transform || '')
    return m ? Number(m[1]) : Number.NaN
  }
  const assertStatusFlush = (label: string) => {
    const statusEl = dom.window.document.querySelector('[data-chat-item-key="__status__"]') as HTMLElement
    assert.ok(statusEl, `${label}: __status__ must be mounted`)
    const ty = parseTranslateY(slice.style.transform)
    assert.ok(Number.isFinite(ty), `${label}: slice transform must be finite (${slice.style.transform})`)
    const visualBottom = (ty - scroller.scrollTop) + statusEl.offsetTop + statusEl.offsetHeight
    assert.ok(
      Math.abs(visualBottom - VIEWPORT_H) <= 1,
      `${label}: __status__ bottom must sit flush at ${VIEWPORT_H}px, got ${visualBottom}px (ty=${ty}, scrollTop=${scroller.scrollTop}, offsetTop=${statusEl.offsetTop}, offsetHeight=${statusEl.offsetHeight})`,
    )
  }

  assertStatusFlush('initial mount at tail')

  // 1. In-place growth of the activity card right above __status__ (+36px).
  htmlByKey.set('m17', 'activity card grew with schedule line')
  realHeights.set('m17', 116)
  await act(async () => render())
  assertStatusFlush('after in-place growth above __status__')

  // 2. Simultaneous new item arrival + existing row growth in the same commit.
  keys.splice(keys.length - 1, 0, 'm18')
  htmlByKey.set('m18', 'arrived item')
  realHeights.set('m18', 124)
  htmlByKey.set('m17', 'activity card grew again')
  realHeights.set('m17', 142)
  await act(async () => render())
  assertStatusFlush('after simultaneous arrival + in-place growth')

  // 3. ResizeObserver shrinks then regrows __status__ (empty <-> thinking oscillation).
  const statusEl = dom.window.document.querySelector('[data-chat-item-key="__status__"]') as HTMLElement
  assert.ok(rowObserverCb && statusEl)
  realHeights.set('__status__', 22)
  await act(async () => {
    rowObserverCb!([{ target: statusEl, borderBoxSize: [{ blockSize: 22, inlineSize: 400 }] } as unknown as ResizeObserverEntry], {} as ResizeObserver)
  })
  assertStatusFlush('after __status__ shrinks')
  realHeights.set('__status__', 40)
  await act(async () => {
    rowObserverCb!([{ target: statusEl, borderBoxSize: [{ blockSize: 40, inlineSize: 400 }] } as unknown as ResizeObserverEntry], {} as ResizeObserver)
  })
  assertStatusFlush('after __status__ grows to 40px')

  // 4. Scrolling down past a stale sensorMax reconciles live tailTop() and does not snap back.
  realHeights.set('__status__', 56)
  const prevScrollTop = scroller.scrollTop
  await act(async () => {
    scroller.scrollTop = prevScrollTop + 16
    scroller.dispatchEvent(new dom.window.Event('scroll'))
  })
  assertStatusFlush('after scrolling down past stale sensorMax')

  await act(async () => render())
  assertStatusFlush('after subsequent re-render (no 1s snap-back)')

  await act(async () => { root.unmount() })
  dom.window.close()
})
