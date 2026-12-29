import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import history from '../routes/history.mjs'
import { closeProjectStore, createProject, initProjectStore, projectDir, sourceLifecycleStore, updateProject } from './project-store.mjs'
import { adjacentVersion, getTimeBounds, historicalRenderInput, listVersions, shadowRepoDir, versionIndex } from './shadow-repo.mjs'

const targets = [{ texBase: 'main', mainFile: 'main.tex' }, { texBase: 'extra', mainFile: 'extra.tex' }]

async function project(t, name) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-history-stops-'))
  await initProjectStore(root)
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name, documentRoots: targets.map(t => t.mainFile) })
  const repo = shadowRepoDir(name)
  mkdirSync(repo)
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-qb', 'main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.invalid')
  function commit(message, files = {}) {
    for (const [path, content] of Object.entries(files)) {
      if (content === null) rmSync(join(repo, path))
      else writeFileSync(join(repo, path), content)
    }
    git('add', '-A')
    git('commit', '-q', '--allow-empty', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  return { commit, git }
}

test('the index, bounds and both arrows skip the pre-root tail and an empty tree between documents', async t => {
  const name = 'stops'
  const { commit } = await project(t, name)
  const first = commit('Notes only', { 'notes.md': 'Notes' })
  const second = commit('Unrelated input', { 'notes.md': null, 'other.tex': 'Input' })
  const older = commit('First document', { 'other.tex': null, 'main.tex': 'Draft' })
  const gap = commit('Empty tree', { 'main.tex': null })
  const newer = commit('Second document only', { 'extra.tex': 'Supplement' })
  const all = [newer, gap, older, second, first]
  assert.equal((await versionIndex(name)).hashes, all.join(''))
  assert.equal((await getTimeBounds(name)).oldest.hash, first)
  assert.equal((await adjacentVersion(name, newer, 'older')).hash, gap)

  await updateProject(name, { targets })
  assert.equal((await versionIndex(name)).hashes, newer + older)
  const bounds = await getTimeBounds(name)
  assert.equal(bounds.oldest.hash, older)
  assert.equal(bounds.newest.hash, newer)
  assert.deepEqual(await adjacentVersion(name, newer.slice(0, 7), 'older'), bounds.oldest)
  assert.deepEqual(await adjacentVersion(name, older, 'newer'), bounds.newest)
  assert.equal(await adjacentVersion(name, older, 'older'), null)
  assert.deepEqual((await listVersions(name, { limit: null })).map(v => v.hash), all)
  assert.equal(existsSync(join(projectDir(name), '.source-lifecycle', 'git')), false)
})

test('former roots and both kinds of named build input survive, including an earlier admission', async t => {
  const name = 'renamed'
  const { commit, git } = await project(t, name)
  await updateProject(name, { targets })
  commit('Before the first document')
  const old = commit('First draft', { 'early\ndraft.tex': 'Draft' })
  const middle = commit('Intermediate rename', { 'early\ndraft.tex': null, 'early draft.tex': 'Draft' })
  const current = commit('Rename', { 'early draft.tex': null, 'main.tex': 'Draft' })
  const lifecycle = await sourceLifecycleStore(name)
  const source = await lifecycle.gitRepository()
  git('push', '-q', source.gitDir, `HEAD:refs/tlda/source/${name}`)
  const accepted = await source.acceptRevision({
    project: name, parent: current, message: `Accepted save\n\nTlda-Build-Tree: ${current}`,
  })
  const direct = commit(`Projected save\n\nTlda-Build-Tree: ${current}`, { 'main.tex': null })
  const version = commit('Recorded build')
  const reused = commit('Unrelated unchanged rebuild')
  lifecycle.recordRevisionAdmission(name, accepted, 1)
  lifecycle.recordRevisionPhase(name, accepted, 'version', 'versioned', { disposition: 'committed', shadowVersion: version })
  const expected = version + direct + current + middle + old
  assert.equal((await versionIndex(name)).hashes, expected)
  lifecycle.recordRevisionAdmission(name, accepted, 2)
  lifecycle.recordRevisionPhase(name, accepted, 'version', 'versioned', { disposition: 'unchanged', shadowVersion: reused })
  assert.equal((await historicalRenderInput(name, version)).input, current)
  assert.equal((await historicalRenderInput(name, direct)).input, current)
  assert.equal((await versionIndex(name)).hashes, expected)
  assert.equal((await getTimeBounds(name)).oldest.hash, old)
  assert.equal((await adjacentVersion(name, current, 'newer')).hash, direct)
})

test('a malformed trailer and a directory with the root name do not supply a document', async t => {
  const name = 'no-stops'
  const { commit } = await project(t, name)
  await updateProject(name, { targets })
  mkdirSync(join(shadowRepoDir(name), 'main.tex'))
  const invalid = commit('Save\n\nTlda-Build-Tree: invalid', { 'main.tex/notes': 'Notes' })
  const warning = t.mock.method(console, 'warn', () => {})
  assert.equal((await versionIndex(name)).hashes, '')
  assert.ok(warning.mock.calls.some(call => call.arguments.join(' ').includes(invalid)))
  assert.equal(await getTimeBounds(name), null)
})

test('meta reports 409 and 500 once per project, version and status in six hours', async t => {
  const name = 'missing'
  const { commit } = await project(t, name)
  await updateProject(name, { targets })
  const hash = commit('Before roots').slice(0, 7)
  const other = commit('Still before roots').slice(0, 7)
  const app = express()
  const notices = []
  app.locals.tellAppLane = (text, metadata) => notices.push({ text, metadata })
  app.use('/api/projects/:name/history', history)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const stderr = t.mock.method(console, 'error', () => {})
  async function meta(project, hash7, status) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${project}/history/shadow/${hash7}/meta`)
    const { error } = await response.json()
    assert.equal(response.status, status, error)
    return error
  }
  const error = await meta(name, hash, 409)
  assert.ok(error.includes(`Historical version ${hash} cannot be rendered`))
  assert.ok(error.includes('main.tex, extra.tex'))
  assert.ok(stderr.mock.calls.some(call => call.arguments.join(' ').includes(error)))
  assert.ok(notices[0].text.includes(error))
  now += 6 * 60 * 60 * 1000 - 1
  await meta(name, hash, 409)
  assert.equal(notices.length, 1)
  await meta(name, other, 409)
  assert.equal(notices.length, 2)
  await updateProject(name, { targets: [{ texBase: 'unknown' }] })
  const failed = await meta(name, hash, 500)
  await meta(name, hash, 500)
  assert.ok(stderr.mock.calls.some(call => call.arguments.join(' ').includes(failed)))
  assert.equal(notices.length, 3)
  await meta('absent', hash, 404)
  assert.equal(notices.length, 3)
  createProject({ name: 'another', documentRoots: ['main.tex'] })
  await updateProject('another', { targets: [{ texBase: 'unknown' }] })
  await meta('another', hash, 500)
  assert.equal(notices.length, 4)
  now += 1
  await updateProject(name, { targets })
  await meta(name, hash, 409)
  assert.equal(notices.length, 5)
})
