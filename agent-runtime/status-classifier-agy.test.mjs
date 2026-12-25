import assert from 'node:assert/strict'
import test from 'node:test'

import { agyReadyForNotice, classifyPane, paneAllowsCompletedTurn, paneReadyForInput } from './status-classifier.mjs'
import { createAgentStatus } from '../daemon/agent-status.mjs'
import { createEvidenceAdmission } from '../daemon/agent-evidence.mjs'

test('agy pane with queued message footer and running background-task bar still classifies as thinking', () => {
  // Captured 2026-12-03 from live working agy panes: when a message is queued
  // behind an active turn, agy replaces `esc to cancel` with
  // `Press up to edit queued messages`, and a background-task bar pushes the
  // footer down.
  const queuedWithBgTask = [
    '● Ran 2 commands',
    '○ Running (ls -la agent-runtime/) (ctrl+o to expand)',
    '⣽  Running command... 1s',
    '└ Tip: When reviewing a file edit, press f to see the full diff.',
    '▸ 📬 Check your inbox(). You have a message from skip: ... (alt+m to send immediately)',
    '────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────',
    '  ● [22:56:44] sh run-dryrun.sh running',
    '────────────────────────────────────────────────────────────',
    '  Press up to edit queued messages    auto · Gemini 4 Neon · high · 1 task(s) · /tasks',
    '',
    '',
  ].join('\n')

  const res = classifyPane('agy', queuedWithBgTask)
  assert.equal(res.thinking, true)
  assert.equal(res.approval, false)
  assert.equal(paneAllowsCompletedTurn('agy', queuedWithBgTask), false)
  assert.equal(agyReadyForNotice(queuedWithBgTask), false)
})

test('agy pane with queued message footer and no spinner still classifies as thinking', () => {
  const queuedNoSpinner = [
    '  ● Prepare findings and proposal',
    '▸ 📬 Check your inbox(). (alt+m to send immediately)',
    '────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────',
    '  Press up to edit queued messages    auto · Gemini 4 Carbon · high',
  ].join('\n')

  assert.equal(classifyPane('agy', queuedNoSpinner).thinking, true)
})

test('idle agy pane with shortcuts footer never classifies as thinking even if scrollback has a spinner glyph', () => {
  const idlePane = [
    '  note: ⣽ spinner example from earlier log',
    '────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────',
    '? for shortcuts    auto · Gemini 4 Neon · high',
  ].join('\n')

  const res = classifyPane('agy', idlePane)
  assert.equal(res.thinking, false)
  assert.equal(paneAllowsCompletedTurn('agy', idlePane), true)
})

test('agy approval dialog stays approval=true and thinking=false', () => {
  const approvalPane = [
    'Run this command?',
    '> 1. Yes',
    '  2. No',
    'esc to cancel',
  ].join('\n')

  const res = classifyPane('agy', approvalPane)
  assert.equal(res.approval, true)
  assert.equal(res.thinking, false)
})

test('agy pane waiting on a timer or background task classifies as thinking with live detail, not idle', () => {
  const timerPane = [
    'I have scheduled a 90s timer and will check back.',
    '────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────',
    '  ● [07:22:41] 1m 30s timer running',
    '────────────────────────────────────────────────────────────',
    '? for shortcuts    auto · Gemini 4 Neon · high · 1 task(s) · /tasks',
  ].join('\n')

  const res = classifyPane('agy', timerPane)
  assert.equal(res.thinking, true)
  assert.equal(res.compacting, false)
  assert.equal(res.detail, '1m 30s timer running')
  assert.equal(paneAllowsCompletedTurn('agy', timerPane), false)
  assert.equal(paneReadyForInput('agy', timerPane), false)
  assert.equal(agyReadyForNotice(timerPane), true)

  const footerCountOnly = [
    '────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────',
    '? for shortcuts    auto · Gemini 4 Neon · high · 2 task(s) · /tasks',
  ].join('\n')
  const countRes = classifyPane('agy', footerCountOnly)
  assert.equal(countRes.thinking, true)
  assert.equal(countRes.detail, '2 task(s)')
  assert.equal(paneAllowsCompletedTurn('agy', footerCountOnly), false)
  assert.equal(paneReadyForInput('agy', footerCountOnly), false)
  assert.equal(agyReadyForNotice(footerCountOnly), true)

  // Live capture with a background subagent: no turn is running at `>`, so a
  // notice starts one immediately, while hibernation still sees the subagent.
  const subagentPane = [
    'Waiting for Fresh Cold Reader to finish.',
    '────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────',
    '● Agent(self: Fresh Cold Reader v2) · Gemini Neon  Running command · 13s',
    '────────────────────────────────────────────────────────────',
    '? for shortcuts    auto · Gemini Neon · xhigh · 1 subagent · /agents',
  ].join('\n')
  assert.equal(paneAllowsCompletedTurn('agy', subagentPane), false)
  assert.equal(agyReadyForNotice(subagentPane), true)

  const multilineDraftPane = [
    '────────────────────────────────────────────────────────────',
    '>',
    'second line of unsent draft',
    '────────────────────────────────────────────────────────────',
    '? for shortcuts    auto · Gemini Neon · xhigh · 1 task(s) · /tasks',
  ].join('\n')
  assert.equal(agyReadyForNotice(multilineDraftPane), false)
})

test('agy live spinner extracts status detail and detects compacting spinner', () => {
  const runningCmd = [
    '⣽  Running command... 12s',
    '────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────',
    'esc to cancel    auto · Gemini 4 Neon · high',
  ].join('\n')
  const runRes = classifyPane('agy', runningCmd)
  assert.equal(runRes.thinking, true)
  assert.equal(runRes.compacting, false)
  assert.equal(runRes.detail, 'Running command...')

  const compactingPane = [
    '⠋  Compacting conversation... 4s',
    '────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────',
    'esc to cancel    auto · Gemini 4 Neon · high',
  ].join('\n')
  const cmpRes = classifyPane('agy', compactingPane)
  assert.equal(cmpRes.compacting, true)
  assert.equal(cmpRes.thinking, false)
  assert.equal(cmpRes.detail, 'Compacting conversation...')
})

test('agent-status carries agy spinner and timer detail across live scans without collapsing to idle', async () => {
  let time = Date.parse('2026-12-06T12:22:41Z')
  let pane = [
    '⣽  Running command... 3s',
    '────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────',
    'esc to cancel    auto · Gemini 4 Neon · high',
  ].join('\n')
  const sent = []
  const agents = [{ id: 'fleet:agy-live', tmux_session: 'fleet-agy-live', session_id: 'conv-1', metadata: { kind: 'agy' } }]
  let admit
  const status = createAgentStatus({
    getAgents: () => agents,
    getAgent: id => agents.find(a => a.id === id),
    getAdmit: () => admit,
    harnessForAgent: () => ({ kind: 'agy' }),
    isConnected: () => true,
    statusScanMs: 3000,
    now: () => time,
    sendMsg: msg => sent.push(msg),
    capturePane: async () => ({ stdout: pane }),
  })
  admit = createEvidenceAdmission({ activity: status, now: () => time })
  status.armAgent('fleet:agy-live')

  await status.scanStatus()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].activity, 'thinking')
  assert.equal(sent[0].tool, 'Running command...')

  // Transition to waiting on a 1m 30s timer — updates tool detail while staying thinking.
  time += 3000
  pane = [
    '────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────',
    '  ● [07:22:41] 1m 30s timer running',
    '────────────────────────────────────────────────────────────',
    '? for shortcuts    auto · Gemini 4 Neon · high · 1 task(s) · /tasks',
  ].join('\n')
  await status.scanStatus()
  assert.equal(sent.length, 2)
  assert.equal(sent[1].activity, 'thinking')
  assert.equal(sent[1].tool, '1m 30s timer running')

  // Steady state stays silent (no spam on unchanged timer bar).
  time += 3000
  await status.scanStatus()
  assert.equal(sent.length, 2)
})
