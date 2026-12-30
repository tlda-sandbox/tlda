import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyDeferredDictationEdit,
  BROWSE_SIDEBAR_MIN_WIDTH,
  buildMovedProjectUrl,
  buildNewChatAgentName,
  classifyConversationalEvent,
  detectDirectMoveRequest,
  formatReadableAgentTitle,
  getSimulatedAgentMove,
  isConversationalTrialEnabled,
  isHostedNonDaemonSeat,
  mergeDictationIntoDraft,
  partitionConversationalEvents,
  recordSimulatedAgentMove,
  resolveChatPresentation,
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
