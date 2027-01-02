/**
 * Regression tests for MessageList bottom-scroll measurement and down-arrow
 * (`onAtBottomChange`) synchronization:
 *   1. Unfolding / acted growth at the bottom disengages follow AND reports
 *      `onAtBottomChange(false)` so the down-arrow appears; scrolling down reaches
 *      the true bottom.
 *   2. Off-tail row growth (both commit-time item updates like streaming/activity
 *      groups and async ResizeObserver growth) while within `tailEps` reports
 *      `onAtBottomChange(false)` and extends the scroll sensor cleanly.
 *   3. Bottom status row (`__status__`, ThinkingStatus) height growth updates
 *      `tailTop()`, sensor extent, `onAtBottomChange(false)` when off-tail, and
 *      stays pinned when following.
 *   4. `scrollToTail()` and `isAtTail()` always measure live DOM flow geometry
 *      and never stop short on a stale `lastRowBoxCacheRef`.
 *   5. Viewport shrink (e.g. composer growing taller) while slightly off-tail
 *      reports `onAtBottomChange(false)`.
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { isChatRowAction } from '../src/shapes/chatControlTouch.mjs'

// The reader's wheel moved the list: recorded the way CanvasClipPanel records a
// wheel it routes into the list, so the scroll that follows is the reader's.
const noteReaderWheel = (el: Element) => (el as HTMLElement & { __tldaNoteWheelIntent?: (deltaY: number, deltaMode: number, deltaX?: number) => void }).__tldaNoteWheelIntent?.(0, 0, 0)

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
    return nextLoad(url, context)
  },
})

const ROW_H = 100
const INITIAL_STATUS_H = 24
const ROWS = 30

async function setupAnchoredHarness(options: { reportLastRow?: boolean, replySpace?: { key: string, height: number }, style?: React.CSSProperties, onScrollAnomaly?: (what: string, data: Record<string, unknown>) => void } = {}) {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })

  let viewportH = 600
  let rowObserverCb: ResizeObserverCallback | null = null
  let scrollerObserverCb: ResizeObserverCallback | null = null
  const observedRows = new Set<Element>()

  class ControlledResizeObserver {
    cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) { this.cb = cb }
    observe(el: Element) {
      if (el.hasAttribute('data-chat-item-key')) {
        rowObserverCb = this.cb
        observedRows.add(el)
      } else if (el.classList?.contains('fleet-chat-log-anchored')) {
        scrollerObserverCb = this.cb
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
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: dom.window.MouseEvent,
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

  const keys = [...Array.from({ length: ROWS }, (_, i) => `m${i}`), '__status__']
  const html = new Map<string, string>(keys.map(k => [k, k === '__status__' ? '' : `msg ${k}`]))
  const realHeights = new Map<string, number>(keys.map(k => [k, k === '__status__' ? INITIAL_STATUS_H : ROW_H]))
  const buildItems = () => keys.map(key => (
    key === '__status__'
      ? { key, html: '', _status: true }
      : { key, html: html.get(key)! }
  ))

  Object.defineProperty(dom.window.Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: Element) {
      const key = this.getAttribute?.('data-chat-item-key')
      if (key) {
        const h = realHeights.get(key) ?? 0
        return { x: 0, y: 0, top: 0, left: 0, bottom: h, right: 400, width: 400, height: h, toJSON: () => ({}) }
      }
      if (this.classList?.contains('fleet-chat-log-anchored')) {
        return { x: 0, y: 0, top: 0, left: 0, bottom: viewportH, right: 400, width: 400, height: viewportH, toJSON: () => ({}) }
      }
      return { x: 0, y: 0, top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, toJSON: () => ({}) }
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.classList?.contains('fleet-chat-log-anchored') ? viewportH : 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.classList?.contains('fleet-chat-log-anchored')) return 0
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
      const slice = this.closest('.fleet-chat-anchored-slice')
      const topSpacer = slice?.querySelector<HTMLElement>('[data-anchor-spacer="top"]')
      let top = Number.parseFloat(topSpacer?.style.height || '0') || 0
      const rendered = Array.from(slice?.querySelectorAll<HTMLElement>('[data-chat-item-key]') ?? [])
      for (const node of rendered) {
        if (node === this) return top
        const k = node.getAttribute('data-chat-item-key') ?? ''
        top += realHeights.get(k) ?? 0
      }
      return top
    },
  })

  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement, createRef } = React
  const { createRoot } = await import('react-dom/client')
  const { MessageList } = await import('../src/MessageList.tsx')

  const atBottomEvents: boolean[] = []
  let latestAtBottom = true
  const tailModeEvents: boolean[] = []
  let latestTailMode = true

  const root = createRoot(document.getElementById('root')!)
  const listRef = createRef<{ scrollToTail: () => void; isAtTail: () => boolean }>()
  const ListComponent = MessageList as unknown as React.ComponentType<Record<string, unknown>>

  const render = () => root.render(createElement(ListComponent, {
    ref: listRef,
    ...options,
    items: buildItems(),
    resetKey: 'bottom-measurement',
    isRowAction: isChatRowAction,
    onAtBottomChange: (atBottom: boolean) => {
      latestAtBottom = atBottom
      atBottomEvents.push(atBottom)
    },
    onTailModeChange: (following: boolean) => {
      latestTailMode = following
      tailModeEvents.push(following)
    },
    renderItem: (item: { key: string, html: string, _status?: boolean }) => (
      item._status
        ? createElement('div', { className: 'thinking-status-stub' }, 'status')
        : createElement('div', null,
          createElement('span', null, item.html),
          createElement('button', { type: 'button', className: 'reasoning-expand' }, 'show all'),
          createElement('button', { type: 'button', className: 'activity-header' }, 'activity'))
    ),
    onStartReached: () => false,
  }))

  await act(async () => render())
  await act(async () => { listRef.current!.scrollToTail() })

  const scroller = document.querySelector('.fleet-chat-log-anchored') as HTMLElement
  const sensor = document.querySelector('.fleet-chat-scroll-sensor') as HTMLElement
  const slice = document.querySelector('.fleet-chat-anchored-slice') as HTMLElement

  const getSliceTranslateY = () => {
    const match = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(slice.style.transform || '')
    return match ? Number.parseFloat(match[1]) : Number.NaN
  }

  const getSensorHeight = () => Number.parseFloat(sensor.style.height || '0') || 0

  const fireRowResize = async (key: string, nextHeight: number) => {
    realHeights.set(key, nextHeight)
    const rowEl = document.querySelector(`[data-chat-item-key="${key}"]`) as HTMLElement
    assert.ok(rowObserverCb && rowEl, `row ${key} should be mounted and observed`)
    await act(async () => {
      rowObserverCb!([{ target: rowEl, borderBoxSize: [{ blockSize: nextHeight, inlineSize: 400 }] } as unknown as ResizeObserverEntry], {} as ResizeObserver)
    })
  }

  const fireViewportResize = async (nextHeight: number) => {
    viewportH = nextHeight
    assert.ok(scrollerObserverCb, 'scroller ResizeObserver should be registered')
    await act(async () => {
      scrollerObserverCb!([{
        target: scroller,
        contentBoxSize: [{ blockSize: nextHeight, inlineSize: 400 }],
        borderBoxSize: [{ blockSize: nextHeight, inlineSize: 400 }],
        contentRect: { height: nextHeight, width: 400 },
      } as unknown as ResizeObserverEntry], {} as ResizeObserver)
    })
  }

  const scrollByDelta = async (delta: number) => {
    await act(async () => {
      noteReaderWheel(scroller)
      scroller.scrollTop = scroller.scrollTop + delta
      scroller.dispatchEvent(new dom.window.Event('scroll'))
    })
  }

  const cleanup = async () => {
    await act(async () => { root.unmount() })
    dom.window.close()
  }

  return {
    dom,
    act,
    keys,
    html,
    realHeights,
    listRef,
    scroller,
    sensor,
    slice,
    render,
    fireRowResize,
    fireViewportResize,
    scrollByDelta,
    getSliceTranslateY,
    getSensorHeight,
    getLatestAtBottom: () => latestAtBottom,
    getLatestTailMode: () => latestTailMode,
    atBottomEvents,
    tailModeEvents,
    cleanup,
  }
}

for (const [action, selector, event, follows] of [
  ['a text press', 'span', 'pointerdown', true],
  ['an activity header press', '.activity-header', 'pointerdown', true],
  ['opening a fold by keyboard', '.reasoning-expand', 'click', false],
] as const) {
  test(`${action} followed by row growth ${follows ? 'keeps following' : 'holds the row in place'}`, async () => {
    const h = await setupAnchoredHarness()
    try {
      const target = document.querySelector(`[data-chat-item-key="m29"] ${selector}`)
      assert.ok(target)
      const before = h.getSliceTranslateY()
      await h.act(async () => {
        target.dispatchEvent(new h.dom.window.MouseEvent(event, { bubbles: true, detail: 0 }))
        if (event === 'pointerdown') target.dispatchEvent(new h.dom.window.MouseEvent('pointerup', { bubbles: true }))
      })
      await h.fireRowResize('m29', 203)
      assert.equal(h.getLatestTailMode(), follows)
      assert.equal(h.listRef.current!.isAtTail(), follows)
      assert.equal(h.getSliceTranslateY(), follows ? before - 103 : before)
    } finally {
      await h.cleanup()
    }
  })
}

test('Roomy reports leaving the last row without changing the scroll or saved-tail tolerance', async () => {
  const h = await setupAnchoredHarness({ reportLastRow: true })
  try {
    await h.scrollByDelta(-1)
    assert.equal(h.getLatestAtBottom(), true)
    await h.scrollByDelta(-29)
    assert.equal(h.getLatestAtBottom(), false)
    assert.equal(h.listRef.current!.isAtTail(), true)
    await h.scrollByDelta(30)
    assert.equal(h.getLatestAtBottom(), true)
  } finally {
    await h.cleanup()
  }
})

test('Roomy ignores empty reply space and reports a row when it grows below the reader', async () => {
  const h = await setupAnchoredHarness({ reportLastRow: true, replySpace: { key: 'm29', height: 150 } })
  try {
    await h.scrollByDelta(-70)
    assert.equal(h.getLatestAtBottom(), true)
    assert.equal(h.listRef.current!.isAtTail(), false)
    await h.fireRowResize('__status__', 100)
    assert.equal(h.getLatestAtBottom(), false)
    await h.scrollByDelta(70)
    assert.equal(h.getLatestAtBottom(), true)
  } finally {
    await h.cleanup()
  }
})

test('Roomy leaves follow on a short upward drag, but shows the arrow only for clipped content', async () => {
  const style = { paddingBottom: '40px', '--chat-end-clearance': '36px' }
  const h = await setupAnchoredHarness({ reportLastRow: true, style })
  try {
    await h.scrollByDelta(-30)
    assert.equal(h.getLatestAtBottom(), true)
    const reading = h.getSliceTranslateY()
    await h.fireRowResize('__status__', INITIAL_STATUS_H + 20)
    assert.equal(h.getSliceTranslateY(), reading)
    assert.equal(h.getLatestAtBottom(), false)
    assert.equal(h.listRef.current!.isAtTail(), false)
  } finally {
    await h.cleanup()
  }
})

test('Roomy counts the resting gap once and only scrolls by the excess when the reply outgrows it', async () => {
  const style = { paddingBottom: '40px', '--chat-end-clearance': '36px' }
  const h = await setupAnchoredHarness({ reportLastRow: true, replySpace: { key: 'm29', height: 168 }, style })
  try {
    const question = h.getSliceTranslateY()
    await h.fireRowResize('__status__', 127)
    assert.equal(h.getSliceTranslateY(), question)
    await h.fireRowResize('__status__', 144)
    assert.equal(h.getSliceTranslateY(), question - 12)
    assert.equal(h.getLatestAtBottom(), true)
  } finally {
    await h.cleanup()
  }
})

test('unfolding a card at the bottom fires onAtBottomChange(false) and extends sensor so scrolling reaches the true bottom', async () => {
  const h = await setupAnchoredHarness()
  try {
    assert.equal(h.listRef.current!.isAtTail(), true)
    assert.equal(h.getLatestAtBottom(), true)
    const sensorBefore = h.getSensorHeight()

    // User clicks an ordinary fold control inside the bottom message row.
    const row29 = document.querySelector('[data-chat-item-key="m29"] .reasoning-expand') as HTMLElement
    assert.ok(row29)
    await h.act(async () => {
      row29.dispatchEvent(new h.dom.window.MouseEvent('pointerdown', { bubbles: true }))
    })

    // The card unfolds by +320px (100 -> 420) via ResizeObserver.
    await h.fireRowResize('m29', 420)

    assert.equal(h.getLatestTailMode(), false, 'acted growth past panel disengages tail follow')
    assert.equal(h.listRef.current!.isAtTail(), false, 'reader is now off the bottom after unfolding')
    assert.equal(h.getLatestAtBottom(), false, 'onAtBottomChange(false) must fire so the down-arrow appears')
    assert.equal(h.getSensorHeight(), sensorBefore + 320, 'sensor extent grows by the full unfold height')

    // Scrolling down by the unfolded amount reaches the true bottom and hides the down-arrow.
    await h.scrollByDelta(320)
    assert.equal(h.listRef.current!.isAtTail(), true, 'scrolling down reaches the true bottom')
    assert.equal(h.getLatestAtBottom(), true, 'onAtBottomChange(true) fires upon returning to bottom')
  } finally {
    await h.cleanup()
  }
})

test('off-tail row growth (commit-time update and ResizeObserver) while within tailEps fires onAtBottomChange(false) and extends sensor', async () => {
  const h = await setupAnchoredHarness()
  try {
    // Scroll up 20px: past departEps (1px) so follow turns off after settle,
    // but still inside tailEps (40px) so atBottom starts as true.
    await h.scrollByDelta(-20)
    await new Promise(resolve => setTimeout(resolve, 320))
    assert.equal(h.getLatestTailMode(), false, 'departure settled after 250ms')
    assert.equal(h.getLatestAtBottom(), true, '20px up is still within 40px tailEps')

    // 1. Commit-time growth on an existing row key (streaming/activity group appending lines).
    const sensorBeforeCommit = h.getSensorHeight()
    h.html.set('m29', 'msg m29 with 300px more activity output')
    h.realHeights.set('m29', 400)
    await h.act(async () => h.render())

    assert.equal(h.listRef.current!.isAtTail(), false, 'row growth pushed tail 320px below reader')
    assert.equal(h.getLatestAtBottom(), false, 'commit-time off-tail growth must fire onAtBottomChange(false)')
    assert.equal(h.getSensorHeight(), sensorBeforeCommit + 300, 'sensor extends by commit-time growth')

    // Scroll back to 20px above the new bottom (still off-tail? wait: downward scroll into tailEps re-engages follow).
    // Scroll to bottom, then up 20px again to test the ResizeObserver off-tail path.
    await h.scrollByDelta(320)
    assert.equal(h.getLatestAtBottom(), true)
    await h.scrollByDelta(-20)
    await new Promise(resolve => setTimeout(resolve, 320))
    assert.equal(h.getLatestTailMode(), false)
    assert.equal(h.getLatestAtBottom(), true)

    // 2. Async ResizeObserver growth on an existing row while off-tail.
    const sensorBeforeRo = h.getSensorHeight()
    await h.fireRowResize('m28', 360)

    assert.equal(h.listRef.current!.isAtTail(), false)
    assert.equal(h.getLatestAtBottom(), false, 'ResizeObserver off-tail growth must fire onAtBottomChange(false)')
    assert.equal(h.getSensorHeight(), sensorBeforeRo + 260, 'sensor extends by ResizeObserver growth')

    await h.scrollByDelta(280)
    assert.equal(h.listRef.current!.isAtTail(), true)
    assert.equal(h.getLatestAtBottom(), true)
  } finally {
    await h.cleanup()
  }
})

test('bottom ThinkingStatus (__status__) row growth updates tailTop, sensor extent, onAtBottomChange, and scrollToTail', async () => {
  const h = await setupAnchoredHarness()
  try {
    const translateBefore = h.getSliceTranslateY()
    // 1. While following, __status__ grows from 24px to 120px (+96px).
    await h.fireRowResize('__status__', 120)
    assert.equal(h.listRef.current!.isAtTail(), true, 'still pinned to bottom when __status__ grows while following')
    assert.equal(h.getLatestAtBottom(), true)
    assert.equal(h.getSliceTranslateY(), translateBefore - 96, 'slice shifts up by +96px to keep __status__ bottom on panel bottom')

    // 2. Scroll up 20px and let departure settle (atBottom still true inside 40px tailEps).
    await h.scrollByDelta(-20)
    await new Promise(resolve => setTimeout(resolve, 320))
    assert.equal(h.getLatestTailMode(), false)
    assert.equal(h.getLatestAtBottom(), true)

    // __status__ grows again (+140px, e.g. suggestion chips appearing).
    const sensorBefore = h.getSensorHeight()
    await h.fireRowResize('__status__', 260)
    assert.equal(h.listRef.current!.isAtTail(), false, '__status__ growth moved tail 160px below reader')
    assert.equal(h.getLatestAtBottom(), false, '__status__ growth while off-tail fires onAtBottomChange(false)')
    assert.equal(h.getSensorHeight(), sensorBefore + 140, 'sensor extends by __status__ growth')

    // scrollToTail lands on the exact new bottom.
    await h.act(async () => { h.listRef.current!.scrollToTail() })
    assert.equal(h.listRef.current!.isAtTail(), true)
    assert.equal(h.getLatestAtBottom(), true)
  } finally {
    await h.cleanup()
  }
})

test('scrollToTail() and isAtTail() bypass stale lastRowBoxCacheRef when DOM grows before ResizeObserver fires', async () => {
  const h = await setupAnchoredHarness()
  try {
    // Warm the last-row box cache via an unchanged re-render.
    await h.act(async () => h.render())
    assert.equal(h.listRef.current!.isAtTail(), true)
    const translateBefore = h.getSliceTranslateY()

    // Mutate DOM row heights directly WITHOUT firing ResizeObserver yet
    // (simulates ChatMessageRow useEffect fold restore or ThinkingStatus render
    // happening before goToTail's rAF step runs).
    h.realHeights.set('m29', 480) // +380px
    h.realHeights.set('__status__', 110) // +86px

    // isAtTail() must read live DOM and report false, not hit the stale cache.
    assert.equal(h.listRef.current!.isAtTail(), false, 'isAtTail() must not trust stale lastRowBoxCacheRef')

    // scrollToTail() must jump all the way to the true live bottom (+466px).
    await h.act(async () => { h.listRef.current!.scrollToTail() })
    assert.equal(h.listRef.current!.isAtTail(), true, 'scrollToTail() lands on true live bottom')
    assert.equal(h.getLatestAtBottom(), true)
    assert.equal(
      h.getSliceTranslateY(),
      translateBefore - 466,
      'slice transform reflects live +466px DOM growth rather than stopping short on stale cache',
    )
  } finally {
    await h.cleanup()
  }
})

test('viewport shrink while slightly off-tail fires onAtBottomChange(false)', async () => {
  const h = await setupAnchoredHarness()
  try {
    // Scroll up 20px and settle departure (still within 40px tailEps, so atBottom is true).
    await h.scrollByDelta(-20)
    await new Promise(resolve => setTimeout(resolve, 320))
    assert.equal(h.getLatestTailMode(), false)
    assert.equal(h.getLatestAtBottom(), true)

    // Composer grows taller by 100px -> chat viewport shrinks from 600px to 500px.
    // Tail is now 120px below modelTop (> 40px tailEps).
    await h.fireViewportResize(500)
    assert.equal(h.listRef.current!.isAtTail(), false, 'shrinking viewport pushed tail past reader')
    assert.equal(h.getLatestAtBottom(), false, 'viewport shrink must fire onAtBottomChange(false)')
  } finally {
    await h.cleanup()
  }
})

// What an iPad's log shows: 1 to 18 ms after a downward wheel at the very end,
// Safari glides the list up 291px and leaves it there. Following survived the
// first 250ms and was then let go, as if the reader had scrolled up.
const wheelIntent = (el: Element, deltaY: number) => (el as HTMLElement & { __tldaNoteWheelIntent?: (deltaY: number, deltaMode: number, deltaX?: number) => void }).__tldaNoteWheelIntent?.(deltaY, 0, 0)
const settle = (h: Awaited<ReturnType<typeof setupAnchoredHarness>>) => h.act(async () => { await new Promise(resolve => setTimeout(resolve, 320)) })
type Harness = Awaited<ReturnType<typeof setupAnchoredHarness>>
const nativeScroll = (h: Harness, delta: number) => h.act(async () => {
  h.scroller.scrollTop += delta
  h.scroller.dispatchEvent(new h.dom.window.Event('scroll'))
})

test('Safari taking the list up while the wheel turns down does not leave the bottom', async () => {
  const held: string[] = []
  const h = await setupAnchoredHarness({ onScrollAnomaly: what => { held.push(what) } })
  try {
    const onScreen = () => h.getSliceTranslateY() - h.scroller.scrollTop
    const resting = onScreen()
    for (let push = 0; push < 3; push++) {
      wheelIntent(h.scroller, 153)
      for (const step of [-25, -60, -90, -70, -46]) {
        await nativeScroll(h, step)
        assert.equal(onScreen(), resting, 'the newest message stays where it was')
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      await settle(h)
      assert.equal(h.getLatestTailMode(), true)
      assert.equal(h.listRef.current!.isAtTail(), true)
      assert.equal(h.getSensorHeight(), h.scroller.scrollTop + 600, 'the scroll area ends where Safari left the list')
    }
    // A reply that grows during the glide is followed too.
    wheelIntent(h.scroller, 153)
    await nativeScroll(h, -25)
    await h.fireRowResize('m29', ROW_H + 80)
    await nativeScroll(h, -60)
    await settle(h)
    assert.equal(h.listRef.current!.isAtTail(), true)
    assert.equal(onScreen(), resting - 80)
    assert.deepEqual(held, Array(4).fill('bottom-rebound-held'), 'each glide is logged once')
  } finally {
    await h.cleanup()
  }
})

for (const [by, act] of [
  ['a wheel up', (h: Harness) => wheelIntent(h.scroller, -40)],
  ['a key', (h: Harness) => h.scroller.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }))],
  ['a finger', (h: Harness) => h.scroller.dispatchEvent(new h.dom.window.Event('touchstart', { bubbles: true }))],
  ['a held pointer, as on the scrollbar', (h: Harness) => h.scroller.dispatchEvent(new h.dom.window.MouseEvent('pointerdown', { bubbles: true }))],
] as const) {
  test(`${by} right after a push down still leaves the bottom`, async () => {
    const h = await setupAnchoredHarness()
    try {
      wheelIntent(h.scroller, 153)
      await nativeScroll(h, -25)
      assert.equal(h.getLatestTailMode(), true)
      await new Promise(resolve => setTimeout(resolve, 5))
      await h.act(async () => { act(h) })
      await nativeScroll(h, -60)
      await nativeScroll(h, -60)
      await settle(h)
      assert.equal(h.getLatestTailMode(), false)
      assert.equal(h.listRef.current!.isAtTail(), false)
    } finally {
      await h.cleanup()
    }
  })
}
