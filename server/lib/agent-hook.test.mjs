import assert from 'node:assert/strict'
import test from 'node:test'

import { createAgentHookHandler } from './agent-hook.mjs'
import { nativeSubagentObligationsText } from '../../shared/native-subagent-obligations.mjs'

const NATIVE = [{
  event_id: 42, child_agent_id: 'fleet:child', child_name: 'parent:worker',
  sender_name: 'skip', native_agent_id: 'worker',
}]

function harness({ forwardFails = false, nativeFails = false } = {}) {
  const forwarded = []
  const errors = []
  const handle = createAgentHookHandler({
    forwardEvidence: async evidence => {
      forwarded.push(evidence)
      if (forwardFails) throw new Error('daemon unreachable')
    },
    nativeNotificationsFor: async () => {
      if (nativeFails) throw new Error('native lookup failed')
      return NATIVE
    },
    logError: error => errors.push(error),
  })
  const run = (name, options = {}) => handle({ agentId: 'fleet:a', event: { hook_event_name: name, tool_name: 'Bash' }, ...options })
  return { run, forwarded, errors }
}

test('prompt submit only returns pending native-subagent obligations', async () => {
  const { run, forwarded } = harness()
  assert.deepEqual(JSON.parse(await run('UserPromptSubmit')), {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: nativeSubagentObligationsText(NATIVE),
    },
  })
  assert.deepEqual(forwarded, [])
})

test('status hooks forward evidence without returning context', async () => {
  const { run, forwarded } = harness()
  for (const event of ['SessionStart', 'PreToolUse', 'Stop']) assert.equal(await run(event), '')
  assert.deepEqual(forwarded.map(({ activity }) => activity), ['thinking', 'idle'])
})

test('previous Codex presence-only hooks return no context and send no evidence', async () => {
  const { run, forwarded } = harness()
  assert.equal(await run('PreToolUse', { presenceOnly: true }), '')
  assert.deepEqual(forwarded, [])
})

test('a failure is logged and leaves the hook output empty', async () => {
  const { run, errors } = harness({ forwardFails: true, nativeFails: true })
  assert.equal(await run('PreToolUse'), '')
  assert.equal(await run('UserPromptSubmit'), '')
  assert.match(errors.join('\n'), /forward failed: agent=fleet:a error=daemon unreachable/)
  assert.match(errors.join('\n'), /native notifications failed: agent=fleet:a error=native lookup failed/)
})
