/**
 * Regression & behavior tests for the 3-state, drag-only, soft-feathered
 * top-left unread-sender rail (`FleetUnreadAgentRailView` + state machine + CSS).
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

test('unread rail state machine transitions cleanly across folded, compact, enlarged, drag-complete, and empty', async () => {
  const {
    INITIAL_UNREAD_RAIL_STATE,
    expandUnreadRailToCompact,
    enlargeUnreadRail,
    foldUnreadRail,
    finishUnreadRailDrag,
    resetUnreadRailIfEmpty,
  } = await import('../src/shapes/fleet-unread-agent-rail.ts')

  assert.deepEqual(INITIAL_UNREAD_RAIL_STATE, { mode: 'folded', restingMode: 'folded' })

  const compact = expandUnreadRailToCompact(INITIAL_UNREAD_RAIL_STATE)
  assert.deepEqual(compact, { mode: 'compact', restingMode: 'compact' })

  // Enlarging from compact remembers compact as restingMode and returns there after drag.
  const enlargedFromCompact = enlargeUnreadRail(compact)
  assert.deepEqual(enlargedFromCompact, { mode: 'enlarged', restingMode: 'compact' })
  assert.deepEqual(finishUnreadRailDrag(enlargedFromCompact), { mode: 'compact', restingMode: 'compact' })

  // Enlarging from folded remembers folded as restingMode and returns there after drag.
  const enlargedFromFolded = enlargeUnreadRail(INITIAL_UNREAD_RAIL_STATE)
  assert.deepEqual(enlargedFromFolded, { mode: 'enlarged', restingMode: 'folded' })
  assert.deepEqual(finishUnreadRailDrag(enlargedFromFolded), { mode: 'folded', restingMode: 'folded' })

  // Dragging in compact keeps compact open.
  assert.deepEqual(finishUnreadRailDrag(compact), compact)

  // Folding resets restingMode to folded.
  assert.deepEqual(foldUnreadRail(), { mode: 'folded', restingMode: 'folded' })

  // Emptying rows resets to folded default; non-empty leaves state intact.
  assert.deepEqual(resetUnreadRailIfEmpty(enlargedFromCompact, 2), enlargedFromCompact)
  assert.deepEqual(resetUnreadRailIfEmpty(enlargedFromCompact, 0), INITIAL_UNREAD_RAIL_STATE)
})

test('FleetUnreadAgentRailView starts folded, toggles 3 states, enforces drag-only names, holds order while interacting, and hides when empty', async () => {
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
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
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

  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { FleetUnreadAgentRailView } = await import('../src/shapes/FleetChatShape.tsx')
  const { getUnreadAgentRailRows } = await import('../src/shapes/fleet-unread-agent-rail.ts')

  const makeAgents = (tsA: number, tsB: number) => [
    { id: 'fleet:alpha', friendly_name: 'alpha-agent', status: 'idle', _ts: tsA },
    { id: 'fleet:beta', friendly_name: 'beta-agent', status: 'idle', _ts: tsB },
  ]
  const unreadCounts = { 'fleet:alpha': 2, 'fleet:beta': 1 }
  let rows = getUnreadAgentRailRows(makeAgents(2000, 1000), unreadCounts)
  assert.deepEqual(rows.map(r => r.exactName), ['alpha-agent', 'beta-agent'])

  type DragCall = {
    pillType: string
    value: string
    onTap: unknown
    onDragComplete: (() => void) | undefined
  }
  const dragCalls: DragCall[] = []
  const startDrag = (
    _e: React.PointerEvent,
    pillType: 'agent' | 'label',
    value: string,
    _displayName: string,
    _color: string,
    onTap?: (e: PointerEvent) => void,
    onDragComplete?: () => void,
  ) => {
    dragCalls.push({ pillType, value, onTap, onDragComplete })
  }

  const root = createRoot(document.getElementById('root')!)
  const Rail = FleetUnreadAgentRailView as unknown as React.ComponentType<Record<string, unknown>>
  const render = (nextRows = rows, grabbing = false) => root.render(
    createElement('div', { className: 'fleet-chat-shape' },
      createElement(Rail, { rows: nextRows, startDrag, grabbing }),
    ),
  )

  // 1. Folded by default: chip shows unread sender count, agent names are not shown yet.
  await act(async () => render())
  const railEl = () => document.querySelector('.fleet-unread-agent-rail') as HTMLElement | null
  assert.ok(railEl(), 'rail renders when unread senders exist')
  assert.equal(railEl()!.dataset.railMode, 'folded', 'rail starts folded by default')
  assert.equal(document.querySelector('.fleet-unread-rail-count')?.textContent, '2')
  assert.equal(document.querySelectorAll('.fleet-agents-col-name').length, 0, 'folded state hides name rows')

  // 2. Click folded chip -> compact list with Enlarge and Fold controls.
  await act(async () => {
    ;(document.querySelector('[data-rail-action="expand"]') as HTMLButtonElement).click()
  })
  assert.equal(railEl()!.dataset.railMode, 'compact')
  assert.deepEqual(
    Array.from(document.querySelectorAll('.fleet-agents-col-name')).map(el => el.getAttribute('data-agent-name')),
    ['alpha-agent', 'beta-agent'],
  )
  assert.ok(document.querySelector('[data-rail-action="enlarge"]'), 'compact state shows Enlarge control')
  assert.ok(document.querySelector('[data-rail-action="fold"]'), 'compact state shows Fold control')

  // 3. Drag-only on agent names: pointerdown starts drag with NO onTap handler (tap is transparent).
  const firstNameEl = document.querySelector('[data-agent-name="alpha-agent"]') as HTMLElement
  await act(async () => {
    firstNameEl.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true }))
  })
  assert.equal(dragCalls.length, 1)
  assert.equal(dragCalls[0].pillType, 'agent')
  assert.equal(dragCalls[0].value, 'alpha-agent')
  assert.equal(dragCalls[0].onTap, undefined, 'agent names must be drag-only (no tap handler)')

  // 4. Click Enlarge -> enlarged precision-drag state; names hold order while enlarged even if recency flips.
  await act(async () => {
    ;(document.querySelector('[data-rail-action="enlarge"]') as HTMLButtonElement).click()
  })
  assert.equal(railEl()!.dataset.railMode, 'enlarged')
  assert.ok(document.querySelector('[data-rail-action="compact"]'), 'enlarged state shows Compact control')
  assert.ok(document.querySelector('[data-rail-action="fold"]'), 'enlarged state shows Fold control')

  // Flip recency order while enlarged: rendered order must hold steady (UI stillness).
  rows = getUnreadAgentRailRows(makeAgents(1000, 3000), unreadCounts)
  assert.deepEqual(rows.map(r => r.exactName), ['beta-agent', 'alpha-agent'])
  await act(async () => render(rows))
  assert.deepEqual(
    Array.from(document.querySelectorAll('.fleet-agents-col-name')).map(el => el.getAttribute('data-agent-name')),
    ['alpha-agent', 'beta-agent'],
    'enlarged mode holds name order steady while interacting',
  )

  // 5. Completing a drag from enlarged steps back to previous resting state (compact).
  const enlargedNameEl = document.querySelector('[data-agent-name="alpha-agent"]') as HTMLElement
  await act(async () => {
    enlargedNameEl.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true }))
  })
  assert.equal(dragCalls.length, 2)
  assert.equal(dragCalls[1].onTap, undefined, 'enlarged agent names remain drag-only')
  await act(async () => { dragCalls[1].onDragComplete?.() })
  assert.equal(railEl()!.dataset.railMode, 'compact', 'completing drag from enlarged returns to compact resting state')

  // 6. Click Fold -> returns to folded chip.
  await act(async () => {
    ;(document.querySelector('[data-rail-action="fold"]') as HTMLButtonElement).click()
  })
  assert.equal(railEl()!.dataset.railMode, 'folded')

  // 7. Re-open to compact, then clear all unread senders -> rail hides completely and resets to folded.
  await act(async () => {
    ;(document.querySelector('[data-rail-action="expand"]') as HTMLButtonElement).click()
  })
  assert.equal(railEl()!.dataset.railMode, 'compact')
  await act(async () => render([]))
  assert.equal(railEl(), null, 'rail hides completely when 0 unread senders remain')

  // When a new unread arrives later, it starts folded again (reset cleanly).
  await act(async () => render(rows))
  assert.equal(railEl()!.dataset.railMode, 'folded', 'rail resets to folded after emptying')

  await act(async () => { root.unmount() })
  dom.window.close()
})

test('FleetChatShape mounts unread rail in single + multi-chat (drag-only) and CSS uses soft feathered edges + 38px enlarged rows', () => {
  const chatSource = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')

  // Single + multi-chat: FleetChatShape no longer gates FleetUnreadAgentRail on isOnlyOwnedChat
  assert.doesNotMatch(chatSource, /isOnlyOwnedChat\(/, 'unread rail must not be gated to single-chat layouts')
  assert.match(chatSource, /sharedUnreadRailSubs/, 'multi-chat panels share one ref-counted to-me rail subscription')
  // Mount site passes no onSelectAgent (drag-only)
  const mountBlock = chatSource.slice(chatSource.indexOf('<FleetUnreadAgentRail'), chatSource.indexOf('<AnchoredChatList'))
  assert.doesNotMatch(mountBlock, /onSelectAgent/, 'unread rail mount site must not pass a tap-to-filter handler')
  // displayedUnreadSenderIds checks recipients array + isUnreadForMe
  const displayedBlock = chatSource.slice(chatSource.indexOf('const displayedUnreadSenderIds'), chatSource.indexOf('const mountedChatLogRef'))
  assert.match(displayedBlock, /message\.recipients\.includes\(humanId\)/)
  assert.match(displayedBlock, /isUnreadForMe\(message,\s*humanId\)/)

  // CSS contract: feathered ::before backdrop in folded/compact, touch-friendly 38px rows in enlarged
  const root = postcss.parse(css)
  let foundFeatheredBefore = false
  let foundEnlargedRowHeight = false
  root.walkRules((rule) => {
    if (
      rule.selector.includes('[data-rail-mode="folded"]::before')
      && rule.selector.includes('[data-rail-mode="compact"]::before')
    ) {
      let hasBlur = false
      let hasMask = false
      rule.walkDecls((decl) => {
        if (decl.prop === 'backdrop-filter' && decl.value.includes('blur(')) hasBlur = true
        if (decl.prop === 'mask-image' && decl.value.includes('transparent')) hasMask = true
      })
      if (hasBlur && hasMask) foundFeatheredBefore = true
    }
    if (rule.selector === '.fleet-chat-shape .fleet-unread-agent-rail[data-rail-mode="enlarged"] .fleet-agents-col-name') {
      rule.walkDecls('min-height', (decl) => {
        if (decl.value === '38px') foundEnlargedRowHeight = true
      })
    }
  })
  assert.equal(foundFeatheredBefore, true, 'folded and compact modes use feathered soft-edge blur mask on ::before')
  assert.equal(foundEnlargedRowHeight, true, 'enlarged mode gives agent names 38px touch-friendly height')
})
