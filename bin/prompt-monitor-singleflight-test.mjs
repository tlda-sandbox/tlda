import assert from 'node:assert/strict'
import test from 'node:test'

import { createPromptMonitor, detectPrompt } from '../daemon/prompt-monitor.mjs'

test('a numbered proceed question surfaces without guessing which choice to send', () => {
  const question = 'Would you like to proceed?'
  const pane = question + '\n\n ❯ 1. Yes, clear context\n   2. Yes, manually approve edits\n   3. No'
  assert.deepEqual(detectPrompt(pane), {
    type: 'surface', reason: 'Waiting for an answer to “Would you like to proceed?”',
  })
  assert.equal(detectPrompt(question + '\n❯ ').type, 'none')
  assert.equal(detectPrompt('Do you want to proceed?\n❯ 1. Yes').reason, 'permission prompt')
})

test('a past numbered menu cannot cover the current permission prompt', () => {
  const old = 'Would you like to proceed?\n❯ 1. Yes, clear context\n  2. No\n'
  const current = '⏺ Read(notes.md)\nDo you want to proceed?\n❯ 1. Yes\n  2. No'
  assert.deepEqual(detectPrompt(old + current), detectPrompt(current))
})

test('a past numbered menu is no longer a question while the agent works', () => {
  const old = 'Would you like to proceed?\n❯ 1. Yes\n  2. No\n'
  assert.equal(detectPrompt(old + '✻ Reading…\n❯\n  ⏵⏵ bypass permissions on · esc to interrupt').type, 'none')
  assert.equal(detectPrompt(old + 'Now editing the introduction.').type, 'none')
  assert.equal(detectPrompt(old.trimEnd() + '\r✻ Working…').type, 'none')
  assert.equal(detectPrompt(old + 'ctrl-g to edit in vim · outline.md').type, 'surface')
})

test('the sweep reports a waiting agent once and leaves the numbered choice unanswered', async () => {
  let tick
  const sent = []
  const keys = []
  const monitor = createPromptMonitor({
    getAgents: () => [{ id: 'fleet:a', tmux_session: 'a', metadata: {} }],
    isArmed: () => true, hasActiveTerminalWatch: () => false,
    autoAcceptPrompt: async (...args) => keys.push(args),
    sendMsg: event => sent.push(event),
    log: { info() {}, warn() {}, error() {} },
    execFileP: async (_file, args) => {
      const command = args.at(-1)
      const begin = command.match(/tlda-pane-[^']+:begin/)[0]
      const end = command.match(/tlda-pane-[^']+:end/)[0]
      return { stdout: `${begin}\nWould you like to proceed?\n❯ 1. Yes, clear context\n  2. No\n${end}\n` }
    },
    setIntervalFn: fn => { tick = fn; return { unref() {} } },
  })
  monitor.startAutoAcceptSweep()
  for (let i = 0; i < 2; i++) {
    tick()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.deepEqual(keys, [])
  assert.equal(sent.length, 1)
  assert.equal(sent[0].agent_id, 'fleet:a')
  assert.equal(sent[0].type, 'terminal_attention')
  assert.match(sent[0].reason, /Would you like to proceed/)
})

test('prompt auto-accept sweep does not overlap fleet-wide captures', async () => {
  let captureCalls = 0
  let releaseCapture
  const firstCapture = new Promise(resolve => {
    releaseCapture = () => resolve({ stdout: '' })
  })
  const intervals = []
  const promptMonitor = createPromptMonitor({
    getAgents: () => [{
      id: 'fleet:prompt-singleflight',
      tmux_session: 'fleet-prompt-singleflight',
      dead: false,
      human: false,
      hibernating: false,
      metadata: {},
    }],
    isArmed: () => true,
    hasActiveTerminalWatch: () => false,
    autoAcceptPrompt: async () => {},
    sendMsg: () => true,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    execFileP: async () => {
      captureCalls += 1
      return firstCapture
    },
    setIntervalFn: (fn, ms) => {
      intervals.push({ fn, ms })
      return { unref() {} }
    },
  })

  promptMonitor.startAutoAcceptSweep()
  intervals[0].fn()
  intervals[0].fn()
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(captureCalls, 1)
  assert.equal(intervals.length, 1)

  releaseCapture()
  await new Promise(resolve => setImmediate(resolve))
})

test('a batched prompt is reread before accepting, and a changed prompt is left alone', async () => {
  const prompt = 'Update available!\nPress enter to continue'
  const accepted = []
  let tick
  let fresh = 'Allow this action? (y/n)'
  const monitor = createPromptMonitor({
    getAgents: () => [{ id: 'fleet:a', tmux_session: 'a', dead: false, human: false, hibernating: false, metadata: {} }],
    isArmed: () => true, hasActiveTerminalWatch: () => false,
    autoAcceptPrompt: async (...args) => accepted.push(args), sendMsg() {},
    log: { info() {}, warn() {}, error() {} },
    execFileP: async (_file, args) => {
      if (!args.includes('if-shell')) return { stdout: fresh }
      const command = args.at(-1)
      const begin = command.match(/tlda-pane-[^']+:begin/)[0]
      const end = command.match(/tlda-pane-[^']+:end/)[0]
      return { stdout: `${begin}\n${prompt}\n${end}\n` }
    },
    setIntervalFn: fn => { tick = fn; return { unref() {} } },
  })
  monitor.startAutoAcceptSweep()
  tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(accepted.length, 0)
  fresh = prompt
  tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(accepted, [['a', 'codex update continuation', 'Enter']])
})
