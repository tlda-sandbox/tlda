/**
 * Unit & DOM persistence tests for unified ScheduleWakeup / timer UI:
 *   1. Unified single-row rendering for ScheduleWakeup, tlda/timer, and
 *      schedule (no raw delaySeconds/fireAt/timerCondition JSON header).
 *   2. Pairing set + fired / set + cancelled rows across distinct correlationIds
 *      (including cross-segment pairing and preserving distinct-reason timers).
 *   3. Non-lossy collapsing of consecutive timer loops (back-to-back timers and
 *      Timer + quiet check poll cycles) with stable data-fold-id, live countdown
 *      on summary header, and Edit/failure loop-break guards.
 *   4. Interactive expand/collapse persistence across live ticks in ChatMessageRow.
 *   5. Typography & dark-theme contrast contract in fleet-chat.css (no overly
 *      bold countdown, legible --text purpose, no double-dimmed --text-dim +
 *      --ui-tone-rest on icon/timestamp).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import postcss from 'postcss'
import { renderActivityGroup, dedupTools } from '../src/fleet/activity-render.mjs'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import { activityEventMessage } from '../agent-runtime/activity-send.mjs'
import { buildDaemonActivityRecord } from '../server/lib/daemon-activity-ingest.mjs'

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

const groupCtx = {
  renderMarkdown: text => text,
  highlightSyntax: text => text,
  langFromFilePath: () => 'ts',
  esc: text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  agentLabel: () => 'agy-neon',
  getNickClass: () => '',
  getAgents: () => [],
}

const wireToCard = (evt) => {
  const msg = activityEventMessage('fleet:agy', evt)
  const record = buildDaemonActivityRecord(msg)
  return convertChatEvent(record)
}

test('ScheduleWakeup, tlda/timer, and schedule render as one unified timer row without raw JSON header', () => {
  const fireAt = Date.now() + 90_000
  const sched = wireToCard({
    tool: 'ScheduleWakeup',
    arg: 'delaySeconds: 90, fireAt: ' + fireAt + ', reason: Check QTM Slurm job, timerCondition: any',
    ts: new Date(fireAt - 90_000).toISOString(),
    id: 'call_u1',
    correlationId: 'call_u1',
    status: 'started',
    input: { delaySeconds: 90, fireAt, reason: 'Check QTM Slurm job', timerCondition: 'any' },
  })
  const html = renderActivityGroup([sched], groupCtx)
  assert.equal((html.match(/class="tool-line\b/g) || []).length, 1, 'renders exactly one unified tool-line row')
  assert.match(html, /class="tool-line tool-line-schedule tool-pretty-result tool-pretty-schedule" data-fire-at="/)
  assert.doesNotMatch(html, /delaySeconds:|fireAt:|timerCondition:/, 'raw JSON parameters must not appear above timer UI')
  assert.match(html, /Check QTM Slurm job/)
  assert.match(html, /cancel on any/)

  // mcp__tlda__timer (one-shot seconds + message)
  const tldaTimer = wireToCard({
    tool: 'mcp__tlda__timer',
    arg: 'seconds: 60',
    ts: new Date().toISOString(),
    id: 'call_t1',
    correlationId: 'call_t1',
    status: 'completed',
    input: { seconds: 60, message: 'Check classroom build' },
  })
  const tldaHtml = renderActivityGroup([tldaTimer], groupCtx)
  assert.equal((tldaHtml.match(/class="tool-line\b/g) || []).length, 1)
  assert.match(tldaHtml, /tool-line-schedule/)
  assert.match(tldaHtml, /data-fire-at="/)
  assert.match(tldaHtml, /Check classroom build/)
  assert.doesNotMatch(tldaHtml, /seconds:\s*60/)

  // mcp__tlda__timer recurring (`every`)
  const recurring = wireToCard({
    tool: 'mcp__tlda__timer',
    arg: 'every: 300',
    ts: new Date().toISOString(),
    id: 'call_t2',
    correlationId: 'call_t2',
    status: 'completed',
    input: { every: 300, message: 'Poll queue' },
  })
  const recHtml = renderActivityGroup([recurring], groupCtx)
  assert.match(recHtml, /every 5m/)
  assert.match(recHtml, /Poll queue/)

  // Failed ScheduleWakeup still renders as tool-failed (never swallows errors)
  const failedTimer = wireToCard({
    tool: 'ScheduleWakeup',
    arg: 'delaySeconds: 0',
    ts: new Date().toISOString(),
    id: 'call_err',
    correlationId: 'call_err',
    status: 'error',
    input: { delaySeconds: 0 },
    result: { error: 'DurationSeconds must be positive' },
  })
  const failHtml = renderActivityGroup([failedTimer], groupCtx)
  assert.match(failHtml, /tool-failed/)
  assert.match(failHtml, /DurationSeconds must be positive/)
})

test('set + fired and set + cancelled ScheduleWakeup events with distinct correlationIds pair into one row', () => {
  const baseMs = Date.now() - 180_000
  const fireAt = baseMs + 120_000
  const setEvt = wireToCard({
    tool: 'ScheduleWakeup',
    arg: '2m (cancel on any) — Check 02 slides build',
    ts: new Date(baseMs).toISOString(),
    id: 'call_set_1',
    correlationId: 'call_set_1',
    status: 'completed',
    input: { delaySeconds: 120, fireAt, reason: 'Check 02 slides build', timerCondition: 'any' },
  })
  const firedEvt = wireToCard({
    tool: 'ScheduleWakeup',
    arg: 'Timer fired: 2m timer — Check 02 slides build',
    ts: new Date(fireAt + 500).toISOString(),
    id: 'conv/task-15',
    correlationId: 'conv/task-15',
    status: 'completed',
    input: { fired: true, label: '2m timer', reason: 'Check 02 slides build' },
  })

  const deduped = dedupTools([setEvt, firedEvt])
  assert.equal(deduped.length, 1, 'dedupTools must collapse set + fired into one entry')
  assert.equal(deduped[0]._toolInput.fired, true)
  assert.equal(deduped[0]._toolInput.fireAt, fireAt)

  // started -> completed (registration ack) -> fired (separate correlationId) must still pair into 1 row!
  const setStarted = wireToCard({
    tool: 'ScheduleWakeup',
    arg: '2m (cancel on any) — Check 02 slides build',
    ts: new Date(baseMs).toISOString(),
    id: 'call_set_2',
    correlationId: 'call_set_2',
    status: 'started',
    input: { delaySeconds: 120, fireAt, reason: 'Check 02 slides build', timerCondition: 'any' },
  })
  const setCompletedAck = wireToCard({
    tool: 'ScheduleWakeup',
    arg: '2m (cancel on any) — Check 02 slides build',
    ts: new Date(baseMs + 500).toISOString(),
    id: 'call_set_2',
    correlationId: 'call_set_2',
    status: 'completed',
    input: { delaySeconds: 120, fireAt, reason: 'Check 02 slides build', timerCondition: 'any' },
  })
  const dedupedThree = dedupTools([setStarted, setCompletedAck, firedEvt])
  assert.equal(dedupedThree.length, 1, 'dedupTools must pair [set(started), set(completed), fired] into one row')
  assert.equal(dedupedThree[0]._toolInput.fired, true)
  assert.equal(dedupedThree[0]._toolInput.fireAt, fireAt)

  const html = renderActivityGroup([setEvt, firedEvt], groupCtx)
  assert.equal((html.match(/class="tool-line\b/g) || []).length, 1, 'paired set + fired renders exactly one row')
  assert.match(html, /<span class="schedule-time">fired<\/span>/)
  assert.match(html, /cancel on any/)
  assert.match(html, /Check 02 slides build/)
  assert.doesNotMatch(html, /2m timer:/, 'paired row omits redundant label prefix when clock time is present')
  assert.doesNotMatch(html, /data-fire-at=/, 'settled fired timer stops ticking')

  // Distinct timers with unrelated reasons do NOT wrongly pair
  const otherFired = wireToCard({
    tool: 'ScheduleWakeup',
    arg: 'Timer fired: 5m timer — Totally different job',
    ts: new Date(fireAt + 1000).toISOString(),
    id: 'conv/task-99',
    correlationId: 'conv/task-99',
    status: 'completed',
    input: { fired: true, label: '5m timer', reason: 'Totally different job' },
  })
  const unpaired = dedupTools([setEvt, otherFired])
  assert.equal(unpaired.length, 2, 'unrelated timer notice must not merge onto an incompatible set event')
})

test('consecutive timer loops (back-to-back and Timer + quiet Bash check cycles) collapse cleanly with stable fold ID and live countdown', () => {
  const now = Date.now()
  const t1Set = wireToCard({
    tool: 'ScheduleWakeup',
    arg: '2m — Check 02 slides build',
    ts: new Date(now - 240_000).toISOString(),
    id: 'loop_t1',
    correlationId: 'loop_t1',
    status: 'completed',
    input: { delaySeconds: 120, fireAt: now - 120_000, reason: 'Check 02 slides build', timerCondition: 'any' },
  })
  const t1Fired = wireToCard({
    tool: 'ScheduleWakeup',
    arg: 'Timer fired: 2m timer — Check 02 slides build',
    ts: new Date(now - 119_500).toISOString(),
    id: 'conv/task-1',
    correlationId: 'conv/task-1',
    status: 'completed',
    input: { fired: true, label: '2m timer', reason: 'Check 02 slides build' },
  })
  const check1 = wireToCard({
    tool: 'Bash',
    arg: 'tlda project status chapter-slides',
    ts: new Date(now - 118_000).toISOString(),
    id: 'bash_c1',
    correlationId: 'bash_c1',
    status: 'completed',
    input: { command: 'tlda project status chapter-slides' },
    result: { line: 'building (job 92450)' },
  })
  const t2Set = wireToCard({
    tool: 'ScheduleWakeup',
    arg: '1m 30s — Check 02 slides build 92450',
    ts: new Date(now - 110_000).toISOString(),
    id: 'loop_t2',
    correlationId: 'loop_t2',
    status: 'completed',
    input: { delaySeconds: 90, fireAt: now - 20_000, reason: 'Check 02 slides build 92450', timerCondition: 'any' },
  })
  const t2Fired = wireToCard({
    tool: 'ScheduleWakeup',
    arg: 'Timer fired: 1m 30s timer — Check 02 slides build 92450',
    ts: new Date(now - 19_500).toISOString(),
    id: 'conv/task-2',
    correlationId: 'conv/task-2',
    status: 'completed',
    input: { fired: true, label: '1m 30s timer', reason: 'Check 02 slides build 92450' },
  })
  const check2 = wireToCard({
    tool: 'Bash',
    arg: 'tlda project status chapter-slides',
    ts: new Date(now - 15_000).toISOString(),
    id: 'bash_c2',
    correlationId: 'bash_c2',
    status: 'completed',
    input: { command: 'tlda project status chapter-slides' },
    result: { line: 'still building' },
  })
  const liveFireAt = now + 50_000
  const t3Live = wireToCard({
    tool: 'ScheduleWakeup',
    arg: '1m — Check 02 slides build 92450',
    ts: new Date(now - 10_000).toISOString(),
    id: 'loop_t3',
    correlationId: 'loop_t3',
    status: 'started',
    input: { delaySeconds: 60, fireAt: liveFireAt, reason: 'Check 02 slides build 92450', timerCondition: 'any' },
  })

  const html = renderActivityGroup([t1Set, t1Fired, check1, t2Set, t2Fired, check2, t3Live], groupCtx)
  assert.match(html, /class="schedule-loop" data-fold-id="timer-loop:loop_t1" data-block-id="timer-loop:loop_t1"/)
  assert.match(html, /<span class="schedule-loop-count">3×<\/span>/)
  assert.match(html, /\(4m 30s, 2 checks\)/)
  assert.match(html, new RegExp(`schedule-loop-summary" data-fire-at="${liveFireAt}"`), 'collapsed loop header carries live data-fire-at countdown')
  assert.match(html, /<div class="schedule-loop-items" style="display:none">/)
  // All 3 paired timers + 2 Bash checks are preserved inside the expandable drawer (non-lossy).
  const innerSlice = html.slice(html.indexOf('class="schedule-loop-items"'))
  assert.equal((innerSlice.match(/tool-line-schedule/g) || []).length, 3)
  assert.equal((innerSlice.match(/tool-line-bash/g) || []).length, 2)

  // Adding a 4th timer tick keeps the exact same stable data-fold-id so open loops stay open.
  const t4Live = wireToCard({
    tool: 'ScheduleWakeup',
    arg: '1m — Check 02 slides build 92450',
    ts: new Date(now + 55_000).toISOString(),
    id: 'loop_t4',
    correlationId: 'loop_t4',
    status: 'started',
    input: { delaySeconds: 60, fireAt: now + 115_000, reason: 'Check 02 slides build 92450' },
  })
  const html4 = renderActivityGroup([t1Set, t1Fired, check1, t2Set, t2Fired, check2, t3Live, t4Live], groupCtx)
  assert.match(html4, /data-fold-id="timer-loop:loop_t1"/)
  assert.match(html4, /<span class="schedule-loop-count">4×<\/span>/)

  // A mutating Edit between two timers must NOT be hidden inside a timer loop.
  const editCall = wireToCard({
    tool: 'Edit',
    arg: 'src/app.ts',
    ts: new Date(now - 50_000).toISOString(),
    id: 'edit_1',
    correlationId: 'edit_1',
    status: 'completed',
    input: { file_path: 'src/app.ts', old_string: 'a', new_string: 'b' },
  })
  const splitHtml = renderActivityGroup([t1Set, editCall, t3Live], groupCtx)
  assert.doesNotMatch(splitHtml, /class="schedule-loop"/, 'mutating Edit breaks a timer loop so edits are never hidden')
})

test('ChatMessageRow persists expanded schedule-loop state across live tick re-renders', async () => {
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
  class NoopResizeObserver {
    observe() {}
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
    Blob: dom.window.Blob,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: NoopResizeObserver,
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
  const { ChatMessageRow } = await import('../src/shapes/FleetChatShape.tsx')

  const now = Date.now()
  const makeTick = (idx: number) => wireToCard({
    tool: 'ScheduleWakeup',
    arg: '1m — Poll job',
    ts: new Date(now - (4 - idx) * 60_000).toISOString(),
    id: `tick_${idx}`,
    correlationId: `tick_${idx}`,
    status: idx === 3 ? 'started' : 'completed',
    input: { delaySeconds: 60, fireAt: now + (idx === 3 ? 45_000 : -(3 - idx) * 60_000), reason: 'Poll job' },
  })

  const html2 = renderActivityGroup([makeTick(1), makeTick(2)], groupCtx)
  const html3 = renderActivityGroup([makeTick(1), makeTick(2), makeTick(3)], groupCtx)

  const host = document.getElementById('root')!
  const root = createRoot(host)
  const expandedRowsRef = { current: new Set<string>() }
  const RowComponent = ChatMessageRow as unknown as React.ComponentType<Record<string, unknown>>
  const renderRow = (html: string) => root.render(
    createElement(
      'div',
      { className: 'fleet-chat-log fleet-chat-log-anchored' },
      createElement(RowComponent, {
        html,
        postProcess: (s: string) => s,
        itemKey: 'row-loop',
        expandedRowsRef,
        semanticRenderCtx: {},
        hostShapeId: 'shape:chat-loop',
        semanticOperationPageSize: 10,
        activityAutoFoldSeconds: 0,
        editor: {},
      }),
    ),
  )

  await act(async () => renderRow(html2))
  const toggle1 = host.querySelector('.schedule-loop-toggle') as HTMLButtonElement
  const items1 = host.querySelector('.schedule-loop-items') as HTMLElement
  assert.ok(toggle1 && items1)
  assert.equal(items1.style.display, 'none', 'timer loop starts collapsed')
  assert.equal(toggle1.getAttribute('aria-expanded'), 'false')

  await act(async () => { toggle1.click() })
  assert.equal(items1.style.display, '', 'clicking toggle expands timer loop items')
  assert.equal(toggle1.getAttribute('aria-expanded'), 'true')

  // Live tick #3 arrives and replaces innerHTML; loop must stay expanded via stable fold-id!
  await act(async () => renderRow(html3))
  const toggle2 = host.querySelector('.schedule-loop-toggle') as HTMLButtonElement
  const items2 = host.querySelector('.schedule-loop-items') as HTMLElement
  assert.equal(items2.style.display, '', 'expanded timer loop stays open across live ticks')
  assert.equal(toggle2.getAttribute('aria-expanded'), 'true')
  assert.equal(host.querySelector('.schedule-loop-count')?.textContent, '3×')

  await act(async () => root.unmount())
  dom.window.close()
})

test('schedule timer CSS avoids overly bold countdown and double-dimmed dark-theme contrast', () => {
  const css = readFileSync(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')
  const root = postcss.parse(css)
  const rules = new Map<string, Record<string, string>>()
  root.walkRules(rule => {
    if (rule.parent?.type === 'atrule') return
    for (const sel of rule.selectors) {
      if (!/\.schedule-(icon|time|at|reason)$/.test(sel)) continue
      const decls: Record<string, string> = rules.get(sel) || {}
      rule.walkDecls(d => { decls[d.prop] = d.value })
      rules.set(sel, decls)
    }
  })

  const time = rules.get('.fleet-chat-shape .schedule-time')
  const icon = rules.get('.fleet-chat-shape .schedule-icon')
  const at = rules.get('.fleet-chat-shape .schedule-at')
  const reason = rules.get('.fleet-chat-shape .schedule-reason')
  assert.ok(time && icon && at && reason, 'all schedule typography selectors must exist')

  assert.equal(time['font-weight'], '400', 'countdown weight must be normal (not bold)')
  assert.equal(time.color, 'var(--text)')
  assert.equal(reason.color, 'var(--text)', 'purpose text must use legible --text, not --text-dim')
  assert.notEqual(reason.opacity, 'var(--ui-tone-rest)', 'purpose text must not be dimmed to --ui-tone-rest')
  assert.equal(icon.color, 'var(--text-muted)', 'timer icon must use readable --text-muted')
  assert.equal(icon.opacity, undefined, 'timer icon must not double-dim with opacity')
  assert.equal(at.color, 'var(--text-muted)', '@ time metadata must use readable --text-muted')
  assert.equal(at.opacity, undefined, '@ time metadata must not double-dim with opacity')
})
