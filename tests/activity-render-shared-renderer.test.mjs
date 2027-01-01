/**
 * Reader text renders the same wherever it appears.
 *
 * `\(` and `\[` were not rendered in edit tool calls. The same rendering code
 * has to be used throughout so everything works everywhere.
 *
 * `\(…\)` and `\[…\]` are the probe on every path here, because they are what
 * failed — a delimiter chat accepts and a card did not. The other half of the
 * requirement matters just as much and is asserted too: code stays code. A diff
 * of a.ts file must not be run through a prose renderer.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  isReaderMarkdownPath,
  isReaderTexPath,
  renderActivityGroup,
  roomyActivityLabel,
  renderEditDiff,
} from '../src/fleet/activity-render.mjs'
import { activityEventMessage } from '../agent-runtime/activity-send.mjs'
import { buildDaemonActivityRecord } from '../server/lib/daemon-activity-ingest.mjs'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
// The chat renderer itself (src/fleet/utils.mjs) cannot be imported here: it
// imports katex's stylesheet, and Node has no loader for.css. So the assertion
// is on ROUTING, which is what the requirement actually is — the card must hand
// its text to the renderer chat uses rather than render text itself — plus the
// shared math normalizer, which is pure and is the thing that failed.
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
  // The delimiters that survived as literals: normalized to chat's own.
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
    _text: 'First line\nSecond line\nThird line\nFourth line\nFifth line\nLatest line',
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

test('a Roomy turn has one plain disclosure, with the commands in the detail only', () => {
  const context = { ...ctx, agentLabel: () => 'gardener', getNickClass: () => '', getAgents: () => [] }
  const group = ['one.md', 'two.md'].map(file_path => ({
    from: 'fleet:agent', _toolName: 'Read', _toolStatus: 'completed', _toolArg: file_path, _toolInput: { file_path },
  }))
  const render = roomyWork => renderActivityGroup(group, context, { proseFoldId: 'example', roomyWork })
  const done = render('Worked for 3 minutes')
  assert.equal(done.match(/class="activity-header"/g)?.length, 1)
  assert.match(done, /class="activity-latest-prose">Worked for 3 minutes</)
  assert.match(done, /one\.md/)
  assert.match(done, /two\.md/)
  assert.deepEqual([...done.matchAll(/class="tool-name">([^<]+)</g)].map(m => m[1]), ['Reading one.md', 'Reading two.md'])
  assert.doesNotMatch(render(''), /activity-header/)
  assert.doesNotMatch(render(undefined), /roomy-work/)
})

test('opened Roomy work keeps the live descriptions, one per call, above the command and result', () => {
  const context = { ...ctx, agentLabel: () => 'example', getNickClass: () => '', getAgents: () => [] }
  const step = { from: 'fleet:agent', _toolCallId: 'b', _toolName: 'Bash',
    _toolInput: { command: 'ls beds', description: 'Check the two beds' }, _toolArg: 'ls beds' }
  const calls = [
    { from: step.from, _toolCallId: 'a', _toolName: 'tlda/thread', _toolInput: {} },
    { ...step, _toolStatus: 'started' },
    { ...step, _toolStatus: 'completed', _toolResult: { line: 'north' } },
  ]
  const opened = renderActivityGroup(calls, context, { roomyWork: 'Worked' })
  assert.deepEqual([...opened.matchAll(/class="tool-name">([^<]+)</g)].map(m => m[1]), ['Reading a conversation', 'Checking the two beds'])
  assert.match(opened, /Checking the two beds[\s\S]*code-card-bash[\s\S]*north/)
  const annotated = { ...step, _toolInput: { command: 'echo "a # b" # a note' } }
  const bash = renderActivityGroup([annotated], context, { roomyWork: 'Worked' })
  const code = bash.match(/<pre class="code-bash[^>]*>(.*?)<\/pre>/s)[1]
  assert.match(code, /a # b/)
  assert.doesNotMatch(code, /a note/)
  assert.match(renderActivityGroup(calls, context), /class="tool-name">tlda\/thread</)
})

test('Roomy names the current activity without commands, paths or filter syntax', () => {
  const label = (name, input) => roomyActivityLabel({ _toolName: name, _toolInput: input })
  const command = 'cat notes/chapter.tex'
  assert.equal(label('Bash', { command, description: command }), 'Running a command')
  assert.equal(label('Bash', { command, description: 'git status' }), 'Running a command')
  assert.equal(roomyActivityLabel({ _isText: true, _text: 'I ran `cat notes/chapter.tex`.' }), '')
  assert.equal(roomyActivityLabel({ _toolName: '_reasoning', _toolArg: 'mcp__tlda__thread()' }), '')
  assert.equal(label('Bash', { command, description: 'Check the layout, then change the caption' }), 'Checking the layout')
  assert.equal(label('Bash', { command, description: 'Read notes/chapter.tex and check the references' }), 'Reading chapter.tex')
  assert.equal(label('Bash', { command, description: 'Build the paper: inspect warnings' }), 'Building the paper')
  assert.equal(label('Read', { file_path: '/tmp/plots/image.png' }), 'Looking at a picture')
  assert.equal(label('Edit', { file_path: '/tmp/paper/notes.md' }), 'Editing notes.md')
  assert.equal(label('tlda/search', { query: 'from:author since:1h' }), 'Looking back through messages')
  assert.equal(label('tlda/search', { query: 'weather' }), 'Searching for “weather”')
  assert.equal(roomyActivityLabel({ _toolName: '_reasoning', _toolArg: '**Checking spacing**\nHere is a detail.' }), 'Checking spacing')
  assert.equal(roomyActivityLabel({ _isText: true, _text: 'The image is too tall. I can resize it.' }), 'The image is too tall.')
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
  assert.match(schedHtml, /class="tool-line tool-line-schedule tool-pretty-result tool-pretty-schedule" data-fire-at="/)
  assert.doesNotMatch(schedHtml, /delaySeconds:|fireAt:|timerCondition:/, 'unified ScheduleWakeup row must omit raw JSON header dump')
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
  assert.doesNotMatch(shortHtml, /activity-prose-fold|activity-header/, 'single short reasoning block stays inline without folding')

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

test('in-flight agy tool renders as the real call with inline waiting badge and settles cleanly into one card', () => {
  const groupCtx = {
    ...makeCtx(),
    agentLabel: () => 'agy-neon',
    getNickClass: () => '',
    getAgents: () => [],
  }
  const started = convertChatEvent(buildDaemonActivityRecord(activityEventMessage('fleet:agy', {
    tool: 'Bash',
    arg: 'Run unit tests',
    ts: '2026-12-06T12:00:00.000Z',
    id: 'call_42',
    correlationId: 'call_42',
    status: 'started',
    input: { command: 'npm test', toolSummary: 'Run unit tests', waitingOn: 'Bash: npm test', _semanticOutputHandle: 'agy-step:call_42' },
  })))
  const waitingHtml = renderActivityGroup([started], groupCtx)
  assert.doesNotMatch(waitingHtml, /tool-waiting-line|Waiting for output/)
  assert.match(waitingHtml, /class="tool-line tool-line-bash"/)
  assert.match(waitingHtml, /class="tool-bash-summary"[^>]*>Run unit tests<\/span>/)
  assert.match(waitingHtml, /class="tool-waiting-badge" data-waiting-since="/)
  assert.match(waitingHtml, /waiting · <span class="waiting-elapsed">/)
  assert.match(waitingHtml, /<pre class="code-bash"><code[^>]*>npm test<\/code><\/pre>/)
  assert.doesNotMatch(waitingHtml, /code-block-lang">bash/)
  assert.equal((waitingHtml.match(/class="code-block-copy[\s"]/g) || []).length, 1, 'single copy button in the Bash header')

  const settled = convertChatEvent(buildDaemonActivityRecord(activityEventMessage('fleet:agy', {
    tool: 'Bash',
    arg: 'Run unit tests',
    ts: '2026-12-06T12:00:13.000Z',
    id: 'call_42',
    correlationId: 'call_42',
    status: 'completed',
    duration: 13000,
    input: { command: 'npm test', toolSummary: 'Run unit tests' },
    result: { line: 'Command exited with code 0.' },
  })))
  const mergedHtml = renderActivityGroup([started, settled], groupCtx)
  assert.doesNotMatch(mergedHtml, /tool-waiting-badge|tool-waiting-line|Waiting for output/)
  assert.equal((mergedHtml.match(/class="tool-line\b/g) || []).length, 1, 'exactly one settled tool card')
  assert.match(mergedHtml, /class="tool-duration">13s<\/span>/)
  assert.doesNotMatch(mergedHtml, /waitingOn/)
  assert.doesNotMatch(mergedHtml, /Command exited with code 0/)
})

test('Bash cards unify header, promote Duration fallback, suppress boilerplate success lines, and order real results after the command', () => {
  const groupCtx = {
    ...makeCtx(),
    agentLabel: () => 'agy-neon',
    getNickClass: () => '',
    getAgents: () => [],
  }
  // Historical DB row carrying Duration: 13s in result.line with no duration field.
  const histDuration = convertChatEvent(buildDaemonActivityRecord(activityEventMessage('fleet:agy', {
    tool: 'Bash',
    arg: 'Git status check',
    ts: '2026-12-06T12:01:00.000Z',
    id: 'call_43',
    status: 'completed',
    input: { command: 'git status --short', toolSummary: 'Git status check' },
    result: { line: 'Duration: 13s' },
  })))
  const histHtml = renderActivityGroup([histDuration], groupCtx)
  assert.match(histHtml, /class="tool-bash-summary"[^>]*>Git status check<\/span>/)
  assert.match(histHtml, /class="tool-duration">13s<\/span>/)
  assert.doesNotMatch(histHtml, /tool-detail/)
  assert.doesNotMatch(histHtml, /code-block-header/)
  assert.doesNotMatch(histHtml, /class="tool-arg"/)

  // Failed Bash card keeps error text and renders it AFTER pre.code-bash.
  const failedBash = convertChatEvent(buildDaemonActivityRecord(activityEventMessage('fleet:agy', {
    tool: 'Bash',
    arg: 'Run failing check',
    ts: '2026-12-06T12:02:00.000Z',
    id: 'call_44',
    status: 'error',
    duration: 2400,
    input: { command: 'npm run lint', toolSummary: 'Run failing check' },
    result: { error: 'Command exited with code 1.' },
  })))
  const failedHtml = renderActivityGroup([failedBash], groupCtx)
  assert.match(failedHtml, /class="tool-duration">2\.4s<\/span>/)
  assert.match(failedHtml, /tool-detail tool-error">✗ Command exited with code 1\.<\/div>/)
  assert.ok(
    failedHtml.indexOf('<pre class="code-bash"') < failedHtml.indexOf('tool-detail tool-error'),
    'error detail renders after the command block, not wedged above it',
  )

  // Non-boilerplate success digest renders after pre.code-bash.
  const outputBash = convertChatEvent(buildDaemonActivityRecord(activityEventMessage('fleet:agy', {
    tool: 'Bash',
    arg: 'git diff --stat',
    ts: '2026-12-06T12:03:00.000Z',
    id: 'call_45',
    status: 'completed',
    input: { command: 'git diff --stat', toolSummary: 'git diff --stat' },
    result: { line: '3 files changed, 12 insertions(+)' },
  })))
  const outputHtml = renderActivityGroup([outputBash], groupCtx)
  assert.doesNotMatch(outputHtml, /tool-bash-summary/, 'summary identical to command is not repeated')
  assert.ok(
    outputHtml.indexOf('<pre class="code-bash"') < outputHtml.indexOf('3 files changed, 12 insertions(+)'),
    'real result line renders after the command block',
  )

  // Historical in-flight non-Bash agy call renders its real args + waiting badge without leaking waitingOn.
  const waitingRead = convertChatEvent(buildDaemonActivityRecord(activityEventMessage('fleet:agy', {
    tool: 'Read',
    arg: '/example/file.mjs',
    ts: '2026-12-06T12:04:00.000Z',
    id: 'call_46',
    status: 'started',
    input: { file_path: '/example/file.mjs', waitingOn: 'Read: /example/file.mjs', _semanticOutputHandle: 'agy-step:call_46' },
  })))
  const readHtml = renderActivityGroup([waitingRead], groupCtx)
  assert.match(readHtml, /class="tool-name">Read<\/span>/)
  assert.match(readHtml, /class="tool-waiting-badge" data-waiting-since="/)
  assert.doesNotMatch(readHtml, /waitingOn/)
})

test('single short prose-only or reasoning-only activity cards do not wrap in activity-prose-fold, while multi-line and tool-bearing cards still fold', () => {
  const groupCtx = {
    ...makeCtx(),
    agentLabel: () => 'agy-neon',
    getNickClass: () => '',
    getAgents: () => [],
  }
  const shortProseHtml = renderActivityGroup([{
    from: 'fleet:agy',
    timestamp: '2026-12-06T12:05:00.000Z',
    _isText: true,
    _text: 'Checking the test output now.',
  }], groupCtx, { proseFoldId: 'p-short' })
  assert.doesNotMatch(shortProseHtml, /activity-prose-fold|activity-header/)
  assert.match(shortProseHtml, /Checking the test output now\./)

  const shortReasoningHtml = renderActivityGroup([{
    from: 'fleet:agy',
    timestamp: '2026-12-06T12:05:05.000Z',
    _toolName: '_reasoning',
    _toolArg: 'One-line thought.',
  }], groupCtx, { proseFoldId: 'r-short', foldReasoningOnly: true })
  assert.doesNotMatch(shortReasoningHtml, /activity-prose-fold|activity-header/)
  assert.match(shortReasoningHtml, /One-line thought\./)

  const toolBearingHtml = renderActivityGroup([
    {
      from: 'fleet:agy',
      timestamp: '2026-12-06T12:05:10.000Z',
      _isText: true,
      _text: 'Short status line.',
    },
    {
      from: 'fleet:agy',
      timestamp: '2026-12-06T12:05:11.000Z',
      _toolName: 'Read',
      _toolStatus: 'completed',
      _toolInput: { file_path: '/example/a.mjs' },
    },
  ], groupCtx, { proseFoldId: 'p-with-tool' })
  assert.match(toolBearingHtml, /class="chat-activity-card activity-prose-fold fold-collapsible collapsed"/)
  assert.match(toolBearingHtml, /class="activity-latest-prose">Short status line\.<\/span>/)
})

test('TodoWrite, update_steps, and update_plan render a compact deduplicated checklist instead of raw JSON', () => {
  const groupCtx = {
    ...makeCtx(),
    agentLabel: () => 'agy-neon',
    getNickClass: () => '',
    getAgents: () => [],
  }
  const tick1 = convertChatEvent(buildDaemonActivityRecord(activityEventMessage('fleet:agy', {
    tool: 'TodoWrite',
    arg: '1/3 — Implement',
    ts: '2026-12-06T12:10:00.000Z',
    id: 'call_todo_1',
    status: 'completed',
    input: {
      todos: [
        { text: 'Inspect', status: 'completed' },
        { text: 'Implement', status: 'in_progress' },
        { text: 'Verify', status: 'pending' },
      ],
    },
    result: { line: 'OK' },
  })))
  const readBetween = convertChatEvent(buildDaemonActivityRecord(activityEventMessage('fleet:agy', {
    tool: 'Read',
    arg: '/example/a.mjs',
    ts: '2026-12-06T12:10:05.000Z',
    id: 'call_read_1',
    status: 'completed',
    input: { file_path: '/example/a.mjs' },
  })))
  const tick2 = convertChatEvent(buildDaemonActivityRecord(activityEventMessage('fleet:agy', {
    tool: 'TodoWrite',
    arg: '2/3 — Verify',
    ts: '2026-12-06T12:10:10.000Z',
    id: 'call_todo_2',
    status: 'completed',
    input: {
      todos: [
        { text: 'Inspect', status: 'completed' },
        { text: 'Implement', status: 'completed' },
        { text: 'Verify', status: 'in_progress' },
      ],
    },
    result: { line: 'OK' },
  })))
  const html = renderActivityGroup([tick1, readBetween, tick2], groupCtx)
  assert.equal((html.match(/tool-line-checklist/g) || []).length, 1, 'repeated TodoWrite snapshots dedup to one checklist')
  assert.match(html, /class="tool-name">Checklist<\/span>/)
  assert.match(html, /class="tool-checklist-progress">2\/3<\/span>/)
  assert.match(html, /checklist-done"><span class="checklist-mark" aria-hidden="true">✓<\/span><span class="checklist-text">Implement<\/span>/)
  assert.match(html, /checklist-active"><span class="checklist-mark" aria-hidden="true">▸<\/span><span class="checklist-text">Verify<\/span>/)
  assert.doesNotMatch(html, /tool-count|todos:|steps:|tool-detail">OK/)
  assert.doesNotMatch(html.match(/<div class="tool-line tool-line-checklist"[\s\S]*?<\/div>/)?.[0] || '', /tool-arg/)

  // Historical agy `update_steps` / `Update Steps` and Codex `update_plan` shapes render identically.
  const historicalStepsHtml = renderActivityGroup([{
    from: 'fleet:agy',
    timestamp: '2026-12-06T12:11:00.000Z',
    _toolName: 'Update Steps',
    _toolStatus: 'completed',
    _toolInput: {
      steps: [
        { title: 'Step A', status: 'done' },
        { title: 'Step B', status: 'pending' },
      ],
    },
  }], groupCtx)
  assert.match(historicalStepsHtml, /class="tool-checklist-progress">1\/2<\/span>/)
  assert.match(historicalStepsHtml, /checklist-done[^>]*><span[^>]*>✓<\/span><span class="checklist-text">Step A<\/span>/)
  assert.match(historicalStepsHtml, /checklist-pending[^>]*><span[^>]*>○<\/span><span class="checklist-text">Step B<\/span>/)

  const codexPlanHtml = renderActivityGroup([{
    from: 'fleet:codex',
    timestamp: '2026-12-06T12:11:05.000Z',
    _toolName: 'TodoWrite',
    _toolStatus: 'completed',
    _toolInput: {
      explanation: 'Moving to verification',
      plan: [
        { step: 'Patch renderer', status: 'completed' },
        { step: 'Run tests', status: 'in_progress' },
      ],
    },
  }], groupCtx)
  assert.match(codexPlanHtml, /class="tool-checklist-progress">1\/2<\/span>/)
  assert.match(codexPlanHtml, /class="tool-bash-summary"[^>]*>Moving to verification<\/span>/)
  assert.match(codexPlanHtml, /Patch renderer/)
})

test('manage_task renders concise single-line actions without raw UUID args', () => {
  const groupCtx = {
    ...makeCtx(),
    agentLabel: () => 'agy-neon',
    getNickClass: () => '',
    getAgents: () => [],
  }
  const cases = [
    [{ Action: 'status', TaskId: 'd8f0d7e2-d569-4844-a2bc-bd26b226be4a/task-213' }, 'Task status', 'task-213'],
    [{ Action: 'kill', TaskId: 'd8f0d7e2-d569-4844-a2bc-bd26b226be4a/task-214' }, 'Stop task', 'task-214'],
    [{ Action: 'list' }, 'List background tasks', ''],
    [{ Action: 'send_input', TaskId: 'd8f0d7e2-d569-4844-a2bc-bd26b226be4a/task-215', Input: 'yes' }, 'Send input', 'task-215 · yes'],
  ]
  for (const [input, expectedLabel, expectedTarget] of cases) {
    const html = renderActivityGroup([{
      from: 'fleet:agy',
      timestamp: '2026-12-06T12:12:00.000Z',
      _toolName: 'manage_task',
      _toolStatus: 'completed',
      _toolInput: input,
      _toolResult: input.Action === 'status' ? { line: 'Status: RUNNING' } : null,
    }], groupCtx)
    assert.match(html, new RegExp(`class="tool-name">${expectedLabel}<\\/span>`))
    if (expectedTarget) {
      assert.match(html, new RegExp(`class="tool-manage-task-target"[^>]*>${expectedTarget}<\\/span>`))
    }
    assert.doesNotMatch(html, /d8f0d7e2-d569-4844-a2bc-bd26b226be4a|Action:|TaskId:/)
    if (input.Action === 'status') {
      assert.match(html, /class="tool-detail">Status: RUNNING<\/div>/)
    }
  }
})

test('invoke_subagent renders role, metadata, wrapped fleet subagent link, and foldable brief', () => {
  const childSessionId = '11111111-2222-3333-4444-555555555555'
  const groupCtx = {
    ...makeCtx(),
    agentLabel: id => (id === 'fleet:child1' ? 'agy-neon:researcher' : 'agy-neon'),
    getNickClass: id => (id === 'fleet:child1' ? 'nick-subagent' : ''),
    getAgents: () => [{
      id: 'fleet:child1',
      name: 'agy-neon:researcher',
      parent_agent_id: 'fleet:agy',
      session_id: childSessionId,
    }],
  }
  const shortHtml = renderActivityGroup([{
    from: 'fleet:agy',
    timestamp: '2026-12-06T12:13:00.000Z',
    _toolName: 'invoke_subagent',
    _toolStatus: 'completed',
    _toolInput: {
      Role: 'Codebase Researcher',
      TypeName: 'research',
      Model: 'flash',
      Prompt: 'Check every caller of renderActivityGroup.',
      _semanticSubagentSessionId: childSessionId,
    },
    _toolResult: { line: `Created the following subagent: {"conversationId":"${childSessionId}"}` },
  }], groupCtx)
  assert.match(shortHtml, /class="tool-line tool-line-subagent"/)
  assert.match(shortHtml, /class="tool-name">Subagent<\/span>/)
  assert.match(shortHtml, /class="tool-subagent-role">Codebase Researcher<\/span>/)
  assert.match(shortHtml, /class="tool-subagent-meta">research<\/span>/)
  assert.match(shortHtml, /class="tool-subagent-meta">flash<\/span>/)
  assert.match(shortHtml, /class="agent-nick nick-subagent" data-agent-id="fleet:child1" data-agent-name="agy-neon:researcher">agy-neon:researcher<\/span>/)
  assert.match(shortHtml, /class="subagent-brief-inline"/)
  assert.match(shortHtml, /Check every caller of renderActivityGroup\./)
  assert.doesNotMatch(shortHtml, /subagent-brief-wrap|Created the following subagent|Role:|TypeName:|Prompt:/)

  const longPrompt = Array.from({ length: 12 }, (_, i) => `Requirement ${i + 1}: verify invariant carefully.`).join('\n')
  const longHtml = renderActivityGroup([{
    from: 'fleet:agy',
    timestamp: '2026-12-06T12:14:00.000Z',
    _toolName: 'invoke_subagent',
    _toolStatus: 'started',
    _toolInput: {
      Role: 'Verifier',
      Model: 'inherit',
      Prompt: longPrompt,
    },
  }], groupCtx)
  assert.match(longHtml, /class="tool-waiting-badge" data-waiting-since="/)
  assert.match(longHtml, /class="code-block-wrap code-card subagent-brief-wrap fold-collapsible"/)
  assert.match(longHtml, /12 lines — show all/)
  assert.doesNotMatch(longHtml, /tool-subagent-meta">inherit/, 'default inherit model is omitted')
})

test('spawn-mailbox and mint-mailbox both display as mint-mailbox in activity cards', () => {
  const groupCtx = {
    ...makeCtx(),
    agentLabel: () => 'agy-neon',
    getNickClass: () => '',
    getAgents: () => [],
  }
  for (const toolName of ['mcp__tlda__spawn-mailbox', 'mcp__tlda__mint-mailbox', 'tlda/spawn-mailbox']) {
    const html = renderActivityGroup([{
      from: 'fleet:agy',
      timestamp: '2026-12-06T12:15:00.000Z',
      _toolName: toolName,
      _toolStatus: 'completed',
      _toolInput: { mailbox_id: 'mailbox:7' },
    }], groupCtx)
    assert.match(html, /class="tool-name">mint-mailbox<\/span>/)
  }
})
