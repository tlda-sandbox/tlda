import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProjectStore, projectDir } from '../server/lib/project-store.mjs'
import { versionIndex } from '../server/lib/shadow-repo.mjs'

// Importing the project store starts a timer that never ends.
test.after(() => { setTimeout(() => process.exit(), 200) })

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

/** A project with builds on 1, 2, 3… December, oldest first. */
function paperWith(t, builds) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-version-index-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  initProjectStore(root)
  const repo = join(projectDir('paper'), 'shadow-repo')
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.name', 'tlda'); git(repo, 'config', 'user.email', 'tlda@local')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init')
  const hashes = Array.from({ length: builds }, (_, i) => {
    writeFileSync(join(repo, 'main.tex'), `Draft ${i}\n`); git(repo, 'add', '.')
    execFileSync('git', ['commit', '-q', '-m', `Build ${i}`], { cwd: repo, env: { ...process.env, GIT_AUTHOR_DATE: `2026-12-0${i + 1}T12:00:00Z`, GIT_COMMITTER_DATE: `2026-12-0${i + 1}T12:00:00Z` } })
    return git(repo, 'rev-parse', 'HEAD')
  })
  return hashes
}

test('the index has every build, newest first, without the empty first commit', async t => {
  const hashes = paperWith(t, 3)
  const index = await versionIndex('paper')
  assert.deepEqual(index.hashes.match(/.{40}/g), [...hashes].reverse())
  let at = 0
  assert.deepEqual(index.times.map(step => new Date((at += step) * 1000).toISOString().slice(0, 10)), ['2026-12-03', '2026-12-02', '2026-12-01'])
})
