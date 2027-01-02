// Row 7 (tlda side): Staged silent-agent cause diagnosis (`out of credits`,
// `waiting at a prompt` including signed-out login screens, `process gone`,
// `machine unreachable`), stood-down skipping, and daemon prompt detection.
import assert from 'node:assert/strict'
import test from 'node:test'
import { detectPrompt } from '../daemon/prompt-monitor.mjs'
import {
  classifyPaneBlockReason,
  diagnoseSilentAgent,
  isStoodDownAgent,
} from './silent-agent-diagnosis.mjs'

test('classifyPaneBlockReason identifies out-of-credits and signed-out/prompt screens', () => {
  const agyCredits = classifyPaneBlockReason('\x1b[31mOut of AI credits\x1b[0m\nAdd credits to continue')
  assert.equal(agyCredits?.cause, 'out of credits')
  assert.match(agyCredits?.detail, /Out of AI credits/)

  const claudeLimit = classifyPaneBlockReason("You've hit your monthly spend limit · resets 3pm\n❯ 1. Stop and wait for limit to reset")
  assert.equal(claudeLimit?.cause, 'out of credits')

  const codexLimit = classifyPaneBlockReason("You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits")
  assert.equal(codexLimit?.cause, 'out of credits')

  const agySignedOut = classifyPaneBlockReason("You are currently not signed in.\nError: not signed in; run 'agy login' to sign in")
  assert.equal(agySignedOut?.cause, 'waiting at a prompt')
  assert.equal(agySignedOut?.subcause, 'not signed in')

  const claudeSignedOut = classifyPaneBlockReason('Session expired. Please run /login to sign in again.')
  assert.equal(claudeSignedOut?.cause, 'waiting at a prompt')
  assert.equal(claudeSignedOut?.subcause, 'not signed in')

  const permPrompt = classifyPaneBlockReason('Do you want to run Bash(rm -rf foo)?\n❯ 1. Yes\n  2. No')
  assert.equal(permPrompt?.cause, 'waiting at a prompt')
  assert.equal(permPrompt?.subcause, 'interactive prompt')

  const agyApproval = classifyPaneBlockReason('Waiting for approval\n❯ 1. Allow once')
  assert.equal(agyApproval?.cause, 'waiting at a prompt')

  assert.equal(classifyPaneBlockReason('❯ \nReady for input'), null)
})

test('diagnoseSilentAgent names each staged cause and routes to whoever can act', () => {
  // 1. Out of credits (from pane text OR recorded usage_limit), even if projected runtime_status lags
  const creditsFromPane = diagnoseSilentAgent({
    agent: { id: 'fleet:agy-1', name: 'bh-writer-opus-agy', daemon_key: 'mini:testing', runtime_status: { status: 'hibernating' } },
    daemonConnected: true,
    processAlive: true,
    paneText: 'Error: Out of AI credits. Please top up.',
  })
  assert.equal(creditsFromPane.cause, 'out of credits')
  assert.match(creditsFromPane.detail, /Out of AI credits/)

  const creditsFromUsageLimit = diagnoseSilentAgent({
    agent: { id: 'fleet:claude-1', usage_limit: { at: '2026-12-28T14:00:00Z', text: "You've hit your usage limit" } },
    daemonConnected: true,
    processAlive: true,
    paneText: '❯ ',
  })
  assert.equal(creditsFromUsageLimit.cause, 'out of credits')
  assert.match(creditsFromUsageLimit.detail, /usage limit/)

  // 2. Waiting at a prompt (including signed-out login screen)
  const signedOut = diagnoseSilentAgent({
    agent: { id: 'fleet:agy-2', daemon_key: 'mini:testing' },
    daemonConnected: true,
    processAlive: true,
    paneText: 'You are currently not signed in\nSign in with Google to continue',
  })
  assert.equal(signedOut.cause, 'waiting at a prompt')
  assert.equal(signedOut.subcause, 'not signed in')

  const waitingPrompt = diagnoseSilentAgent({
    agent: { id: 'fleet:claude-2', daemon_key: 'mini:testing' },
    daemonConnected: true,
    processAlive: true,
    paneText: 'Allow this command? (y/n)',
  })
  assert.equal(waitingPrompt.cause, 'waiting at a prompt')

  // 3. Process gone
  const processGone = diagnoseSilentAgent({
    agent: { id: 'fleet:gone-1', daemon_key: 'mini:testing' },
    daemonConnected: true,
    processAlive: false,
  })
  assert.equal(processGone.cause, 'process gone')
  assert.equal(processGone.actionableBy, 'on-call')

  const processGoneByError = diagnoseSilentAgent({
    agent: { id: 'fleet:gone-2', daemon_key: 'mini:testing' },
    daemonConnected: true,
    paneError: "tmux error: can't find session: fleet-gone-2",
  })
  assert.equal(processGoneByError.cause, 'process gone')

  // 4. Machine unreachable
  const unreachable = diagnoseSilentAgent({
    agent: { id: 'fleet:air-1', daemon_key: 'air:testing' },
    daemonConnected: false,
  })
  assert.equal(unreachable.cause, 'machine unreachable')
  assert.equal(unreachable.actionableBy, 'ops')
  assert.match(unreachable.detail, /air:testing/)
})

test('isStoodDownAgent skips dead, hibernating, retired, paused, and stood-down agents only', () => {
  assert.equal(isStoodDownAgent({ id: 'fleet:1', status: 'awake', labels: ['on-call'] }), false)
  assert.equal(isStoodDownAgent({ id: 'fleet:2', dead: true, status: 'awake' }), true)
  assert.equal(isStoodDownAgent({ id: 'fleet:3', status: 'hibernating' }), true)
  assert.equal(isStoodDownAgent({ id: 'fleet:4', status: 'awake', labels: ['stood-down'] }), true)
  assert.equal(isStoodDownAgent({ id: 'fleet:5', status: 'awake', labels: ['paused'] }), true)
  assert.equal(isStoodDownAgent({ id: 'fleet:6', status: 'awake', labels: ['retired'] }), true)
  assert.equal(isStoodDownAgent({ id: 'fleet:7', status: 'awake', metadata: { stoodDown: true } }), true)
})

test('daemon detectPrompt surfaces out-of-credits and not-signed-in panes', () => {
  const credits = detectPrompt('Model stopped: Out of AI credits')
  assert.equal(credits.type, 'surface')
  assert.match(credits.reason, /out of credits/i)

  const login = detectPrompt("You are currently not signed in — run 'agy login'")
  assert.equal(login.type, 'surface')
  assert.match(login.reason, /not signed in/i)
})
