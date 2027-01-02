import test from 'node:test'
import assert from 'node:assert/strict'
import { fleetChatTargetForMode, retargetChatMode } from '../src/shapes/fleet-agent-filter-choices.ts'
import {
  applyConversationalModeSetting,
  applyDeferredDictationEdit,
  BROWSE_SIDEBAR_MIN_WIDTH,
  buildNewChatAgentName,
  classifyConversationalEvent,
  clearIndexWorkingOverrides,
  formatReadableAgentTitle,
  getRoomyFocus,
  roomyConversation,
  roomyWaitingQuestions,
  workLineAt,
  setRoomyFocus,
  isConversationalTrialEnabled,
  isHostedNonDaemonSeat,
  dictationBetween,
  partitionConversationalEvents,
  resolveChatPresentation,
  resolveDefaultIndexLayout,
  setChatPresentationOverride,
  shouldSuppressTransientMintImpossibleFilter,
} from '../src/fleet/conversationalMode.ts'

function memoryStorage() {
  const data = new Map<string, string>()
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, String(v)) },
    removeItem: (k: string) => { data.delete(k) },
  }
}

test('Roomy keeps the scope on a change of recipient', () => {
  for (const mode of ['dm-chat', 'dm-quiet', 'dm', 'agent'] as const) {
    const chat = fleetChatTargetForMode('reader', 'first', mode)
    assert.equal(retargetChatMode(chat, mode === 'agent' ? 'dm' : 'agent'), mode)
  }
  assert.equal(retargetChatMode({ filter: [] }, 'dm-chat'), 'dm-chat')
})

test('earlier chats keep their Roomy choice or stay folded, and only new chats use the captured default', () => {
  const storage = memoryStorage()
  const conversation = JSON.stringify(['canvas', 'garden'])
  const old = { panel: 'left', conversation }
  assert.equal(getRoomyFocus(old, storage), 'discussion-thinking')
  assert.equal(getRoomyFocus({ ...old, initial: 'everything' }, storage), 'everything')
  setRoomyFocus(conversation, 'everything', storage)
  assert.equal(getRoomyFocus(old, storage), 'everything')
  setRoomyFocus('left', 'discussion', storage)
  setChatPresentationOverride({ surface: 'index', agentId: 'garden', presentation: 'working', storage })
  assert.equal(getRoomyFocus(old, storage), 'discussion')
  assert.equal(getRoomyFocus({ panel: 'left', conversation: 'other' }, storage), 'discussion')
  assert.equal(getRoomyFocus({ panel: 'right', conversation }, storage), 'everything')
  setRoomyFocus('left', null, storage)
  assert.equal(getRoomyFocus({ panel: 'left', conversation: 'new', initial: 'everything' }, storage), 'everything')
  assert.equal(resolveChatPresentation({ surface: 'index', agentId: 'garden', trialEnabled: true, storage }), 'working')
})

test('a fresh front page reads the saved choice for this person only', () => {
  const storage = memoryStorage()
  const conversation = JSON.stringify(['index', 'garden'])
  setRoomyFocus(conversation, 'discussion', storage)
  assert.equal(getRoomyFocus({ conversation, initial: 'everything' }, storage), 'discussion')
  assert.equal(getRoomyFocus({ conversation: JSON.stringify(['index', 'bees']), initial: 'everything' }, storage), 'everything')
})

const reader = 'reader'
const tool = { from: 'gardener', _activity: true, _toolName: 'Bash', timestamp: '2026-12-09T20:00:00Z' }
const thought = { ...tool, _toolName: '_reasoning' }
const words = { from: 'gardener', type: 'activity', _activity: true, _isText: true, _text: 'The soil is dry.', _dbId: 4, timestamp: '2026-12-09T20:03:00Z' }
const answer = { ...words, _activity: false, text: words._text }
const reply = { from: 'gardener', type: 'chat', recipients: [reader], timestamp: words.timestamp }
const prompt = { from: reader, type: 'chat', recipients: ['gardener'] }

test('a reply keeps work on its own side, through a burst, idle, a second message and a reload', () => {
  const first = { ...reply, _dbId: 10 }
  const later = { ...tool, _dbId: 11, timestamp: first.timestamp }
  const second = { ...reply, _dbId: 13 }
  const busy = new Map([['gardener', Date.parse(first.timestamp)]])
  for (const early of [[], [tool]]) {
    const prefix = [prompt, ...early, first]
    const start = roomyConversation(prefix, 'discussion-thinking', { reader, working: busy })
    const project = (tail: any[], running = false) => roomyConversation([...prefix, ...tail], 'discussion-thinking', {
      reader, working: running ? busy : undefined, repliesWithoutWork: start.repliesWithoutWork,
    })
    assert.deepEqual(project([later], true).lines, [...start.lines, { ...later, _roomyWork: 'Working' }])
    const burst = [later, { ...later, _dbId: 12 }]
    const live = project(burst, true)
    assert.ok(live.live.has('gardener') && !live.thinking.has('gardener'))
    const folded = [...start.lines, ...burst.map(item => ({ ...item, _roomyWork: 'Worked' }))]
    assert.deepEqual(project(burst).lines, folded)
    assert.deepEqual(project([...burst, second]).lines, [...folded, second])
    assert.deepEqual(roomyConversation([...prefix, ...burst, second], 'discussion-thinking', { reader }).lines, [...folded, second])
    assert.deepEqual(project([thought]).lines, start.lines)
    assert.deepEqual(project([words]).lines, [...start.lines, { ...words, _roomyWork: 'Worked' }])
  }
})

test('a delayed event joins a fold above a seen reply only if that fold already existed', () => {
  const sent = { ...reply, _dbId: 10 }
  const late = { ...tool, _dbId: 9, timestamp: sent.timestamp }
  for (const early of [[], [tool]]) {
    const events = [prompt, ...early, sent]
    const { repliesWithoutWork } = roomyConversation(events, 'discussion-thinking', { reader })
    const merged = roomyConversation([prompt, ...early, late, sent], 'discussion-thinking', { reader, repliesWithoutWork })
    assert.equal(merged.lines.indexOf(sent), events.indexOf(sent) + (early.length ? 1 : 0))
    assert.equal(merged.lines.findIndex(m => m._dbId === 9), 2)
    assert.equal(merged.lines.at(2)._roomyWork, early.length ? 'Worked for 3 minutes' : 'Worked')
    const second = { ...sent, _dbId: 11 }
    const both = [prompt, ...early, late, sent, second]
    const more = roomyConversation(both, 'discussion-thinking', { reader, repliesWithoutWork: merged.repliesWithoutWork })
    assert.deepEqual(more.lines, [...merged.lines, second])
    assert.deepEqual(roomyConversation(both, 'discussion-thinking', { reader, repliesWithoutWork: more.repliesWithoutWork }).lines, more.lines)
  }
})

test('a reply collects only its own work, with questions, edits and requests still in the conversation', () => {
  const request = { ...tool, _toolName: 'request_user_input' }
  const error = { ...tool, _toolStatus: 'error', _toolResult: { error: 'missing' } }
  const question = { ...words, from: 'helper', _text: 'Which bed?' }
  const edit = { from: 'helper', type: 'chat', metadata: { compare: {} } }
  const events = [tool, thought, error, question, request, edit, reply]
  const talk = [{ ...question, _activity: false, text: question._text }, request, edit]
  assert.deepEqual(roomyConversation(events, 'discussion', { reader }).lines, [...talk, reply])
  assert.deepEqual(roomyConversation(events, 'discussion-thinking', { reader }).lines, [...talk,
    ...[tool, thought, error].map(item => ({ ...item, _roomyWork: 'Worked for 3 minutes' })), reply])
  const brief = { ...reply, timestamp: '2026-12-09T20:00:59Z' }
  assert.equal(roomyConversation([tool, brief], 'discussion-thinking', { reader }).lines[0]._roomyWork, 'Worked')
  assert.equal(roomyConversation(events, 'everything').lines, events)
})

test('only a chat to this reader in this turn replaces terminal answers, including after reload', () => {
  for (const recipients of [[reader], ['helper', reader], ['helper'], []]) {
    const chat = { ...reply, recipients }
    const events = [prompt, tool, chat, words, { ...prompt }, { ...words, _dbId: 6 }]
    const nextAnswer = { ...answer, _dbId: 6 }
    const expected = recipients.includes(reader) ? [prompt, chat, prompt, nextAnswer] : [prompt, chat, answer, prompt, nextAnswer]
    assert.deepEqual(roomyConversation(events, 'discussion', { reader }).lines, expected)
    const folded = roomyConversation(events, 'discussion-thinking', { reader }).lines
    assert.deepEqual(folded.filter(row => !row._activity), expected)
    assert.equal(folded.filter(row => row._roomyWork).length, recipients.includes(reader) ? 2 : 1)
  }
  assert.deepEqual(roomyConversation([reply, words], 'discussion').lines, [reply, answer])
})

test('only final words become talk, including a turn without tools, leaving marked notifications out', () => {
  const other = { ...prompt, recipients: ['helper'] }
  const note = { ...words, _dbId: 2, _text: 'I wonder why?' }
  const events = [note, other, thought, tool, words, { ...words, _text: '📬 Check your inbox' }]
  assert.deepEqual(roomyConversation(events, 'discussion', { reader }).lines, [other, answer])
  assert.deepEqual(roomyConversation([words], 'discussion-thinking', { reader }).lines, [answer])
  assert.deepEqual(roomyConversation([words, tool], 'discussion', { reader }).lines, [])
})

test('work opens live, ends on idle or stop, and after quiet an answer stays visible through later work', () => {
  const time = Date.parse(words.timestamp)
  const live = { reader, now: time + 100, working: new Map([['gardener', time - 100]]) }
  const waiting = roomyConversation([words], 'discussion-thinking', live)
  assert.equal(waiting.lines[0]._roomyWork, 'Working')
  assert.ok(waiting.live.has('gardener'))
  assert.equal(waiting.revisitAt, time + 4000)
  assert.deepEqual(roomyConversation([words], 'discussion', live).lines, [])
  assert.deepEqual(roomyConversation([words], 'discussion', { ...live, ended: new Set(['gardener']) }).lines, [answer])
  assert.deepEqual(roomyConversation([words], 'discussion', { ...live, now: waiting.revisitAt }).lines, [answer])
  assert.deepEqual(roomyConversation([words, tool, reply], 'discussion', { reader, shown: new Set([4]) }).lines, [answer, reply])
  const incoming = { ...words, _liveActivityReceivedAt: time }
  assert.equal(roomyConversation([incoming], 'discussion', { now: time + 100 }).revisitAt, time + 4000)
  assert.equal(roomyConversation([incoming], 'discussion', { now: time + 4000 }).lines[0].text, words._text)
})

test('a progress note on an idle reload stays in completed work', () => {
  const progress = { ...words, _isProgressText: true }
  const time = Date.parse(progress.timestamp)
  const idle = roomyConversation([progress], 'discussion-thinking', { reader, now: time + 30 * 60_000 })
  assert.equal(idle.lines[0]._roomyWork, 'Worked')
  assert.equal(idle.live.size, 0)
  const busy = roomyConversation([progress], 'discussion-thinking', {
    reader, now: time + 100, working: new Map([['gardener', time - 100]]),
  })
  assert.equal(busy.lines[0]._roomyWork, 'Working')
  assert.ok(busy.live.has('gardener'))
})

test('the work line holds through bursts, incomplete sentences and repeats, then clears on idle', () => {
  const reading = (n: number) => ({ ...tool, _toolName: 'Read', _toolInput: { file_path: `notes/section-${n}.tex` } })
  const first = workLineAt('a', reading(0), undefined, 0)
  assert.equal(first.line.label, 'Reading section-0.tex')
  const quick = workLineAt('a', reading(1), first.line, 300)
  assert.equal(quick.line, first.line)
  assert.equal(quick.revisitAt, 2000)
  let { line } = workLineAt('a', reading(2), quick.line, 2000)
  assert.equal(line.label, 'Reading section-2.tex')
  assert.equal(workLineAt('a', reading(0), line, 4100).line, line)
  const unfinished = { ...words, _text: 'Just a fragment' }
  assert.equal(workLineAt('a', unfinished, line, 4300).line, line)
  assert.equal(workLineAt('b', unfinished, line, 4300).line.label, 'Writing')
  const sentence = workLineAt('a', { ...words, _text: 'It is ready; there are two versions.' }, line, 5000)
  assert.equal(sentence.line.label, 'It is ready')
  assert.equal(workLineAt('a', reading(5), sentence.line, 7600).revisitAt, 10000)
  for (let n = 3; n <= 11; n++) line = workLineAt('a', reading(n), line, n * 2100).line
  assert.equal(line.recent.length, 10)
  assert.equal(workLineAt('a', reading(0), line, 26000).line.label, first.line.label)
  const live = roomyConversation([reading(0)], 'discussion-thinking', { working: new Map([['gardener', Date.parse(tool.timestamp)]]) })
  assert.equal(live.live.get('gardener')?.label, first.line.label)
  const idle = roomyConversation([reading(0)], 'discussion-thinking', { previousLines: live.live })
  assert.equal(idle.live.size, 0)
  assert.equal(idle.lines[0]._roomyWork, 'Worked')
})

test('a new busy time within a turn does not add a second disclosure that disappears on idle', () => {
  const second = { ...tool, timestamp: words.timestamp }
  const working = new Map([['gardener', Date.parse(second.timestamp)]])
  const project = (events: any[], busy = true) => roomyConversation(events, 'discussion-thinking', { reader, working: busy ? working : undefined })
  assert.deepEqual([...project([prompt]).thinking], ['gardener'])
  const burst = project([prompt, tool, second])
  assert.equal(burst.thinking.size, 0)
  assert.deepEqual(burst.lines.map(m => m._roomyWork), [undefined, 'Working', 'Working'])
  const idle = project([prompt, tool, second], false)
  assert.deepEqual(idle.lines.map(m => m._roomyWork), [undefined, 'Worked for 3 minutes', 'Worked for 3 minutes'])
  const direct = project([prompt, thought, reply])
  assert.equal(direct.thinking.size, 0)
  assert.deepEqual(direct.lines, [prompt, reply])
})

test('the next sentence appears after five seconds only if the same turn is still live', () => {
  const now = Date.parse(words.timestamp)
  const working = new Map([['gardener', now]])
  const first = roomyConversation([words], 'discussion-thinking', { now, working })
  const events = [words, { ...thought, timestamp: words.timestamp, _toolArg: 'Checking the other bed.' }]
  const queued = roomyConversation(events, 'discussion-thinking', { now: now + 300, working, previousLines: first.live })
  assert.equal(queued.live.get('gardener')?.label, words._text)
  assert.equal(queued.revisitAt, now + 5000)
  const due = { now: queued.revisitAt, previousLines: queued.live }
  const ongoing = roomyConversation(events, 'discussion-thinking', { ...due, working })
  assert.equal(ongoing.live.get('gardener')?.label, 'Checking the other bed.')
  const ended = roomyConversation(events, 'discussion-thinking', { ...due, now: now + 1000, ended: new Set(['gardener']) })
  assert.equal(ended.live.size, 0)
  assert.equal(ended.revisitAt, Infinity)
  assert.equal(roomyConversation(events, 'discussion-thinking', due).lines[0]._roomyWork, 'Worked')
  assert.equal(roomyConversation([{ ...reply, from: 'helper' }], 'discussion-thinking', due).live.size, 0)
})

test('isConversationalTrialEnabled is off by default and strictly opt-in/reversible', () => {
  const session = memoryStorage()
  assert.equal(isConversationalTrialEnabled({ search: '', session, prefEnabled: false }), false)
  assert.equal(isConversationalTrialEnabled({ search: '?conversational=1', session, prefEnabled: false }), true)
  // Persists across navigation within the tab session
  assert.equal(isConversationalTrialEnabled({ search: '?project=demo', session, prefEnabled: false }), true)
  // Explicitly reversible back to production defaults
  assert.equal(isConversationalTrialEnabled({ search: '?conversational=0', session, prefEnabled: false }), false)
  assert.equal(isConversationalTrialEnabled({ search: '', session, prefEnabled: false }), false)
  assert.equal(isConversationalTrialEnabled({ search: '', session, prefEnabled: true }), true)
})

test('resolveChatPresentation defaults index=conversational, canvas=working in trial, and preserves explicit overrides', () => {
  const storage = memoryStorage()
  assert.equal(resolveChatPresentation({ surface: 'index', trialEnabled: false, storage }), 'working')
  assert.equal(resolveChatPresentation({ surface: 'canvas', trialEnabled: false, storage }), 'working')

  assert.equal(resolveChatPresentation({ surface: 'index', trialEnabled: true, agentId: 'fleet:a1', storage }), 'conversational')
  assert.equal(resolveChatPresentation({ surface: 'canvas', trialEnabled: true, agentId: 'fleet:a1', storage }), 'working')

  // Explicit override on canvas sticks to the agent
  setChatPresentationOverride({ surface: 'canvas', presentation: 'conversational', agentId: 'fleet:a1', storage })
  assert.equal(resolveChatPresentation({ surface: 'canvas', trialEnabled: true, agentId: 'fleet:a1', storage }), 'conversational')

  // Switching to working on index sticks for that agent
  setChatPresentationOverride({ surface: 'index', presentation: 'working', agentId: 'fleet:a2', storage })
  assert.equal(resolveChatPresentation({ surface: 'index', trialEnabled: true, agentId: 'fleet:a2', storage }), 'working')

  // A choice made on the front page is not made in papers
  setChatPresentationOverride({ surface: 'index', presentation: 'conversational', agentId: 'fleet:a4', storage })
  assert.equal(resolveChatPresentation({ surface: 'canvas', trialEnabled: true, agentId: 'fleet:a4', storage }), 'working')
})

test('classifyConversationalEvent hides incidental progress, tool calls, and unrelated fleet traffic while surfacing failures and requests for input', () => {
  const active = new Set(['fleet:agent1'])
  const events = [
    { id: 1, type: 'chat', from: 'fleet:human', to: 'fleet:agent1', text: 'Half a thought...' },
    { id: 2, type: 'activity', from: 'fleet:agent1', text: 'Read file foo.tex' },
    { id: 3, type: 'timer', from: 'fleet:agent1', text: 'Timer 30s' },
    { id: 4, type: 'chat', from: 'fleet:other-busy-agent', to: 'fleet:human', text: 'Busy fleet update' },
    { id: 5, type: 'plan_approval', from: 'fleet:agent1', to: 'fleet:human', text: 'Approve plan?' },
    { id: 6, type: 'activity', from: 'fleet:agent1', metadata: { status: 'error', result: { error: 'Build failed' } } },
    { id: 7, type: 'chat', from: 'fleet:agent1', to: 'fleet:human', text: 'Considered math reply' },
  ]
  const { primary, details, unrelatedCount } = partitionConversationalEvents(events, active, 'fleet:human')
  assert.deepEqual(primary.map(e => e.id), [1, 5, 6, 7])
  assert.deepEqual(details.map(e => e.id), [2, 3])
  assert.equal(unrelatedCount, 1)
  assert.equal(classifyConversationalEvent({ type: 'terminal_attention', from: 'fleet:agent1' }, active, 'fleet:human'), 'primary')
})

test('isHostedNonDaemonSeat and buildNewChatAgentName', () => {
  assert.equal(isHostedNonDaemonSeat({ id: 'fleet:chatgpt-708e9334', friendly_name: 'dot' }), true)
  assert.equal(isHostedNonDaemonSeat({ id: 'fleet:5ad7fe4b', friendly_name: 'chat-1', runtime_status: { kind: 'idle' } }), false)

  assert.equal(buildNewChatAgentName(['dot', 'chat-1', 'chat-2']), 'chat-3')
})

test('deferred dictation hides partial words in memory and goes in at the cursor, spaced from what is there', () => {
  let buf = ''
  buf = applyDeferredDictationEdit(buf, 0, 0, 'We should check')
  buf = applyDeferredDictationEdit(buf, 0, 15, 'We should check the overlap bound')
  buf = applyDeferredDictationEdit(buf, buf.length, buf.length, ' when $h$ shrinks.')
  assert.equal(buf, 'We should check the overlap bound when $h$ shrinks.')
  assert.equal(dictationBetween('Note:', buf, ''), ' We should check the overlap bound when $h$ shrinks.')
  assert.equal(dictationBetween('', ' the bound ', 'holds'), 'the bound ')
  assert.equal(dictationBetween('Check ', 'the bound', '.'), 'the bound')
  assert.equal(dictationBetween('Existing draft', '', ''), '')
})

test('resolveDefaultIndexLayout defaults phone/narrow split to Single and 11-inch iPad+ to Browse (#12620165)', () => {
  assert.equal(BROWSE_SIDEBAR_MIN_WIDTH, 768)
  // iPhone & narrow iPad Split View collapse to Single
  assert.equal(resolveDefaultIndexLayout(390), 'single')
  assert.equal(resolveDefaultIndexLayout(460), 'single')
  assert.equal(resolveDefaultIndexLayout(767), 'single')
  // 11-inch iPad portrait (834px), landscape (1194px), and desktop default to Browse
  assert.equal(resolveDefaultIndexLayout(768), 'browse')
  assert.equal(resolveDefaultIndexLayout(834), 'browse')
  assert.equal(resolveDefaultIndexLayout(1194), 'browse')
  assert.equal(resolveDefaultIndexLayout(1440), 'browse')

  assert.equal(formatReadableAgentTitle('gardener', 'fleet:0c4ec4e1'), 'gardener')
  assert.equal(formatReadableAgentTitle('', 'fleet:0c4ec4e1'), '0c4ec4e1')
})

test('shouldSuppressTransientMintImpossibleFilter hides only transient fresh-mint lag while preserving real errors', () => {
  const pendingMint = { id: 'fleet:new12345', name: 'chat-1', mintedAt: 1000 }
  assert.equal(shouldSuppressTransientMintImpossibleFilter({
    pendingMint,
    activeTargetTokens: ['chat-1'],
    knownAgents: [{ id: 'fleet:0c4ec4e1', friendly_name: 'gardener' }],
    now: 3000,
  }), true)
  assert.equal(shouldSuppressTransientMintImpossibleFilter({
    pendingMint,
    activeTargetTokens: ['nonexistent-agent'],
    knownAgents: [{ id: 'fleet:0c4ec4e1', friendly_name: 'gardener' }],
    now: 3000,
  }), false)
  assert.equal(shouldSuppressTransientMintImpossibleFilter({
    pendingMint,
    activeTargetTokens: ['chat-1'],
    knownAgents: [{ id: 'fleet:new12345', friendly_name: 'chat-1' }],
    now: 3000,
  }), false)
  assert.equal(shouldSuppressTransientMintImpossibleFilter({
    pendingMint,
    activeTargetTokens: ['chat-1'],
    knownAgents: [],
    now: 20_000,
  }), false)
})

test('applyConversationalModeSetting cleanly switches Working -> Conversational -> Working on clean and existing sessions', () => {
  // 1. Clean session: starts off (Working), enables Conversational, disables back to Working, re-enables Conversational.
  const cleanSession = memoryStorage()
  const cleanStorage = memoryStorage()
  let cleanPref = false
  let currentUrl = 'https://example.test/'
  assert.equal(isConversationalTrialEnabled({ search: '', session: cleanSession, prefEnabled: cleanPref }), false)

  applyConversationalModeSetting(true, {
    agentId: 'fleet:gardener',
    panelKey: 'shape:standalone-chat:index',
    writePref: v => { cleanPref = v },
    locationHref: currentUrl,
    replaceUrl: next => { currentUrl = next },
    session: cleanSession,
    storage: cleanStorage,
  })
  assert.equal(cleanPref, true)
  assert.equal(isConversationalTrialEnabled({ search: new URL(currentUrl).search, session: cleanSession, prefEnabled: cleanPref }), true)
  assert.equal(resolveChatPresentation({ surface: 'index', trialEnabled: true, agentId: 'fleet:gardener', panelKey: 'shape:standalone-chat:index', storage: cleanStorage }), 'conversational')

  applyConversationalModeSetting(false, {
    agentId: 'fleet:gardener',
    panelKey: 'shape:standalone-chat:index',
    writePref: v => { cleanPref = v },
    locationHref: currentUrl,
    replaceUrl: next => { currentUrl = next },
    session: cleanSession,
    storage: cleanStorage,
  })
  assert.equal(cleanPref, false)
  assert.equal(isConversationalTrialEnabled({ search: new URL(currentUrl).search, session: cleanSession, prefEnabled: cleanPref }), false)

  applyConversationalModeSetting(true, {
    agentId: 'fleet:gardener',
    panelKey: 'shape:standalone-chat:index',
    writePref: v => { cleanPref = v },
    locationHref: currentUrl,
    replaceUrl: next => { currentUrl = next },
    session: cleanSession,
    storage: cleanStorage,
  })
  assert.equal(cleanPref, true)
  assert.equal(isConversationalTrialEnabled({ search: new URL(currentUrl).search, session: cleanSession, prefEnabled: cleanPref }), true)

  // 2. Existing session with ?conversational=1 AND stale localStorage 'working' override:
  // disabling strips ?conversational=1; re-enabling clears stale 'working' override so index enters Conversational.
  const existingSession = memoryStorage()
  const existingStorage = memoryStorage()
  let existingPref = true
  let existingUrl = 'https://example.test/?conversational=1&foo=bar'
  setChatPresentationOverride({ surface: 'index', presentation: 'working', agentId: 'fleet:gardener', panelKey: 'shape:standalone-chat:index', storage: existingStorage })
  assert.equal(resolveChatPresentation({ surface: 'index', trialEnabled: true, agentId: 'fleet:gardener', panelKey: 'shape:standalone-chat:index', storage: existingStorage }), 'working')

  applyConversationalModeSetting(false, {
    agentId: 'fleet:gardener',
    panelKey: 'shape:standalone-chat:index',
    writePref: v => { existingPref = v },
    locationHref: existingUrl,
    replaceUrl: next => { existingUrl = next },
    session: existingSession,
    storage: existingStorage,
  })
  assert.equal(existingPref, false)
  assert.equal(existingUrl, 'https://example.test/?foo=bar')
  assert.equal(isConversationalTrialEnabled({ search: new URL(existingUrl).search, session: existingSession, prefEnabled: existingPref }), false)

  // Re-enabling from Preferences (no agentId) clears stale 'working' overrides cleanly
  clearIndexWorkingOverrides({ storage: existingStorage })
  applyConversationalModeSetting(true, {
    writePref: v => { existingPref = v },
    locationHref: existingUrl,
    replaceUrl: next => { existingUrl = next },
    session: existingSession,
    storage: existingStorage,
  })
  assert.equal(existingPref, true)
  assert.equal(isConversationalTrialEnabled({ search: new URL(existingUrl).search, session: existingSession, prefEnabled: existingPref }), true)
  assert.equal(resolveChatPresentation({ surface: 'index', trialEnabled: true, agentId: 'fleet:gardener', panelKey: 'shape:standalone-chat:index', storage: existingStorage }), 'conversational')
})

test('a waiting question shows until its own agent moves again, and Roomy keeps it out of the transcript lines', () => {
  const t = (minute: number) => `2026-12-09T20:${String(minute).padStart(2, '0')}:00Z`
  const ask = (from: string, minute: number, extra: Record<string, unknown> = {}) => ({
    type: 'terminal_attention', _evType: 'terminal_attention', from, recipients: [reader],
    timestamp: t(minute), _dbId: minute, _reason: 'permission prompt: Write(lasso-size.md)',
    _snippet: 'Write(lasso-size.md)', _promptResponse: '', ...extra,
  })
  const worked = (from: string, minute: number) => ({ type: 'activity', _activity: true, _toolName: 'Bash', from, timestamp: t(minute), _dbId: 100 + minute })

  // A lone unanswered question is waiting, with the ask in the agent's words.
  assert.deepEqual(roomyWaitingQuestions([ask('gardener', 1)]), [{
    agentId: 'gardener', reason: 'permission prompt: Write(lasso-size.md)',
    snippet: 'Write(lasso-size.md)', timestamp: t(1), key: '1',
  }])
  // The agent moving again (answered in its terminal) clears it.
  assert.deepEqual(roomyWaitingQuestions([ask('gardener', 1), worked('gardener', 2)]), [])
  assert.deepEqual(roomyWaitingQuestions([ask('gardener', 1), { ...reply, timestamp: t(2) }]), [])
  // Work before the question does not clear it; neither do the reader's words
  // to the agent nor another agent's work.
  assert.equal(roomyWaitingQuestions([worked('gardener', 0), ask('gardener', 1)]).length, 1)
  assert.equal(roomyWaitingQuestions([ask('gardener', 1), { from: reader, type: 'chat', recipients: ['gardener'], timestamp: t(2) }]).length, 1)
  assert.equal(roomyWaitingQuestions([ask('gardener', 1), worked('beekeeper', 2)]).length, 1)
  // A response recorded on the event itself clears it.
  assert.deepEqual(roomyWaitingQuestions([ask('gardener', 1, { _promptResponse: 'approved' })]), [])
  // The latest question per agent wins, and two agents can wait at once.
  const second = ask('gardener', 3, { _reason: 'permission prompt: Bash(rm old.txt)' })
  const earlier = ask('gardener', 1)
  const answered = { ...second, _dbId: undefined, id: '3', metadata: { rejectedAt: t(4) } }
  assert.deepEqual(roomyWaitingQuestions([earlier, second, answered]), [])
  assert.deepEqual(roomyWaitingQuestions([answered, second, earlier]), [])
  assert.deepEqual(roomyWaitingQuestions([worked('gardener', 4), second, earlier]), [])
  assert.deepEqual(roomyWaitingQuestions([second, earlier]), roomyWaitingQuestions([second]))
  assert.deepEqual(roomyWaitingQuestions([second, { ...second, _snippet: 'updated' }]).map(q => q.snippet), ['updated'])
  assert.equal(roomyWaitingQuestions([ask('gardener', 1, { _dbId: undefined }), ask('beekeeper', 1, { _dbId: undefined })]).length, 2)
  const both = roomyWaitingQuestions([ask('beekeeper', 1), ask('gardener', 2), second])
  assert.deepEqual(both.map(q => [q.agentId, q.reason]), [
    ['beekeeper', 'permission prompt: Write(lasso-size.md)'],
    ['gardener', 'permission prompt: Bash(rm old.txt)'],
  ])
  // A start-screen wait has its own explicit clear mark, because reaching the
  // composer may still leave the agent idle. Only that stable reason uses it,
  // and the boundary is at-or-after the question's own timestamp.
  const startAsk = (from: string, minute: number) => ask(from, minute, {
    _reason: 'waiting at its start screen',
    _snippet: 'Quick safety check: Is this a project you trust?',
  })
  const cleared = (minute: number, from = 'gardener') => ({
    startupWaitClearedAtByAgent: new Map([[from, t(minute)]]),
  })
  assert.deepEqual(roomyWaitingQuestions([startAsk('gardener', 1)], cleared(1)), [])
  assert.deepEqual(roomyWaitingQuestions([earlier, startAsk('gardener', 2)], cleared(2)), [])
  assert.equal(roomyWaitingQuestions([startAsk('gardener', 1)], cleared(0)).length, 1)
  assert.equal(roomyWaitingQuestions([startAsk('gardener', 1)], cleared(2, 'beekeeper')).length, 1)
  assert.equal(roomyWaitingQuestions([ask('gardener', 1)], cleared(2)).length, 1)
  assert.deepEqual(
    roomyWaitingQuestions([startAsk('gardener', 1), startAsk('gardener', 4)], cleared(2)).map(q => q.timestamp),
    [t(4)],
  )
  // Fresh history marks this event type read at insert, even though the live
  // insertion row says otherwise. Read is not resolved: the unresolved ask
  // still waits, in the shape a history row reaches the dot count with.
  assert.deepEqual(roomyWaitingQuestions([{
    event_type: 'terminal_attention', from_id: 'gardener', id: 77,
    timestamp: t(1), read: true, readers: [reader],
    metadata: { reason: 'permission prompt: Write(lasso-size.md)', snippet: 'Write(lasso-size.md)' },
  }]), [{
    agentId: 'gardener', reason: 'permission prompt: Write(lasso-size.md)',
    snippet: 'Write(lasso-size.md)', timestamp: t(1), key: '77',
  }])
  assert.deepEqual(roomyWaitingQuestions([{
    event_type: 'terminal_attention', from_id: 'gardener', id: 78,
    timestamp: t(1), read: true, readers: [reader],
    metadata: { reason: 'permission prompt: Write(lasso-size.md)', approvedAt: t(2) },
  }]), [])
  assert.deepEqual(roomyWaitingQuestions([{
    event_type: 'terminal_attention', from_id: 'gardener', id: 79,
    timestamp: t(1), read: true, readers: [reader],
    metadata: { reason: 'permission prompt: Bash(pwd)', resumedAt: t(2) },
  }]), [])
  assert.deepEqual(roomyWaitingQuestions([ask('gardener', 1, { _waitResumedAt: t(2) })]), [])
  // A reviewed action rides the same event type but is its own workflow: it is
  // not a waiting question, and Roomy keeps its transcript row.
  const reviewed = ask('gardener', 1, { _reviewedAction: { state: 'pending' } })
  assert.deepEqual(roomyWaitingQuestions([reviewed]), [])
  // Roomy lines carry no card for it: the waiting row at the tail is its place.
  const lines = roomyConversation([prompt, ask('gardener', 1), reviewed], 'discussion-thinking', { reader }).lines
  assert.deepEqual(lines.filter((m: any) => m._evType === 'terminal_attention'), [reviewed])
})
