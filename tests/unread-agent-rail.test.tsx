/**
 * Regression & behavior tests for the 3-state, soft-feathered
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
    nextUnreadRailMode,
    sizeUnreadRail,
    finishUnreadRailDrag,
    resetUnreadRailIfEmpty,
  } = await import('../src/shapes/fleet-unread-agent-rail.ts')

  assert.deepEqual(INITIAL_UNREAD_RAIL_STATE, { mode: 'folded', restingMode: 'folded' })

  const compact = sizeUnreadRail(INITIAL_UNREAD_RAIL_STATE, 'compact')
  assert.deepEqual(compact, { mode: 'compact', restingMode: 'compact' })

  // Enlarging from compact remembers compact as restingMode and returns there after drag.
  const enlargedFromCompact = sizeUnreadRail(compact, 'enlarged')
  assert.deepEqual(enlargedFromCompact, { mode: 'enlarged', restingMode: 'compact' })
  assert.deepEqual(finishUnreadRailDrag(enlargedFromCompact), { mode: 'compact', restingMode: 'compact' })

  // Enlarging from folded remembers folded as restingMode and returns there after drag.
  const enlargedFromFolded = sizeUnreadRail(INITIAL_UNREAD_RAIL_STATE, 'enlarged')
  assert.deepEqual(enlargedFromFolded, { mode: 'enlarged', restingMode: 'folded' })
  assert.deepEqual(finishUnreadRailDrag(enlargedFromFolded), { mode: 'folded', restingMode: 'folded' })

  // Dragging in compact keeps compact open.
  assert.deepEqual(finishUnreadRailDrag(compact), compact)

  // Folding resets restingMode to folded.
  assert.deepEqual(sizeUnreadRail(enlargedFromCompact, 'folded'), { mode: 'folded', restingMode: 'folded' })

  // Pressing Enlarged again keeps the size a drag goes back to.
  assert.deepEqual(sizeUnreadRail(enlargedFromCompact, 'enlarged'), enlargedFromCompact)

  // One spot pressed three times goes through all three sizes and back.
  assert.deepEqual((['folded', 'compact', 'enlarged'] as const).map(nextUnreadRailMode), ['compact', 'enlarged', 'folded'])

  // Emptying rows resets to folded default; non-empty leaves state intact.
  assert.deepEqual(resetUnreadRailIfEmpty(enlargedFromCompact, 2), enlargedFromCompact)
  assert.deepEqual(resetUnreadRailIfEmpty(enlargedFromCompact, 0), INITIAL_UNREAD_RAIL_STATE)
})

test('unread rail visibility mode (single/all/off) and cross-panel displayed-sender deduplication', async () => {
  const {
    clearChatDisplayedUnreadSenders,
    getSharedDisplayedUnreadSenders,
    getUnreadAgentRailRows,
    isOnlyOwnedChat,
    normalizeUnreadRailVisibilityMode,
    setChatDisplayedUnreadSenders,
    shouldShowUnreadRail,
    subscribeDisplayedUnreadSenders,
  } = await import('../src/shapes/fleet-unread-agent-rail.ts')

  assert.equal(normalizeUnreadRailVisibilityMode(undefined), 'single')
  assert.equal(normalizeUnreadRailVisibilityMode('bogus'), 'single')
  assert.equal(normalizeUnreadRailVisibilityMode('single'), 'single')
  assert.equal(normalizeUnreadRailVisibilityMode('all'), 'all')
  assert.equal(normalizeUnreadRailVisibilityMode('off'), 'off')

  const oneChat = [
    { id: 'shape:chat-1', type: 'fleet-chat' },
    { id: 'shape:inbox-1', type: 'fleet-inbox' },
  ]
  const twoChats = [
    { id: 'shape:chat-1', type: 'fleet-chat' },
    { id: 'shape:chat-2', type: 'fleet-chat' },
    { id: 'shape:inbox-1', type: 'fleet-inbox' },
  ]

  assert.equal(isOnlyOwnedChat(oneChat, 'shape:chat-1'), true)
  assert.equal(isOnlyOwnedChat(twoChats, 'shape:chat-1'), false)
  assert.equal(isOnlyOwnedChat(oneChat, 'shape:other'), false)

  // Default 'single': only on single-chat layouts
  assert.equal(shouldShowUnreadRail({ mode: 'single', ownedFleetShapes: oneChat, chatShapeId: 'shape:chat-1' }), true)
  assert.equal(shouldShowUnreadRail({ mode: 'single', ownedFleetShapes: twoChats, chatShapeId: 'shape:chat-1' }), false)
  assert.equal(shouldShowUnreadRail({ mode: 'single', ownedFleetShapes: twoChats, chatShapeId: 'shape:chat-2' }), false)

  // 'all': on every owned chat panel, never on non-owned shapes
  assert.equal(shouldShowUnreadRail({ mode: 'all', ownedFleetShapes: twoChats, chatShapeId: 'shape:chat-1' }), true)
  assert.equal(shouldShowUnreadRail({ mode: 'all', ownedFleetShapes: twoChats, chatShapeId: 'shape:chat-2' }), true)
  assert.equal(shouldShowUnreadRail({ mode: 'all', ownedFleetShapes: twoChats, chatShapeId: 'shape:unowned' }), false)

  // 'off': hidden everywhere
  assert.equal(shouldShowUnreadRail({ mode: 'off', ownedFleetShapes: oneChat, chatShapeId: 'shape:chat-1' }), false)
  assert.equal(shouldShowUnreadRail({ mode: 'off', ownedFleetShapes: twoChats, chatShapeId: 'shape:chat-1' }), false)

  // Cross-panel displayed-sender deduplication: Chat 2 displaying alpha excludes alpha on Chat 1 too.
  let notifications = 0
  const unsub = subscribeDisplayedUnreadSenders(() => { notifications += 1 })
  setChatDisplayedUnreadSenders('shape:chat-1', new Set())
  setChatDisplayedUnreadSenders('shape:chat-2', new Set(['fleet:alpha']))
  assert.equal(notifications, 1)
  assert.deepEqual([...getSharedDisplayedUnreadSenders()], ['fleet:alpha'])

  const agents = [
    { id: 'fleet:alpha', friendly_name: 'alpha-agent', status: 'idle', _ts: 3000 },
    { id: 'fleet:beta', friendly_name: 'beta-agent', status: 'idle', _ts: 2000 },
    { id: 'fleet:delta', friendly_name: 'delta-agent', status: 'idle', _ts: 1000 },
  ]
  const unreadCounts = { 'fleet:alpha': 2, 'fleet:beta': 1, 'fleet:delta': 1 }
  const chat1Rows = getUnreadAgentRailRows(agents, unreadCounts, getSharedDisplayedUnreadSenders())
  const chat2Rows = getUnreadAgentRailRows(agents, unreadCounts, getSharedDisplayedUnreadSenders())
  assert.deepEqual(chat1Rows.map(r => r.exactName), ['beta-agent', 'delta-agent'])
  assert.deepEqual(chat2Rows.map(r => r.exactName), ['beta-agent', 'delta-agent'])

  // Unmounting Chat 2 restores alpha to remaining panels' unread rail.
  clearChatDisplayedUnreadSenders('shape:chat-2')
  assert.equal(notifications, 2)
  assert.deepEqual([...getSharedDisplayedUnreadSenders()], [])
  assert.deepEqual(
    getUnreadAgentRailRows(agents, unreadCounts, getSharedDisplayedUnreadSenders()).map(r => r.exactName),
    ['alpha-agent', 'beta-agent', 'delta-agent'],
  )
  clearChatDisplayedUnreadSenders('shape:chat-1')
  unsub()
})

test('FleetUnreadAgentRailView starts folded, toggles 3 states, moves the chat on a press, holds order while interacting, and leaves a faint dot when empty', async () => {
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
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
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
    onTap: (() => void) | undefined
    onDragComplete: (() => void) | undefined
  }
  const dragCalls: DragCall[] = []
  const selected: string[] = []
  // What the server answers, held back until the test lets it go.
  let answerPeople = (_agents: unknown[]) => {}
  let failPeople = () => {}
  const asked: string[] = []
  const loadPeople = () => { asked.push('people'); return new Promise<unknown[]>((resolve, reject) => { answerPeople = resolve; failPeople = () => reject(new Error('down')) }) }
  const findPeople = async (text: string) => { asked.push(`find ${text}`); return [{ id: 'fleet:zeta', friendly_name: 'zeta-alphabet' }, { id: 'fleet:alpha', friendly_name: 'alpha-agent' }] }
  const startDrag = (
    _e: React.PointerEvent,
    pillType: 'agent' | 'label',
    value: string,
    _displayName: string,
    _color: string,
    onTap?: (e: PointerEvent) => void,
    onDragComplete?: () => void,
  ) => {
    dragCalls.push({ pillType, value, onTap: onTap as (() => void) | undefined, onDragComplete })
  }

  const root = createRoot(document.getElementById('root')!)
  const Rail = FleetUnreadAgentRailView as unknown as React.ComponentType<Record<string, unknown>>
  const render = (nextRows = rows, grabbing = false, roomy = false) => root.render(
    createElement('div', { className: 'fleet-chat-shape' },
      createElement(Rail, { rows: nextRows, startDrag, grabbing, onSelectAgent: (name: string) => selected.push(name), loadPeople, findPeople,
        roomy: roomy ? { agentId: 'fleet:elsewhere', hasOtherUnread: !!nextRows.length, focus: 'discussion',
          agents: [{ id: 'fleet:num2', friendly_name: 'name-2' }, { id: 'fleet:past', friendly_name: 'gone', dead: true },
            { id: 'fleet:elsewhere', friendly_name: 'elsewhere' }] } : undefined }),
    ),
  )

  // 1. Folded by default: chip shows unread sender count, agent names are not shown yet.
  await act(async () => render())
  const railEl = () => document.querySelector('.fleet-unread-agent-rail') as HTMLElement | null
  assert.ok(railEl(), 'rail renders when unread senders exist')
  assert.equal(railEl()!.dataset.railMode, 'folded', 'rail starts folded by default')
  assert.equal(document.querySelector('.fleet-unread-rail-count')?.textContent, '2')
  assert.equal(document.querySelectorAll('.fleet-agents-col-name').length, 0, 'folded state hides name rows')

  // Three presses on "• 3" go through the sizes and back, and every size has the
  // same controls, none of them with a tooltip to cover the names.
  const press = async (action: string) => {
    await act(async () => { (document.querySelector(`[data-rail-action="${action}"]`) as HTMLButtonElement).click() })
  }
  const controls = () => Array.from(document.querySelectorAll('.fleet-unread-rail-header button')).map(el => (el as HTMLElement).dataset.railAction)
  for (const size of ['compact', 'enlarged', 'folded']) {
    await press('next')
    assert.equal(railEl()!.dataset.railMode, size)
    assert.deepEqual(controls(), ['next', 'folded', 'compact', 'enlarged'])
    assert.equal(document.querySelector('[aria-pressed="true"]')?.getAttribute('data-rail-action'), size)
    assert.equal(document.querySelector('.fleet-unread-agent-rail [title]'), null)
  }

  // 2. The compact list.
  await act(async () => {
    ;(document.querySelector('[data-rail-action="compact"]') as HTMLButtonElement).click()
  })
  assert.equal(railEl()!.dataset.railMode, 'compact')
  assert.deepEqual(
    Array.from(document.querySelectorAll('.fleet-agents-col-name')).map(el => el.getAttribute('data-agent-name')),
    ['alpha-agent', 'beta-agent'],
  )

  // 3. A press on a name takes the chat there and leaves the compact list open.
  const firstNameEl = document.querySelector('[data-agent-name="alpha-agent"]') as HTMLElement
  await act(async () => {
    firstNameEl.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true }))
  })
  assert.equal(dragCalls.length, 1)
  assert.equal(dragCalls[0].pillType, 'agent')
  assert.equal(dragCalls[0].value, 'alpha-agent')
  await act(async () => { dragCalls[0].onTap?.() })
  assert.deepEqual(selected, ['alpha-agent'])
  assert.equal(railEl()!.dataset.railMode, 'compact')

  // 4. Click Enlarge -> enlarged precision-drag state; names hold order while enlarged even if recency flips.
  await act(async () => {
    ;(document.querySelector('[data-rail-action="enlarged"]') as HTMLButtonElement).click()
  })
  assert.equal(railEl()!.dataset.railMode, 'enlarged')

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
  await act(async () => { dragCalls[1].onDragComplete?.() })
  assert.equal(railEl()!.dataset.railMode, 'compact', 'completing drag from enlarged returns to compact resting state')

  // While the pointer is on the list, a name that's been read keeps its place.
  await act(async () => { railEl()!.dispatchEvent(new dom.window.MouseEvent('pointerover', { bubbles: true })) })
  const names = () => Array.from(document.querySelectorAll('.fleet-agents-col-name')).map(el => el.getAttribute('data-agent-name'))
  const before = names()
  await act(async () => render(rows.filter(row => row.exactName !== before[0])))
  assert.deepEqual(names(), before)
  await act(async () => { railEl()!.dispatchEvent(new dom.window.MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body })) })
  assert.deepEqual(names(), before.slice(1))
  await act(async () => render(rows))

  // 6. Click Fold -> returns to folded chip.
  await act(async () => {
    ;(document.querySelector('[data-rail-action="folded"]') as HTMLButtonElement).click()
  })
  assert.equal(railEl()!.dataset.railMode, 'folded')

  // The full list: unread at once, everybody else when the server answers, and
  // no question asked until it opens.
  assert.equal(asked.filter(what => what === 'people').length, 2, 'asked only on the two openings so far')
  await press('enlarged')
  assert.equal(asked.filter(what => what === 'people').length, 3)
  const unreadFirst = names()
  assert.equal(unreadFirst.length, 2)
  await act(async () => answerPeople([
    { id: 'fleet:omega', friendly_name: 'omega-agent' }, { id: 'fleet:beta', friendly_name: 'beta-agent' }, { id: 'fleet:kappa', friendly_name: 'kappa-agent' },
  ]))
  assert.deepEqual(names(), [...unreadFirst, 'omega-agent', 'kappa-agent'])
  const marked = () => Array.from(document.querySelectorAll('.fleet-unread-rail-row')).map(el => !!el.querySelector('.fleet-unread-rail-dot[data-unread]'))
  assert.deepEqual(marked(), [true, true, false, false])

  // A message arriving marks its sender and moves nobody; a stranger goes last.
  const opened = names()
  const later = getUnreadAgentRailRows([
    { id: 'fleet:kappa', friendly_name: 'kappa-agent', _ts: 9000 }, { id: 'fleet:nu', friendly_name: 'nu-agent', _ts: 9500 },
  ], { 'fleet:kappa': 1, 'fleet:nu': 1 })
  await act(async () => render(later))
  assert.deepEqual(names(), [...opened, 'nu-agent'])
  assert.deepEqual(marked(), [false, false, false, true, true])

  // Typing keeps the names that match, then anybody else the server knows.
  const find = document.querySelector('.fleet-unread-rail-find') as HTMLInputElement
  const type = async (text: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(find, text)
      find.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
  }
  await type('Alph')
  assert.deepEqual(names(), ['alpha-agent'])
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)) })
  assert.ok(asked.includes('find alph'))
  assert.deepEqual(names(), ['alpha-agent', 'zeta-alphabet'])
  await type('')
  assert.deepEqual(names(), [...opened, 'nu-agent'], 'the list is as it was')

  // Escape closes the list, and the chat, which takes Escape as an interrupt, never hears it.
  let heard = 0
  const chatListener = (e: Event) => { if ((e as KeyboardEvent).key === 'Escape') heard += 1 }
  document.addEventListener('keydown', chatListener, true)
  const escape = async () => { await act(async () => { document.body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) }) }
  await escape()
  assert.equal(railEl()!.dataset.railMode, 'folded')
  assert.equal(heard, 0)
  await escape()
  assert.equal(heard, 1, 'with the list closed, Escape is the chat’s again')
  document.removeEventListener('keydown', chatListener, true)

  // A press in the full list folds it, even when it was opened from the compact one.
  await press('compact')
  await press('enlarged')
  await act(async () => { document.querySelector('[data-agent-name="omega-agent"]')!.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true })) })
  await act(async () => { dragCalls.at(-1)!.onTap?.() })
  assert.equal(selected.at(-1), 'omega-agent')
  assert.equal(railEl()!.dataset.railMode, 'folded')

  // The last answer shows at once next time, and a failure says so.
  await press('enlarged')
  assert.ok(names().includes('omega-agent'))
  await act(async () => failPeople())
  assert.ok(document.querySelector('.fleet-unread-rail-failed'))
  await press('folded')
  await act(async () => render(rows))

  // 7. Re-open to compact, then clear all unread senders -> only a faint dot is left, in the same spot.
  await act(async () => {
    ;(document.querySelector('[data-rail-action="compact"]') as HTMLButtonElement).click()
  })
  assert.equal(railEl()!.dataset.railMode, 'compact')
  await act(async () => render([]))
  const chip = () => document.querySelector('.fleet-unread-rail-chip') as HTMLElement
  assert.equal(railEl()!.dataset.railMode, 'folded')
  assert.ok('nobody' in chip().dataset)
  assert.equal(chip().textContent!.trim(), '')
  assert.deepEqual(controls(), ['next'])
  // It opens the full list, there being no compact one, and closes it again.
  await press('next')
  assert.equal(railEl()!.dataset.railMode, 'enlarged')
  assert.ok(names().includes('omega-agent'))
  assert.equal((document.querySelector('[data-rail-action="compact"]') as HTMLButtonElement).disabled, true)
  await press('next')
  assert.equal(railEl()!.dataset.railMode, 'folded')

  // When a new unread arrives later, it starts folded again (reset cleanly).
  await act(async () => render(rows))
  assert.equal(railEl()!.dataset.railMode, 'folded', 'rail resets to folded after emptying')
  assert.ok(!('nobody' in chip().dataset))

  const { moveProjectRows } = await import('../src/shapes/AgentProjectMove.tsx')
  const options = { uncommitted: [], projects: [
    { name: 'upstairs', local: true, here: true, canStart: false, reason: 'Already here' },
    { name: 'notes', local: true, here: false, canStart: true, title: 'Research' },
    { name: 'paper', local: false, here: false, canStart: false, title: 'Research', reason: 'Not on this machine' },
  ] }
  assert.deepEqual(moveProjectRows(options, '').map(p => p.title), ['Research (notes)'])
  assert.deepEqual(moveProjectRows(options, 'research').map(p => p.canStart), [true, false])
  assert.equal(moveProjectRows(options, 'paper')[0].reason, 'Not on this machine')
  assert.equal(moveProjectRows(options, 'upstairs')[0].canStart, false)

  // Roomy starts with the current chat, then unread senders, with no cut at 20 names.
  await act(async () => render(rows, false, true))
  assert.ok(document.querySelector('.conv-unread-dot'))
  const trigger = document.querySelector<HTMLButtonElement>('.conv-picker-trigger')!
  assert.equal(trigger.textContent, '')
  assert.equal(trigger.getAttribute('aria-label'), 'Conversations')
  await act(async () => { trigger.click() })
  const choices = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.conv-contact-name'))
  const opening = choices().map(row => row.textContent)
  assert.equal(opening[0], 'elsewhere')
  assert.equal(choices()[0].getAttribute('aria-checked'), 'true')
  assert.ok(opening.includes('name-2') && !opening.includes('gone'))
  await act(async () => answerPeople(Array.from({ length: 24 }, (_, i) => ({ id: 'fleet:num' + i, friendly_name: 'name-' + i }))))
  assert.deepEqual(choices().map(row => row.textContent), opening, 'no arriving names while open')
  assert.ok(document.querySelector('.conv-contact.is-active [data-rail-action="move"]'))
  assert.equal(document.querySelectorAll('.conv-contact-action[title="Open terminal"]').length, opening.length)
  await act(async () => { trigger.click() })
  await act(async () => { trigger.click() })
  assert.equal(choices().filter(row => row.textContent === 'name-2').length, 1)
  assert.ok(choices().length >= 26)
  assert.equal(choices().filter(row => row.textContent === 'elsewhere').length, 1)
  assert.ok(choices()[1].querySelector('.conv-popover-unread-dot'))
  const last = choices().find(row => row.textContent === 'name-23')
  assert.ok(last)
  const field = document.querySelector<HTMLInputElement>('.conv-agent-popover input')!
  assert.equal(field.parentElement!.firstElementChild, field)
  assert.notEqual(document.activeElement, field)
  assert.ok(field.nextElementSibling!.matches('.conv-popover-new-chat'))
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(field, 'Name-23')
    field.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
  assert.deepEqual(choices().map(row => row.textContent), ['elsewhere', 'name-23'])
  await act(async () => { choices()[1].click() })
  assert.equal(selected.at(-1), 'name-23')
  assert.equal(document.querySelector('.conv-agent-popover'), null)

  await act(async () => { root.unmount() })
  // The window stays open: the app's modules still have timers that read its address.
})

test('unread rail names drag immediately on touch without native text selection, and enlarged keeps a pan lane', () => {
  const agentsSource = readFileSync(new URL('../src/shapes/FleetAgentsShape.tsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')

  // usePillDrag immediate touch-drag covers unread-rail pills: without it a
  // rail name falls through to the 220ms hold path, where any >=5px move
  // before the hold aborts the drag — an immediate touch-drag never starts.
  assert.match(
    agentsSource,
    /\.fleet-unread-agent-rail \.fleet-agents-pill/,
    'immediate touch-drag selector must include unread-rail pills',
  )
  const immediateBlock = agentsSource.slice(
    agentsSource.indexOf('const directoryTouch'),
    agentsSource.indexOf('if (directoryTouch)'),
  )
  assert.match(immediateBlock, /\.fleet-unread-agent-rail \.fleet-agents-pill/)
  assert.match(immediateBlock, /any-pointer: coarse/)

  const root = postcss.parse(css)
  let foundRailSelectNone = false
  let foundDescendantSelectNone = false
  let foundPillTouchNone = false
  let foundEnlargedPanLane = false
  root.walkRules((rule) => {
    const selects = (sel: string) => rule.selector.split(',').map((s) => s.trim()).includes(sel)
    if (rule.selector === '.fleet-chat-shape .fleet-unread-agent-rail') {
      let select = false
      let webkitSelect = false
      let callout = false
      rule.walkDecls((decl) => {
        if (decl.prop === 'user-select' && decl.value === 'none') select = true
        if (decl.prop === '-webkit-user-select' && decl.value === 'none') webkitSelect = true
        if (decl.prop === '-webkit-touch-callout' && decl.value === 'none') callout = true
      })
      if (select && webkitSelect && callout) foundRailSelectNone = true
    }
    if (rule.selector === '.fleet-chat-shape .fleet-unread-agent-rail *') {
      let select = false
      let webkitSelect = false
      let callout = false
      rule.walkDecls((decl) => {
        if (decl.prop === 'user-select' && decl.value === 'none') select = true
        if (decl.prop === '-webkit-user-select' && decl.value === 'none') webkitSelect = true
        if (decl.prop === '-webkit-touch-callout' && decl.value === 'none') callout = true
      })
      if (select && webkitSelect && callout) foundDescendantSelectNone = true
    }
    if (selects('.fleet-chat-shape .fleet-unread-agent-rail .fleet-agents-pill')) {
      rule.walkDecls('touch-action', (decl) => {
        if (decl.value === 'none') foundPillTouchNone = true
      })
    }
    if (rule.selector === '.fleet-chat-shape .fleet-unread-agent-rail[data-rail-mode="enlarged"] .fleet-unread-rail-rows') {
      let pan = false
      let scrolls = false
      rule.walkDecls((decl) => {
        if (decl.prop === 'touch-action' && decl.value === 'pan-y') pan = true
        if (decl.prop === 'overflow-y' && decl.value === 'auto') scrolls = true
      })
      if (pan && scrolls) foundEnlargedPanLane = true
    }
  })
  assert.equal(foundRailSelectNone, true, 'rail suppresses native selection and the iOS callout (index page has no .tl-container rule)')
  assert.equal(foundDescendantSelectNone, true, 'rail descendants are pinned too (user-select is not inherited)')
  assert.equal(foundPillTouchNone, true, 'rail pills keep touch-action: none so the browser never steals the gesture')
  assert.equal(foundEnlargedPanLane, true, 'enlarged rows keep overflow-y: auto with a pan-y lane outside the pills')
})

test('FleetChatShape wires unread-rail pref (default single), cross-panel dedup, conditional sub, and toned-down chip CSS', () => {
  const chatSource = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
  const prefsSource = readFileSync(new URL('../src/preferences.ts', import.meta.url), 'utf8')
  const prefsTabSource = readFileSync(new URL('../src/panels/PrefsTab.tsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')

  // Default lives in src/preferences.ts DEFAULTS ('single'), exposed in PrefsTab, read in FleetChatShape.
  assert.match(prefsSource, /'fleet-unread-rail-mode':\s*'single'/)
  assert.match(prefsTabSource, /setPref\('fleet-unread-rail-mode',\s*mode\)/)
  assert.match(prefsTabSource, /'Single chat only'/)
  assert.match(prefsTabSource, /'All chats'/)
  assert.match(prefsTabSource, /'Off'/)

  // FleetChatMounted evaluates shouldShowUnreadRail and conditionally subscribes.
  assert.match(chatSource, /getPref\('fleet-unread-rail-mode'\)/)
  assert.match(chatSource, /shouldShowUnreadRail\(/)
  assert.match(chatSource, /useUnreadRailSubscription\(showUnreadRail\)/)
  assert.match(chatSource, /sharedUnreadRailSubs/, 'multi-chat panels share one ref-counted to-me rail subscription')
  assert.match(chatSource, /setChatDisplayedUnreadSenders\(shape\.id,\s*displayedUnreadSenderIds\)/)

  // Both looks share the list. The rail visibility preference applies to Compact.
  const mountStart = chatSource.indexOf('{(roomyFocus || showUnreadRail) && (')
  assert.ok(mountStart > 0)
  const listStart = chatSource.indexOf('<MessageList', mountStart)
  assert.ok(listStart > mountStart)
  const mountBlock = chatSource.slice(mountStart, listStart)
  assert.match(mountBlock, /<FleetUnreadAgentRail/)
  assert.match(mountBlock, /onSelectAgent=\{roomyFocus \? selectConversationalAgent : moveChatToAgent\}/)

  // displayedUnreadSenderIds checks recipients array + isUnreadForMe
  const displayedBlock = chatSource.slice(chatSource.indexOf('const displayedUnreadSenderIds'), chatSource.indexOf('const mountedChatLogRef'))
  assert.match(displayedBlock, /message\.recipients\.includes\(humanId\)/)
  assert.match(displayedBlock, /isUnreadForMe\(message,\s*humanId\)/)

  // CSS contract: toned-down folded chip (--ui-tone-rest, 5px dot), feathered ::before backdrop, tall enlarged rows for a finger
  const root = postcss.parse(css)
  let foundFeatheredBefore = false
  let foundEnlargedRowHeight = false
  let foundTonedDownChip = false
  let foundChipKeyboardFocus = false
  let foundQuietDot = false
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
    if (rule.selector === '.fleet-chat-shape .fleet-unread-agent-rail[data-rail-mode="enlarged"] .fleet-unread-rail-row') {
      rule.walkDecls('min-height', (decl) => {
        if (decl.value === '44px') foundEnlargedRowHeight = true
      })
    }
    if (rule.selector === '.fleet-chat-shape .fleet-unread-rail-chip') {
      rule.walkDecls('opacity', (decl) => {
        if (decl.value.includes('--ui-tone-rest')) foundTonedDownChip = true
      })
    }
    if (rule.selector === '.fleet-chat-shape .fleet-unread-rail-chip:focus-visible') {
      rule.walkDecls('opacity', (decl) => {
        if (decl.value === '1') foundChipKeyboardFocus = true
      })
    }
    if (rule.selector === '.fleet-chat-shape .fleet-unread-rail-dot') {
      let small = false
      let toned = false
      rule.walkDecls((decl) => {
        if (decl.prop === 'width' && decl.value === '5px') small = true
        if (decl.prop === 'opacity' && Number(decl.value) < 1) toned = true
      })
      if (small && toned) foundQuietDot = true
    }
  })
  assert.equal(foundFeatheredBefore, true, 'folded and compact modes use feathered soft-edge blur mask on ::before')
  assert.equal(foundEnlargedRowHeight, true, 'enlarged mode gives a finger 44px rows')
  assert.equal(foundTonedDownChip, true, 'folded chip rests at --ui-tone-rest so it stays quiet and respects Quiet chrome')
  assert.equal(foundChipKeyboardFocus, true, 'folded chip retains its keyboard focus cue')
  assert.equal(foundQuietDot, true, 'folded chip dot is 5px and softened at rest')
})
