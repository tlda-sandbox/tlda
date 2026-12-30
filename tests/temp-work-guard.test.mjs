import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { decideTempWork, tempRootOf } from '../shared/temp-work-guard.mjs'
import { SHELL_TOOLS } from '../shared/agent-mode.mjs'
import { writeModeFile } from '../agent-launch/agent-mode-file.mjs'

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-mode-hook.mjs')
const env = { HOME: '/home/someone', TMPDIR: '/var/folders/ab/cd1234/T/' }
const repo = '/tmp/clone'
const repoRootOf = file => file.startsWith(`${repo}/`) ? repo : null
const decide = (toolName, toolInput, more = {}) => decideTempWork({ toolName, toolInput, cwd: '/home/someone/work/paper', env, shellTools: SHELL_TOOLS, repoRootOf, ...more })
const write = file_path => decide('Write', { file_path, content: 'x' })
const shell = command => decide('Bash', { command })

test('temp is /tmp, /private/tmp, /var/folders/*/*/T and $TMPDIR; nothing else', () => {
  for (const file of ['/tmp/a', '/private/tmp/a/b', '/var/folders/ab/cd1234/T/x', '/private/var/folders/zz/yy/T/x']) assert.ok(tempRootOf(file), file)
  assert.equal(tempRootOf('/scratch/own/x', { tmpdir: '/scratch/own' }), '/scratch/own')
  for (const file of ['/home/someone/work/.worktrees/p', '/tmpfoo/x', '/var/folders/ab/cd/X/y', '/var/tmp/x']) assert.equal(tempRootOf(file), null, file)
})

test('rule 1: git worktree add into temp gets a warning, with the way out', () => {
  const warned = shell('git worktree add /tmp/paper-check main')
  assert.equal(warned.allow, true)
  assert.match(warned.warning, /Temp guard: .*a git worktree at \/tmp\/paper-check, which is under \/tmp/)
  assert.match(warned.warning, /~\/worktrees\/<name>/)
  assert.match(warned.warning, /verification\/ directory/)
  for (const command of [
    'git -C /home/someone/work/paper worktree add -b fix /private/tmp/fix',
    'git worktree add --detach "$TMPDIR/x" HEAD',
    'git worktree add ${TMPDIR}x',
    'git worktree add "$(mktemp -d)/w"',
    'P=/tmp/scratch; git worktree add -q $P/w origin/main',
    'cd /home/someone/work/paper && git worktree add -- /var/folders/ab/cd1234/T/w',
    'export W=/tmp/w\ngit worktree add $W',
  ]) assert.ok(shell(command).warning, command)
})

test('rule 1 leaves worktrees outside temp alone', () => {
  for (const command of [
    'git worktree add ~/worktrees/paper-check main',
    'git worktree add ../paper-check',
    'git worktree list',
    'git worktree remove /tmp/old',
    'echo git worktree add /tmp/x',
  ]) assert.equal(shell(command).warning, undefined, command)
})

test('rule 1: git clone into temp gets a warning across Claude, Codex, and Agy shell tools', () => {
  const warned = shell('git clone /srv/work/tlda /tmp/tlda-clone')
  assert.equal(warned.allow, true)
  assert.match(warned.warning, /Temp guard: .*a git clone at \/tmp\/tlda-clone, which is under \/tmp/)
  for (const command of [
    'git clone https://github.com/example/repo.git /private/tmp/repo',
    'git clone --depth 1 /srv/work/paper "$TMPDIR/paper-copy"',
    'git clone /srv/work/paper "$(mktemp -d)/paper"',
    'cd /tmp && git clone https://github.com/example/paper.git',
    'git -C /var/folders/ab/cd1234/T clone /srv/work/paper',
  ]) assert.ok(shell(command).warning, command)

  // Codex exec_command and Agy run_command payloads
  assert.ok(decide('exec_command', { cmd: 'git clone /srv/work/paper /tmp/c' }).warning)
  assert.ok(decide('run_command', { CommandLine: 'git clone /srv/work/paper /tmp/c' }).warning)

  // Negative control: git clone outside temp is allowed by the temp guard
  assert.equal(shell('git clone https://github.com/example/tool.git /srv/scratch/tool').allow, true)
})

test('rule 2: .lean, .tex and .qmd files in temp get a warning, from every file tool', () => {
  for (const file of ['/tmp/a/Main.lean', '/private/tmp/b/paper.tex', '/var/folders/ab/cd1234/T/deck.qmd']) {
    const warned = write(file)
    assert.equal(warned.allow, true, file)
    assert.match(warned.warning, new RegExp(`a \\.${file.split('.').pop()} file at ${file.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`))
  }
  assert.ok(decide('Edit', { file_path: '/tmp/a/Main.lean', old_string: 'a', new_string: 'b' }).warning)
  assert.ok(decide('apply_patch', '*** Begin Patch\n*** Add File: /tmp/x/proof.lean\n+theorem t : True := trivial\n*** End Patch').warning)
  assert.ok(decide('write_to_file', { TargetFile: '/tmp/x/notes.qmd' }).warning)
  assert.ok(decide('Write', { file_path: 'Main.lean' }, { cwd: '/tmp/session' }).warning, 'a relative path resolves against cwd')
})

test('rule 2: a .md in a git working tree in temp gets a warning; a loose .md note there is allowed', () => {
  assert.ok(write(`${repo}/README.md`).warning)
  assert.match(write(`${repo}/docs/plan.md`).warning, /\.md file in the git working tree \/tmp\/clone/)
  assert.equal(write('/tmp/notes/plan.md').allow, true)
})

test('rule 2: a work receipt in temp gets a warning', () => {
  assert.ok(write('/tmp/run/receipt.json').warning)
  assert.match(write('/tmp/run/build-Receipt.txt').warning, /a work receipt/)
})

test('rule 2: shell writes of work files into temp get a warning', () => {
  for (const command of [
    'cat > /tmp/x/Main.lean <<EOF\ntheorem t : True := trivial\nEOF',
    'echo hi >> /tmp/a.tex',
    'printf x 2>/dev/null >/tmp/b.qmd',
    'some-cmd | tee -a /tmp/receipt.md',
    'cp paper.tex /tmp/',
    'cp -R checks/Main.lean /tmp/build/Main.lean',
    'mv notes.qmd "$TMPDIR"',
    'rsync -a proof.lean /private/tmp/mirror/',
    'D=$(mktemp -d); cp Main.lean $D',
  ]) assert.ok(shell(command).warning, command)
})

test('exemptions: runtime paths, ordinary temp output, and programs that use temp on their own', () => {
  for (const command of [
    'node --test tests/paper.test.mjs',
    'NODE_ENV=test node --import tsx --test server/lib/build-quarto-homework.test.mjs',
    'latexmk -pdf paper.tex',
    'lake build',
    'quarto render deck.qmd',
    'echo log > /tmp/run.log',
    'cmd > /tmp/out.json 2>&1',
    'cp results.csv /tmp/',
    'ls /tmp/*.tex',
    'cat /tmp/x/Main.lean',
    'echo x > /tmp/tlda-pw-123/receipt.json',
    'cp a.qmd /tmp/tlda-fence-env/',
    'echo hi > /tmp/cc-socks/receipt',
  ]) assert.equal(shell(command).warning, undefined, command)
  for (const file of ['/tmp/run.log', '/tmp/x/out.json', '/tmp/tlda-pw-abc/page.qmd', '/home/someone/work/paper/verification/Main.lean', '/home/someone/work/.worktrees/p/paper.tex'])
    assert.equal(write(file).warning, undefined, file)
})

test("Claude's session scratchpad allows draft files while still warning on git worktrees and clones", () => {
  const scratch = '/private/tmp/claude-501/-Users-someone-work-paper/0f1e/scratchpad'
  assert.equal(write(`${scratch}/notes.md`).allow, true)
  assert.equal(write(`${scratch}/run.log`).allow, true)
  assert.equal(write(`${scratch}/mine.tex`).allow, true)
  assert.equal(write(`${scratch}/Main.lean`).allow, true)
  assert.equal(shell(`cat > ${scratch}/mine.tex <<EOF\nhi\nEOF`).allow, true)
  assert.equal(shell(`echo done > ${scratch}/status.txt`).allow, true)
  assert.ok(shell(`git worktree add ${scratch}/wt main`).warning)
  assert.ok(shell(`git clone /srv/work/paper ${scratch}/repo`).warning)
  // Outside the session scratchpad directory, work files under /tmp are still warned.
  assert.ok(write('/private/tmp/claude-501/loose.tex').warning)
})

test('reads and other tools are untouched', () => {
  assert.equal(decide('Read', { file_path: '/tmp/a/Main.lean' }).allow, true)
  assert.equal(decide('Grep', { pattern: 'x', path: '/tmp' }).allow, true)
})

test('the hook warns through the harness protocols and allows the rest', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-temp-guard-')))
  writeModeFile({ id: 'fleet:worker', mode: 'write', env: { HOME: home } })
  const run = payload => JSON.parse(execFileSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 30_000,
    env: { PATH: process.env.PATH, HOME: home, FLEET_ID: 'fleet:worker' },
  }).trim())
  const warned = run({ tool_name: 'Bash', tool_input: { command: 'git worktree add /tmp/paper-check main' }, cwd: '/' })
  assert.equal(warned.hookSpecificOutput?.permissionDecision, undefined)
  assert.match(warned.hookSpecificOutput.additionalContext, /Temp guard/)
  const agy = run({ toolCall: { name: 'write_to_file', args: { TargetFile: '/tmp/x/paper.tex' } } })
  assert.equal(agy.decision, 'allow')
  assert.match(agy.additionalContext, /Temp guard/)
  assert.deepEqual(run({ tool_name: 'Write', tool_input: { file_path: '/tmp/run.log', content: 'x' }, cwd: '/' }), {})
  assert.deepEqual(run({ tool_name: 'Bash', tool_input: { command: 'node --test tests/x.test.mjs' }, cwd: '/' }), {})
  writeModeFile({ id: 'fleet:worker', mode: 'look', env: { HOME: home } })
  const blocked = run({ tool_name: 'Write', tool_input: { file_path: '/tmp/x/paper.tex', content: 'x' }, cwd: '/' })
  assert.equal(blocked.hookSpecificOutput.permissionDecision, 'deny')
  fs.rmSync(home, { recursive: true, force: true })
})
