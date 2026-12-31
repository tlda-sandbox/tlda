import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { createGitProjectSync } from './git-project-sync.mjs'
import { auditServerSourceHead, inspectCompletedBookItem } from './completed-book-item.mjs'
import { createShadowMirror, historySeedPushSpecs, prepareProjectHistorySeed } from './shadow-mirror.mjs'
import {
  BUILD_TREE_SCOPE_CLOSURE_TRAILER,
  buildTreeMessageBody,
  isClosureBuildTreeMessage,
  parseBuildTreeTrailer,
  parseSourceCommitTrailer,
} from '../shared/build-tree-trailers.mjs'
import { readLinkedBookRenderMetadata } from '../server/lib/book-render-metadata.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore, updateProject } from '../server/lib/project-store.mjs'

const execFile = promisify(execFileCb)
const git = async (cwd, args, options = {}) => (await execFile('git', args, {
  cwd, encoding: 'utf8', timeout: 30000, ...options,
})).stdout
const quiet = { info() {}, warn() {}, error() {} }

function put(root, rel, content) {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

test('closure-only Tlda-Build-Tree carries extensions, script targets, and symlink chains without transferring unrelated repo history', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-closure-build-tree-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const remote = join(root, 'server.git')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'Closure Test'])
  await git(checkout, ['config', 'user.email', 'closure@example.test'])
  await git(checkout, ['config', 'commit.gpgsign', 'false'])

  put(checkout, '_quarto.yml', [
    'project:',
    '  type: custom-book',
    '  pre-render:',
    '    - python3 bin/generate-shared.py',
    'book:',
    '  chapters:',
    '    - chapters/ch1.qmd',
    '    - chapters/ch2.qmd',
    '',
  ].join('\n'))
  put(checkout, '.closure', '_extensions\n')
  put(checkout, '_extensions/custom-book/_extension.yml', 'title: custom-book\ncontributes:\n  project:\n    project:\n      type: book\n')
  put(checkout, 'bin/generate-shared.py', [
    'from pathlib import Path',
    'ROOT = Path(__file__).resolve().parent.parent',
    'SRC = ROOT / "shared" / "shared-code.qmd"',
    '',
  ].join('\n'))
  put(checkout, 'shared/shared-code.qmd', '# Shared code\n')
  put(checkout, 'bin/strip-discussion.py', 'import sys\n')
  put(checkout, 'bin/check-macros-defined.mjs', [
    "import { join } from 'node:path'",
    "const KATEX = join(ROOT, 'katex-assets', 'dist', 'katex.min.js')",
    "const MACROS = join(ROOT, 'katex-assets', 'macros.js')",
    '',
  ].join('\n'))
  put(checkout, 'katex-assets/dist/katex.min.js', 'module.exports = {}\n')
  put(checkout, 'katex-assets/macros.js', 'window.macros = {}\n')
  put(checkout, 'shared/dataset-helper.qmd', 'Helper text\n')
  put(checkout, 'shared/dir-helper.qmd', 'Dir helper text\n')
  put(checkout, 'data/used.csv', 'x\n1\n')
  put(checkout, 'data/unrelated-big.csv', 'z\n'.repeat(5000))
  put(checkout, 'chapters/ch2.qmd', '# Other chapter\n\n```{r}\nread.csv("../data/unrelated-big.csv")\n```\n')
  put(checkout, 'chapters/ch1.qmd', [
    '---',
    'title: Chapter 1',
    '---',
    '',
    '{{< include dataset-helper.qmd >}}',
    '{{< include ../decks/shared/dir-helper.qmd >}}',
    '',
    '```{r}',
    'read.csv("../data/used.csv")',
    '```',
    '',
  ].join('\n'))
  symlinkSync('../shared/dataset-helper.qmd', join(checkout, 'chapters/dataset-helper.qmd'))
  mkdirSync(join(checkout, 'decks'), { recursive: true })
  symlinkSync('../shared', join(checkout, 'decks/shared'))
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-qm', 'initial course repo'])

  // Add 15 unrelated historical commits touching non-closure files.
  for (let i = 1; i <= 15; i++) {
    put(checkout, 'scratch/unrelated-log.txt', `entry ${i}\n`)
    await git(checkout, ['add', 'scratch/unrelated-log.txt'])
    await git(checkout, ['commit', '-qm', `unrelated commit ${i}`])
  }

  await git(checkout, ['checkout', '-qb', 'tlda/ch1'])
  const sync = createGitProjectSync({
    sourceDir: checkout,
    project: 'ch1',
    daemonId: 'test-daemon',
    bindingId: 'ch1',
    remote,
    documentRoots: ['chapters/ch1.qmd'],
    log: quiet,
  })
  const settled = await sync.editClusterSettled({ explicitOperation: 'edit' })
  assert.equal(settled.status, 'SubmittedToBuildQueue')

  const head = (await git(checkout, ['rev-parse', 'HEAD'])).trim()
  const revMsg = await git(remote, ['show', '-s', '--format=%B', settled.revision])
  const buildTree = parseBuildTreeTrailer(revMsg)
  const sourceCommit = parseSourceCommitTrailer(revMsg)
  assert.equal(buildTree, settled.buildTree)
  assert.equal(sourceCommit, head)
  assert.notEqual(buildTree, head)

  const buildMsg = await git(remote, ['show', '-s', '--format=%B', buildTree])
  assert.equal(isClosureBuildTreeMessage(buildMsg), true, 'build tree carries Tlda-Build-Tree-Scope: closure')
  assert.equal((await git(remote, ['rev-list', '--count', buildTree])).trim(), '1', 'fresh closure build tree is a root commit with zero course history')
  assert.equal((await git(remote, ['rev-list', '--count', settled.revision])).trim(), '2', 'fresh bare remote received only R and B, not 16 course commits')
  await assert.rejects(git(remote, ['cat-file', '-e', `${head}^{commit}`]), 'workingCommit is NOT transferred to the bare server repo')

  const buildFiles = (await git(remote, ['ls-tree', '-r', '--name-only', buildTree])).trim().split('\n')
  for (const required of [
    '_quarto.yml',
    '_extensions/custom-book/_extension.yml',
    'bin/generate-shared.py',
    'bin/strip-discussion.py',
    'bin/check-macros-defined.mjs',
    'katex-assets/dist/katex.min.js',
    'katex-assets/macros.js',
    'shared/shared-code.qmd',
    'chapters/ch1.qmd',
    'chapters/dataset-helper.qmd',
    'shared/dataset-helper.qmd',
    'decks/shared',
    'shared/dir-helper.qmd',
    'data/used.csv',
  ]) {
    assert.ok(buildFiles.includes(required), `closure build tree must include ${required}; got:\n${buildFiles.join('\n')}`)
  }
  for (const excluded of ['chapters/ch2.qmd', 'data/unrelated-big.csv', 'scratch/unrelated-log.txt']) {
    assert.equal(buildFiles.includes(excluded), false, `closure build tree must exclude ${excluded}`)
  }
  // Both symlinks stay symlinks (`mode 120000`) alongside their canonical targets.
  assert.match(await git(remote, ['ls-tree', buildTree, '--', 'chapters/dataset-helper.qmd']), /^120000 blob /)
  assert.match(await git(remote, ['ls-tree', buildTree, '--', 'decks/shared']), /^120000 blob /)

  const revFiles = (await git(remote, ['ls-tree', '-r', '--name-only', settled.revision])).trim().split('\n')
  for (const excluded of ['chapters/ch2.qmd', 'data/unrelated-big.csv', 'scratch/unrelated-log.txt']) {
    assert.equal(revFiles.includes(excluded), false, `R must exclude ${excluded}`)
  }
  assert.equal((await sync.syncState()).unproposed, false)
})

test('R_legacy -> R_new transition merges closure edits cleanly without deleting any non-closure course files', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-legacy-to-closure-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const remote = join(root, 'server.git')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'Transition Test'])
  await git(checkout, ['config', 'user.email', 'transition@example.test'])
  await git(checkout, ['config', 'commit.gpgsign', 'false'])
  await git(checkout, ['remote', 'add', 'tlda', remote])

  const docBase = '# Chapter 1\n\nline-1\nline-2\nline-3\nline-4\nline-5\n\ncontext-a\ncontext-b\ncontext-c\n\n{{< include old-note.qmd >}}\n'
  put(checkout, '_quarto.yml', 'project:\n  type: book\nbook:\n  chapters: [chapters/ch1.qmd, chapters/ch2.qmd]\n')
  put(checkout, 'chapters/ch1.qmd', docBase)
  put(checkout, 'chapters/old-note.qmd', 'Temporary note to be deleted.\n')
  put(checkout, 'chapters/ch2.qmd', '# Sibling chapter 2\n')
  for (let i = 1; i <= 10; i++) {
    put(checkout, `course-files/non-closure-${i}.txt`, `course content ${i}\n`)
  }
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-qm', 'legacy full course commit'])
  const full0 = (await git(checkout, ['rev-parse', 'HEAD'])).trim()

  // Legacy revision R_legacy naming full0 (no Tlda-Build-Tree-Scope: closure).
  const legacyIndex = join(root, 'legacy.index')
  const legacyEnv = { ...process.env, GIT_INDEX_FILE: legacyIndex }
  await git(checkout, ['read-tree', '--empty'], { env: legacyEnv })
  for (const rel of ['_quarto.yml', 'chapters/ch1.qmd', 'chapters/old-note.qmd']) {
    const sha = (await git(checkout, ['rev-parse', `${full0}:${rel}`])).trim()
    await git(checkout, ['update-index', '--add', '--cacheinfo', `100644,${sha},${rel}`], { env: legacyEnv })
  }
  const legacyRevTree = (await git(checkout, ['write-tree'], { env: legacyEnv })).trim()
  const rLegacy = (await git(checkout, [
    'commit-tree', legacyRevTree, '-p', full0,
    '-m', 'tlda project revision', '-m', buildTreeMessageBody(full0),
  ])).trim()
  await git(checkout, ['push', 'tlda', `${rLegacy}:refs/tlda/source/ch1`])
  await git(checkout, ['update-ref', 'refs/tlda/project/ch1', rLegacy])
  await git(checkout, ['update-ref', 'refs/tlda/fetched/ch1', rLegacy])

  // Construct an incoming peer/room R_new (-p rLegacy) with a CLOSURE-ONLY build tree B_new
  // that edits line-2 of chapters/ch1.qmd and deletes chapters/old-note.qmd.
  const bIndex = join(root, 'bnew.index')
  const bEnv = { ...process.env, GIT_INDEX_FILE: bIndex }
  await git(checkout, ['read-tree', '--empty'], { env: bEnv })
  const editedDoc = docBase.replace('line-2', 'line-2-FROM-CLOSURE-PEER').replace('{{< include old-note.qmd >}}\n', '')
  const docBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: checkout, input: editedDoc, encoding: 'utf8' }).trim()
  const cfgSha = (await git(checkout, ['rev-parse', `${full0}:_quarto.yml`])).trim()
  await git(checkout, ['update-index', '--add', '--cacheinfo', `100644,${cfgSha},_quarto.yml`, '--cacheinfo', `100644,${docBlob},chapters/ch1.qmd`], { env: bEnv })
  const bNewTree = (await git(checkout, ['write-tree'], { env: bEnv })).trim()
  const bNew = (await git(checkout, [
    'commit-tree', bNewTree,
    '-m', 'tlda closure build tree', '-m', BUILD_TREE_SCOPE_CLOSURE_TRAILER,
  ])).trim()
  const rNew = (await git(checkout, [
    'commit-tree', bNewTree, '-p', rLegacy, '-p', bNew,
    '-m', 'tlda project revision', '-m', buildTreeMessageBody(bNew),
  ])).trim()
  await git(checkout, ['push', 'tlda', `${rNew}:refs/tlda/source/ch1`])

  // Make a local edit to BOTH a non-closure course file and a disjoint line of chapters/ch1.qmd.
  put(checkout, 'course-files/non-closure-3.txt', 'LOCAL EDIT ON NON-CLOSURE FILE\n')
  put(checkout, 'chapters/ch1.qmd', docBase.replace('line-5', 'line-5-FROM-LOCAL'))
  await git(checkout, ['commit', '-qam', 'local work on non-closure and disjoint closure line'])
  const headBeforeMerge = (await git(checkout, ['rev-parse', 'HEAD'])).trim()

  const sync = createGitProjectSync({
    sourceDir: checkout,
    project: 'ch1',
    daemonId: 'test-daemon',
    bindingId: 'ch1',
    remote,
    documentRoots: ['chapters/ch1.qmd'],
    log: quiet,
  })
  assert.equal(sync.refs.workBranchRef, 'refs/heads/main')
  const merged = await sync.headChanged(rNew)
  assert.equal(merged.status, 'merged', JSON.stringify(merged))

  // Every single non-closure file MUST survive untouched, including the local edit!
  assert.equal(readFileSync(join(checkout, 'chapters/ch2.qmd'), 'utf8'), '# Sibling chapter 2\n')
  assert.equal(readFileSync(join(checkout, 'course-files/non-closure-3.txt'), 'utf8'), 'LOCAL EDIT ON NON-CLOSURE FILE\n')
  for (let i = 1; i <= 10; i++) {
    const expected = i === 3 ? 'LOCAL EDIT ON NON-CLOSURE FILE\n' : `course content ${i}\n`
    assert.equal(readFileSync(join(checkout, `course-files/non-closure-${i}.txt`), 'utf8'), expected, `non-closure-${i} survived`)
  }
  // Closure edits merged cleanly and genuine closure deletion applied!
  const mergedDoc = readFileSync(join(checkout, 'chapters/ch1.qmd'), 'utf8')
  assert.match(mergedDoc, /line-2-FROM-CLOSURE-PEER/)
  assert.match(mergedDoc, /line-5-FROM-LOCAL/)
  assert.equal((await git(checkout, ['ls-tree', 'HEAD', '--', 'chapters/old-note.qmd'])).trim(), '', 'deleted closure member removed cleanly')

  // Checkout commit MUST be parented ONLY on previous HEAD (never on B_new!).
  const mergeParents = (await git(checkout, ['log', '-1', '--format=%P', 'HEAD'])).trim().split(/\s+/)
  assert.deepEqual(mergeParents, [headBeforeMerge], 'work branch keeps pure course history with -p HEAD only')

  // Now verify overlapping closure edits still refuse cleanly without touching disk.
  const conflictDoc = docBase.replace('line-2', 'line-2-CONFLICT-PEER')
  const conflictBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: checkout, input: conflictDoc, encoding: 'utf8' }).trim()
  await git(checkout, ['read-tree', '--empty'], { env: bEnv })
  await git(checkout, ['update-index', '--add', '--cacheinfo', `100644,${cfgSha},_quarto.yml`, '--cacheinfo', `100644,${conflictBlob},chapters/ch1.qmd`], { env: bEnv })
  const bConflictTree = (await git(checkout, ['write-tree'], { env: bEnv })).trim()
  const bConflict = (await git(checkout, [
    'commit-tree', bConflictTree, '-p', bNew,
    '-m', 'tlda closure build tree', '-m', BUILD_TREE_SCOPE_CLOSURE_TRAILER,
  ])).trim()
  const rConflict = (await git(checkout, [
    'commit-tree', bConflictTree, '-p', rNew, '-p', bConflict,
    '-m', 'tlda project revision', '-m', buildTreeMessageBody(bConflict),
  ])).trim()
  put(checkout, 'chapters/ch1.qmd', mergedDoc.replace('line-2-FROM-CLOSURE-PEER', 'line-2-CONFLICT-LOCAL'))
  await git(checkout, ['commit', '-qam', 'local conflicting line-2 edit'])
  const headAtConflict = (await git(checkout, ['rev-parse', 'HEAD'])).trim()
  await git(checkout, ['push', 'tlda', `${rConflict}:refs/tlda/source/ch1`])
  const conflictRes = await sync.headChanged(rConflict)
  assert.equal(conflictRes.ok, false)
  assert.equal(conflictRes.status, 'conflicted')
  assert.ok(conflictRes.conflicted.includes('chapters/ch1.qmd'))
  assert.equal((await git(checkout, ['rev-parse', 'HEAD'])).trim(), headAtConflict)
  assert.doesNotMatch(readFileSync(join(checkout, 'chapters/ch1.qmd'), 'utf8'), /<<<<<<<|>>>>>>>/)
})

test('R_legacy -> R_new from a full-repo legacy shadow-mirror seed preserves all non-closure files while applying genuine closure deletions', async t => {
  for (const mode of ['clean-advance', 'diverged-merge']) {
    const root = mkdtempSync(join(tmpdir(), `tlda-legacy-full-seed-${mode}-`))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const checkout = join(root, 'checkout')
    const remote = join(root, 'server.git')
    await git(root, ['init', '--bare', remote])
    await git(root, ['init', '-b', 'main', checkout])
    await git(checkout, ['config', 'user.name', 'Legacy Seed Test'])
    await git(checkout, ['config', 'user.email', 'legacy-seed@example.test'])
    await git(checkout, ['config', 'commit.gpgsign', 'false'])
    await git(checkout, ['remote', 'add', 'tlda', remote])

    const docBase = '# Chapter 1\n\nline-1\nline-2\nline-3\nline-4\nline-5\n\ncontext-a\ncontext-b\ncontext-c\n\n{{< include old-note.qmd >}}\n'
    put(checkout, '_quarto.yml', 'project:\n  type: book\nbook:\n  chapters: [chapters/ch1.qmd, chapters/ch2.qmd]\n')
    put(checkout, 'chapters/ch1.qmd', docBase)
    put(checkout, 'chapters/old-note.qmd', 'Included note to be deleted by peer.\n')
    put(checkout, 'chapters/ch2.qmd', '# Sibling chapter 2\n\n```{r}\nread.csv("../data/unrelated.csv")\n```\n')
    put(checkout, 'data/unrelated.csv', 'k,v\n1,2\n')
    for (let i = 1; i <= 10; i++) {
      put(checkout, `course-files/non-closure-${i}.txt`, `course content ${i}\n`)
    }
    await git(checkout, ['add', '.'])
    await git(checkout, ['commit', '-qm', 'full course checkout'])
    const full0 = (await git(checkout, ['rev-parse', 'HEAD'])).trim()

    // Simulate a legacy `shadow-mirror` seed commit created under the old
    // `isSourceFilePath(file, { format: 'qmd' })` everything-rule: its tree
    // contains EVERY course file (sibling chapter, unrelated dataset, and all
    // 10 non-closure course files) and carries NO `Tlda-Build-Tree` trailer.
    const rLegacyFullSeed = (await git(checkout, [
      'commit-tree', `${full0}^{tree}`,
      '-m', 'legacy unfiltered qmd history seed',
    ])).trim()
    await git(checkout, ['push', 'tlda', `${rLegacyFullSeed}:refs/tlda/source/ch1`])
    await git(checkout, ['update-ref', 'refs/tlda/project/ch1', rLegacyFullSeed])
    await git(checkout, ['update-ref', 'refs/tlda/fetched/ch1', rLegacyFullSeed])

    // Incoming closure-only revision R_new (-p rLegacyFullSeed) with closure-only
    // B_new editing line-2 of chapters/ch1.qmd and deleting chapters/old-note.qmd.
    const bIndex = join(root, 'bnew.index')
    const bEnv = { ...process.env, GIT_INDEX_FILE: bIndex }
    await git(checkout, ['read-tree', '--empty'], { env: bEnv })
    const editedDoc = docBase
      .replace('line-2', 'line-2-FROM-CLOSURE-PEER')
      .replace('{{< include old-note.qmd >}}\n', '')
    const docBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: checkout, input: editedDoc, encoding: 'utf8' }).trim()
    const cfgSha = (await git(checkout, ['rev-parse', `${full0}:_quarto.yml`])).trim()
    await git(checkout, ['update-index', '--add', '--cacheinfo', `100644,${cfgSha},_quarto.yml`, '--cacheinfo', `100644,${docBlob},chapters/ch1.qmd`], { env: bEnv })
    const bNewTree = (await git(checkout, ['write-tree'], { env: bEnv })).trim()
    const bNew = (await git(checkout, [
      'commit-tree', bNewTree,
      '-m', 'tlda closure build tree', '-m', BUILD_TREE_SCOPE_CLOSURE_TRAILER,
    ])).trim()
    const rNew = (await git(checkout, [
      'commit-tree', bNewTree, '-p', rLegacyFullSeed, '-p', bNew,
      '-m', 'tlda project revision', '-m', buildTreeMessageBody(bNew),
    ])).trim()
    await git(checkout, ['push', 'tlda', `${rNew}:refs/tlda/source/ch1`])

    if (mode === 'diverged-merge') {
      put(checkout, 'course-files/non-closure-4.txt', 'LOCAL EDIT ON NON-CLOSURE FILE\n')
      put(checkout, 'chapters/ch1.qmd', docBase.replace('line-5', 'line-5-FROM-LOCAL'))
      await git(checkout, ['commit', '-qam', 'local work on non-closure and disjoint closure line'])
    }
    const headBefore = (await git(checkout, ['rev-parse', 'HEAD'])).trim()

    const sync = createGitProjectSync({
      sourceDir: checkout,
      project: 'ch1',
      daemonId: 'test-daemon',
      bindingId: 'ch1',
      remote,
      documentRoots: ['chapters/ch1.qmd'],
      log: quiet,
    })
    assert.equal(sync.refs.workBranchRef, 'refs/heads/main')
    const res = await sync.headChanged(rNew)
    assert.equal(res.status, mode === 'clean-advance' ? 'advanced' : 'merged', JSON.stringify(res))

    // Every non-closure file MUST survive untouched even though rLegacyFullSeed carried all of them!
    assert.equal(readFileSync(join(checkout, 'chapters/ch2.qmd'), 'utf8'), '# Sibling chapter 2\n\n```{r}\nread.csv("../data/unrelated.csv")\n```\n')
    assert.equal(readFileSync(join(checkout, 'data/unrelated.csv'), 'utf8'), 'k,v\n1,2\n')
    for (let i = 1; i <= 10; i++) {
      const expected = (mode === 'diverged-merge' && i === 4)
        ? 'LOCAL EDIT ON NON-CLOSURE FILE\n'
        : `course content ${i}\n`
      assert.equal(readFileSync(join(checkout, `course-files/non-closure-${i}.txt`), 'utf8'), expected, `${mode}: non-closure-${i} survived`)
    }
    // Closure edit landed and genuine closure deletion removed chapters/old-note.qmd.
    const mergedDoc = readFileSync(join(checkout, 'chapters/ch1.qmd'), 'utf8')
    assert.match(mergedDoc, /line-2-FROM-CLOSURE-PEER/)
    if (mode === 'diverged-merge') assert.match(mergedDoc, /line-5-FROM-LOCAL/)
    assert.equal((await git(checkout, ['ls-tree', 'HEAD', '--', 'chapters/old-note.qmd'])).trim(), '', `${mode}: deleted closure include removed cleanly`)

    // Work branch stays pure course history with `-p HEAD` only.
    const parents = (await git(checkout, ['log', '-1', '--format=%P', 'HEAD'])).trim().split(/\s+/)
    assert.deepEqual(parents, [headBefore])
  }
})

test('closure-only revisions support room overlay adoption, syncState, inspectCompletedBookItem, and auditServerSourceHead', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-closure-lifecycle-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const course = join(root, 'course')
  const remote = join(root, 'server.git')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', course])
  await git(course, ['config', 'user.name', 'Lifecycle Test'])
  await git(course, ['config', 'user.email', 'lifecycle@example.test'])
  await git(course, ['config', 'commit.gpgsign', 'false'])
  put(course, '_quarto.yml', 'project:\n  type: book\nbook:\n  chapters: [chapters/ch1.qmd, chapters/ch2.qmd]\n')
  put(course, 'chapters/ch1.qmd', '# Chapter 1\n\nOriginal paragraph.\n')
  put(course, 'chapters/ch2.qmd', '# Chapter 2\n')
  await git(course, ['add', '.'])
  await git(course, ['commit', '-qm', 'initial book'])

  const checkout = join(course, '_projects', 'ch1')
  mkdirSync(join(course, '_projects'), { recursive: true })
  await git(course, ['worktree', 'add', '-q', '-b', 'tlda/ch1', checkout])
  await git(checkout, ['remote', 'add', 'tlda', remote])

  const sync = createGitProjectSync({
    sourceDir: checkout,
    project: 'ch1',
    daemonId: 'test-daemon',
    bindingId: 'ch1',
    remote,
    documentRoots: ['chapters/ch1.qmd'],
    log: quiet,
  })

  put(checkout, 'chapters/ch1.qmd', '# Chapter 1\n\nLocal edit 1.\n')
  const first = await sync.editClusterSettled({ explicitOperation: 'edit' })
  assert.equal(first.status, 'SubmittedToBuildQueue')
  await git(remote, ['update-ref', 'refs/tlda/source/ch1', first.revision])

  const bindings = new Map([['book', course], ['ch1', checkout]])
  const sourceSync = {
    getSourceDir: name => bindings.get(name) || null,
    bindingRecords: () => [...bindings].map(([project, sourceDir]) => ({ project, sourceDir, bindingId: `binding-${project}` })),
  }
  const mirror = createShadowMirror({ getSourceDir: name => bindings.get(name) || null, log: quiet })

  // 1. auditServerSourceHead and inspectCompletedBookItem PASS on closure-only revision via Tlda-Source-Commit.
  const head1 = (await git(checkout, ['rev-parse', 'HEAD'])).trim()
  assert.equal(await auditServerSourceHead({ project: 'ch1', sourceDir: checkout, serverHead: first.revision, linkHead: head1, mirror }), 'formed-from')
  const inspected1 = await inspectCompletedBookItem({
    project: 'ch1', book: 'book', acceptedRevision: first.revision, sourceSync, mergeIntoMain: true,
  })
  assert.equal(inspected1.revision, head1)

  // 2. Simulate a browser room edit overlaying first.revision's closure build tree.
  const roomDir = join(root, 'room')
  await git(root, ['clone', '-q', remote, roomDir])
  await git(roomDir, ['config', 'user.name', 'Room User'])
  await git(roomDir, ['config', 'user.email', 'room@example.test'])
  await git(roomDir, ['config', 'commit.gpgsign', 'false'])
  await git(roomDir, ['fetch', '-q', 'origin', `+refs/tlda/source/ch1:refs/tlda/fetched/ch1`])
  await git(roomDir, ['checkout', '-q', '--detach', first.revision])
  const roomSync = createGitProjectSync({
    sourceDir: roomDir,
    project: 'ch1',
    daemonId: 'room-daemon',
    bindingId: 'ch1-room',
    remote,
    documentRoots: ['chapters/ch1.qmd'],
    preserveAcceptedBuildTree: true,
    log: quiet,
  })
  await roomSync.headChanged(first.revision)
  await roomSync.standOnWorkBranch()
  put(roomDir, 'chapters/ch1.qmd', '# Chapter 1\n\nBrowser room edit 2.\n')
  const roomSave = await roomSync.editClusterSettled({ explicitOperation: 'edit' })
  assert.equal(roomSave.status, 'SubmittedToBuildQueue')
  assert.equal(isClosureBuildTreeMessage(await git(remote, ['show', '-s', '--format=%B', roomSave.buildTree])), true,
    'room overlay preserves Tlda-Build-Tree-Scope: closure')
  await git(remote, ['update-ref', 'refs/tlda/source/ch1', roomSave.revision])

  // Before adopting the browser room edit, completion MUST refuse!
  await assert.rejects(
    inspectCompletedBookItem({ project: 'ch1', book: 'book', acceptedRevision: roomSave.revision, sourceSync }),
    /build inputs are not established to be the same/,
  )

  // Adopt the browser room edit onto the checkout: non-closure files stay untouched,
  // syncState reports unproposed: false, and both auditServerSourceHead and completion PASS!
  const adopted = await sync.headChanged(roomSave.revision)
  assert.equal(adopted.status, 'advanced', JSON.stringify(adopted))
  assert.equal(readFileSync(join(checkout, 'chapters/ch1.qmd'), 'utf8'), '# Chapter 1\n\nBrowser room edit 2.\n')
  assert.equal(readFileSync(join(checkout, 'chapters/ch2.qmd'), 'utf8'), '# Chapter 2\n')
  assert.equal((await sync.syncState()).unproposed, false)

  const head2 = (await git(checkout, ['rev-parse', 'HEAD'])).trim()
  assert.equal(await auditServerSourceHead({ project: 'ch1', sourceDir: checkout, serverHead: roomSave.revision, linkHead: head2, mirror }), 'formed-from')
  const inspected2 = await inspectCompletedBookItem({
    project: 'ch1', book: 'book', acceptedRevision: roomSave.revision, sourceSync, mergeIntoMain: true,
  })
  assert.equal(inspected2.revision, head2)
  assert.equal(readFileSync(join(course, 'chapters/ch1.qmd'), 'utf8'), '# Chapter 1\n\nBrowser room edit 2.\n')
})

test('prepareProjectHistorySeed filters qmd to its closure, respects .closure excludes, and drops prime', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-seed-closure-qmd-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  await git(root, ['init', '-b', 'main', repo])
  await git(repo, ['config', 'user.name', 'Seed Test'])
  await git(repo, ['config', 'user.email', 'seed@example.test'])
  await git(repo, ['config', 'commit.gpgsign', 'false'])

  put(repo, '_quarto.yml', 'project:\n  type: custom-book\nbook:\n  chapters: [chapters/ch1.qmd, chapters/ch2.qmd]\n')
  put(repo, '.closure', '_extensions\n')
  put(repo, '_extensions/custom-book/_extension.yml', 'title: custom-book\n')
  put(repo, 'chapters/ch1.qmd', '# Ch1\n\n```{r}\nread.csv("../data/used.csv")\n```\n')
  put(repo, 'chapters/ch2.qmd', '# Ch2\n\n```{r}\nread.csv("../data/other.csv")\n```\n')
  put(repo, 'data/used.csv', 'a\n1\n')
  put(repo, 'data/other.csv', 'b\n2\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-qm', 'book repo'])

  const prepared = await prepareProjectHistorySeed({
    project: 'ch1', sourceDir: repo, documentRoots: ['chapters/ch1.qmd'], log: quiet,
  })
  t.after(() => prepared.cleanup?.())

  assert.equal(prepared.empty, false)
  assert.equal(prepared.prime, undefined)
  assert.deepEqual(historySeedPushSpecs(prepared), [{ repositoryDir: prepared.repositoryDir, revision: prepared.head }])
  assert.ok(prepared.members.includes('chapters/ch1.qmd'))
  assert.ok(prepared.members.includes('data/used.csv'))
  assert.ok(prepared.members.includes('_quarto.yml'))
  assert.equal(prepared.members.includes('chapters/ch2.qmd'), false, 'sibling chapter excluded')
  assert.equal(prepared.members.includes('data/other.csv'), false, 'unrelated dataset excluded')
  assert.equal(prepared.members.some(file => file.startsWith('_extensions/')), false, '.closure excludes _extensions')
})

test('a newly linked chapter carries the inherited Quarto format and filters in its first build tree', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-seed-inherited-quarto-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, '_projects', 'ch1')
  const remote = join(root, 'server.git')
  await git(root, ['init', '-b', 'main', checkout])
  await git(root, ['init', '--bare', remote])
  await git(checkout, ['config', 'user.name', 'Closure Test'])
  await git(checkout, ['config', 'user.email', 'closure@example.test'])
  await git(checkout, ['config', 'commit.gpgsign', 'false'])

  const project = 'ch1'
  const documentRoots = ['chapters/ch1.qmd']
  put(checkout, '_quarto.yml', 'project:\n  type: book\nbook:\n  chapters: [chapters/ch1.qmd]\nformat:\n  live-html:\n    filters: [image-toggle]\n')
  put(checkout, '.closure', '_extensions\n')
  put(checkout, documentRoots[0], '---\ntitle: Chapter one\n---\nText.\n')
  put(checkout, '_extensions/r-wasm/live/_extension.yml', 'title: live\ncontributes:\n  formats:\n    html: default\n')
  put(checkout, '_extensions/course-tools/image-toggle/_extension.yml', 'title: image-toggle\ncontributes:\n  filters: [toggle.lua]\n')
  put(checkout, '_extensions/course-tools/image-toggle/toggle.lua', 'return {}\n')
  put(checkout, '_extensions/unreferenced/_extension.yml', 'title: unreferenced\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-qm', 'course checkout'])

  const seed = await prepareProjectHistorySeed({ project, sourceDir: checkout, documentRoots, log: quiet })
  t.after(() => seed.cleanup?.())
  assert.equal(seed.members.some(file => file.startsWith('_extensions/')), false)
  await git(seed.repositoryDir, ['push', remote, `${seed.head}:refs/tlda/source/${project}`])
  await git(checkout, ['fetch', remote, `refs/tlda/source/${project}:refs/tlda/fetched/${project}`])
  await git(checkout, ['checkout', '-qb', `tlda/${project}`])

  const sync = createGitProjectSync({
    sourceDir: checkout,
    project,
    daemonId: 'test-daemon',
    bindingId: project,
    remote,
    documentRoots,
    log: quiet,
  })
  const settled = await sync.editClusterSettled({ explicitOperation: 'edit' })
  assert.equal(settled.status, 'SubmittedToBuildQueue')
  const buildFiles = (await git(remote, ['ls-tree', '-r', '--name-only', settled.buildTree, '--', '_extensions'])).split('\n').filter(Boolean)
  assert.deepEqual(buildFiles, [
    '_extensions/course-tools/image-toggle/_extension.yml',
    '_extensions/course-tools/image-toggle/toggle.lua',
    '_extensions/r-wasm/live/_extension.yml',
  ])
})

test('readLinkedBookRenderMetadata falls back to primary.owner for an unlinked sibling chapter without resurrecting archived items', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-book-owner-fallback-'))
  const bindingPath = join(dir, 'bindings.json')
  const previousBinding = process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
  process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = bindingPath
  await initProjectStore(dir)
  t.after(async () => {
    await closeProjectStore()
    if (previousBinding === undefined) delete process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
    else process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = previousBinding
    rmSync(dir, { recursive: true, force: true })
  })

  const config = 'project:\n  type: book\nbook:\n  chapters: [index.qmd, chapters/sibling.qmd, chapters/unlinked.qmd, chapters/archived.qmd]\n'
  createProject({ name: 'index', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  createProject({ name: 'sibling', documentRoots: [{ path: 'chapters/sibling.qmd', format: 'qmd' }] })
  createProject({ name: 'archived-item', documentRoots: [{ path: 'chapters/archived.qmd', format: 'qmd' }] })
  await updateProject('archived-item', { archived: true })
  writeFileSync(bindingPath, JSON.stringify({
    bindings: { index: { project: 'index' }, sibling: { project: 'sibling' } },
  }))

  const ownerStore = await sourceLifecycleStore('index')
  const ownerGit = await ownerStore.gitRepository()
  const ownerFiles = [
    { path: '_quarto.yml', content: config },
    { path: 'index.qmd', content: '# Book Index\n' },
    { path: 'chapters/unlinked.qmd', content: '---\ntitle: Unlinked Chapter\nready: true\n---\n# Unlinked Chapter\nBody.\n' },
    { path: 'chapters/archived.qmd', content: '---\ntitle: Archived Chapter\n---\n' },
  ]
  const ownerTree = await ownerGit.acceptRevision({ project: 'index', files: ownerFiles, message: 'owner build tree' })
  const ownerRev = await ownerGit.acceptRevision({ project: 'index', parent: ownerTree, files: ownerFiles, message: buildTreeMessageBody(ownerTree) })
  ownerStore.recordRevisionAdmission('index', ownerRev, 1)

  const sibStore = await sourceLifecycleStore('sibling')
  const sibGit = await sibStore.gitRepository()
  const sibFiles = [
    { path: '_quarto.yml', content: config },
    { path: 'chapters/sibling.qmd', content: '# Sibling\n' },
  ]
  const sibTree = await sibGit.acceptRevision({ project: 'sibling', files: sibFiles, message: 'sibling closure build tree' })
  const sibRev = await sibGit.acceptRevision({ project: 'sibling', parent: sibTree, files: sibFiles, message: buildTreeMessageBody(sibTree) })
  sibStore.recordRevisionAdmission('sibling', sibRev, 1)

  const [fallback] = await readLinkedBookRenderMetadata('sibling', sibRev, ['chapters/unlinked.qmd'], { primary: 'index' })
  assert.equal(fallback.path, 'chapters/unlinked.qmd')
  assert.equal(fallback.project, 'index')
  assert.equal(fallback.sourceRevision, ownerRev)
  assert.equal(fallback.metadata.title, 'Unlinked Chapter')
  assert.equal(fallback.metadata.ready, true)

  // Ordinary archived item must NOT be resurrected through primary.owner fallback.
  await assert.rejects(
    readLinkedBookRenderMetadata('sibling', sibRev, ['chapters/archived.qmd'], { primary: 'index' }),
    /no readable, root-matching.*no-project/,
  )
})

test('a checkout that holds one of several quick saves merges the next one instead of calling it a conflict', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-quick-saves-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const remote = join(root, 'server.git')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'Quick Saves Test'])
  await git(checkout, ['config', 'user.email', 'saves@example.test'])
  await git(checkout, ['config', 'commit.gpgsign', 'false'])
  await git(checkout, ['remote', 'add', 'tlda', remote])
  const paper = (bed, shed) => `bed ${bed}\n\none\n\ntwo\n\nthree\n\nshed ${shed}\n`
  put(checkout, 'main.tex', paper('as it was', 'as it was'))
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-qm', 'first draft'])
  await git(checkout, ['checkout', '-qb', 'tlda/paper'])

  /** A save as the room sends it: its build tree, and the revision naming it. */
  const save = async (text, tree, revision) => {
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: checkout, input: text, encoding: 'utf8' }).trim()
    const files = execFileSync('git', ['mktree'], { cwd: checkout, input: `100644 blob ${blob}\tmain.tex\n`, encoding: 'utf8' }).trim()
    const buildTree = (await git(checkout, ['commit-tree', files, ...(tree ? ['-p', tree] : []), '-m', 'build tree', '-m', BUILD_TREE_SCOPE_CLOSURE_TRAILER])).trim()
    const saved = (await git(checkout, ['commit-tree', files, ...(revision ? ['-p', revision] : []), '-p', buildTree, '-m', 'tlda project revision', '-m', buildTreeMessageBody(buildTree)])).trim()
    return { buildTree, saved }
  }
  const first = await save(paper('as it was', 'as it was'), null, null)
  const typed = await save(paper('typed', 'as it was'), first.buildTree, first.saved)
  // Sent before the save above was built, so its build tree has the older parent.
  const typedMore = await save(paper('typed and more', 'as it was'), first.buildTree, typed.saved)

  // The checkout has the first of the two, and an agent's edit further down.
  await git(checkout, ['update-ref', 'refs/tlda/project/paper', typed.saved])
  put(checkout, 'main.tex', paper('typed', 'edited by an agent'))
  await git(checkout, ['commit', '-qam', 'an edit further down'])
  await git(checkout, ['push', '-q', 'tlda', `${typedMore.saved}:refs/tlda/source/paper`])

  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'test-daemon', bindingId: 'paper', remote, documentRoots: ['main.tex'], log: quiet,
  })
  const merged = await sync.headChanged(typedMore.saved)
  assert.equal(merged.status, 'merged', JSON.stringify(merged))
  assert.equal(readFileSync(join(checkout, 'main.tex'), 'utf8'), paper('typed and more', 'edited by an agent'))
})
