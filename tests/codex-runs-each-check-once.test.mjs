import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { codexNeedsPreToolBridge } from '../agent-launch/harness/lane-hooks.mjs'

const SHELL = 'Bash|bash|exec_command|shell|local_shell|exec|run_command'
const CHAT = 'mcp__tlda__chat|mcp__tlda__report'
const guard = { id: 'bash-guard-app', matcher: SHELL, run: '~/g/hook-node ~/g/bash-guard.mjs all app' }
const outbound = { id: 'outbound', matcher: CHAT, run: '~/g/hook-node ~/g/outbound.mjs' }
const policy = (...checks) => `~/g/hook-node ~/t/bin/policy-hook.mjs PreToolUse '${JSON.stringify(checks)}'`
const entry = (matcher, command, extra = {}) => ({ matcher, hooks: [{ type: 'command', command, ...extra }] })

function needs(t, claude, codex) {
  const lane = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-codex-checks-'))
  t.after(() => fs.rmSync(lane, { recursive: true, force: true }))
  for (const [dir, file, hooks] of [['claude', 'settings.json', claude], ['codex', 'hooks.json', codex]]) {
    fs.mkdirSync(path.join(lane, dir))
    if (hooks) fs.writeFileSync(path.join(lane, dir, file), JSON.stringify({ hooks: { PreToolUse: hooks } }))
  }
  return codexNeedsPreToolBridge(path.join(lane, 'codex'))
}

test('no bridge when Codex itself runs every check of the lane, however they are grouped', t => {
  const claude = [
    { matcher: SHELL, hooks: ['Bash(git push*)', 'Bash(git reset*)'].map(only => ({ type: 'command', command: policy(guard), if: only })) },
    entry(CHAT, policy(outbound)),
  ]
  assert.equal(needs(t, claude, [entry(`${SHELL}|${CHAT}`, policy(guard, outbound))]), false)
  assert.equal(needs(t, null, null), false)
  assert.equal(needs(t, null, [entry(SHELL, policy(guard))]), false)
  const plain = '/bin/check'
  assert.equal(needs(t, [entry('Edit|Write|apply_patch', plain)], [entry('Edit|Write|apply_patch', plain)]), false)
})

test('the bridge stays for anything Codex would miss', t => {
  const own = [entry(`${SHELL}|${CHAT}`, policy(guard, outbound))]
  for (const [what, claude, codex] of [
    ['a check Codex does not have', [entry(SHELL, policy(guard)), entry(CHAT, policy({ ...outbound, id: 'other' }))], own],
    ['the same check with other arguments', [entry(SHELL, policy({ ...guard, run: `${guard.run} more` }))], own],
    ['another time limit', [entry(SHELL, policy(guard), { timeout: 9 })], own],
    ['more tools than Codex has it for', [entry('Bash', policy({ ...guard, matcher: 'Bash' }))], [entry('exec_command', policy(guard))]],
    ['a name Codex never uses', [entry('Edit|Write', '/bin/check')], [entry('Edit|Write', '/bin/check')]],
    ['a tool Codex has no name for', [entry('Skill', '/bin/check')], [entry('Skill', '/bin/check')]],
    ['a pattern instead of names', [entry('mcp__.*', '/bin/check')], [entry('mcp__.*', '/bin/check')]],
    ['every tool', [entry('', '/bin/check')], [entry('', '/bin/check')]],
    ['no hooks of its own', [entry(SHELL, policy(guard))], null],
  ]) assert.equal(needs(t, claude, codex), true, what)
})
