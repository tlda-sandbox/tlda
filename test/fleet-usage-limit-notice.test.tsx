import assert from 'node:assert/strict'
import test from 'node:test'

import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

// The dated refusal belongs to the agent. The optional account choice is manual.

const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
Object.assign(globalThis, { window: dom.window, document: dom.window.document, React, IS_REACT_ACT_ENVIRONMENT: true })
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })

const { useUsageLimitStatus } = await import('../src/shapes/FleetUsageLimitNotice.tsx')
type Props = import('../src/shapes/FleetUsageLimitNotice.tsx').FleetUsageLimitNoticeProps
function FleetUsageLimitNotice(props: Props) {
  return useUsageLimitStatus(props)?.notice ?? null
}
type Reply = Awaited<ReturnType<Props['move']>>
const { usageLimitedTarget } = await import('../src/fleet/usage-limited-target.ts')

const LIMITED = { id: 'fleet:limited', name: 'limited', at: '2026-11-24T05:01:00.000Z' }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function mount(props: Props) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => { root.render(<FleetUsageLimitNotice {...props} />) })
  return {
    host,
    rerender: (next: Partial<Props>) => act(async () => { root.render(<FleetUsageLimitNotice {...props} {...next} />) }),
    unmount: () => act(async () => { root.unmount(); host.remove() }),
  }
}

const click = (el: Element) => act(async () => {
  el.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true }))
})

test('an offered account is an explicit move with unknown remaining usage', async () => {
  const asked: string[] = []
  const view = await mount({
    target: LIMITED,
    loadOffer: async (id: string) => { asked.push(id); return { ok: true, usage_limit_move: 'team' } },
    move: async () => ({ ok: true }),
  })
  try {
    assert.deepEqual(asked, ['fleet:limited'])
    assert.equal(view.host.querySelector('time')?.dateTime, LIMITED.at)
    assert.match(view.host.textContent || '', /its reset time was not stated/i)
    assert.match(view.host.textContent || '', /remaining usage on team is unknown/i)
    assert.match(view.host.querySelector('[role="button"]')?.textContent || '', /move it to team/i)
  } finally { await view.unmount() }
})

test('the click sends move-account with that account: moving..., then the notice goes', async () => {
  const moves: Array<[string, string]> = []
  const reply = deferred<Reply>()
  const view = await mount({
    target: LIMITED,
    loadOffer: async () => ({ usage_limit_move: 'team' }),
    move: (id: string, account: string) => { moves.push([id, account]); return reply.promise },
  })
  try {
    await click(view.host.querySelector('.fleet-dead-reanimate')!)
    assert.deepEqual(moves, [['fleet:limited', 'team']])
    assert.match(view.host.textContent || '', /moving limited to team/i)
    assert.equal(view.host.querySelector('[role="button"]'), null)

    // The move's lifecycle event clears the limit, which can reach the browser
    // before the reply does; the line stays for the move in flight.
    await view.rerender({ target: null })
    await act(async () => { reply.resolve({ ok: true, agent: 'limited', account: 'team', action: 'respawned' }) })
    assert.equal(view.host.innerHTML, '', 'a move that worked answers the refusal; no receipt lingers')
  } finally { await view.unmount() }
})

test('a failed move shows the server error verbatim in the red variant', async () => {
  const error = 'could not hibernate limited on mini:testing before moving to account "team": kill-session held'
  const view = await mount({
    target: LIMITED,
    loadOffer: async () => ({ usage_limit_move: 'team' }),
    move: async () => { throw new Error(error) },
  })
  try {
    await click(view.host.querySelector('.fleet-dead-reanimate')!)
    const notice = view.host.querySelector('div')!
    assert.equal(notice.className, 'fleet-dead-agent-notice fleet-usage-limit-notice fleet-dead-agent-notice-error')
    assert.equal(notice.querySelector('.fleet-dead-reanimate-status')!.textContent, error)
    assert.equal(notice.querySelector('.fleet-dead-reanimate')!.textContent, 'move it to team', 'it can be tried again')
  } finally { await view.unmount() }
})

test('a reported refusal remains visible while the lookup is pending, empty or unavailable', async () => {
  const lookup = deferred<Reply>()
  for (const loadOffer of [
    () => lookup.promise,
    async () => ({ ok: true, accounts: [], usage_limit_move: null }),
    async () => ({ ok: false, error: 'offline' }),
    async () => { throw new Error('unreachable') },
  ]) {
    const view = await mount({ target: LIMITED, loadOffer, move: assert.fail })
    try {
      assert.match(view.host.textContent || '', /limited hit its usage limit/)
      assert.match(view.host.textContent || '', /its reset time was not stated/i)
      assert.equal(view.host.querySelector('time')?.dateTime, LIMITED.at)
      assert.equal(view.host.querySelector('[role="button"]'), null)
    } finally { await view.unmount() }
  }
})

test('a target without a confirmed refusal shows no usage notice', async () => {
  let asked = 0
  const view = await mount({ target: null, loadOffer: async () => { asked++; return { usage_limit_move: 'team' } }, move: async () => ({ ok: true }) })
  try {
    assert.equal(view.host.innerHTML, '')
    assert.equal(asked, 0)
  } finally { await view.unmount() }
})

test('the notice clears when later activity clears the limit', async () => {
  const view = await mount({ target: LIMITED, loadOffer: async () => ({ usage_limit_move: 'team' }), move: async () => ({ ok: true }) })
  try {
    assert.match(view.host.textContent || '', /hit its usage limit/)
    await view.rerender({ target: null })
    assert.equal(view.host.innerHTML, '')
  } finally { await view.unmount() }
})

test('the target is a live limited agent; dead agents and humans are left to their own notice', () => {
  type Row = { id: string; friendly_name: string; dead?: boolean; human?: boolean; usage_limit: { at: string; text: string } | null }
  const resolve = (label: string, agents: Row[]) => agents.find(agent => agent.friendly_name === label)
  const name = (agent: Row) => agent.friendly_name
  const limit = { at: LIMITED.at, text: "You've hit your 5-hour limit" }
  assert.deepEqual(usageLimitedTarget(['limited'], [{ id: 'fleet:limited', friendly_name: 'limited', usage_limit: limit }], resolve, name), { ...LIMITED, text: limit.text })
  assert.equal(usageLimitedTarget(['gone'], [{ id: 'fleet:gone', friendly_name: 'gone', dead: true, usage_limit: limit }], resolve, name), null)
  assert.equal(usageLimitedTarget(['skip'], [{ id: 'fleet:skip', friendly_name: 'skip', human: true, usage_limit: limit }], resolve, name), null)
  assert.equal(usageLimitedTarget(['fine'], [{ id: 'fleet:fine', friendly_name: 'fine', usage_limit: null }], resolve, name), null)
})

test('a late lookup for the previous refusal cannot offer its account on the next one', async () => {
  const old = deferred<Reply>()
  const view = await mount({ target: LIMITED, loadOffer: () => old.promise, move: assert.fail })
  try {
    const next = { ...LIMITED, name: 'other', id: 'fleet:other', at: '2026-11-24T06:00:00.000Z' }
    await view.rerender({ target: next, loadOffer: async () => ({ usage_limit_move: null }) })
    await act(async () => old.resolve({ usage_limit_move: 'team' }))
    assert.match(view.host.textContent || '', /other hit its usage limit/)
    assert.equal(view.host.querySelector('time')?.dateTime, next.at)
    assert.equal(view.host.querySelector('[role="button"]'), null)
  } finally { await view.unmount() }
})

test('an account that changed before the click reports the unchanged result', async () => {
  const view = await mount({
    target: LIMITED,
    loadOffer: async () => ({ usage_limit_move: 'team' }),
    move: async () => ({ ok: true, action: 'unchanged' }),
  })
  try {
    await click(view.host.querySelector('[role="button"]')!)
    assert.match(view.host.textContent || '', /limited is already on team/)
    assert.doesNotMatch(view.host.textContent || '', /restarted/)
  } finally { await view.unmount() }
})

test('the same refusal stays answered after a move; a newer refusal shows again', async () => {
  const view = await mount({
    target: LIMITED,
    loadOffer: async () => ({ usage_limit_move: 'team' }),
    move: async () => ({ ok: true, action: 'respawned', startedAt: '2026-11-24T05:02:00.000Z' }),
  })
  try {
    await click(view.host.querySelector('[role="button"]')!)
    assert.equal(view.host.innerHTML, '')
    // The roster keeps deriving the old refusal until the agent acts again.
    await view.rerender({ target: LIMITED })
    assert.equal(view.host.innerHTML, '', 'the answered refusal does not come back')
    await view.rerender({ target: { ...LIMITED, at: '2026-11-24T06:00:00.000Z' } })
    assert.match(view.host.textContent || '', /hit its usage limit/, 'a newer refusal is a new notice')
  } finally { await view.unmount() }
})

test('an agent with no recorded account gets no move offer, and the notice says why', async () => {
  const error = 'limited has no recorded Claude account: its mint mint-l has no claudeCenter in launch_recipe, so the account it runs on is unknown. It is not inferred from the default account.'
  const view = await mount({
    target: LIMITED,
    loadOffer: async () => ({ ok: false, error, usage_limit_move: null }),
    move: async () => assert.fail('nothing to move to'),
  })
  try {
    assert.match(view.host.textContent || '', /hit its usage limit/i)
    assert.equal(view.host.querySelector('[role="button"]'), null, 'no move is offered')
    assert.equal(view.host.querySelector('.fleet-dead-reanimate-status')?.textContent, `No account move can be offered: ${error}`)
  } finally { await view.unmount() }
})

// The agent's own line read "You've hit your 5-hour limit · resets 5:10am
// (America/New_York)" while the card under it said "Reset time unknown", in
// a run of fragments that was neither a paragraph nor a list.
const REFUSAL = "You've hit your 5-hour limit · resets 5:10am (America/New_York)"
const OBSERVED = '2026-12-01T07:55:00.000Z' // 2:55 AM in New York

test('the chat sees a refusal-only roster update and keeps the recorded refusal out of scrollback', async () => {
  const { createChatAgentsSnapshotStore } = await import('../src/fleet/chat-agent-signature.ts')
  const { convertChatEvent } = await import('../src/fleet/convert-chat-event.mjs')
  const { visibleChatEvents } = await import('../src/fleet/fleet-chat-visibility.mjs')
  const store = createChatAgentsSnapshotStore()
  const agent = { id: LIMITED.id, usage_limit: null }
  store.update([agent])
  assert.equal(store.update([{ ...agent, usage_limit: { at: LIMITED.at, text: REFUSAL } }]).changed, true)
  assert.equal(store.update([agent]).changed, true)
  const refusal = { from_id: agent.id, event_type: 'activity', text: REFUSAL, timestamp: LIMITED.at, metadata: { tool: '_text', arg: REFUSAL } }
  const chat = convertChatEvent({ ...refusal, event_type: 'chat', metadata: {} })
  const tool = convertChatEvent({ ...refusal, metadata: { tool: 'Read' } })
  const terminal = { ...refusal, event_type: 'terminal_attention', text: 'out of credits: ∷ Usage limit reached' }
  const permission = convertChatEvent({ ...terminal, text: 'permission prompt: allow?' })
  assert.deepEqual(visibleChatEvents([refusal, chat, convertChatEvent(refusal), tool, terminal, convertChatEvent(terminal), permission]), [chat, tool, permission])
})

test('a terminal-only limit keeps the stated clock when no time zone was supplied', async () => {
  const view = await mount({
    target: { ...LIMITED, text: 'out of credits: ∷ Usage limit reached · set to continue automatically at 11:10pm' },
    loadOffer: async () => null, move: assert.fail,
  })
  try {
    assert.match(view.host.textContent!, /resets at 11:10pm/)
  } finally { await view.unmount() }
})

test('repeat refusals and incoming messages preserve the move until the agent acts', async () => {
  const later = { ...LIMITED, at: OBSERVED, text: REFUSAL }
  for (const early of [false, true]) {
    const reply = deferred<Reply>()
    const moves: string[] = []
    const view = await mount({
      target: LIMITED,
      loadOffer: async () => ({ usage_limit_moves: [
        { name: 'alternate', available: true, limited: true },
        { name: 'offline', available: false },
        { name: 'personal', available: true, owner: 'Reader' },
      ] }),
      move: (id, name) => { moves.push(id, name); return reply.promise },
    })
    try {
      assert.equal(view.host.querySelector('select'), null, 'accounts are quiet inline choices, not a native dropdown')
      assert.match(view.host.textContent!, /Move to personal \(Reader\) · alternate \(full\)\./, 'one with room first, full for short')
      assert.doesNotMatch(view.host.textContent!, /offline/, 'seats that cannot be used are left out')
      assert.equal(view.host.querySelector('[aria-label="Move to offline"]'), null, 'an unavailable account is not a button')
      assert.deepEqual(moves, [])
      await click(view.host.querySelector('[aria-label="Move to alternate"]')!)
      const events = [
        { type: 'activity', from: LIMITED.id, timestamp: OBSERVED, _isText: true, text: REFUSAL },
        { type: 'chat', from: 'fleet:reader', timestamp: OBSERVED },
      ]
      await view.rerender({ target: later, events })
      assert.deepEqual(moves, [LIMITED.id, 'alternate'])
      assert.match(view.host.textContent!, /Moving limited to alternate/)
      assert.equal(view.host.querySelector('[aria-label="Move to alternate"]'), null)
      const answer = { type: early ? 'activity' : 'chat', from: LIMITED.id, timestamp: '2026-12-01T07:56:00.000Z', text: 'back' }
      await view.rerender({ target: null, events: early ? [...events, answer] : events })
      await act(async () => reply.resolve({ ok: true }))
      assert.equal(view.host.innerHTML, '', 'the completed move clears the notice without waiting for the agent')
    } finally { await view.unmount() }
  }
})

test('a limit on the new account can reach chat before the move reply', async () => {
  const reply = deferred<Reply>()
  const view = await mount({
    target: LIMITED,
    loadOffer: async () => ({ usage_limit_move: 'alternate' }),
    move: () => reply.promise,
  })
  try {
    await click(view.host.querySelector('[role="button"]')!)
    await view.rerender({ target: { ...LIMITED, at: OBSERVED, text: REFUSAL } })
    assert.match(view.host.textContent!, /Moving limited/)
    await act(async () => reply.resolve({ ok: true, startedAt: '2026-11-30T00:00:00.000Z' }))
    assert.match(view.host.textContent!, /hit its 5-hour usage limit/)
    assert.doesNotMatch(view.host.textContent!, /restarted/)
  } finally { await view.unmount() }
})

test('the footer reads the reset from the refusal itself, in one paragraph', async () => {
  const view = await mount({
    target: { id: 'fleet:jr', name: 'tuesday-deck-writer-jr', at: OBSERVED, text: REFUSAL },
    loadOffer: async () => ({ ok: true, usage_limit_move: 'max' }),
    move: async () => ({ ok: true }),
  })
  try {
    const text = (view.host.textContent || '').replace(/\s+/g, ' ')
    assert.match(text, /^tuesday-deck-writer-jr hit its 5-hour usage limit at \S.*; it resets at \S.*\. You can move it to max now; remaining usage on max is unknown\.$/)
    assert.doesNotMatch(text, /reset time|not stated/i)
    const times = [...view.host.querySelectorAll('time')].map(time => time.dateTime)
    assert.deepEqual(times, [OBSERVED, '2026-12-01T10:10:00.000Z'], 'resets at 5:10 AM New York time, 10:10 UTC')
    assert.equal(view.host.querySelectorAll('br, p, li').length, 0, 'one paragraph, no forced lines')
  } finally { await view.unmount() }
})

test('a Codex refusal shows when Codex says to try again, and no account move', async () => {
  const view = await mount({
    target: { id: 'fleet:chief', name: 'codex-chief', at: '2026-12-24T21:08:04.000Z',
      text: 'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 29th, 2026 4:36 PM.' },
    loadOffer: async () => ({ ok: true, accounts: [], usage_limit_move: null }) as Reply,
    move: async () => ({ ok: true }),
  })
  try {
    assert.match(view.host.textContent || '', /^codex-chief hit its usage limit at \S.*; Codex says to try again at Dec 29th, 2026 4:36 PM\.$/)
  } finally { await view.unmount() }
})
