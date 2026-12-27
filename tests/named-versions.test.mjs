import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProjectStore, projectDir } from '../server/lib/project-store.mjs'
import { nameVersion, namedVersions, unnameVersion, versionIndex } from '../server/lib/named-versions.mjs'
import { createShadowBundleBase64 } from '../server/lib/shadow-repo.mjs'

// Importing the project store starts a timer that never ends.
test.after(() => { setTimeout(() => process.exit(), 200) })

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

/** A project with builds on 1, 2, 3… December, oldest first. */
function paperWith(t, builds) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-named-versions-'))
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
  return { root, repo, hashes }
}

test('a build can be named, found by its name, and have the name taken off', async t => {
  const { repo, hashes } = paperWith(t, 3)
  git(repo, 'tag', `shadow/${hashes[0].slice(0, 7)}`, hashes[0])
  git(repo, 'tag', '-a', '-m', 'mirror', 'shadow/annotated', hashes[0])
  git(repo, 'tag', 'before-something', hashes[0])
  assert.deepEqual(await namedVersions('paper'), [], 'shadow tags and plain bookmarks are not names')

  assert.equal(await nameVersion('paper', { version: hashes[1], label: ' pre submission ', by: 'Ada' }), 'pre-submission')
  const [named, ...others] = await namedVersions('paper')
  assert.deepEqual([named.name, named.hash, named.by, others.length], ['pre-submission', hashes[1], 'Ada', 0])
  assert.ok(Math.abs(named.at - Date.now()) < 60_000)

  await assert.rejects(nameVersion('paper', { version: hashes[2], label: 'pre-submission' }), { status: 409, message: `“pre-submission” already names ${hashes[1].slice(0, 7)}` })
  for (const label of ['', '--delete', 'shadow/x', 'a..b', 'x~1']) await assert.rejects(nameVersion('paper', { version: hashes[2], label }), { status: 400 }, label)
  await assert.rejects(nameVersion('paper', { version: '0'.repeat(40), label: 'nowhere' }), { status: 404 })
  assert.equal((await namedVersions('paper')).length, 1)

  await assert.rejects(unnameVersion('paper', 'before-something'), { status: 404 }, 'only a name can be taken off')
  await unnameVersion('paper', 'pre-submission')
  assert.deepEqual(await namedVersions('paper'), [])
})

test('the index has every build, newest first, without the empty first commit', async t => {
  const { hashes } = paperWith(t, 3)
  const index = await versionIndex('paper')
  assert.deepEqual(index.hashes.match(/.{40}/g), [...hashes].reverse())
  let at = 0
  assert.deepEqual(index.times.map(step => new Date((at += step) * 1000).toISOString().slice(0, 10)), ['2026-12-03', '2026-12-02', '2026-12-01'])
})

test("names stay out of the author's own repository", async t => {
  const { root, hashes } = paperWith(t, 2)
  await nameVersion('paper', { version: hashes[0], label: 'pre-submission' })
  const checkout = join(root, 'checkout'), bundle = join(root, 'builds.bundle')
  mkdirSync(checkout); git(checkout, 'init', '-q')
  writeFileSync(bundle, Buffer.from(await createShadowBundleBase64('paper', hashes[1]), 'base64'))
  // As the daemon brings a build over (daemon/shadow-mirror.mjs).
  git(checkout, 'fetch', '-q', bundle, `+${hashes[1]}:refs/tags/shadow/${hashes[1].slice(0, 7)}`)
  assert.equal(git(checkout, 'tag'), `shadow/${hashes[1].slice(0, 7)}`)
})
