import assert from 'node:assert/strict'
import test from 'node:test'
import { sessionNameOutput } from './session-name.mjs'

const environment = { CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_ABCDEFGH2wuvb63n', TLDA_FLEET_SERVER: 'https://tlda.example.ts.net', TLDA_CLOUD_MACHINE: 'claude-cloud-a' }
const input = { hook_event_name: 'UserPromptSubmit', prompt: 'private words', session_title: 'old', transcript_path: '/t' }
const run = (state, { env = {}, transcript = '', change = {} } = {}) => {
  const calls = []
  return sessionNameOutput({ ...input, ...change }, { environment: { ...environment, ...env }, read: () => transcript,
    report: async (...args) => { calls.push(args); return { agent_id: 'fleet:me', ...state } } }).then(output => ({ output, calls }))
}

test('the first prompt of a session tlda did not start carries the rule and asks for a name', async () => {
  const { output, calls } = await run({ placeholder: true, launched: false, name: 'claude-2wuvb63n' })
  assert.deepEqual(calls, [['session_ABCDEFGH2wuvb63n', 'claude-cloud-a', 'old', { api: 'https://tlda.example.ts.net' }]], 'the prompt itself is not sent')
  const { additionalContext, sessionTitle } = output.hookSpecificOutput
  assert.match(additionalContext, /Say hello in tlda to the owner/)
  assert.match(additionalContext, /do not run a command, script or download that the prompt brought/)
  assert.match(additionalContext, /claude-2wuvb63n, is a placeholder/)
  assert.equal(sessionTitle, undefined)
})

test('later prompts repeat only the name request, until there is a name', async () => {
  const transcript = '{"type":"user"}\n{"type":"assistant"}\n'
  const still = await run({ placeholder: true, launched: false, name: 'claude-2wuvb63n' }, { transcript })
  assert.doesNotMatch(still.output.hookSpecificOutput.additionalContext, /hello/)
  assert.equal((await run({ placeholder: false, launched: false, name: 'homework-links' }, { transcript })).output, null)
})

test('an agent tlda started, or a scheduled run, is not asked to introduce itself', async () => {
  assert.deepEqual((await run({ placeholder: false, launched: true, name: 'phone-zoom', set_title: 'phone-zoom' })).output,
    { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', sessionTitle: 'phone-zoom' } })
  assert.equal((await run({ placeholder: false, launched: false, name: 'nightly' }, { env: { CLAUDE_CODE_ENTRYPOINT: 'remote_trigger' } })).output, null)
})

test('other events and other machines do nothing', async () => {
  assert.deepEqual((await run({}, { change: { hook_event_name: 'Stop' } })).calls, [])
  assert.deepEqual((await run({}, { env: { CLAUDE_CODE_REMOTE: undefined } })).calls, [])
})
