import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inspectCompletedBookItem, closeCompletedBookItem, editCompletedBookItem, auditServerSourceHead } from './completed-book-item.mjs'
import { createGitProjectSync } from './git-project-sync.mjs'
import { createShadowMirror } from './shadow-mirror.mjs'
import { buildTreeMessageBody } from '../shared/build-tree-trailers.mjs'

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
function item(t, { book = false } = {}) {
  const course = mkdtempSync(join(tmpdir(), 'completed-book-'))
  t.after(() => rmSync(course, { recursive: true, force: true }))
  git(course, 'init', '-q', '-b', 'main')
  git(course, 'config', 'user.email', 'test@example.test')
  git(course, 'config', 'user.name', 'test')
  if (book) {
    writeFileSync(join(course, '_quarto.yml'), 'project:\n  type: book\nbook:\n  chapters: [chapter.qmd]\n')
    git(course, 'add', '_quarto.yml')
  }
  writeFileSync(join(course, 'chapter.qmd'), '# Retained chapter\n')
  git(course, 'add', 'chapter.qmd'); git(course, 'commit', '-qm', 'course')
  const checkout = join(course, '_projects', 'chapter')
  mkdirSync(join(course, '_projects'))
  git(course, 'worktree', 'add', '-q', '-b', 'tlda/chapter', checkout)
  writeFileSync(join(checkout, 'chapter.qmd'), '# Finished chapter\n')
  git(checkout, 'commit', '-qam', 'finished chapter')
  const itemHead = git(checkout, 'rev-parse', 'HEAD')
  // As on a real server: accepted revisions form their own lineage, each a
  // project-revision commit whose parents are the previous accepted revision
  // and the branch head it was formed from.
  // Each names its build inputs in a Tlda-Build-Tree trailer, as the server writes them.
  const previous = git(course, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'tlda project revision', '-m', buildTreeMessageBody(git(course, 'rev-parse', 'main')))
  const acceptedRevision = git(course, 'commit-tree', `${itemHead}^{tree}`, '-p', previous, '-p', itemHead, '-m', 'tlda project revision', '-m', buildTreeMessageBody(itemHead))
  git(course, 'update-ref', 'refs/tlda/project/chapter', acceptedRevision)
  const bindings = new Map([['book', course], ['chapter', checkout]])
  const sourceSync = { getSourceDir: name => bindings.get(name) || null,
    bindingRecords: () => [...bindings].map(([project, sourceDir]) => ({ project, sourceDir, bindingId: `binding-${project}` })) }
  const complete = () => inspectCompletedBookItem({ project: 'chapter', book: 'book', acceptedRevision, sourceSync })
  const linkSource = async ({ project, sourceDir, continueServerSourceHead, documentRoots }) => {
    assert.equal(continueServerSourceHead, true)
    assert.deepEqual(documentRoots, ['chapter.qmd'])
    bindings.set(project, sourceDir)
    return { linked: true, workBranch: { ok: true } }
  }
  const edit = (completedBook, link = linkSource) => editCompletedBookItem({ project: 'chapter', completedBook,
    projectMetadata: { name: 'chapter', documentRoots: [{ path: 'chapter.qmd' }] }, sourceSync, linkSource: link })
  return { course, checkout, bindings, sourceSync, itemHead, acceptedRevision, complete, edit }
}

test('completion refuses unmerged or dirty work without changing it', async t => {
  const i = item(t)
  await assert.rejects(i.complete(), /has not been merged/)
  git(i.course, 'merge', '--ff-only', 'tlda/chapter')
  writeFileSync(join(i.checkout, 'unique-notes.md'), 'Keep this work\n')
  const status = git(i.checkout, 'status', '--porcelain', '--untracked-files=all')
  await assert.rejects(i.complete(), /unsaved or untracked/)
  assert.equal(git(i.checkout, 'status', '--porcelain', '--untracked-files=all'), status)
  assert.equal(readFileSync(join(i.checkout, 'unique-notes.md'), 'utf8'), 'Keep this work\n')
})

test('completion refuses a branch commit the accepted source does not contain', async t => {
  const i = item(t)
  writeFileSync(join(i.checkout, 'chapter.qmd'), '# Committed but never submitted\n')
  git(i.checkout, 'commit', '-qam', 'unsubmitted')
  git(i.course, 'merge', '--ff-only', 'tlda/chapter')
  await assert.rejects(i.complete(), /has commits not contained in accepted source/)
})

test('completion refuses accepted work the item branch does not carry', async t => {
  const i = item(t)
  git(i.course, 'merge', '--ff-only', 'tlda/chapter')
  // A browser edit accepted after the branch head: built from an overlay, its
  // only parent the accepted revision that contains the head; its file never
  // reached the branch.
  const blob = execFileSync('git', ['-C', i.course, 'hash-object', '-w', '--stdin'], { input: '# Edited in the browser\n', encoding: 'utf8' }).trim()
  const tree = execFileSync('git', ['-C', i.course, 'mktree'], { input: `100644 blob ${blob}\tchapter.qmd\n`, encoding: 'utf8' }).trim()
  const overlay = git(i.course, 'commit-tree', tree, '-p', i.itemHead, '-m', 'overlay')
  const browserEdit = git(i.course, 'commit-tree', tree, '-p', i.acceptedRevision, '-m', 'tlda project revision', '-m', buildTreeMessageBody(overlay))
  await assert.rejects(inspectCompletedBookItem({ project: 'chapter', book: 'book', acceptedRevision: browserEdit, sourceSync: i.sourceSync }),
    /names build tree [0-9a-f]{40} and item branch tlda\/chapter is at [0-9a-f]{40}; their build inputs are not established to be the same/)
})

test('completion refuses a later accepted deletion the item branch does not have', async t => {
  const i = item(t)
  git(i.course, 'merge', '--ff-only', 'tlda/chapter')
  // A later accepted revision deleting every file: its surviving entries (none)
  // all match, but it was not formed from the branch head.
  const empty = execFileSync('git', ['-C', i.course, 'mktree'], { input: '', encoding: 'utf8' }).trim()
  const overlay = git(i.course, 'commit-tree', empty, '-p', i.itemHead, '-m', 'overlay')
  const deletion = git(i.course, 'commit-tree', empty, '-p', i.acceptedRevision, '-m', 'tlda project revision', '-m', buildTreeMessageBody(overlay))
  await assert.rejects(inspectCompletedBookItem({ project: 'chapter', book: 'book', acceptedRevision: deletion, sourceSync: i.sourceSync }),
    /names build tree [0-9a-f]{40} and item branch tlda\/chapter is at [0-9a-f]{40}; their build inputs are not established to be the same/)
})

test('completion refuses an accepted entry whose mode differs from the item branch', async t => {
  const i = item(t)
  git(i.course, 'merge', '--ff-only', 'tlda/chapter')
  // Same blob as the branch's chapter.qmd, but accepted as an executable file.
  const blob = git(i.course, 'rev-parse', `${i.itemHead}:chapter.qmd`)
  const tree = execFileSync('git', ['-C', i.course, 'mktree'], { input: `100755 blob ${blob}\tchapter.qmd\n`, encoding: 'utf8' }).trim()
  const modeChange = git(i.course, 'commit-tree', tree, '-p', i.acceptedRevision, '-p', i.itemHead, '-m', 'tlda project revision', '-m', buildTreeMessageBody(i.itemHead))
  await assert.rejects(inspectCompletedBookItem({ project: 'chapter', book: 'book', acceptedRevision: modeChange, sourceSync: i.sourceSync }),
    /has 1 file\(s\) that item branch tlda\/chapter at .* does not carry: chapter\.qmd/)
})

// After a reline onto course main, the branch carries main's course files while
// the accepted revision still carries its base's older copies: a settle takes
// book-owned paths only from the accepted base. Those copies are not accepted
// work the branch lacks, so they must not block completion; the item's own
// files still must.
test('completion compares the item\'s own files, not the base\'s copies of book-owned paths', async t => {
  const i = item(t)
  const bookOwned = { '_quarto.yml': 'project:\n  type: book\n', 'shared/shared-code.qmd': 'x = 1\n',
    '_extensions/ext/_extension.yml': 'title: ext\n', 'bin/tool.py': 'print(1)\n' }
  for (const [file, text] of Object.entries(bookOwned)) {
    mkdirSync(join(i.checkout, file, '..'), { recursive: true })
    writeFileSync(join(i.checkout, file), `${text}# newer, as on main\n`)
  }
  git(i.checkout, 'add', '-A'); git(i.checkout, 'commit', '-qm', 'reline onto main: newer course files')
  const head = git(i.checkout, 'rev-parse', 'HEAD')
  git(i.course, 'merge', '-q', '--ff-only', 'tlda/chapter')
  // The accepted revision: the branch's tree, with the base's older copies at
  // every book-owned path, formed from the branch head.
  const staleTree = (root = null) => {
    const env = { ...process.env, GIT_INDEX_FILE: join(i.course, '.git', 'stale-index') }
    execFileSync('git', ['-C', i.course, 'read-tree', head], { env })
    const stale = root === null ? bookOwned : { ...bookOwned, 'chapter.qmd': root }
    for (const [file, text] of Object.entries(stale)) {
      const blob = execFileSync('git', ['-C', i.course, 'hash-object', '-w', '--stdin'], { input: text, encoding: 'utf8' }).trim()
      execFileSync('git', ['-C', i.course, 'update-index', '--cacheinfo', `100644,${blob},${file}`], { env })
    }
    const tree = execFileSync('git', ['-C', i.course, 'write-tree'], { env, encoding: 'utf8' }).trim()
    return git(i.course, 'commit-tree', tree, '-p', i.acceptedRevision, '-p', head, '-m', 'tlda project revision', '-m', buildTreeMessageBody(head))
  }
  const accepted = staleTree()
  const completed = await inspectCompletedBookItem({ project: 'chapter', book: 'book', acceptedRevision: accepted, sourceSync: i.sourceSync })
  assert.equal(completed.revision, head)
  const rootDiffers = staleTree('# Accepted root the branch does not carry\n')
  await assert.rejects(inspectCompletedBookItem({ project: 'chapter', book: 'book', acceptedRevision: rootDiffers, sourceSync: i.sourceSync }),
    /has 1 file\(s\) that item branch tlda\/chapter at [0-9a-f]{40} does not carry: chapter\.qmd$/)
})

test('explicit Edit recreates the removed clean worktree on its retained branch', async t => {
  const i = item(t)
  git(i.course, 'merge', '--ff-only', 'tlda/chapter')
  const completed = await i.complete()
  assert.equal(completed.revision, i.itemHead)
  const refs = git(i.course, 'show-ref')
  i.bindings.delete('chapter')
  git(i.course, 'worktree', 'remove', i.checkout)
  const result = await i.edit(completed)
  assert.equal(result.project, 'chapter')
  assert.equal(git(i.checkout, 'symbolic-ref', '--short', 'HEAD'), 'tlda/chapter')
  assert.equal(git(i.checkout, 'rev-parse', 'HEAD'), i.itemHead)
  assert.equal(git(i.course, 'show-ref'), refs)
  assert.equal(readFileSync(join(i.checkout, 'chapter.qmd'), 'utf8'), '# Finished chapter\n')
})

test('Edit refuses a dirty retained destination and preserves its bytes and branch', async t => {
  const i = item(t)
  git(i.course, 'merge', '--ff-only', 'tlda/chapter')
  const completed = await i.complete()
  i.bindings.delete('chapter')
  writeFileSync(join(i.checkout, 'chapter.qmd'), '# New work\n')
  await assert.rejects(i.edit(completed), /unsaved or untracked work and was preserved/)
  assert.equal(readFileSync(join(i.checkout, 'chapter.qmd'), 'utf8'), '# New work\n')
  assert.equal(git(i.checkout, 'rev-parse', 'HEAD'), completed.revision)
  assert.equal(i.bindings.has('chapter'), false)
})

test('a link failure leaves the recreated checkout and retained history recoverable', async t => {
  const i = item(t)
  git(i.course, 'merge', '--ff-only', 'tlda/chapter')
  const completed = await i.complete()
  i.bindings.delete('chapter')
  git(i.course, 'worktree', 'remove', i.checkout)
  await assert.rejects(i.edit(completed, async () => { throw new Error('source head changed') }), /Edit did not finish.*were retained: source head changed/)
  assert.equal(git(i.checkout, 'rev-parse', 'HEAD'), completed.revision)
  assert.equal(readFileSync(join(i.checkout, 'chapter.qmd'), 'utf8'), '# Finished chapter\n')
})

test('Edit refuses a conflicting clean branch without switching or deleting it', async t => {
  const i = item(t)
  git(i.course, 'merge', '--ff-only', 'tlda/chapter')
  const completed = await i.complete()
  i.bindings.delete('chapter')
  git(i.checkout, 'checkout', '-qb', 'other-work')
  const refs = git(i.course, 'show-ref')
  await assert.rejects(i.edit(completed), /different checkout or branch; it was preserved/)
  assert.equal(git(i.checkout, 'symbolic-ref', '--short', 'HEAD'), 'other-work')
  assert.equal(git(i.course, 'show-ref'), refs)
})

test('completion with mergeIntoMain merges into main, closeCompletedBookItem removes worktree and branch, and Edit recreates both', async t => {
  const i = item(t)
  const completed = await inspectCompletedBookItem({
    project: 'chapter',
    book: 'book',
    acceptedRevision: i.acceptedRevision,
    sourceSync: i.sourceSync,
    mergeIntoMain: true,
  })
  assert.equal(completed.revision, i.itemHead)
  assert.equal(git(i.course, 'rev-parse', 'refs/heads/main'), i.itemHead)
  assert.equal(i.bindings.get('chapter'), i.checkout, 'merge alone retains the source binding')
  assert.equal(git(i.checkout, 'symbolic-ref', '--short', 'HEAD'), 'tlda/chapter')
  assert.equal(readFileSync(join(i.checkout, 'chapter.qmd'), 'utf8'), '# Finished chapter\n')

  // Write generated Quarto output directories that predate .gitignore; close should clean them and remove the worktree.
  mkdirSync(join(i.checkout, '_book'), { recursive: true })
  writeFileSync(join(i.checkout, '_book', 'index.html'), '<h1>built</h1>\n')
  mkdirSync(join(i.checkout, '_freeze'), { recursive: true })
  writeFileSync(join(i.checkout, '_freeze', 'data.json'), '{}')

  const closed = await closeCompletedBookItem({
    project: 'chapter',
    completedBook: completed,
    sourceSync: i.sourceSync,
    unlinkSource: async ({ project }) => { i.bindings.delete(project) },
  })
  assert.equal(closed.ok, true)
  assert.equal(i.bindings.has('chapter'), false)
  assert.throws(() => readFileSync(join(i.checkout, 'chapter.qmd')), /ENOENT/)
  assert.throws(() => git(i.course, 'show-ref', '--verify', 'refs/heads/tlda/chapter'))

  // Edit recreates the deleted branch at completed.revision and restores the worktree and binding.
  const result = await i.edit(completed)
  assert.equal(result.project, 'chapter')
  assert.equal(i.bindings.get('chapter'), i.checkout)
  assert.equal(git(i.checkout, 'symbolic-ref', '--short', 'HEAD'), 'tlda/chapter')
  assert.equal(git(i.checkout, 'rev-parse', 'HEAD'), i.itemHead)
  assert.equal(readFileSync(join(i.checkout, 'chapter.qmd'), 'utf8'), '# Finished chapter\n')
})

test('merge alone refuses diverged content and preserves both active branches', async t => {
  const i = item(t)
  writeFileSync(join(i.course, 'chapter.qmd'), '# Independently edited course chapter\n')
  git(i.course, 'commit', '-qam', 'course edit')
  const main = git(i.course, 'rev-parse', 'main')
  await assert.rejects(inspectCompletedBookItem({ project: 'chapter', book: 'book', acceptedRevision: i.acceptedRevision,
    sourceSync: i.sourceSync, mergeIntoMain: true }), /conflicts with course main/)
  assert.equal(git(i.course, 'rev-parse', 'main'), main)
  assert.equal(git(i.checkout, 'rev-parse', 'HEAD'), i.itemHead)
  assert.equal(i.bindings.get('chapter'), i.checkout)
})

// As on the real course: the book's checkout is on its own work branch
// tlda/book, and course main is checked out in another worktree.
function bookOnItsBranch(t, i) {
  git(i.course, 'checkout', '-q', '-b', 'tlda/book')
  writeFileSync(join(i.course, 'book.yml'), 'title: Book\n')
  git(i.course, 'add', 'book.yml'); git(i.course, 'commit', '-qm', 'book-only setting')
  const mainWorktree = mkdtempSync(join(tmpdir(), 'completed-book-main-'))
  rmSync(mainWorktree, { recursive: true })
  git(i.course, 'worktree', 'add', '-q', mainWorktree, 'main')
  t.after(() => rmSync(mainWorktree, { recursive: true, force: true }))
  return mainWorktree
}
const completeAndMerge = i => inspectCompletedBookItem({ project: 'chapter', book: 'book', acceptedRevision: i.acceptedRevision,
  sourceSync: i.sourceSync, mergeIntoMain: true })

test('the primary book settles item merges on main and Edit submits later course fixes after auditing the completed revision', async t => {
  const i = item(t, { book: true })
  const remote = join(i.course, '.git', 'server.git')
  git(i.course, 'init', '--bare', '-q', remote)
  const sync = (sourceDir, project) => createGitProjectSync({ sourceDir, project, daemonId: 'local', bindingId: project,
    remote, documentRoots: ['chapter.qmd'], log: { info() {}, warn() {} } })
  const owner = sync(i.course, 'book')
  assert.equal((await owner.standOnWorkBranch()).branch, 'refs/heads/main')
  const hooks = join(i.course, '.git', 'hooks')
  mkdirSync(hooks, { recursive: true })
  git(i.course, 'config', 'core.hooksPath', hooks)
  writeFileSync(join(hooks, 'pre-commit'), `#!/bin/sh
if test "$(git branch --show-current)" = main && ! git rev-parse --verify -q MERGE_HEAD; then
  echo 'direct main commit refused' >&2
  exit 1
fi
`, { mode: 0o755 })
  assert.throws(() => git(i.course, 'commit', '--allow-empty', '-qm', 'direct write'), /direct main commit refused/)
  assert.equal((await owner.editClusterSettled()).ok, true)
  const completedBook = await completeAndMerge(i)
  assert.equal(git(i.course, 'rev-parse', 'HEAD'), i.itemHead)
  const settled = await owner.editClusterSettled()
  assert.equal(settled.ok, true)
  assert.notEqual(settled.revision, i.itemHead)
  assert.equal(git(remote, 'show', `${settled.revision}:chapter.qmd`), '# Finished chapter')
  await closeCompletedBookItem({ project: 'chapter', completedBook, sourceSync: i.sourceSync,
    unlinkSource: async () => i.bindings.delete('chapter') })
  assert.equal(git(i.course, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1)
  writeFileSync(join(i.course, 'chapter.qmd'), '# Course correction\n')
  assert.equal((await owner.editClusterSettled()).ok, true)
  const main = git(i.course, 'rev-parse', 'main')
  assert.equal(git(i.course, 'rev-parse', 'main^'), i.itemHead)
  assert.equal(git(i.course, 'status', '--porcelain', '--untracked-files=no'), '')
  assert.equal(git(i.course, 'branch', '--show-current'), 'main')
  const reopened = await i.edit(completedBook, async ({ project, sourceDir, continueServerSourceHead }, { completedRevision }) => {
    assert.equal(continueServerSourceHead, true)
    assert.equal(git(sourceDir, 'rev-parse', 'HEAD'), i.itemHead)
    assert.equal(completedRevision, i.itemHead)
    await auditServerSourceHead({ project, sourceDir, serverHead: i.acceptedRevision, linkHead: completedRevision,
      mirror: createShadowMirror({ getSourceDir: i.sourceSync.getSourceDir }) })
    const chapter = sync(sourceDir, project)
    const workBranch = await chapter.standOnWorkBranch()
    assert.equal(workBranch.branch, 'refs/heads/tlda/chapter')
    i.bindings.set(project, sourceDir)
    i.sourceSync.submit = (name, options) => {
      assert.equal(name, project)
      return chapter.submitCurrent(options)
    }
    return { linked: true, workBranch, submission: await chapter.submitCurrent({ explicitOperation: 'relink' }) }
  })
  assert.equal(reopened.mainUpdate.status, 'fast-forwarded', JSON.stringify(reopened.mainUpdate))
  assert.equal(git(i.checkout, 'rev-parse', 'HEAD'), main)
  assert.equal(git(remote, 'show', `${reopened.submission.revision}:chapter.qmd`), '# Course correction')
  assert.equal(git(i.checkout, 'merge-base', '--is-ancestor', i.acceptedRevision, reopened.submission.revision), '')
})

test('an item can close again when Edit advances only unrelated course files', async t => {
  const i = item(t, { book: true })
  const completed = await completeAndMerge(i)
  const remote = join(i.course, '.git', 'server.git')
  git(i.course, 'init', '--bare', '-q', remote)
  const sync = createGitProjectSync({ sourceDir: i.checkout, project: 'chapter', daemonId: 'local', bindingId: 'chapter',
    remote, documentRoots: ['chapter.qmd'], log: { info() {}, warn() {} } })
  const before = await sync.submitCurrent()
  assert.equal(before.ok, true)
  writeFileSync(join(i.course, 'other.txt'), 'outside the chapter\n')
  git(i.course, 'add', 'other.txt')
  git(i.course, 'commit', '-qm', 'unrelated course change')
  i.sourceSync.submit = (project, options) => sync.submitCurrent(options)
  const edited = await i.edit(completed)
  assert.equal(edited.mainUpdate.status, 'fast-forwarded', JSON.stringify(edited.mainUpdate))
  const again = await inspectCompletedBookItem({ project: 'chapter', book: 'book', acceptedRevision: edited.submission.revision,
    sourceSync: i.sourceSync, preflightClose: true })
  assert.equal(again.revision, git(i.course, 'rev-parse', 'main'))
  assert.equal(git(i.checkout, 'rev-parse', `${edited.submission.revision}^{tree}`), git(i.checkout, 'rev-parse', `${before.revision}^{tree}`))
})

test('Edit preserves divergent item commits and leaves conflicts open without writing markers', async t => {
  for (const conflict of [false, true]) {
    const i = item(t)
    const completed = await completeAndMerge(i)
    i.bindings.delete('chapter')
    writeFileSync(join(i.checkout, 'chapter.qmd'), '# Item edit\n')
    git(i.checkout, 'commit', '-qam', 'item change')
    const retained = git(i.checkout, 'rev-parse', 'HEAD')
    const path = conflict ? 'chapter.qmd' : 'course.md'
    writeFileSync(join(i.course, path), '# Course change\n')
    git(i.course, 'add', path)
    git(i.course, 'commit', '-qm', 'course change')
    let submissions = 0
    i.sourceSync.submit = async () => { submissions++; return { ok: true } }
    const edited = await i.edit(completed)
    assert.equal(edited.mainUpdate.status, conflict ? 'conflicted' : 'merged', JSON.stringify(edited.mainUpdate))
    assert.equal(submissions, conflict ? 0 : 1)
    assert.equal(i.bindings.get('chapter'), i.checkout)
    assert.equal(git(i.checkout, 'status', '--porcelain'), '')
    assert.equal(git(i.checkout, 'show', 'HEAD:chapter.qmd'), '# Item edit')
    if (conflict) {
      assert.match(edited.mainUpdate.reason, /conflicts with tlda\/chapter.*chapter.qmd/)
      assert.equal(git(i.checkout, 'rev-parse', 'HEAD'), retained)
    } else {
      assert.equal(git(i.checkout, 'rev-parse', 'HEAD^1'), retained)
      assert.equal(git(i.checkout, 'rev-parse', 'HEAD^2'), git(i.course, 'rev-parse', 'main'))
    }
  }
})

test('completion checks live dependencies before merging, then rechecks before unlinking', async t => {
  const i = item(t)
  const complete = () => inspectCompletedBookItem({ project: 'chapter', book: 'book', acceptedRevision: i.acceptedRevision,
    sourceSync: i.sourceSync, mergeIntoMain: true, preflightClose: true })
  const before = git(i.course, 'rev-parse', 'main')
  i.bindings.set('other', i.checkout)
  await assert.rejects(complete(), /live dependencies hold it: .*other/)
  assert.equal(git(i.course, 'rev-parse', 'main'), before)
  assert.equal(i.bindings.get('chapter'), i.checkout)
  i.bindings.delete('other')
  const completedBook = await complete()
  assert.equal(completedBook.closeChecked, true)
  i.bindings.set('other', i.checkout)
  await assert.rejects(closeCompletedBookItem({ project: 'chapter', completedBook, sourceSync: i.sourceSync,
    unlinkSource: async () => i.bindings.delete('chapter') }), /live dependencies hold it: .*other/)
  assert.equal(i.bindings.get('chapter'), i.checkout)
})

test('completion carries course main into the book\'s own branch, so the book builds the completed item', async t => {
  const i = item(t)
  bookOnItsBranch(t, i)
  await completeAndMerge(i)
  assert.equal(git(i.course, 'merge-base', '--is-ancestor', i.itemHead, 'refs/heads/main'), '')
  assert.equal(git(i.course, 'symbolic-ref', '--short', 'HEAD'), 'tlda/book', 'the book stays on its work branch')
  assert.equal(git(i.course, 'merge-base', '--is-ancestor', 'refs/heads/main', 'HEAD'), '', 'the book carries course main')
  assert.equal(readFileSync(join(i.course, 'chapter.qmd'), 'utf8'), '# Finished chapter\n', 'the book checkout has the completed item')
  assert.equal(readFileSync(join(i.course, 'book.yml'), 'utf8'), 'title: Book\n', 'the book keeps its own commits')
  // A second completion finds both done and changes nothing.
  const head = git(i.course, 'rev-parse', 'HEAD')
  await completeAndMerge(i)
  assert.equal(git(i.course, 'rev-parse', 'HEAD'), head)
})

test('the book is not merged over uncommitted changes or a conflict, and its branch is left as it was', async t => {
  const i = item(t)
  bookOnItsBranch(t, i)
  writeFileSync(join(i.course, 'book.yml'), 'title: Unsaved\n')
  const before = git(i.course, 'rev-parse', 'HEAD')
  await assert.rejects(completeAndMerge(i), /course main was not merged into the book, because .* has uncommitted changes/)
  assert.equal(git(i.course, 'rev-parse', 'HEAD'), before)
  assert.equal(readFileSync(join(i.course, 'book.yml'), 'utf8'), 'title: Unsaved\n')
  git(i.course, 'checkout', '-q', '--', 'book.yml')

  writeFileSync(join(i.course, 'chapter.qmd'), '# The book edited this chapter itself\n')
  git(i.course, 'commit', '-qam', 'book-side chapter edit')
  const conflicted = git(i.course, 'rev-parse', 'HEAD')
  await assert.rejects(completeAndMerge(i), /conflicts with the book's branch tlda\/book/)
  assert.equal(git(i.course, 'rev-parse', 'HEAD'), conflicted)
  assert.equal(git(i.course, 'status', '--porcelain', '--untracked-files=no'), '')
})
