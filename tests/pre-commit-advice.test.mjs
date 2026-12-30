import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

function checkout(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'advisory-commit-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, HOME: cwd } })
  const run = (...args) => {
    const result = git(...args)
    assert.equal(result.status, 0, result.stderr)
    return result
  }
  run('init', '--template=', '-b', 'change')
  run('config', 'user.name', 'Hook Test')
  run('config', 'user.email', 'test@example.invalid')
  run('config', 'commit.gpgsign', 'false')
  const bin = fileURLToPath(new URL('../bin', import.meta.url))
  symlinkSync(bin, join(cwd, 'bin'), 'dir')
  const hook = join(cwd, '.git/hooks/pre-commit')
  run('config', 'core.hooksPath', join(cwd, '.git/hooks'))
  mkdirSync(join(cwd, '.git/hooks'), { recursive: true })
  copyFileSync(join(bin, 'git-hooks/pre-commit'), hook)
  chmodSync(hook, 0o755)
  return { git, run, stage(file, body) {
    writeFileSync(join(cwd, file), body)
    run('add', '--', file)
  } }
}

test('a guidance edit warns and commits on a branch while direct commits to main still stop', t => {
  const { run, git, stage } = checkout(t)
  stage('AGENTS.md', '# Contributor instructions\n')
  assert.match(run('commit', '-m', 'guidance').stderr, /warning.*AGENTS\.md/i)
  assert.match(run('show', 'HEAD:AGENTS.md').stdout, /Contributor instructions/)
  run('branch', '-m', 'main')
  stage('AGENTS.md', '# Changed\n')
  const result = git('commit', '-m', 'on main')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /direct commit to main is blocked/)
})

test('a new swallowed exception gets a visible warning without stopping a branch commit', t => {
  const { run, stage } = checkout(t)
  stage('sample.mjs', ['try { risky() } catch {', '}', ''].join('\n'))
  const result = run('commit', '-m', 'example')
  assert.match(result.stderr, /catch/i)
  assert.match(run('show', 'HEAD:sample.mjs').stdout, /risky/)
})
