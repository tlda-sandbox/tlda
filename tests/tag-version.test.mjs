// A Git tag whose text the paper never had opens as an old version of it: the
// daemon sends the tag's documents, and the server holds them out of the paper's
// history for as long as the tag is there.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import express from 'express'
import { createGitSyncManager } from '../daemon/git-sync-manager.mjs'
import { createGitHttpHandler } from '../server/lib/git-http.mjs'
import { createLinkedVersions } from '../server/lib/linked-versions.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from '../server/lib/project-store.mjs'
import { checkoutHistoricalRenderInput } from '../server/lib/shadow-repo.mjs'

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const exec = (command, args, { input, ...options } = {}) => {
  const running = promisify(execFile)(command, args, options)
  if (input !== undefined) running.child.stdin.end(input)
  return running
}
const quiet = { info() {}, warn() {}, error() {}, log() {} }

test('a tag the paper was never like opens, holds only the paper’s files, and goes with its tag', { timeout: 60_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-tag-version-'))), project = 'paper', daemonId = 'desk:testing'
  let server
  t.after(async () => { server?.closeAllConnections(); server?.close(); await closeProjectStore(); rmSync(root, { recursive: true, force: true }); setTimeout(() => process.exit(), 200) })
  await initProjectStore(join(root, 'projects'))
  createProject({ name: project, documentRoots: [{ path: 'main.tex', format: 'svg' }] })
  const accepted = await (await sourceLifecycleStore(project)).gitRepository()
  const head = await accepted.acceptRevision({ project, files: [{ path: 'main.tex', content: 'now\n' }], message: 'now' })
  await accepted.advanceHead(project, head, null)
  const admitted = []
  server = createServer(express().use(createGitHttpHandler({
    resolveIdentity: token => token === 'secret' ? { kind: 'operator', groups: [] } : null,
    repositoryForProject: async name => (await sourceLifecycleStore(name)).gitRepository(),
    admitProposal: async proposal => { admitted.push(proposal) },
  })))
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const address = `http://127.0.0.1:${server.address().port}`

  const checkout = join(root, 'checkout')
  mkdirSync(checkout)
  git(checkout, 'init', '-q', '-b', 'main'); git(checkout, 'config', 'user.name', 'fixture'); git(checkout, 'config', 'user.email', 'fixture@example.test')
  const write = files => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(checkout, path)), { recursive: true }); writeFileSync(join(checkout, path), text) } }
  const document = words => `\\documentclass{article}\n\\begin{document}\n${words}\n\\input{parts/one}\n\\end{document}\n`
  write({ 'main.tex': document('now'), 'parts/one.tex': 'one now\n' })
  git(checkout, 'add', '-A'); git(checkout, 'commit', '-qm', 'now')
  // Put together off to the side, with a scratch file beside it.
  const gather = words => {
    git(checkout, 'checkout', '-q', '--orphan', 'side')
    write({ 'main.tex': document(words), 'parts/one.tex': 'one gathered\n', 'scratch/thoughts.tex': 'not for anybody\n', 'notes.md': 'nor this\n' })
    git(checkout, 'add', '-A'); git(checkout, 'commit', '-qm', 'gathered')
    git(checkout, 'tag', '-f', 'gathered')
    git(checkout, 'checkout', '-qf', 'main'); git(checkout, 'branch', '-qD', 'side')
  }
  gather('gathered from several')
  const untouched = () => [git(checkout, 'status', '--porcelain'), git(checkout, 'rev-parse', 'HEAD'), git(checkout, 'for-each-ref', 'refs/heads'), git(checkout, 'remote')]
  const before = untouched()

  const bindingsFile = join(root, 'bindings.json')
  writeFileSync(bindingsFile, JSON.stringify({ [project]: { sourceDir: checkout, bindingId: 'b1', documentRoots: ['main.tex'] } }))
  const manager = createGitSyncManager({ bindingsFile, daemonId, server: address, token: 'secret', log: quiet, execFile: exec })
  const asked = []
  const ask = (operation, params) => { asked.push(operation); return manager.remoteOperation(project, operation, params) }
  const linked = createLinkedVersions({ readTags: () => ask('checkout-tags'), sendTag: (_project, tag) => ask('tag-version', { tag }) })

  const [found, same] = await Promise.all([linked.find(project, 'gathered'), linked.find(project, 'gathered')])
  assert.deepEqual([same, asked], [found, ['checkout-tags', 'tag-version']], 'asked at once, it is sent once')
  assert.deepEqual(linked.known(project, 'gathered'), found)
  const files = await checkoutHistoricalRenderInput(project, found.hash.slice(0, 7))
  t.after(() => rmSync(files, { recursive: true, force: true }))
  assert.equal(readFileSync(join(files, 'main.tex'), 'utf8'), document('gathered from several'))
  const held = (...args) => git(root, '--git-dir', accepted.gitDir, ...args)
  assert.deepEqual(held('ls-tree', '-r', '--name-only', found.hash).split('\n'), ['main.tex', 'parts/one.tex'])
  assert.equal(held('log', '--format=%P', '-1', found.hash), '', 'it is on nothing')
  assert.deepEqual([await accepted.head(project), admitted], [head, []], 'and nothing is built from it')
  assert.deepEqual(untouched(), before, 'the checkout is as it was')
  assert.equal(held('for-each-ref', '--format=%(refname)', 'refs/tlda/side', 'refs/tlda/history-seeds'), 'refs/tlda/side/desk-testing/gathered')

  held('gc', '-q', '--prune=now')
  assert.equal(held('cat-file', '-t', found.hash), 'commit', 'kept while the tag is there')
  gather('gathered again')
  const again = await linked.find(project, 'gathered')
  assert.notEqual(again.hash, found.hash)
  gather('gathered a third time')
  const looking = linked.find(project, 'gathered')
  assert.equal(linked.known(project, 'gathered'), null, 'a click meanwhile waits for what the tag is now')
  assert.notEqual((await looking).hash, again.hash)
  gather('gathered a fourth time')
  await linked.listed(project, await ask('checkout-tags'))
  assert.equal(linked.known(project, 'gathered'), null, 'a tag seen to have moved is looked up again')

  assert.equal(await linked.find(project, 'nothing'), null)
  git(checkout, 'tag', '-d', 'gathered')
  await linked.listed(project, await ask('checkout-tags'))
  assert.equal(linked.known(project, 'gathered'), null)
  assert.equal(held('for-each-ref', 'refs/tlda/side'), '')
})
