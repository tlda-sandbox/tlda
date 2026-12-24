import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { executeBridge, normalizeBridgeInput } from '../bin/lane-hook-bridge.mjs'

const file = '/example/figure.R'
const agy = (name, args) => ({ toolCall: { name, args }, workspacePaths: ['/example'], conversationId: 'session' })
const muse = (name, args) => ({ tool_name: name, tool_input: args, cwd: '/example', session_id: 'session' })

test('canonical edits retain deletions and distinguish Muse from Agy replace-all', () => {
  for (const [input, all] of [
    [agy('replace_file_content', { TargetFile: file, TargetContent: 'x', ReplacementContent: '', AllowMultiple: false }), false],
    [agy('edit_file', { Path: file, Target: 'x', Replacement: '' }), true],
    [muse('edit_file', { path: file, find: 'x', replace: '' }), undefined],
  ]) {
    const { canonicalToolName, toolInput } = normalizeBridgeInput(input)
    assert.equal(canonicalToolName, 'Edit')
    assert.equal(toolInput.file_path, file)
    assert.equal(toolInput.old_string, 'x')
    assert.equal(toolInput.new_string, '')
    assert.equal(toolInput.replace_all, all)
  }
})

function bridge(t, groups) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-bridge-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: groups } }))
  return (rawInput, runCommand) => executeBridge({ agentConfigDir: dir, harness: rawInput.toolCall ? 'agy' : 'muse', rawInput, runCommand })
}

test('hooks receive the path and all added text once, including the second Agy chunk', t => {
  const run = bridge(t, [{ matcher: 'Edit|MultiEdit|Write', hooks: [{ command: 'guard' }] }])
  const calls = []
  const guard = (_, payload) => {
    calls.push(payload)
    return '{"decision":"block","reason":"protected"}'
  }
  const chunks = [
    { TargetContent: 'a', ReplacementContent: '', AllowMultiple: false },
    { TargetContent: 'b', ReplacementContent: 'c', AllowMultiple: true },
  ]
  for (const input of [
    agy('write_to_file', { TargetFile: file, CodeContent: '' }),
    agy('replace_file_content', { TargetFile: file, TargetContent: 'a', ReplacementContent: 'b' }),
    agy('multi_replace_file_content', { TargetFile: file, ReplacementChunks: chunks }),
  ]) assert.deepEqual(run(input, guard), { decision: 'deny', reason: 'protected' })
  const result = run(muse('edit_file', { path: file, find: 'c', replace: 'd' }), guard)
  assert.equal(result.hookSpecificOutput.permissionDecision, 'deny')
  assert.deepEqual(calls.map(c => c.tool_name), ['Write', 'Edit', 'MultiEdit', 'Edit'])
  for (const call of calls) {
    assert.equal(call.tool_input.file_path, file)
    assert.equal(call.cwd, '/example')
    assert.equal(call.session_id, 'session')
  }
  assert.equal(calls[0].tool_input.content, '')
  assert.equal(calls[1].tool_input.new_string, 'b')
  assert.deepEqual(calls[2].tool_input.edits.map(e => [e.old_string, e.new_string, e.replace_all]), [['a', '', false], ['b', 'c', true]])
  assert.equal(calls[3].tool_input.new_string, 'd')
})

test('different fused policies run an identical Bash guard once and retain a distinct denial', t => {
  const bash = { id: 'bash-guard', matcher: 'Bash|run_command', run: 'guard all' }
  const edit = { id: 'edit', matcher: 'Edit', run: 'edit' }
  const command = hooks => `hook-node /example/policy-hook.mjs PreToolUse '${JSON.stringify(hooks)}'`
  const policies = [[edit, bash], [bash], [{ ...bash, run: 'guard all content' }]]
  const run = bridge(t, policies.map(p => ({ matcher: 'Edit|Bash', hooks: [{ command: command(p) }] })))
  for (const input of [agy('run_command', { CommandLine: 'pwd' }), muse('bash', { command: 'pwd' })]) {
    const calls = []
    const result = run(input, cmd => {
      calls.push(cmd)
      return cmd.includes('all content') ? '{"decision":"block","reason":"content"}' : ''
    })
    assert.deepEqual(calls, [command(policies[0]), command(policies[2])])
    assert.equal(result.decision ?? result.hookSpecificOutput.permissionDecision, 'deny')
  }
})
