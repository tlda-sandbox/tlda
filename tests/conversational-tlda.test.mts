import test from 'node:test'
import assert from 'node:assert/strict'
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

test('Roomy remembers focus for one chat without changing the trial presentation', () => {
  const storage = memoryStorage()
  assert.equal(getRoomyFocus('garden', storage), 'discussion-thinking')
  setRoomyFocus('garden', 'discussion', storage)
  setChatPresentationOverride({ surface: 'index', agentId: 'garden', presentation: 'working', storage })
  assert.equal(getRoomyFocus('garden', storage), 'discussion')
  assert.equal(getRoomyFocus('other', storage), 'discussion-thinking')
  setRoomyFocus('garden', 'everything', storage)
  assert.equal(resolveChatPresentation({ surface: 'index', agentId: 'garden', trialEnabled: true, storage }), 'working')
})

const reader = 'reader'
const tool = { from: 'gardener', _activity: true, _toolName: 'Bash', timestamp: '2026-12-09T20:00:00Z' }
const thought = { ...tool, _toolName: '_reasoning' }
const words = { from: 'gardener', type: 'activity', _activity: true, _isText: true, _text: 'The soil is dry.', _dbId: 4, timestamp: '2026-12-09T20:03:00Z' }
const answer = { ...words, _activity: false, text: words._text }
const reply = { from: 'gardener', type: 'chat', recipients: [reader], timestamp: words.timestamp }
const prompt = { from: reader, type: 'chat', recipients: ['gardener'] }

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
