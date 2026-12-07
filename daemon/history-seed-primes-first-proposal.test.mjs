import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as shadowMirror from './shadow-mirror.mjs'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { historySeedRef } from '../shared/history-seed-ref.mjs'

const { prepareProjectHistorySeed } = shadowMirror

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function sourceWatcher() {
  const watcher = new EventEmitter()
  watcher.add = () => {}
  watcher.unwatch = async () => {}
  watcher.close = async () => {}
  return watcher
}

// Six commits over a qmd root plus fellow travellers, with a stale render
// output beside the root so the filter drops something and the filtered head
// actually rewrites its SHAs — the state a filtered seed is in whenever the
// source tree holds anything outside the closure.
function buildFixture(root) {
  const dir = join(root, 'fixture')
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.name', 'fixture')
  git(dir, 'config', 'user.email', 'fixture@example.test')
  git(dir, 'config', 'commit.gpgsign', 'false')
  const commit = message => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', message) }
  writeFileSync(join(dir, 'page.qmd'), '---\ntitle: p\n---\n\nv1\n')
  writeFileSync(join(dir, 'notes.txt'), 'n1\n')
  commit('c1')
  writeFileSync(join(dir, 'page.qmd'), '---\ntitle: p\n---\n\nv2\n')
  commit('c2')
  writeFileSync(join(dir, 'data.csv'), 'a,b\n1,2\n')
  commit('c3')
  writeFileSync(join(dir, 'page.qmd'), '---\ntitle: p\n---\n\nv3\n')
  writeFileSync(join(dir, 'notes.txt'), 'n2\n')
  commit('c4')
  writeFileSync(join(dir, 'img.png'), 'fakepng\n')
  commit('c5')
  writeFileSync(join(dir, 'page.qmd'), '---\ntitle: p\n---\n\nv4\n')
  writeFileSync(join(dir, 'page.html'), '<html>stale render</html>\n')
  commit('c6')
  return dir
}

const quiet = { info() {}, warn() {}, error() {} }

test('a filtered history seed filters qmd to its closure and carries no unfiltered prime', { timeout: 120000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-seed-prime-shape-'))
  try {
    const sourceDir = buildFixture(root)
    const history = await prepareProjectHistorySeed({ project: 'probe-prime', sourceDir, documentRoots: ['page.qmd'], log: quiet })
    try {
      assert.equal(history.empty, false)
      assert.notEqual(history.head, history.seed, 'the filter dropped unrelated files and stale render output')
      assert.equal(history.prime, undefined, 'closure-only build trees do not push an unfiltered repo prime')
      assert.deepEqual(history.members, ['page.qmd'])
    } finally {
      await history.cleanup?.()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('historySeedPushSpecs always returns only the single filtered head push', () => {
  assert.equal(typeof shadowMirror.historySeedPushSpecs, 'function')
  const { historySeedPushSpecs } = shadowMirror
  assert.deepEqual(
    historySeedPushSpecs({ head: 'h', seed: 's', sourceDir: '/src', repositoryDir: '/flt', prime: { repositoryDir: '/src', revision: 's' } }),
    [{ repositoryDir: '/flt', revision: 'h' }],
  )
  assert.deepEqual(
    historySeedPushSpecs({ head: 'h', sourceDir: '/src', repositoryDir: '/src' }),
    [{ repositoryDir: '/src', revision: 'h' }],
  )
})

test('seeding pushes only the filtered history without uploading the unfiltered source repository', { timeout: 120000 }, async () => {
  assert.equal(typeof shadowMirror.historySeedPushSpecs, 'function')
  const { historySeedPushSpecs } = shadowMirror
  const root = mkdtempSync(join(tmpdir(), 'tlda-seed-prime-push-'))
  let manager = null
  let history = null
  try {
    const sourceDir = buildFixture(root)
    const bare = join(root, 'server.git')
    execFileSync('git', ['init', '--bare', '-q', bare])
    history = await prepareProjectHistorySeed({ project: 'probe-prime', sourceDir, documentRoots: ['page.qmd'], log: quiet })
    assert.equal(history.empty, false)

    const specs = historySeedPushSpecs(history)
    assert.equal(specs.length, 1)
    assert.deepEqual(specs[0], { repositoryDir: history.repositoryDir, revision: history.head })

    manager = createGitSyncManager({
      bindingsFile: join(root, 'bindings.json'), daemonId: 'mini:testing',
      server: 'http://127.0.0.1:9/', remoteUrlFor: () => bare, watch: () => sourceWatcher(), log: quiet,
    })
    for (const spec of specs) {
      const pushed = await manager.pushHistorySeed('probe-prime', spec.repositoryDir, spec.revision)
      assert.equal(pushed.ref, historySeedRef({ daemonId: 'mini:testing', revision: spec.revision }))
    }

    assert.equal(git(bare, 'rev-parse', historySeedRef({ daemonId: 'mini:testing', revision: history.head })), history.head)
    assert.throws(
      () => git(bare, 'cat-file', '-e', history.seed),
      'the unfiltered source repository tip is never pushed to the server',
    )
  } finally {
    await manager?.closeAll().catch(() => {})
    await history?.cleanup?.().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})
