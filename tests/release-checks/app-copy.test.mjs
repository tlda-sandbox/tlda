import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import * as copy from './app-copy.mjs'

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-copy-git-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('a private copy rejects an app or data directory inside Git before setup', async t => {
  const root = scratch(t)
  const outer = join(root, 'checkout')
  execFileSync('git', ['init', '-q', outer])
  mkdirSync(join(outer, 'app', 'cli'), { recursive: true })
  mkdirSync(join(root, 'standalone', 'cli'), { recursive: true })
  // If the check ever runs setup, these stand-ins leave proof and exit.
  const ran = join(root, 'setup-ran')
  for (const appDir of [join(outer, 'app'), join(root, 'standalone')]) {
    writeFileSync(join(appDir, 'cli', 'tlda.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(ran)}, 'ran'); process.exit(1)`)
  }
  const alias = join(root, 'alias')
  symlinkSync(outer, alias)
  for (const [appDir, dir] of [
    [join(outer, 'app'), join(root, 'data')],
    [join(root, 'standalone'), join(alias, 'new', 'data')],
  ]) {
    await assert.rejects(copy.startCopy({ appDir, dir }), /inside the Git repository/)
    assert.equal(existsSync(dir), false)
    assert.equal(existsSync(ran), false)
  }
})

test('a Git push in a copy cannot update a repository outside the copy', t => {
  const root = scratch(t)
  const sender = join(root, 'source')
  const other = join(root, 'other.git')
  execFileSync('git', ['init', '-q', '-b', 'main', sender])
  execFileSync('git', ['init', '-q', '--bare', other])
  execFileSync('git', ['-c', 'user.name=release-check', '-c', 'user.email=checks@example.test', 'commit', '-qm', 'first', '--allow-empty'], { cwd: sender })
  const origin = 'http://127.0.0.1:1234'
  const env = { PATH: process.env.PATH, ...copy.privateCopyGitEnv?.(root, origin) }
  const shared = join(root, 'history-seed')
  execFileSync('git', ['clone', '-q', '--shared', '--no-checkout', sender, shared], { env })
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: shared, env, encoding: 'utf8' }),
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sender, env, encoding: 'utf8' }))
  const pushed = spawnSync('git', ['push', other, 'HEAD:refs/heads/main'], { cwd: sender, env, encoding: 'utf8' })
  assert.notEqual(pushed.status, 0)
  assert.match(pushed.stderr, /allowed only to its own loopback server/)
  assert.equal(execFileSync('git', ['--git-dir', other, 'for-each-ref'], { encoding: 'utf8' }), '')
  const allowed = spawnSync(join(root, 'git-hooks', 'pre-push'), ['tlda', `${origin}/git/garden`], { env })
  assert.equal(allowed.status, 0)
  const wrongPort = spawnSync(join(root, 'git-hooks', 'pre-push'), ['tlda', 'http://127.0.0.1:4321/git/garden'], { env, encoding: 'utf8' })
  assert.equal(wrongPort.status, 1)
  assert.match(wrongPort.stderr, /allowed only to its own loopback server/)
})
