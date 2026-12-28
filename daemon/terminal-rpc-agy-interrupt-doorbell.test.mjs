import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.TLDA_PANE_INPUT_DIR = mkdtempSync(join(tmpdir(), 'agy-interrupt-doorbell-'))
const { createTerminalRpc } = await import('./terminal-rpc.mjs')
const { createTerminalNoticeGate } = await import('../mcp-server/lib/terminal-notice-gate.mjs')

// agy 1.5.18 (Antigravity CLI), measured live 2026-11-28 on a disposable
// seat: the agent was working on A1 with doorbell B1 queued; one Escape
// stopped A1 and put B1 back in the composer, unsubmitted. These frames are
// that capture; the `●` line above it is A1's own transcript.
const DOORBELL = '📬 Check your inbox(). You have a message from appm-pm-sonnet: Task B1...'
const RULE = '────────────────────────────────────────────────────────────────'
const FOOTER = '                                    auto · Gemini 4 Neon · low'
const WORKING = ['● Bash(sleep 600)', '⠋ Working (esc to cancel)', RULE, '>', RULE, FOOTER].join('\n')
const interrupted = draft => [
  '● Bash(sleep 600)',
  '  ⎿  Interrupted · What should Antigravity CLI do instead?',
  RULE,
  draft ? `> ${draft}` : '>',
  RULE,
  FOOTER,
].join('\n')
// After Enter the doorbell is a submitted turn above an empty composer.
const SUBMITTED = [
  '● Bash(sleep 600)',
  '  ⎿  Interrupted · What should Antigravity CLI do instead?',
  `> ${DOORBELL}`,
  '⠋ Working (esc to cancel)',
  RULE,
  '>',
  RULE,
  FOOTER,
].join('\n')

// The gate's record lives beside the pane input lock, where the MCP sidecar
// writes it when it types a doorbell. Each test gets its own directory.
function gateIn(dir) {
  return createTerminalNoticeGate({ stateDir: dir })
}

function makeRpc(sessionKind, panes, { stateDir, sticky = false } = {}) {
  const keys = []
  let current = panes[0]
  const rpc = createTerminalRpc({
    tmuxArgs: [],
    log: { info() {}, warn() {}, error() {} },
    sendMsg() {},
    detectPrompt: () => ({ type: 'none' }),
    stripAnsi: null,
    promptCooldowns: new Map(),
    surfacedPrompts: new Map(),
    alivenessCache: new Map(),
    thinkingSpinnerRe: /[✢✳✶✻✽·*]\s+\S+…|[A-Z][a-z]+ing…/,
    interruptHintRe: /\b(?:esc|ctrl\+c)\s+to\s+(?:interrupt|cancel)\b/i,
    thinkingScanLines: 20,
    terminalSizePollMs: 5000,
    decideTerminalWatchExit: () => ({ terminalDead: false }),
    onArmAgent() {},
    onArmBySession() {},
    onSessionInventoryChanged() {},
    onPlanModeSeen() {},
    onPlanModeGone() {},
    hasPlanMode: () => false,
    resolveAgentRoute: () => ({ agent_id: 'fleet:test', session_id: 'session-1', tmux_session: 'fleet-test', session_kind: sessionKind }),
    resolveTerminalAgent: () => null,
    validateTmuxOwner: () => true,
    resolveMuseServeInterrupt: async () => null,
    resolveMuseServeState: () => null,
    noticeGate: () => gateIn(stateDir),
    agyDoorbellSettlePollMs: 1,
    execFileImpl: async (cmd, args) => {
      if (args.includes('send-keys')) {
        const key = args.at(-1)
        keys.push(key)
        // Escape stops the turn and pops the queued doorbell into the
        // composer; Enter submits whatever the composer holds; C-u empties it.
        if (key === 'Escape') current = panes[1]
        if (!sticky && key === 'Enter') current = panes[2] ?? current
        if (!sticky && key === 'C-u') current = interrupted('')
        return { stdout: '' }
      }
      return { stdout: current }
    },
  })
  return { rpc, keys }
}

const fresh = () => mkdtempSync(join(tmpdir(), 'agy-doorbell-gate-'))
const typed = (dir, { session = 'fleet-test', eventIds = [101] } = {}) =>
  gateIn(dir).noteNoticeSubmitted({ agentId: 'fleet:test', session, harness: 'agy', text: DOORBELL, eventIds })

test('agy: an interrupt that leaves an unread doorbell in the composer submits it with Enter', async () => {
  const stateDir = fresh()
  typed(stateDir)
  const { rpc, keys } = makeRpc('agy', [WORKING, interrupted(DOORBELL), SUBMITTED], { stateDir })
  const result = await rpc.handlers.interrupt({ agent: 'fleet:test' })
  assert.equal(result.stopped, true)
  assert.deepEqual(keys, ['Escape', 'Enter'])
  assert.deepEqual(result.doorbell, { settled: true, action: 'submitted', text: DOORBELL })
})

// The common case the first repair missed: the agent called inbox() during
// the interrupted turn, so the doorbell's mail is read and its unconsumed
// record is gone, yet the doorbell is back in the composer.
test('agy: an interrupt that leaves an already-read doorbell in the composer clears it', async () => {
  // Read by acknowledging its event in a complete or partial inbox(), or by a
  // later complete inbox() that found nothing unread.
  for (const [eventIds, drainedAll] of [[[101], true], [[101], false], [[], true]]) {
    const stateDir = fresh()
    typed(stateDir)
    gateIn(stateDir).noteInboxRead({ agentId: 'fleet:test', session: 'fleet-test', harness: 'agy', eventIds, drainedAll })
    if (eventIds.length) assert.equal(gateIn(stateDir).loadState({ agentId: 'fleet:test', session: 'fleet-test' }).unconsumedNotice, null)
    const { rpc, keys } = makeRpc('agy', [WORKING, interrupted(DOORBELL), SUBMITTED], { stateDir })
    const result = await rpc.handlers.interrupt({ agent: 'fleet:test' })
    assert.deepEqual(keys, ['Escape', 'C-u'], 'cleared, never submitted as an empty turn')
    assert.deepEqual(result.doorbell, { settled: true, action: 'cleared', text: DOORBELL })
  }
})

test('agy: a partial inbox() read that did not return the doorbell\'s event leaves it unread', async () => {
  const stateDir = fresh()
  typed(stateDir)
  gateIn(stateDir).noteInboxRead({ agentId: 'fleet:test', session: 'fleet-test', harness: 'agy', eventIds: [99], drainedAll: false })
  const { rpc, keys } = makeRpc('agy', [WORKING, interrupted(DOORBELL), SUBMITTED], { stateDir })
  const result = await rpc.handlers.interrupt({ agent: 'fleet:test' })
  assert.deepEqual(keys, ['Escape', 'Enter'])
  assert.equal(result.doorbell.action, 'submitted')
})

test('agy: a person\'s draft in the composer after an interrupt is never touched', async () => {
  for (const draft of ['please stop and wait for me', `${DOORBELL} and also check the build`, `wait — ${DOORBELL}`]) {
    for (const readFirst of [false, true]) {
      const stateDir = fresh()
      typed(stateDir)
      if (readFirst) gateIn(stateDir).noteInboxRead({ agentId: 'fleet:test', session: 'fleet-test', harness: 'agy', eventIds: [101], drainedAll: true })
      const { rpc, keys } = makeRpc('agy', [WORKING, interrupted(draft), SUBMITTED], { stateDir })
      const result = await rpc.handlers.interrupt({ agent: 'fleet:test' })
      assert.equal(result.stopped, true, draft)
      assert.deepEqual(keys, ['Escape'], draft)
      assert.equal(result.doorbell, undefined, draft)
    }
  }
})

test('agy: with no doorbell recorded for this pane, nothing in the composer is touched', async () => {
  for (const seed of [() => {}, dir => typed(dir, { session: 'another-pane' })]) {
    const stateDir = fresh()
    seed(stateDir)
    const { rpc, keys } = makeRpc('agy', [WORKING, interrupted(DOORBELL), SUBMITTED], { stateDir })
    const result = await rpc.handlers.interrupt({ agent: 'fleet:test' })
    assert.deepEqual(keys, ['Escape'])
    assert.equal(result.doorbell, undefined)
  }
})

test('agy: a doorbell that does not leave the composer is reported, not claimed', async () => {
  for (const readFirst of [false, true]) {
    const stateDir = fresh()
    typed(stateDir)
    if (readFirst) gateIn(stateDir).noteInboxRead({ agentId: 'fleet:test', session: 'fleet-test', harness: 'agy', eventIds: [101], drainedAll: true })
    const { rpc, keys } = makeRpc('agy', [WORKING, interrupted(DOORBELL)], { stateDir, sticky: true })
    const result = await rpc.handlers.interrupt({ agent: 'fleet:test' })
    const key = readFirst ? 'C-u' : 'Enter'
    assert.deepEqual(keys, ['Escape', key])
    assert.equal(result.doorbell.settled, false)
    assert.match(result.doorbell.reason, new RegExp(`still in the composer after ${key}`))
  }
})

test('other harnesses keep the interrupt as it was: Escape only', async () => {
  for (const kind of ['claude', 'codex', null]) {
    const stateDir = fresh()
    typed(stateDir)
    const { rpc, keys } = makeRpc(kind, [WORKING, interrupted(DOORBELL), SUBMITTED], { stateDir })
    const result = await rpc.handlers.interrupt({ agent: 'fleet:test' })
    assert.deepEqual(keys, ['Escape'], String(kind))
    assert.equal(result.doorbell, undefined, String(kind))
  }
})

// agy 1.6.4 (measured live 2026-12-28): Escape with multiple queued doorbells
// puts all of them into the composer separated by newlines, and C-u only clears
// the current line (a second C-u at column 0 is a no-op).
function makeMultiLineAgyRpc(initialLines, { stateDir } = {}) {
  const keys = []
  let working = true
  let lines = [...initialLines]
  let row = lines.length - 1
  let col = lines[row].length
  const render = () => {
    if (working) return WORKING
    const body = lines.map((line, i) => (i === 0 ? `> ${line}` : `  ${line}`))
    if (lines.length === 1 && lines[0] === '') body[0] = '>'
    return ['● Bash(sleep 600)', '  ⎿  Interrupted · What should Antigravity CLI do instead?', RULE, ...body, RULE, FOOTER].join('\n')
  }
  const rpc = createTerminalRpc({
    tmuxArgs: [],
    log: { info() {}, warn() {}, error() {} },
    sendMsg() {},
    detectPrompt: () => ({ type: 'none' }),
    stripAnsi: null,
    promptCooldowns: new Map(),
    surfacedPrompts: new Map(),
    alivenessCache: new Map(),
    thinkingSpinnerRe: /[✢✳✶✻✽·*]\s+\S+…|[A-Z][a-z]+ing…/,
    interruptHintRe: /\b(?:esc|ctrl\+c)\s+to\s+(?:interrupt|cancel)\b/i,
    thinkingScanLines: 20,
    terminalSizePollMs: 5000,
    decideTerminalWatchExit: () => ({ terminalDead: false }),
    onArmAgent() {},
    onArmBySession() {},
    onSessionInventoryChanged() {},
    onPlanModeSeen() {},
    onPlanModeGone() {},
    hasPlanMode: () => false,
    resolveAgentRoute: () => ({ agent_id: 'fleet:test', session_id: 'session-1', tmux_session: 'fleet-test', session_kind: 'agy' }),
    resolveTerminalAgent: () => null,
    validateTmuxOwner: () => true,
    resolveMuseServeInterrupt: async () => null,
    resolveMuseServeState: () => null,
    noticeGate: () => gateIn(stateDir),
    agyDoorbellSettlePollMs: 1,
    execFileImpl: async (cmd, args) => {
      if (args.includes('send-keys')) {
        const key = args.at(-1)
        keys.push(key)
        if (key === 'Escape') working = false
        else if (key === 'Enter') { lines = ['']; row = 0; col = 0 }
        else if (key === 'Down') { if (row < lines.length - 1) { row++; col = Math.min(col, lines[row].length) } }
        else if (key === 'C-e') { col = lines[row].length }
        else if (key === 'C-u') { lines[row] = lines[row].slice(col); col = 0 }
        else if (key === 'BSpace') {
          if (col > 0) { lines[row] = lines[row].slice(0, col - 1) + lines[row].slice(col); col-- }
          else if (row > 0) { col = lines[row - 1].length; lines[row - 1] += lines[row]; lines.splice(row, 1); row-- }
        }
        return { stdout: '' }
      }
      return { stdout: render() }
    },
  })
  return { rpc, keys, text: () => lines.join('\n') }
}

test('agy: an interrupt that leaves multiple already-read doorbells stacked in the composer clears every line', async () => {
  const stateDir = fresh()
  const B1 = '📬 Check your inbox(). You have a message from alice: first'
  const B2 = '📬 Check your inbox(). You have a message from bob: second'
  const B3 = '📬 Check your inbox(). You have a message from alice: third'
  const g = gateIn(stateDir)
  g.noteNoticeSubmitted({ agentId: 'fleet:test', session: 'fleet-test', harness: 'agy', text: B1, eventIds: [101] })
  g.noteNoticeSubmitted({ agentId: 'fleet:test', session: 'fleet-test', harness: 'agy', text: B2, eventIds: [102] })
  g.noteNoticeSubmitted({ agentId: 'fleet:test', session: 'fleet-test', harness: 'agy', text: B3, eventIds: [103] })
  g.noteInboxRead({ agentId: 'fleet:test', session: 'fleet-test', harness: 'agy', eventIds: [101, 102, 103], drainedAll: true })

  const { rpc, text } = makeMultiLineAgyRpc([B1, B2, B3], { stateDir })
  const result = await rpc.handlers.interrupt({ agent: 'fleet:test' })
  assert.equal(result.stopped, true)
  assert.deepEqual(result.doorbell, { settled: true, action: 'cleared', text: B3, count: 3 })
  assert.equal(text(), '')
})

test('agy: an interrupt that leaves stacked doorbells with unread mail submits them, and leaves human edits alone', async () => {
  const stateDir = fresh()
  const B1 = '📬 Check your inbox(). You have a message from alice: first'
  const B2 = '📬 Check your inbox(). You have a message from bob: second'
  const g = gateIn(stateDir)
  g.noteNoticeSubmitted({ agentId: 'fleet:test', session: 'fleet-test', harness: 'agy', text: B1, eventIds: [101] })
  g.noteInboxRead({ agentId: 'fleet:test', session: 'fleet-test', harness: 'agy', eventIds: [101], drainedAll: true })
  g.noteNoticeSubmitted({ agentId: 'fleet:test', session: 'fleet-test', harness: 'agy', text: B2, eventIds: [102] })

  const { rpc, keys, text } = makeMultiLineAgyRpc([B1, B2], { stateDir })
  const result = await rpc.handlers.interrupt({ agent: 'fleet:test' })
  assert.deepEqual(keys, ['Escape', 'Enter'])
  assert.deepEqual(result.doorbell, { settled: true, action: 'submitted', text: B2, count: 2 })
  assert.equal(text(), '')

  const edited = makeMultiLineAgyRpc([B1, `${B2} wait`], { stateDir })
  const res2 = await edited.rpc.handlers.interrupt({ agent: 'fleet:test' })
  assert.deepEqual(edited.keys, ['Escape'])
  assert.equal(res2.doorbell, undefined)
  assert.equal(edited.text(), `${B1}\n${B2} wait`)
})
