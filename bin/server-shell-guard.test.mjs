import assert from 'node:assert/strict'
import test from 'node:test'
import { shellCallsWithInsertions } from './server-shell-guard.mjs'

const lines = text => shellCallsWithInsertions(text).map(({ line }) => line)

test('a shell command with anything inserted is found, whatever the shell is called', () => {
  assert.deepEqual(lines("import { exec } from 'child_process'\nexec(`git log --before=\"${time}\"`)"), [2])
  assert.deepEqual(lines("import { exec as execCb } from 'node:child_process'\nimport { promisify } from 'util'\nconst raw = promisify(execCb)\nconst run = (cmd, opts = {}) => raw(cmd, { ...opts })\nawait run('git tag ' + name)\nawait run('git status')"), [5])
  assert.deepEqual(lines("const { execSync } = await import('child_process')\nexecSync(command)"), [2])
  assert.deepEqual(lines("import * as cp from 'child_process'\ncp.execSync(`rm ${path}`)"), [2])
  assert.deepEqual(lines("import { spawn } from 'child_process'\nspawn(program, [], { shell: true })"), [2])
  assert.deepEqual(lines("import { exec } from 'child_process'\nfunction tracked(cmd) { return new Promise(done => exec(cmd, done)) }\ntracked(`biber ${name}`)"), [2], 'a wrapper is not a way round it')
})

test('a command put together for a shell to run is found', () => {
  assert.deepEqual(lines("run('zsh', ['-lc', `command -v ${name}`])"), [1])
  assert.deepEqual(lines("const args = ['--', runner.shell || 'zsh', '-lc', command]"), [1])
  assert.deepEqual(lines("spawn('/bin/sh', ['-c', script])"), [1])
  assert.deepEqual(lines('const pane = `exec nice /bin/zsh -lc ${command}`'), [1])
  assert.deepEqual(lines([
    `run('zsh', ['-lc', 'command -v -- "$1"', 'zsh', name])`,
    "run('/bin/bash', ['-c', ['git archive \"$1\" | tar x', 'exit 0'].join('\\n'), 'bash', ref])",
    "run('git', ['-c', setting])",
    "run('python3', ['-c', script])",
    'const pane = `zsh -lc ${sq(command)}`',
  ].join('\n')), [])
})

test('fixed commands, arguments and regular expressions are left alone', () => {
  assert.deepEqual(lines("import { exec, execFile, execSync } from 'child_process'\nexec('git status || true')\nexecSync(`pkill -f \"x\" ` + '2>/dev/null')\nexecFile('git', ['log', `--before=${time}`])\nconst m = /a/.exec(text)\nconst metadata = { shell: true }"), [])
})
