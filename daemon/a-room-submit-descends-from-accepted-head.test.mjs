// Regression test for savannah-chouldechova (2026-12-08):
// When a daemon advances the project's accepted head with a revision whose
// build tree is a separate closure commit (a parent of the revision, not a
// descendant), a subsequent room submission pinning that accepted head must
// parent the new revision on the accepted head itself so `git merge-base
// --is-ancestor <acceptedHead> <newRevision>` passes. Previously,
// `submitRoomFiles` omitted `acceptedParent` in `filteredProjectCommit`, so
// `roomRevision` descended only from the stale local ref and the overlaid
// build tree — failing ancestry with `WrongHead <head>` and misreporting
// `stale base: caller pinned <head>, accepted head is <head>`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)

test('submitRoomFiles parents the room revision on the pinned accepted head after a daemon revision with a closure build tree', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-room-accepted-parent-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const daemonDir = join(root, 'daemon')
  const roomDir = join(root, 'room')
  const remote = join(root, 'server.git')
  const gitIn = dir => async (...args) => (await execFile('git', args, { cwd: dir, encoding: 'utf8' })).stdout.trimEnd()
  const dgit = gitIn(daemonDir)
  const rgit = gitIn(roomDir)

  await execFile('git', ['init', '--bare', remote])
  await execFile('git', ['init', '-b', 'tlda/paper', daemonDir])
  await dgit('config', 'user.name', 'Daemon')
  await dgit('config', 'user.email', 'daemon@example.test')
  writeFileSync(join(daemonDir, 'notes.tex'), '\\documentclass{article}\n\\begin{document}\nV1\n\\end{document}\n')
  await dgit('add', '.')
  await dgit('commit', '-qm', 'Initial notes')

  // Simulate daemon revision R1 carrying a separate closure build tree commit.
  const tree1 = await dgit('rev-parse', 'HEAD^{tree}')
  const buildTree1 = await dgit('commit-tree', tree1, '-m', 'tlda closure build tree', '-m', 'Tlda-Build-Tree-Scope: closure')
  const rev1 = await dgit('commit-tree', tree1, '-p', buildTree1, '-m', 'tlda project revision', '-m', `Tlda-Build-Tree: ${buildTree1}`)
  await dgit('push', '-q', remote, `${rev1}:refs/tlda/source/paper`)

  // Initialize room checkout standing on R1 and submit once so localRef exists.
  await execFile('git', ['init', '-b', 'tlda/paper', roomDir])
  await rgit('config', 'user.name', 'Room')
  await rgit('config', 'user.email', 'room@example.test')
  await rgit('fetch', '-q', remote, 'refs/tlda/source/paper')
  await rgit('reset', '-q', '--hard', 'FETCH_HEAD')
  const roomSync = createGitProjectSync({
    sourceDir: roomDir,
    project: 'paper',
    daemonId: 'source-room:paper',
    bindingId: 'paper',
    remote,
    documentRoots: [],
    log: { info() {}, warn() {}, error() {} },
  })
  const first = await roomSync.submitRoomFiles({
    files: [{ path: 'first-note.md', content: '# First\n' }],
    expectedRevision: rev1,
    hasExpectedRevision: true,
  })
  assert.equal(first.ok, true, JSON.stringify(first))

  // Daemon now advances refs/tlda/source/paper to R2 with a new closure build tree,
  // leaving the room's localRef behind R2 (on first.revision).
  writeFileSync(join(daemonDir, 'notes.tex'), '\\documentclass{article}\n\\begin{document}\nV2\n\\end{document}\n')
  await dgit('add', 'notes.tex')
  await dgit('commit', '-qm', 'Daemon edit V2')
  const tree2 = await dgit('rev-parse', 'HEAD^{tree}')
  const buildTree2 = await dgit('commit-tree', tree2, '-p', buildTree1, '-m', 'tlda closure build tree', '-m', 'Tlda-Build-Tree-Scope: closure')
  const rev2 = await dgit('commit-tree', tree2, '-p', rev1, '-p', buildTree2, '-m', 'tlda project revision', '-m', `Tlda-Build-Tree: ${buildTree2}`)
  await dgit('push', '-q', remote, `${rev2}:refs/tlda/source/paper`)

  // Room now files a second Markdown note pinning R2.
  const second = await roomSync.submitRoomFiles({
    files: [{ path: 'second-note.md', content: '# Second\n' }],
    expectedRevision: rev2,
    hasExpectedRevision: true,
  })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.ok(second.revision, 'room submission must return a revision')

  // The submitted revision MUST have rev2 as an ancestor (the check
  // server/lib/git-proposals.mjs enforces on proposal admission).
  await rgit('merge-base', '--is-ancestor', rev2, second.revision)
})
