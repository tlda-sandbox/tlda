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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitProjectSync } from './git-project-sync.mjs'
import { createSourceGitStore } from '../server/lib/source-git-store.mjs'
import { parseBuildTreeTrailer, parseSourceCommitTrailer } from '../shared/build-tree-trailers.mjs'
import { validateProposalUpdates } from '../server/lib/git-proposals.mjs'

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
  assert.equal(await rgit('rev-parse', first.revision + '^1'), rev1,
    'first-parent history must follow the accepted source, not the identical build input')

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
  assert.equal(await rgit('rev-parse', second.revision + '^1'), rev2,
    'first-parent history must follow the new pin even with a stale local revision')
  const blame = await rgit('blame', '--first-parent', '--root', '--porcelain', second.revision, '--', 'second-note.md')
  assert.equal(blame.split(' ')[0], second.revision, 'the authoring revision owns the new line')

  // The submitted revision MUST have rev2 as an ancestor (the check
  // server/lib/git-proposals.mjs enforces on proposal admission).
  await rgit('merge-base', '--is-ancestor', rev2, second.revision)
})

for (const { localDraft, acceptedOnly, competingHead, label } of [
  { localDraft: false, acceptedOnly: false, label: 'from a clean room' },
  { localDraft: true, acceptedOnly: false, label: 'with a non-requested local draft' },
  { localDraft: true, acceptedOnly: true, label: 'through an accepted-only overlay' },
  { competingHead: true, label: 'only if no other initial head wins' },
]) {
  test(`a fresh room can save again against its first accepted revision ${label}`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'tlda-room-second-save-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const room = join(root, 'room')
    const remote = join(root, 'server.git')
    await execFile('git', ['init', '--bare', remote])
    await execFile('git', ['init', '-b', 'tlda/paper', room])
    const git = async (...args) => (await execFile('git', args, { cwd: room, encoding: 'utf8' })).stdout.trimEnd()
    await git('config', 'user.name', 'Room')
    await git('config', 'user.email', 'room@example.test')
    const store = createSourceGitStore({ gitDir: remote })
    let winner
    const sync = createGitProjectSync({
      sourceDir: room, project: 'paper', daemonId: 'source-room:paper', bindingId: 'paper',
      remote, documentRoots: ['main.tex'], preserveAcceptedBuildTree: true,
      log: { info() {}, warn() {}, error() {} },
      onSubmitted: async ({ revision, proposalRef }) => {
        if (competingHead) {
          winner = await store.acceptRevision({
            project: 'paper', files: [{ path: 'main.tex', content: 'Competing first source.\n' }],
          })
          assert.equal((await store.fastForward('paper', winner)).ok, true)
          await validateProposalUpdates({
            gitDir: remote, project: 'paper', daemonId: 'source-room:paper',
            input: `${'0'.repeat(40)} ${revision} ${proposalRef}`,
          })
        }
        const accepted = await store.fastForward('paper', revision)
        assert.equal(accepted.ok, true, JSON.stringify(accepted))
      },
    })
    const main = '\\documentclass{article}\n\\begin{document}\nFirst save.\n\\input{part}\n\\end{document}\n'
    const part = 'The accepted dependency.\n'
    const first = await sync.submitRoomFiles({
      expectedRevision: null, hasExpectedRevision: true,
      files: [{ path: 'main.tex', content: main }, { path: 'part.tex', content: part }],
    })
    if (competingHead) {
      assert.equal(first.status, 'WrongHead', JSON.stringify(first))
      assert.equal(first.head, winner)
      assert.equal(await store.head('paper'), winner)
      assert.equal(readFileSync(join(room, 'main.tex'), 'utf8'), main)
      return
    }
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(await store.head('paper'), first.revision)
    const firstWorking = await git('rev-parse', 'refs/heads/tlda/paper')
    await git('merge-base', '--is-ancestor', first.revision, firstWorking)
    assert.equal(parseSourceCommitTrailer((await store.readCommitMeta(first.revision)).message), null)
    assert.equal(await store.isAncestor(firstWorking, first.revision), false, 'the accepted history excludes the working commit')
    const draft = localDraft ? 'A non-requested local draft.\n' : part
    if (localDraft) writeFileSync(join(room, 'part.tex'), draft)

    const next = main.replace('First save.', 'Second save.')
    const stale = await sync.submitRoomFiles({
      expectedRevision: null, hasExpectedRevision: true, files: [{ path: 'main.tex', content: next }],
    })
    assert.equal(stale.status, 'WrongHead', JSON.stringify(stale))
    assert.equal(await git('rev-parse', 'refs/heads/tlda/paper'), firstWorking)

    const second = await sync.submitRoomFiles({
      expectedRevision: first.revision, hasExpectedRevision: true, acceptedOnly,
      files: [{ path: 'main.tex', content: next }],
    })
    assert.equal(second.ok, true, JSON.stringify(second))
    assert.equal(await store.head('paper'), second.revision)
    assert.equal(await store.isAncestor(first.revision, second.revision), true)
    assert.equal(await store.isAncestor(firstWorking, second.revision), false)
    assert.equal((await store.readRevisionFile(second.revision, 'main.tex')).toString(), next)
    assert.equal((await store.readRevisionFile(second.revision, 'part.tex')).toString(), part)
    const buildTree = parseBuildTreeTrailer((await store.readCommitMeta(second.revision)).message)
    assert.equal((await store.readRevisionFile(buildTree, 'main.tex')).toString(), next)
    assert.equal((await store.readRevisionFile(buildTree, 'part.tex')).toString(), part)
    assert.equal(readFileSync(join(room, 'main.tex'), 'utf8'), acceptedOnly ? main : next)
    assert.equal(readFileSync(join(room, 'part.tex'), 'utf8'), draft)

    if (acceptedOnly) return
    const inline = next.replace('\\input{part}', part.trimEnd())
    const replace = { expectedRevision: second.revision, hasExpectedRevision: true, files: [{ path: 'main.tex', content: inline }] }
    if (localDraft) {
      // The exact endpoint cannot change membership. A regular save may drop
      // an unused input, but must not lose a file the caller also edited.
      const strict = await sync.submitRoomFiles({ ...replace, acceptedOnly: true })
      assert.equal(strict.status, 'closure-changed')
      const both = await sync.submitRoomFiles({ ...replace, files: [...replace.files, { path: 'part.tex', content: 'New text.\n' }] })
      assert.equal(both.status, 'closure-changed')
      assert.equal(await store.head('paper'), second.revision)
      assert.equal(readFileSync(join(room, 'main.tex'), 'utf8'), next)
      assert.equal(readFileSync(join(room, 'part.tex'), 'utf8'), draft)
    }

    const third = await sync.submitRoomFiles(replace)
    assert.equal(third.ok, true, JSON.stringify(third))
    const files = await store.readRevisionFiles(third.revision, ['main.tex', 'part.tex'])
    assert.equal(files.get('main.tex').toString(), inline)
    assert.equal(files.get('part.tex'), null)
    assert.equal(readFileSync(join(room, 'part.tex'), 'utf8'), draft)

    // A private edit conflicting with the removal still needs resolution.
    const fourth = await sync.submitRoomFiles({
      expectedRevision: third.revision, hasExpectedRevision: true, files: [{ path: 'main.tex', content: next }],
    })
    if (localDraft) {
      assert.equal(fourth.status, 'conflicted')
      assert.equal(await store.head('paper'), third.revision)
      assert.equal(readFileSync(join(room, 'part.tex'), 'utf8'), draft)
      return
    }
    assert.equal(fourth.ok, true, JSON.stringify(fourth))
    const restored = await store.readRevisionFiles(fourth.revision, ['part.tex'])
    const inputs = parseBuildTreeTrailer((await store.readCommitMeta(fourth.revision)).message)
    assert.equal((await store.readRevisionFile(inputs, 'part.tex')).toString(), part)
    assert.equal(restored.get('part.tex')?.toString(), part)
  })
}
