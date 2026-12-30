import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('an off-shelf worktree warns after creation and a real creation failure still fails', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'checkout-hook-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => spawnSync('git', args, { cwd, env: { ...process.env, HOME: cwd }, encoding: 'utf8' })
  const run = (...args) => {
    const r = git(...args)
    assert.equal(r.status, 0, r.stderr)
    return r
  }
  run('init', '--template=', '-b', 'topic')
  run('-c', 'user.name=Example', '-c', 'user.email=example@example.test', 'commit', '--no-gpg-sign', '--allow-empty', '-m', 'start')
  run('config', 'core.hooksPath', fileURLToPath(new URL('../bin/git-hooks', import.meta.url)))
  const location = join(cwd, 'outside')
  const result = run('worktree', 'add', '--detach', location, 'HEAD')
  assert.match(result.stderr, /warning.*worktree created outside/i)
  assert.ok(existsSync(join(location, '.git')))
  assert.notEqual(git('worktree', 'add', '--detach', location, 'HEAD').status, 0)
})
