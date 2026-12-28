/**
 * A source push the daemon makes for a click in the app names its operation.
 *
 * Adopting a checkout document and checking out a remote branch each submit
 * the checkout at once. The server refuses a source push with no operation
 * (`requireSourceOperation` in shared/teaching-guard.mjs, 423), so before
 * these carried `edit` both clicks staged their change and then failed.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { createGitSyncManager } from './git-sync-manager.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })

async function checkoutWithCommit(root) {
  const checkout = join(root, 'checkout')
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(checkout, 'paper.md'), '# Paper\n')
  await git(checkout, ['add', '-A'])
  await git(checkout, ['commit', '-m', 'base'])
  return checkout
}

function recordingManager(root) {
  const submitted = []
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'),
    daemonId: 'daemon-a',
    server: 'http://unused.test',
    log: { info() {}, warn() {}, error() {} },
    watch: () => ({ on() {}, close() {} }),
    createProjectSync: () => ({
      members: async () => [],
      watchedMembers: async () => [],
      recover: async () => ({ ok: true }),
      editClusterSettled: async () => ({ ok: true, status: 'equal-tree', revision: null }),
      submitCurrent: async options => {
        submitted.push(options)
        return { ok: true, revision: null }
      },
      fetchHead: async () => null,
      standOnWorkBranch: async () => ({ ok: true }),
      setDocumentRoots() {},
    }),
  })
  return { manager, submitted }
}

test('opening a scratch outline reads only draft files in the bound scratch directory and stages nothing', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-outline-operation-'))
  const checkout = await checkoutWithCommit(root)
  const { manager, submitted } = recordingManager(root)
  t.after(async () => { await manager.closeAll(); rmSync(root, { recursive: true, force: true }) })
  manager.bindSource('paper', checkout, { documentRoots: [{ path: 'paper.md', format: 'markdown' }] })
  const open = file => manager.remoteOperation('paper', 'read-checkout-outline-source', { file })
  mkdirSync(join(checkout, 'scratch', 'notes'), { recursive: true })
  for (const ext of ['md', 'markdown', 'qmd', 'tex']) {
    const file = 'scratch/notes/draft.' + ext
    writeFileSync(join(checkout, file), 'Current.')
    assert.deepEqual(await open(file), { file, content: 'Current.' })
  }
  for (const file of ['paper.md', 'scratchpad/a.tex', 'scratch/../paper.md', 'scratch/notes/../a.md',
    'scratch/..\\paper.md', 'scratch/./a.md', 'scratch//a.tex', 'scratch/a.pdf', join(checkout, 'scratch/notes/draft.tex')]) {
    await assert.rejects(open(file), /under scratch\//)
  }
  writeFileSync(join(root, 'outside.tex'), 'Outside.')
  symlinkSync(join(root, 'outside.tex'), join(checkout, 'scratch/out.tex'))
  symlinkSync(join(checkout, 'paper.md'), join(checkout, 'scratch/in.md'))
  mkdirSync(join(checkout, 'scratch/directory.tex'))
  await assert.rejects(open('scratch/out.tex'), /outside the bound checkout/)
  await assert.rejects(open('scratch/in.md'), /under scratch\//)
  await assert.rejects(open('scratch/directory.tex'), /under scratch\//)
  assert.equal((await git(checkout, ['status', '--porcelain'])).stdout, '?? scratch/\n')
  assert.deepEqual(submitted, [])
})

test('adopting a checkout document submits it as an edit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-adopt-operation-'))
  const checkout = await checkoutWithCommit(root)
  writeFileSync(join(checkout, 'notes.md'), '# Notes\n')
  const { manager, submitted } = recordingManager(root)
  manager.bindSource('paper', checkout, { documentRoots: [{ path: 'paper.md', format: 'markdown' }] })

  await manager.remoteOperation('paper', 'adopt-document', { path: join(checkout, 'notes.md') })
  await manager.closeAll()

  assert.equal(submitted.length, 1)
  assert.equal(submitted[0].explicitOperation, 'edit')
})

test('checking out a remote branch submits it as an edit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-checkout-operation-'))
  const checkout = await checkoutWithCommit(root)
  const remote = join(root, 'upstream.git')
  await git(root, ['init', '--bare', remote])
  await git(checkout, ['remote', 'add', 'upstream', remote])
  await git(checkout, ['push', 'upstream', 'main:refs/heads/draft'])
  const { manager, submitted } = recordingManager(root)
  manager.bindSource('paper', checkout, { documentRoots: [{ path: 'paper.md', format: 'markdown' }] })

  await manager.remoteOperation('paper', 'checkout', { name: 'upstream', branch: 'draft' })
  await manager.closeAll()

  assert.equal(submitted.length, 1)
  assert.equal(submitted[0].explicitOperation, 'edit')
})

test('standalone adoption infers invalid prior formats on addition and re-click', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-adopt-format-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = await checkoutWithCommit(root)
  writeFileSync(join(checkout, 'notes.md'), '# Notes\n')
  const { manager } = recordingManager(root)
  t.after(() => manager.closeAll())
  for (const path of ['notes.md', 'paper.md']) {
    manager.bindSource('paper', checkout, { documentRoots: [{ path: 'paper.md', format: 'invalid-old-format' }] })
    await manager.remoteOperation('paper', 'adopt-document', { path: join(checkout, path) })
    const binding = JSON.parse(readFileSync(join(root, 'bindings.json'), 'utf8')).paper
    assert.deepEqual(binding.documentRoots, [
      { path: 'paper.md', format: 'markdown' },
      ...(path === 'notes.md' ? [{ path, format: 'markdown' }] : []),
    ])
  }
})
