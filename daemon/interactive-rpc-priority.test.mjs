import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { closeCompletedBookItem, editCompletedBookItem, inspectCompletedBookItem } from './completed-book-item.mjs'
import { buildTreeMessageBody } from '../shared/build-tree-trailers.mjs'

const gitSync = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

function quietLog() {
  return { info() {}, warn() {}, error() {} }
}

function fakeWatcher() {
  return Object.assign(new EventEmitter(), { close() {} })
}

async function waitUntil(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(10)
  }
  assert.fail(`timed out waiting for ${label}`)
}

function initRepo(dir, files = { 'main.md': '# doc\n' }, branch = 'main') {
  mkdirSync(dir, { recursive: true })
  gitSync(dir, 'init', '-q', '-b', branch)
  gitSync(dir, 'config', 'user.name', 'Test User')
  gitSync(dir, 'config', 'user.email', 'test@example.test')
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  gitSync(dir, 'add', '-A')
  gitSync(dir, 'commit', '-qm', 'initial')
  return gitSync(dir, 'rev-parse', 'HEAD')
}

function makeCourseFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'tlda-interactive-rpc-priority-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const course = path.join(root, 'course')
  initRepo(course, {
    '_quarto.yml': 'project:\n  type: book\nbook:\n  chapters:\n    - index.qmd\n    - chapters/ch-stalled.qmd\n    - chapters/ch-queued.qmd\n    - chapters/ch-done.qmd\n    - chapters/ch-edit.qmd\n',
    'index.qmd': '# Course\n',
    'chapters/ch-stalled.qmd': '# Stalled\n',
    'chapters/ch-queued.qmd': '# Queued\n',
    'chapters/ch-done.qmd': '# Done\n',
    'chapters/ch-edit.qmd': '# Edit\n',
  })

  mkdirSync(path.join(course, '_projects'), { recursive: true })
  const addWorktree = name => {
    const dir = path.join(course, '_projects', name)
    gitSync(course, 'worktree', 'add', '-q', '-b', `tlda/${name}`, dir)
    return dir
  }

  const chStalled = addWorktree('ch-stalled')
  const chQueued = addWorktree('ch-queued')
  const chDone = addWorktree('ch-done')
  writeFileSync(path.join(chDone, 'chapters/ch-done.qmd'), '# Done updated\n')
  gitSync(chDone, 'commit', '-qam', 'done edit')
  const chDoneHead = gitSync(chDone, 'rev-parse', 'HEAD')
  const chDoneBase = gitSync(course, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'tlda project revision', '-m', buildTreeMessageBody(gitSync(course, 'rev-parse', 'main')))
  const chDoneAccepted = gitSync(course, 'commit-tree', `${chDoneHead}^{tree}`, '-p', chDoneBase, '-p', chDoneHead, '-m', 'tlda project revision', '-m', buildTreeMessageBody(chDoneHead))

  // Completed item whose worktree and branch were already closed after merging into main.
  const chEditDir = addWorktree('ch-edit')
  writeFileSync(path.join(chEditDir, 'chapters/ch-edit.qmd'), '# Completed edit\n')
  gitSync(chEditDir, 'commit', '-qam', 'completed edit')
  const chEditHead = gitSync(chEditDir, 'rev-parse', 'HEAD')
  gitSync(course, 'merge', '-q', '--ff-only', 'tlda/ch-edit')
  gitSync(course, 'worktree', 'remove', chEditDir)
  gitSync(course, 'branch', '-d', 'tlda/ch-edit')

  const otherStalled = path.join(root, 'other-stalled')
  initRepo(otherStalled, { 'paper.md': '# Other\n' })
  gitSync(otherStalled, 'checkout', '-qb', 'tlda/other-stalled')

  const relinePaper = path.join(root, 'reline-paper')
  initRepo(relinePaper, { 'paper.md': '# Reline\n' })
  gitSync(relinePaper, 'checkout', '-qb', 'tlda/reline-paper')
  writeFileSync(path.join(relinePaper, 'paper.md'), '# Reline v2\n')
  gitSync(relinePaper, 'commit', '-qam', 'v2')
  const relineTarget = gitSync(relinePaper, 'rev-parse', 'HEAD')
  gitSync(relinePaper, 'reset', '--hard', 'HEAD~1')

  return {
    root,
    course,
    chStalled,
    chQueued,
    chDone,
    chDoneHead,
    chDoneAccepted,
    chEditDir,
    chEditHead,
    otherStalled,
    relinePaper,
    relineTarget,
  }
}

test('interactive book edit, merge-main, complete, and reline execute promptly while background startup recovery stalls on unrelated projects', async t => {
  const f = makeCourseFixture(t)
  let releaseSweep
  const sweepStalled = new Promise(resolve => { releaseSweep = resolve })
  const recoverStarted = []
  const recoverCompleted = []
  const submittedProjects = []
  const relinedProjects = []

  const manager = createGitSyncManager({
    bindingsFile: path.join(f.root, 'bindings.json'),
    daemonId: 'priority-test',
    server: 'http://unused.test',
    remoteUrlFor: project => path.join(f.root, `${project}.git`),
    watch: () => fakeWatcher(),
    log: quietLog(),
    createProjectSync: ({ project }) => ({
      recover: async () => {
        recoverStarted.push(project)
        if (project === 'ch-stalled' || project === 'other-stalled') await sweepStalled
        recoverCompleted.push(project)
        return { revision: 'rev-recovered' }
      },
      settledAtLastProposal: async () => true,
      editClusterSettled: async () => ({ ok: true, status: 'equal-tree' }),
      members: async () => ['main.md'],
      watchedMembers: async () => ['main.md'],
      standOnWorkBranch: async () => ({ ok: true, branch: `refs/heads/tlda/${project}` }),
      submitCurrent: async () => {
        submittedProjects.push(project)
        return { ok: true, status: 'SubmittedToBuildQueue', revision: `rev-${project}` }
      },
      reline: async ({ onto, apply }) => {
        relinedProjects.push({ project, onto, apply })
        return { ok: true, status: 'relined', onto }
      },
      setDocumentRoots() {},
      setDeclaredOnlyRoots() {},
      withCheckout: fn => fn(),
    }),
  })
  t.after(async () => { releaseSweep(); await manager.closeAll() })

  // Bind the two stalling projects first so they fill both GIT_CONCURRENCY=2
  // recovery slots (and ch-stalled holds repositoryRecoveries for the course repo).
  manager.bindSource('ch-stalled', f.chStalled, { documentRoots: ['chapters/ch-stalled.qmd'] })
  manager.bindSource('other-stalled', f.otherStalled, { documentRoots: ['paper.md'] })
  manager.bindSource('book', f.course, { documentRoots: ['index.qmd'] })
  manager.bindSource('ch-queued', f.chQueued, { documentRoots: ['chapters/ch-queued.qmd'] })
  manager.bindSource('ch-done', f.chDone, { documentRoots: ['chapters/ch-done.qmd'] })
  manager.bindSource('reline-paper', f.relinePaper, { documentRoots: ['paper.md'] })

  const bookBinding = manager.bindingRecords().find(row => row.project === 'book')
  const syncing = manager.sync()

  try {
    await waitUntil(() => recoverStarted.includes('ch-stalled') && recoverStarted.includes('other-stalled'), 'both background recovery slots stalled')
    assert.deepEqual(recoverStarted.slice().sort(), ['ch-stalled', 'other-stalled'])

    // 1. Interactive `book edit` on a completed item in the SAME course repo
    //    (sharing the exact Git common dir held by ch-stalled in repositoryRecoveries!).
    const editStart = Date.now()
    const edited = await manager.runInteractive(['ch-edit'], () => editCompletedBookItem({
      project: 'ch-edit',
      completedBook: { book: 'book', branch: 'tlda/ch-edit', revision: f.chEditHead, courseBindingId: bookBinding.bindingId },
      projectMetadata: { name: 'ch-edit', documentRoots: [{ path: 'chapters/ch-edit.qmd' }] },
      sourceSync: manager,
      linkSource: async ({ project, sourceDir, documentRoots }) => {
        manager.bindSource(project, sourceDir, { documentRoots })
        // Mimics rpcLinkProjectSource firing background sync right before standOnWorkBranch/submit.
        void manager.sync()
        const workBranch = await manager.standOnWorkBranch(project)
        const submission = await manager.submit(project, { explicitOperation: 'relink' })
        return { linked: true, workBranch, submission }
      },
    }))
    const editElapsed = Date.now() - editStart
    assert.equal(edited.project, 'ch-edit')
    assert.equal(edited.workBranch.ok, true)
    assert.equal(existsSync(path.join(f.chEditDir, 'chapters/ch-edit.qmd')), true)
    assert.ok(submittedProjects.includes('ch-edit'))
    assert.equal(recoverCompleted.length, 0, 'book edit completed while both background recoveries were still stalled')
    assert.ok(editElapsed < 5000, `book edit should complete promptly, took ${editElapsed}ms`)

    // 2. Interactive `project reline` on an unrelated bound project while both
    //    GIT_CONCURRENCY=2 background recovery slots are still held.
    const relined = await manager.reline('reline-paper', { onto: f.relineTarget, apply: true })
    assert.equal(relined.status, 'relined')
    assert.deepEqual(relinedProjects, [{ project: 'reline-paper', onto: f.relineTarget, apply: true }])
    assert.equal(recoverCompleted.length, 0, 'reline completed while both background recoveries were still stalled')

    // 3. Interactive `merge-main` / `book complete` audit + close on ch-done while
    //    ch-stalled (same course repo!) and other-stalled remain stalled.
    const audited = await manager.runInteractive(['ch-done', 'book'], () => inspectCompletedBookItem({
      project: 'ch-done',
      book: 'book',
      acceptedRevision: f.chDoneAccepted,
      sourceSync: manager,
      mergeIntoMain: true,
      preflightClose: true,
    }))
    assert.equal(audited.revision, f.chDoneHead)
    assert.equal(audited.closeChecked, true)
    assert.equal(gitSync(f.course, 'merge-base', '--is-ancestor', f.chDoneHead, 'refs/heads/main'), '')

    const closed = await manager.runInteractive(['ch-done'], () => closeCompletedBookItem({
      project: 'ch-done',
      completedBook: audited,
      sourceSync: manager,
      unlinkSource: async ({ project, sourceDir }) => manager.unbindSource(project, sourceDir),
    }))
    assert.equal(closed.ok, true)
    assert.equal(existsSync(f.chDone), false, 'completed worktree removed promptly')
    assert.equal(manager.getSourceDir('ch-done'), null, 'completed item unbound promptly')
    assert.equal(recoverCompleted.length, 0, 'book complete finished while both background recoveries were still stalled')
    assert.ok(!recoverStarted.includes('ch-queued'), 'background sweep did not advance queued projects while slots were stalled')
  } finally {
    releaseSweep()
  }

  await syncing
  assert.ok(recoverCompleted.includes('ch-stalled'))
  assert.ok(recoverCompleted.includes('other-stalled'))
  assert.ok(recoverCompleted.includes('ch-queued'))
  assert.ok(!recoverCompleted.includes('ch-done'), 'closed item is skipped when background recovery resumes')
})

test('interactive RPC on a project already queued in Phase 1 preparation promotes without deadlocking behind paused startup slots', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'tlda-interactive-phase1-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let releasePhase1
  const phase1Stalled = new Promise(resolve => { releasePhase1 = resolve })
  const phase1Entered = []

  const manager = createGitSyncManager({
    bindingsFile: path.join(root, 'bindings.json'),
    daemonId: 'phase1-priority',
    server: 'http://unused.test',
    remoteUrlFor: () => 'remote.git',
    execFile: async (_cmd, args, options) => ({
      stdout: args.includes('--show-toplevel') || args.includes('--git-common-dir') ? options.cwd : args[0] === 'remote' && args.length === 1 ? 'tlda\n' : 'remote.git\n',
    }),
    watch: () => fakeWatcher(),
    log: quietLog(),
    createProjectSync: ({ project }) => ({
      recover: async () => ({ revision: 'rev' }),
      settledAtLastProposal: async () => true,
      editClusterSettled: async () => ({ ok: true, status: 'equal-tree' }),
      members: async () => ['main.md'],
      watchedMembers: async () => {
        if (project === 'p0' || project === 'p1') {
          phase1Entered.push(project)
          await phase1Stalled
        }
        return ['main.md']
      },
      standOnWorkBranch: async () => ({ ok: true, branch: `refs/heads/tlda/${project}` }),
      submitCurrent: async () => ({ ok: true, status: 'SubmittedToBuildQueue', revision: `rev-${project}` }),
      setDocumentRoots() {},
      setDeclaredOnlyRoots() {},
      withCheckout: fn => fn(),
    }),
  })
  t.after(async () => { releasePhase1(); await manager.closeAll() })

  for (const name of ['p0', 'p1', 'p2']) {
    const dir = path.join(root, name)
    mkdirSync(dir, { recursive: true })
    manager.bindSource(name, dir, { documentRoots: ['main.md'] })
  }

  const syncing = manager.sync()
  try {
    await waitUntil(() => phase1Entered.length === 2, 'both Phase 1 startup slots occupied')
    const submitted = await manager.submit('p2', { explicitOperation: 'edit' })
    assert.equal(submitted.ok, true)
    assert.equal(submitted.revision, 'rev-p2')
  } finally {
    releasePhase1()
  }
  await syncing
})

test('same-project serialization is preserved: interactive RPC waits for in-flight recovery or sibling RPC on the same project without racing', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'tlda-interactive-same-project-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let releaseSameRecover
  const sameRecoverGate = new Promise(resolve => { releaseSameRecover = resolve })
  const events = []
  let activeSame = 0
  let peakSame = 0

  const trackSame = async (label, fn) => {
    activeSame++
    peakSame = Math.max(peakSame, activeSame)
    events.push(`${label}:start`)
    try {
      return await fn()
    } finally {
      events.push(`${label}:end`)
      activeSame--
    }
  }

  const manager = createGitSyncManager({
    bindingsFile: path.join(root, 'bindings.json'),
    daemonId: 'same-project-lock',
    server: 'http://unused.test',
    remoteUrlFor: () => 'remote.git',
    execFile: async (_cmd, args, options) => ({
      stdout: args.includes('--show-toplevel') || args.includes('--git-common-dir') ? options.cwd : args[0] === 'remote' && args.length === 1 ? 'tlda\n' : 'remote.git\n',
    }),
    watch: () => fakeWatcher(),
    log: quietLog(),
    createProjectSync: ({ project }) => ({
      recover: async () => {
        if (project === 'same') {
          await trackSame('recover', () => sameRecoverGate)
        }
        return { revision: 'rev' }
      },
      settledAtLastProposal: async () => true,
      editClusterSettled: async () => ({ ok: true, status: 'equal-tree' }),
      members: async () => ['main.md'],
      watchedMembers: async () => ['main.md'],
      submitCurrent: async () => project === 'same'
        ? trackSame('submit', async () => { await delay(20); return { ok: true, status: 'SubmittedToBuildQueue', revision: 'rev-same' } })
        : { ok: true, status: 'SubmittedToBuildQueue', revision: `rev-${project}` },
      reline: async () => trackSame('reline', async () => { await delay(20); return { ok: true, status: 'relined' } }),
      setDocumentRoots() {},
      setDeclaredOnlyRoots() {},
      withCheckout: fn => fn(),
    }),
  })
  t.after(async () => { releaseSameRecover(); await manager.closeAll() })

  for (const name of ['same', 'other']) {
    const dir = path.join(root, name)
    mkdirSync(dir, { recursive: true })
    manager.bindSource(name, dir, { documentRoots: ['main.md'] })
  }

  const syncing = manager.sync()
  try {
    await waitUntil(() => events.includes('recover:start'), 'same project recovery in flight')

    // Start three concurrent interactive operations targeting the SAME project.
    const sameBookOp = manager.runInteractive(['same'], () => trackSame('book-op', async () => { await delay(20); return 'done' }))
    const sameSubmit = manager.submit('same', { explicitOperation: 'edit' })
    const sameReline = manager.reline('same', { onto: 'HEAD', apply: true })

    // Meanwhile an interactive operation on an UNRELATED project finishes immediately.
    const otherSubmit = await manager.submit('other', { explicitOperation: 'edit' })
    assert.equal(otherSubmit.revision, 'rev-other')

    await delay(40)
    assert.deepEqual(events, ['recover:start'], 'interactive RPCs on the same project must wait for its in-flight recovery')

    releaseSameRecover()
    const [bookResult, submitResult, relineResult] = await Promise.all([sameBookOp, sameSubmit, sameReline])
    assert.equal(bookResult, 'done')
    assert.equal(submitResult.revision, 'rev-same')
    assert.equal(relineResult.status, 'relined')
  } finally {
    releaseSameRecover()
  }
  await syncing

  assert.equal(peakSame, 1, `operations on the same project must never overlap, observed peak=${peakSame} (${events.join(', ')})`)
  assert.deepEqual(events, [
    'recover:start', 'recover:end',
    'book-op:start', 'book-op:end',
    'submit:start', 'submit:end',
    'reline:start', 'reline:end',
  ])
})

test('fleet-daemon wires interactive book and link RPCs through sourceSync.runInteractive', () => {
  const source = readFileSync(new URL('../daemon/papers-process.mjs', import.meta.url), 'utf8')
  assert.match(source, /'project-book-completion':[\s\S]{0,220}sourceSync\.runInteractive\(mergeIntoMain \? \[project, book\] : \[project\]/)
  assert.match(source, /'project-book-completion-close':[\s\S]{0,160}sourceSync\.runInteractive\(\[project\]/)
  assert.match(source, /'project-book-edit':[\s\S]{0,160}sourceSync\.runInteractive\(\[itemProject\]/)
  assert.match(source, /'project-source-link':[\s\S]{0,180}sourceSync\.runInteractive\(\[params\.project\]/)
  assert.match(source, /'project-source-unlink':[\s\S]{0,180}sourceSync\.runInteractive\(\[params\.project\]/)
})
