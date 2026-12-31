import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyConversationalModeSetting,
  applyDeferredDictationEdit,
  BROWSE_SIDEBAR_MIN_WIDTH,
  buildMovedProjectUrl,
  buildNewChatAgentName,
  classifyConversationalEvent,
  clearIndexWorkingOverrides,
  detectDirectMoveRequest,
  formatReadableAgentTitle,
  getSimulatedAgentMove,
  isConversationalTrialEnabled,
  isHostedNonDaemonSeat,
  mergeDictationIntoDraft,
  partitionConversationalEvents,
  partitionConversationalTurns,
  projectFrozenPickerOptions,
  recordSimulatedAgentMove,
  resolveChatPresentation,
  resolveConversationalDictationStatus,
  resolveConversationalPlainReferences,
  resolveConversationalSurfaceBg,
  resolveConversationalViewportMetrics,
  resolveDefaultIndexLayout,
  setChatPresentationOverride,
  shouldSuppressTransientMintImpossibleFilter,
  SIMULATED_MOVE_STEPS,
} from '../src/fleet/conversationalMode.ts'

function memoryStorage() {
  const data = new Map<string, string>()
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, String(v)) },
    removeItem: (k: string) => { data.delete(k) },
  }
}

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

test('resolveChatPresentation defaults index=conversational, canvas=working in trial, and preserves explicit overrides across moves', () => {
  const storage = memoryStorage()
  assert.equal(resolveChatPresentation({ surface: 'index', trialEnabled: false, storage }), 'working')
  assert.equal(resolveChatPresentation({ surface: 'canvas', trialEnabled: false, storage }), 'working')

  assert.equal(resolveChatPresentation({ surface: 'index', trialEnabled: true, agentId: 'fleet:a1', storage }), 'conversational')
  assert.equal(resolveChatPresentation({ surface: 'canvas', trialEnabled: true, agentId: 'fleet:a1', storage }), 'working')

  // Explicit override on canvas sticks to the agent across moves & index return
  setChatPresentationOverride({ presentation: 'conversational', agentId: 'fleet:a1', storage })
  assert.equal(resolveChatPresentation({ surface: 'canvas', trialEnabled: true, agentId: 'fleet:a1', storage }), 'conversational')

  // Switching to working on index sticks for that agent
  setChatPresentationOverride({ presentation: 'working', agentId: 'fleet:a2', storage })
  assert.equal(resolveChatPresentation({ surface: 'index', trialEnabled: true, agentId: 'fleet:a2', storage }), 'working')

  // Simulated move preserves chosen presentation on canonical agentId
  recordSimulatedAgentMove({
    agentId: 'fleet:a3',
    agentName: 'chat-1',
    targetProject: 'phase-paper',
    targetTitle: 'Phase Paper',
    presentation: 'conversational',
    movedAt: '2026-12-30T09:00:00Z',
    simulated: true,
  }, storage)
  assert.equal(getSimulatedAgentMove('fleet:a3', storage)?.targetProject, 'phase-paper')
  assert.equal(resolveChatPresentation({ surface: 'canvas', trialEnabled: true, agentId: 'fleet:a3', storage }), 'conversational')
  assert.equal(buildMovedProjectUrl('phase-paper', 'fleet:a3', 'conversational'), '/?project=phase-paper&conversational=1&chatAgent=fleet%3Aa3&chatPresentation=conversational')
})

test('classifyConversationalEvent keeps only human<->agent conversation plus input requests and blocking failures, hiding ambient peer chatter, lifecycle/build cards, and routine tool errors', () => {
  const active = new Set(['fleet:agent1'])
  const events = [
    { id: 1, type: 'chat', from: 'fleet:human', to: 'fleet:agent1', text: 'Half a thought...' },
    { id: 2, type: 'activity', from: 'fleet:agent1', text: 'Read file foo.tex' },
    { id: 3, type: 'timer', from: 'fleet:agent1', text: 'Timer 30s' },
    { id: 4, type: 'chat', from: 'fleet:other-busy-agent', to: 'fleet:human', text: 'Busy fleet update' },
    { id: 5, type: 'plan_approval', from: 'fleet:agent1', to: 'fleet:human', text: 'Approve plan?' },
    { id: 6, type: 'activity', from: 'fleet:agent1', metadata: { status: 'error', result: { error: 'rg not found' } } },
    { id: 7, type: 'chat', from: 'fleet:agent1', to: 'fleet:human', text: 'Considered math reply' },
    { id: 8, type: 'chat', from: 'fleet:agent1', to: 'fleet:peer2', text: 'Ambient peer chatter must stay out' },
    { id: 9, type: 'chat', from: 'fleet:peer2', to: 'fleet:agent1', text: 'Peer reply to agent1 must stay out' },
    { id: 10, type: 'delegate', from: 'fleet:agent1', to: 'fleet:peer2', text: 'Delegate card' },
    { id: 11, type: 'report', from: 'fleet:agent1', to: 'fleet:human', text: 'Done.' },
    { id: 12, type: 'chat', from: 'fleet:tlda', metadata: { type: 'build_result', name: 'overlap-notes' }, text: 'Built' },
    { id: 13, type: 'chat', from: 'fleet:human', to: 'fleet:agent1', _failed: true, text: 'Failed send stays visible' },
    { id: 14, type: 'kill-session', from: 'fleet:agent1', recipients: ['fleet:agent1'] },
    { id: 15, type: 'report', from: 'fleet:agent1', to: 'fleet:human', text: 'Completed the variance proof: the dual objective stays bounded under the quadratic penalty.' },
    { id: 16, type: 'report', from: 'fleet:agent1', to: 'fleet:peer2', text: 'Handing off the updated table rows to peer2 for formatting.' },
    { id: 17, type: 'task_done', from: 'fleet:agent1', to: 'fleet:human', text: 'Own immediate-feedback bandit inference in the hard regime, continuously on Mini' },
  ]
  const { primary, details, unrelatedCount } = partitionConversationalEvents(events, active, 'fleet:human')
  assert.deepEqual(primary.map(e => e.id), [1, 5, 7, 13, 14, 15])
  assert.deepEqual(details.map(e => e.id), [2, 3, 6, 10, 11, 17])
  assert.equal(unrelatedCount, 5) // 4 (other agent), 8 & 9 (ambient peer chatter), 12 (build_result not targeting active agent), 16 (peer-addressed report)
  assert.equal(classifyConversationalEvent({ type: 'terminal_attention', from: 'fleet:agent1' }, active, 'fleet:human'), 'primary')
  assert.equal(resolveConversationalSurfaceBg(null, false), '#ffffff')
  assert.equal(resolveConversationalSurfaceBg('warm', false), '#faf7f2')
  assert.equal(resolveConversationalSurfaceBg('fog', false), '#f3f7f8')
  assert.equal(resolveConversationalSurfaceBg(null, true), '#17181c')
  assert.equal(resolveConversationalSurfaceBg('warm', true), '#1b191c')
})

test('partitionConversationalTurns attaches folded details to their owning turn and keeps clean turns free of Details', () => {
  const active = new Set(['fleet:agent1'])
  const u1 = { id: 1, type: 'chat', from: 'fleet:human', to: 'fleet:agent1', text: 'Check the weights' }
  const tool1 = { id: 2, type: 'activity', from: 'fleet:agent1', text: 'python3 check.py' }
  const toolErr = { id: 3, type: 'activity', from: 'fleet:agent1', metadata: { status: 'error', result: { error: 'rg not found' } } }
  const a1 = { id: 4, type: 'chat', from: 'fleet:agent1', to: 'fleet:human', text: 'Max weight drops to 2.14.' }
  const u2 = { id: 5, type: 'chat', from: 'fleet:human', to: 'fleet:agent1', text: 'What about cubic basis?' }
  const a2 = { id: 6, type: 'chat', from: 'fleet:agent1', to: 'fleet:human', text: 'Stays strictly convex.' }
  const postTool = { id: 7, type: 'activity', from: 'fleet:agent1', text: 'running follow-up' }
  const u3 = { id: 8, type: 'chat', from: 'fleet:human', to: 'fleet:agent1', text: 'Check the next bound' }
  const activeWip = { id: 9, type: 'activity', from: 'fleet:agent1', text: 'running live step' }

  // Clean thread: a2 with no follow-up tools stays free of Details; follow-up tool
  // after assistant reply attaches directly to a2 (zero snap on subsequent send).
  const clean = partitionConversationalTurns([u1, tool1, toolErr, a1, u2, a2], active, 'fleet:human')
  assert.deepEqual(clean.primary.map(e => e.id), [1, 4, 5, 6])
  assert.deepEqual(clean.detailsByTurn.get(a1)?.map(e => e.id), [2, 3])
  assert.equal(clean.detailsByTurn.get(a2), undefined)
  assert.deepEqual(clean.trailingDetails, [])

  const postReply = partitionConversationalTurns([u1, tool1, toolErr, a1, u2, a2, postTool], active, 'fleet:human')
  assert.deepEqual(postReply.detailsByTurn.get(a2)?.map(e => e.id), [7])
  assert.deepEqual(postReply.trailingDetails, [])

  // While a live follow-up tool is still running (or agent is busy), hold newly
  // arrived steps out of a2 so nothing already on screen jumps while reading (#12653717).
  const livePostTool = { id: 70, type: 'activity', from: 'fleet:agent1', _toolStatus: 'started', text: 'running live check' }
  const whileBusy = partitionConversationalTurns([u1, tool1, toolErr, a1, u2, a2, livePostTool], active, 'fleet:human')
  assert.equal(whileBusy.detailsByTurn.get(a2), undefined)
  assert.deepEqual(whileBusy.trailingDetails.map(e => e.id), [70])

  // Work in progress after a user message stays in trailingDetails until the reply lands.
  const midTurn = partitionConversationalTurns([u1, tool1, toolErr, a1, u2, a2, u3, activeWip], active, 'fleet:human')
  assert.equal(midTurn.detailsByTurn.get(a2), undefined)
  assert.deepEqual(midTurn.trailingDetails.map(e => e.id), [9])
})

test('resolveConversationalPlainReferences turns raw fleet IDs into plain text without color or chip markup', () => {
  const agents = [
    { id: 'fleet:5ad7fe4b', friendly_name: 'labs-periph-neon' },
    { id: 'fleet:3290de09', friendly_name: 'app-chief-iv' },
  ]
  const html = '<p>Coordinate with fleet:5ad7fe4b and <code>fleet:3290de09</code>, keep <pre><code>fleet:5ad7fe4b</code></pre> raw.</p>'
  const out = resolveConversationalPlainReferences(html, agents)
  assert.equal(out, '<p>Coordinate with labs-periph-neon and app-chief-iv, keep <pre><code>fleet:5ad7fe4b</code></pre> raw.</p>')
  assert.equal(out.includes('ref-chip'), false)
  assert.equal(out.includes('agent-nick'), false)
})

test('detectDirectMoveRequest, isHostedNonDaemonSeat, buildNewChatAgentName, and move lifecycle steps', () => {
  const projects = [
    { key: 'phase-randomized', title: 'Phase Randomized Balancing' },
    { key: 'tryout', title: 'Tryout Paper' },
  ]
  assert.equal(detectDirectMoveRequest('Can you move yourself to Phase Randomized Balancing?', projects)?.key, 'phase-randomized')
  assert.equal(detectDirectMoveRequest('move to tryout', projects)?.key, 'tryout')
  assert.equal(detectDirectMoveRequest('Just thinking out loud about variance bounds.', projects), null)

  assert.equal(isHostedNonDaemonSeat({ id: 'fleet:chatgpt-708e9334', friendly_name: 'dot' }), true)
  assert.equal(isHostedNonDaemonSeat({ id: 'fleet:5ad7fe4b', friendly_name: 'chat-1', runtime_status: { kind: 'idle' } }), false)

  assert.equal(buildNewChatAgentName(['dot', 'chat-1', 'chat-2']), 'chat-3')
  assert.deepEqual(SIMULATED_MOVE_STEPS.map(s => s.id), ['finishing_turn', 'moving_workspace', 'waking', 'verifying'])
})

test('deferred dictation hides partial words in memory and merges cleanly into existing editable draft', () => {
  let buf = ''
  buf = applyDeferredDictationEdit(buf, 0, 0, 'We should check')
  buf = applyDeferredDictationEdit(buf, 0, 15, 'We should check the overlap bound')
  buf = applyDeferredDictationEdit(buf, buf.length, buf.length, ' when $h$ shrinks.')
  assert.equal(buf, 'We should check the overlap bound when $h$ shrinks.')
  assert.equal(mergeDictationIntoDraft('Note:', buf), 'Note: We should check the overlap bound when $h$ shrinks.')
  assert.equal(mergeDictationIntoDraft('', buf), 'We should check the overlap bound when $h$ shrinks.')
  assert.equal(mergeDictationIntoDraft('Existing draft', ''), 'Existing draft')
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
  assert.equal(formatReadableAgentTitle('fleet:gardener'), 'gardener')
  assert.equal(formatReadableAgentTitle('', 'fleet:0c4ec4e1'), '')
  assert.equal(formatReadableAgentTitle('b0fe2483', 'fleet:b0fe2483'), '')
  assert.equal(formatReadableAgentTitle('fleet:b0fe2483', 'fleet:b0fe2483'), '')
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
  setChatPresentationOverride({ presentation: 'working', agentId: 'fleet:gardener', panelKey: 'shape:standalone-chat:index', storage: existingStorage })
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

test('resolveConversationalDictationStatus grants fresh reopen grace on mid-recording mic restart and formats 375px-safe errors', () => {
  const baseSnap = {
    backend: 'deepgram',
    statusWord: 'mic dead',
    reason: 'mic not open',
    hardFailure: null,
    micOpen: false,
    micWarning: null,
    paused: false,
  }
  const state = { startedAt: 1000, hasOpened: false, micDeadSince: null as number | null, reconnectingSince: null as number | null }

  // Initial startup grace stays quiet
  assert.deepEqual(
    resolveConversationalDictationStatus(baseSnap, state, 2500),
    { kind: 'starting', message: '', canRetry: false },
  )

  // Mic opens cleanly
  assert.deepEqual(
    resolveConversationalDictationStatus({ ...baseSnap, statusWord: 'speaking', reason: null, micOpen: true }, state, 3000),
    { kind: 'listening', message: '', canRetry: false },
  )
  assert.equal(state.hasOpened, true)
  assert.equal(state.micDeadSince, null)

  // Mid-recording iOS mic track drop (e.g. restarting ~500ms later): fresh 4s grace, zero red warning!
  assert.deepEqual(
    resolveConversationalDictationStatus(baseSnap, state, 10000),
    { kind: 'listening', message: '', canRetry: false },
  )
  assert.deepEqual(
    resolveConversationalDictationStatus(baseSnap, state, 12500),
    { kind: 'listening', message: '', canRetry: false },
  )

  // Reopens inside grace -> resets micDeadSince
  assert.deepEqual(
    resolveConversationalDictationStatus({ ...baseSnap, statusWord: 'mic live', reason: null, micOpen: true }, state, 12800),
    { kind: 'listening', message: '', canRetry: false },
  )
  assert.equal(state.micDeadSince, null)

  // Brief mid-recording reconnect/buffered blip well past startup: fresh 4s grace from when it begins, resets when it clears!
  const blipSnap = { ...baseSnap, statusWord: 'buffered', reason: 'queued', micOpen: true }
  assert.deepEqual(
    resolveConversationalDictationStatus(blipSnap, state, 15000),
    { kind: 'listening', message: '', canRetry: false },
  )
  assert.deepEqual(
    resolveConversationalDictationStatus(blipSnap, state, 18500),
    { kind: 'listening', message: '', canRetry: false },
  )
  // Clears inside 4s -> resets reconnectingSince
  assert.deepEqual(
    resolveConversationalDictationStatus({ ...baseSnap, statusWord: 'speaking', reason: null, micOpen: true }, state, 18800),
    { kind: 'listening', message: '', canRetry: false },
  )
  assert.equal(state.reconnectingSince, null)
  // Lasts >= 4s -> muted kind: 'reconnecting' (not red error)
  const reconnectSnap = { ...baseSnap, statusWord: 'reconnecting', reason: 'relay closed', micOpen: true }
  assert.deepEqual(
    resolveConversationalDictationStatus(reconnectSnap, state, 30000),
    { kind: 'listening', message: '', canRetry: false },
  )
  assert.deepEqual(
    resolveConversationalDictationStatus(reconnectSnap, state, 34000),
    { kind: 'reconnecting', message: 'Reconnecting…', canRetry: true },
  )

  // Drops again and stays dead >= 4000ms -> "Microphone stopped" with Retry (never "mic not open")
  assert.deepEqual(
    resolveConversationalDictationStatus(baseSnap, state, 40000),
    { kind: 'listening', message: '', canRetry: false },
  )
  assert.deepEqual(
    resolveConversationalDictationStatus(baseSnap, state, 44000),
    { kind: 'error', message: 'Microphone stopped', canRetry: true },
  )

  // Permission denied -> short copy that fits 375px, NO Retry button
  assert.deepEqual(
    resolveConversationalDictationStatus({ ...baseSnap, hardFailure: 'Microphone permission denied' }, state, 45000),
    { kind: 'error', message: 'Microphone is off in Settings', canRetry: false },
  )

  // Paused -> "Paused. Tap to continue"
  assert.deepEqual(
    resolveConversationalDictationStatus({ ...baseSnap, paused: true, statusWord: 'paused' }, state, 46000),
    { kind: 'paused', message: 'Paused. Tap to continue', canRetry: false },
  )
})

test('resolveConversationalViewportMetrics computes keyboard overlap from height only and ignores tiny/empty heights', () => {
  assert.deepEqual(resolveConversationalViewportMetrics(812, 812), { height: 812, below: 0 })
  assert.deepEqual(resolveConversationalViewportMetrics(812, 510), { height: 510, below: 302 })
  assert.deepEqual(resolveConversationalViewportMetrics(812, null), { height: 812, below: 0 })
  assert.equal(resolveConversationalViewportMetrics(812, 180), null)
})

test('projectFrozenPickerOptions preserves open picker order while updating unread dots in place (#12673014)', () => {
  const snapshot = [
    { id: 'fleet:a', name: 'alpha', hasUnread: false },
    { id: 'fleet:b', name: 'beta', hasUnread: false },
  ]
  const refreshedLive = [
    { id: 'fleet:c', name: 'gamma', hasUnread: true },
    { id: 'fleet:b', name: 'beta', hasUnread: true },
    { id: 'fleet:a', name: 'alpha', hasUnread: false },
  ]
  assert.deepEqual(projectFrozenPickerOptions(snapshot, refreshedLive), [
    { id: 'fleet:a', name: 'alpha', hasUnread: false },
    { id: 'fleet:b', name: 'beta', hasUnread: true },
  ])
})
