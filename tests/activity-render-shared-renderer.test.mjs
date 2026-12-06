/**
 * Reader text renders the same wherever it appears.
 *
 * Skip, 2026-08-25: "re chat render, i was seeing `\(` and `\[ ` not get
 * rendered in, at least, like edit tool calls", and then the requirement:
 * "gotta make sure we're using the same rendering code throughout so everything
 * works everywhere."
 *
 * `\(…\)` and `\[…\]` are the probe on every path here, because they are what he
 * saw fail — a delimiter chat accepts and a card did not. The other half of the
 * requirement matters just as much and is asserted too: code stays code. A diff
 * of a .ts file must not be run through a prose renderer.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  isReaderMarkdownPath,
  isReaderTexPath,
  renderActivityGroup,
  renderEditDiff,
} from '../src/fleet/activity-render.mjs'
import { activityEventMessage } from '../agent-runtime/activity-send.mjs'
import { buildDaemonActivityRecord } from '../server/lib/daemon-activity-ingest.mjs'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
// The chat renderer itself (src/fleet/utils.mjs) cannot be imported here: it
// imports katex's stylesheet, and Node has no loader for .css. So the assertion
// is on ROUTING, which is what the requirement actually is — the card must hand
// its text to the renderer chat uses rather than render text itself — plus the
// shared math normalizer, which is pure and is the thing Skip saw fail.
import { normalizeChatDisplayMathDelimiters } from '../shared/chat-math-normalize.mjs'

const RENDERED = '\u2713rendered\u2713'

/** Stands in for chat's renderMarkdown: same normalizer, and a visible mark so
 *  a test can tell whether a card went through it or printed text itself. */
function markingRenderer(calls) {
  return value => {
    calls.push(value)
    return `${RENDERED}${normalizeChatDisplayMathDelimiters(value)}${RENDERED}`
  }
}

function makeCtx(calls = []) {
  return {
    langFromFilePath: path => (/\.ts$/.test(path) ? 'typescript' : ''),
    highlightSyntax: value => value,
    renderMarkdown: markingRenderer(calls),
    preambleMacros: {},
    calls,
  }
}

const ctx = makeCtx()

const stripAnnotations = html => html.replace(/<annotation[\s\S]*?<\/annotation>/g, '')
const LITERAL_DELIMITERS = /\\\(|\\\)|\\\[|\\\]/

test('a markdown edit diff goes through the chat renderer', () => {
  const calls = []
  const html = renderEditDiff({
    file_path: 'notes/intro.md',
    old_string: 'Inline \\(a + b\\) and display \\[c = d\\].',
    new_string: 'Inline \\(a + z\\) and display \\[c = e\\].',
  }, makeCtx(calls))

  assert.equal(calls.length, 2, 'both sides of the diff went through it')
  assert.match(html, new RegExp(RENDERED), 'its output is what the card shows')
  // The delimiters Skip saw survive as literals: normalized to chat's own.
  assert.doesNotMatch(html, LITERAL_DELIMITERS)
  assert.match(html, /\$a \+ b\$/, 'inline math became chat inline math')
  assert.match(html, /\$\$c = d\$\$/, 'display math became chat display math')
})

test('a code edit diff never reaches the prose renderer', () => {
  const calls = []
  const source = 'const re = /\\(x\\)/ // \\[not math\\]'
  const html = renderEditDiff({
    file_path: 'src/thing.ts',
    old_string: source,
    new_string: source,
  }, makeCtx(calls))

  assert.equal(calls.length, 0, 'code is not prose')
  assert.match(html, /<pre><code>/, 'code renders as code')
  assert.doesNotMatch(html, new RegExp(RENDERED))
})

test('a tex edit diff still renders — the path that was already fixed', () => {
  const html = renderEditDiff({
    file_path: 'paper/main.tex',
    old_string: 'Inline \\(x\\) and display \\[y = x\\].',
    new_string: 'Inline \\(w\\) and display \\[y = w\\].',
  }, ctx)
  assert.match(html, /class="katex/)
  assert.doesNotMatch(stripAnnotations(html), LITERAL_DELIMITERS)
})

// Through the public path a reader actually sees, rather than the private
// function underneath it.
function renderResult(text, calls) {
  const groupCtx = {
    ...makeCtx(calls),
    agentLabel: () => 'agent',
    getNickClass: () => '',
    getAgents: () => [],
  }
  return renderActivityGroup([{
    from: 'fleet:agent',
    timestamp: '2026-08-25T06:00:00.000Z',
    _toolName: 'Bash',
    _toolArg: 'echo hi',
    _toolInput: { command: 'echo hi' },
    _prettyResult: text,
  }], groupCtx)
}

test('a tool result goes through the chat renderer, on escaped text', () => {
  const calls = []
  const rendered = renderResult('Result: \\(n = 3\\)', calls)
  assert.ok(calls.some(value => value.includes('n = 3')), 'the result went through the renderer')
  assert.match(rendered, new RegExp(RENDERED))
  assert.match(rendered, /\$n = 3\$/, 'chat delimiters, not the literal ones')

  // This path alone used to hand RAW tool output to the renderer, while every
  // other call site escaped first.
  const hostileCalls = []
  const hostile = renderResult('<img src=x onerror=alert(1)>', hostileCalls)
  const handed = hostileCalls.find(value => value.includes('img')) || ''
  assert.doesNotMatch(handed, /<img/, 'the renderer is handed escaped text')
  assert.doesNotMatch(hostile, /<img /, 'and no tag reaches the page')
})

test('a collapsed activity preview has one expand button and puts the agent in the detail', () => {
  const html = renderActivityGroup([{
    from: 'fleet:agent',
    timestamp: '2026-08-25T06:00:00.000Z',
    _isText: true,
    _text: 'First line\nLatest line',
  }], {
    ...ctx,
    agentLabel: () => 'Example Agent',
    getNickClass: () => '',
    getAgents: () => [],
  }, { proseFoldId: 'example' })

  const header = html.match(/<button[^>]+class="activity-header"[\s\S]*?<\/button>/)?.[0]
  assert.ok(header)
  assert.match(header, /aria-expanded="false"/)
  assert.match(header, /<span class="activity-expand" aria-hidden="true"><\/span>/)
  assert.match(header, /class="activity-expand-label">Expand activity</)
  assert.match(header, /Latest line/)
  assert.doesNotMatch(header, /Example Agent|activity-signal|First line/)
  assert.match(html, /class="activity-agent [^"]*">Example Agent<\/span>/)
})

test('the reader-text predicates are one decision, and they are narrow', () => {
  for (const path of ['a.md', 'a.MD', 'a.markdown', 'notes/b.qmd', 'c.mdx']) {
    assert.equal(isReaderMarkdownPath(path), true, path)
    assert.equal(isReaderTexPath(path), false, path)
  }
  assert.equal(isReaderTexPath('paper/main.tex'), true)
  for (const path of ['a.ts', 'a.mjs', 'a.py', 'a.json', 'a.txt', 'README', '', null, undefined]) {
    assert.equal(isReaderMarkdownPath(path), false, String(path))
    assert.equal(isReaderTexPath(path), false, String(path))
  }
})

test('ScheduleWakeup countdown, cron, and fired/cancelled cards render through the full daemon->server->browser wire', () => {
  const groupCtx = {
    ...makeCtx(),
    agentLabel: () => 'agy-neon',
    getNickClass: () => '',
    getAgents: () => [],
  }
  const fireAt = Date.now() + 90_000
  const wireToCard = evt => {
    const msg = activityEventMessage('fleet:agy', evt)
    const record = buildDaemonActivityRecord(msg)
    return convertChatEvent(record)
  }

  const scheduled = wireToCard({
    tool: 'ScheduleWakeup',
    arg: '1m 30s (cancel on any) — Check inbox',
    ts: new Date(fireAt - 90_000).toISOString(),
    id: 'call_s1',
    correlationId: 'call_s1',
    status: 'started',
    input: { delaySeconds: 90, fireAt, reason: 'Check inbox', timerCondition: 'any' },
  })
  const schedHtml = renderActivityGroup([scheduled], groupCtx)
  const localFire = new Date(fireAt)
  const pad = n => String(n).padStart(2, '0')
  const expectedLocalClock = `${pad(localFire.getHours())}:${pad(localFire.getMinutes())}:${pad(localFire.getSeconds())}`
  assert.match(schedHtml, /class="tool-pretty-result tool-pretty-schedule" data-fire-at="/)
  assert.match(schedHtml, new RegExp(`<span class="schedule-at">@ ${expectedLocalClock}</span>`))
  assert.match(schedHtml, /cancel on any/)
  assert.match(schedHtml, /Check inbox/)

  // Early-cancelled terminal update with the same correlationId flips the live
  // countdown card to cancelled in place with zero duplicate cards and no data-fire-at.
  const cancelledUpdate = wireToCard({
    tool: 'ScheduleWakeup',
    arg: '1m 30s (cancel on any) — Check inbox',
    ts: new Date(fireAt - 85_000).toISOString(),
    id: 'call_s1',
    correlationId: 'call_s1',
    status: 'cancelled',
    input: { delaySeconds: 90, fireAt, reason: 'Check inbox', timerCondition: 'any', cancelled: true },
  })
  const mergedCancelledHtml = renderActivityGroup([scheduled, cancelledUpdate], groupCtx)
  assert.equal((mergedCancelledHtml.match(/class="tool-line\b/g) || []).length, 1, 'exactly one ScheduleWakeup card after early cancel')
  assert.match(mergedCancelledHtml, /<span class="schedule-time">cancelled<\/span>/)
  assert.doesNotMatch(mergedCancelledHtml, /data-fire-at=/)

  const cron = wireToCard({
    tool: 'ScheduleWakeup',
    arg: 'cron */5 * * * * — Poll queue',
    ts: new Date().toISOString(),
    id: 'call_s2',
    correlationId: 'call_s2',
    status: 'started',
    input: { cron: '*/5 * * * *', reason: 'Poll queue' },
  })
  const cronHtml = renderActivityGroup([cron], groupCtx)
  assert.match(cronHtml, /cron \*\/5 \* \* \* \*/)
  assert.doesNotMatch(cronHtml, /data-fire-at=/)

  const fired = wireToCard({
    tool: 'ScheduleWakeup',
    arg: 'Timer fired: 6m timer — Check inbox',
    ts: new Date().toISOString(),
    id: 'conv/task-10',
    correlationId: 'conv/task-10',
    status: 'completed',
    input: { fired: true, label: '6m timer', reason: 'Check inbox' },
  })
  const firedHtml = renderActivityGroup([fired], groupCtx)
  assert.match(firedHtml, /<span class="schedule-time">fired<\/span>/)
  assert.doesNotMatch(firedHtml, /data-fire-at=/)
})

test('reasoning thinkingDurationMs survives wire ingest and renders Thought for X.Xs on folded and unfolded blocks', () => {
  const groupCtx = {
    ...makeCtx(),
    agentLabel: () => 'agy-neon',
    getNickClass: () => '',
    getAgents: () => [],
  }
  const shortMsg = activityEventMessage('fleet:agy', {
    tool: '_reasoning',
    arg: 'Short thought.',
    ts: '2026-12-06T12:00:00.000Z',
    thinkingDurationMs: 6000,
    duration: 6000,
  })
  const shortItem = convertChatEvent(buildDaemonActivityRecord(shortMsg))
  assert.equal(shortItem._thinkingDurationMs, 6000)
  const shortHtml = renderActivityGroup([shortItem], groupCtx, { proseFoldId: 'r0', foldReasoningOnly: true })
  assert.match(shortHtml, /<div class="reasoning-header">Thought for 6\.0s<\/div>/)
  assert.match(shortHtml, /class="activity-latest-prose">Thought for 6\.0s<\/span>/)

  const longLines = Array.from({ length: 10 }, (_, i) => `Reasoning line ${i + 1} with enough detail to fold cleanly.`).join('\n')
  const msg = activityEventMessage('fleet:agy', {
    tool: '_reasoning',
    arg: longLines,
    ts: '2026-12-06T12:00:00.000Z',
    thinkingDurationMs: 6300,
    duration: 6300,
  })
  const record = buildDaemonActivityRecord(msg)
  const item = convertChatEvent(record)
  assert.equal(item._thinkingDurationMs, 6300)

  const foldedHtml = renderActivityGroup([item], groupCtx, { proseFoldId: 'r1', foldReasoningOnly: true })
  assert.match(foldedHtml, /<div class="reasoning-header">Thought for 6\.3s<\/div>/)
  assert.match(foldedHtml, /class="activity-reasoning-block activity-reasoning-folded fold-collapsible"/)
  assert.match(foldedHtml, /class="activity-latest-prose">Thought for 6\.3s<\/span>/)
})

test('in-flight agy tool waiting card collapses cleanly into one settled card without duplicates', () => {
  const groupCtx = {
    ...makeCtx(),
    agentLabel: () => 'agy-neon',
    getNickClass: () => '',
    getAgents: () => [],
  }
  const started = convertChatEvent(buildDaemonActivityRecord(activityEventMessage('fleet:agy', {
    tool: 'Bash',
    arg: 'npm test',
    ts: '2026-12-06T12:00:00.000Z',
    id: 'call_42',
    correlationId: 'call_42',
    status: 'started',
    input: { command: 'npm test', waitingOn: 'Bash: npm test', _semanticOutputHandle: 'agy-step:call_42' },
  })))
  const waitingHtml = renderActivityGroup([started], groupCtx)
  assert.match(waitingHtml, /class="tool-line tool-waiting-line"/)
  assert.match(waitingHtml, /data-waiting-since="/)
  assert.match(waitingHtml, /Bash: npm test/)

  const settled = convertChatEvent(buildDaemonActivityRecord(activityEventMessage('fleet:agy', {
    tool: 'Bash',
    arg: 'npm test',
    ts: '2026-12-06T12:00:12.000Z',
    id: 'call_42',
    correlationId: 'call_42',
    status: 'completed',
    input: { command: 'npm test' },
    result: { line: 'Command exited with code 0' },
  })))
  const mergedHtml = renderActivityGroup([started, settled], groupCtx)
  assert.doesNotMatch(mergedHtml, /tool-waiting-line/)
  assert.equal((mergedHtml.match(/class="tool-line\b/g) || []).length, 1, 'exactly one settled tool card')
  assert.doesNotMatch(mergedHtml, /waitingOn/)
  assert.match(mergedHtml, /Command exited with code 0/)
})
