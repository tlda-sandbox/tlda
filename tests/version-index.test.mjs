import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProjectStore, projectDir, sourceLifecycleStore } from '../server/lib/project-store.mjs'
import { versionIndex } from '../server/lib/shadow-repo.mjs'

// Importing the project store starts a timer that never ends.
test.after(() => { setTimeout(() => process.exit(), 200) })

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

/** A project with builds on 1, 2, 3… December, oldest first. */
async function paperWith(t, builds) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-version-index-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  await initProjectStore(root)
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
  const hashes = await paperWith(t, 3)
  const index = await versionIndex('paper')
  assert.deepEqual(index.hashes.match(/.{40}/g), [...hashes].reverse())
  let at = 0
  assert.deepEqual(index.times.map(step => new Date((at += step) * 1000).toISOString().slice(0, 10)), ['2026-12-03', '2026-12-02', '2026-12-01'])
})

test('what was written before the first build is after it in the index, and the app’s own commits are not', async t => {
  const builds = await paperWith(t, 2)
  writeFileSync(join(projectDir('paper'), 'project.json'), JSON.stringify({ name: 'paper', documentRoots: ['main.tex'], targets: [{ texBase: 'main', mainFile: 'main.tex', pages: 1 }] }))
  const source = await (await sourceLifecycleStore('paper')).gitRepository(), work = mkdtempSync(join(tmpdir(), 'tlda-version-index-work-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  git(work, 'init', '-q', '-b', 'main'); git(work, 'config', 'user.name', 'author'); git(work, 'config', 'user.email', 'author@example.test')
  const commit = (message, when, change) => { change(); git(work, 'add', '-A'); const env = { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when }; execFileSync('git', ['commit', '-q', '--allow-empty', '-m', message], { cwd: work, env }); return git(work, 'rev-parse', 'HEAD') }
  const write = (path, text) => () => writeFileSync(join(work, path), text)
  commit('notes only', '2020-07-01T12:00:00Z', write('notes.txt', 'no paper yet'))
  const first = commit('a start', '2020-08-01T12:00:00Z', write('draft.tex', 'One line\nand another\nand a third\n'))
  const renamed = commit('typo', '2021-08-01T12:00:00Z', () => git(work, 'mv', 'draft.tex', 'main.tex'))
  commit('tlda project revision', '2021-09-01T12:00:00Z', write('main.tex', 'One line\nand another\nand a third!\n'))
  commit('tlda project revision', '2026-12-05T12:00:00Z', write('main.tex', 'Now\n'))
  git(work, 'push', '-q', source.gitDir, 'HEAD:refs/tlda/source/paper')
  assert.deepEqual((await versionIndex('paper')).hashes.match(/.{40}/g), [...builds.reverse(), renamed, first])
})
