import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { createGitProjectSync } from './git-project-sync.mjs'
import { walkDiskSourceMembers } from './disk-source-members.mjs'
import { installSandboxPush } from './sandbox-push.mjs'

const realExecFile = promisify(execFileCb)
const gitSync = (cwd, ...args) => execFileSync('git', args, {
  cwd,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_AUTHOR_NAME: 'Test Author', GIT_AUTHOR_EMAIL: 'test@example.test', GIT_COMMITTER_NAME: 'Test Author', GIT_COMMITTER_EMAIL: 'test@example.test' },
}).trim()

function createFixture(t, { project = 'paper', files = { 'main.tex': '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n' }, documentRoots = ['main.tex'] } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'tlda-startup-fast-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const remote = path.join(root, `${project}.git`)
  const checkout = path.join(root, 'checkout')
  const bindingsFile = path.join(root, 'bindings.json')
  const server = 'https://server.example.test'
  const gitconfig = path.join(root, 'gitconfig')
  writeFileSync(gitconfig, `[user]\n\tname = Test Author\n\temail = test@example.test\n[init]\n\tdefaultBranch = main\n[url "${remote}"]\n\tinsteadOf = ${server}/git/${project}\n`)
  const priorGlobal = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = gitconfig
  t.after(() => {
    if (priorGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = priorGlobal
  })

  gitSync(root, 'init', '-q', '--bare', remote)
  gitSync(root, 'init', '-q', '-b', 'main', checkout)
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(checkout, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, body)
  }
  gitSync(checkout, 'add', '-A')
  gitSync(checkout, 'commit', '-qm', 'initial')
  gitSync(checkout, 'checkout', '-qb', `tlda/${project}`)

  const submitted = []
  const accept = (name, revision) => {
    const ref = `refs/tlda/source/${name}`
    const current = gitSync(remote, 'for-each-ref', '--format=%(objectname)', ref)
    if (current) {
      try { gitSync(remote, 'merge-base', '--is-ancestor', current, revision) } catch {
        return { ok: true, submissionId: revision, state: 'killed', startedOnce: false, terminalReason: 'needs-rebase' }
      }
    }
    gitSync(remote, 'update-ref', ref, revision)
    submitted.push({ project: name, revision })
    return { ok: true, submissionId: revision, state: 'accepted' }
  }

  function makeManager(extra = {}) {
    const gitCalls = []
    const walkCalls = []
    const logs = []
    const refusals = []
    const observedExecFile = (file, args, options) => {
      if (file === 'git') gitCalls.push({ args: [...args], cwd: options?.cwd || null })
      return realExecFile(file, args, options)
    }
    const observedWalk = opts => {
      walkCalls.push(opts.sourceDir)
      return walkDiskSourceMembers(opts)
    }
    const manager = createGitSyncManager({
      bindingsFile,
      daemonId: 'daemon:test',
      server,
      quietMs: 10,
      execFile: observedExecFile,
      createProjectSync: opts => createGitProjectSync({ ...opts, execFileImpl: observedExecFile, walkDiskSourceMembersImpl: observedWalk }),
      onProposalSubmitted: async ({ project: p, revision }) => accept(p, revision),
      onSyncRefused: payload => { refusals.push(payload) },
      log: {
        info: line => logs.push(`info: ${line}`),
        warn: line => logs.push(`warn: ${line}`),
        error: line => logs.push(`error: ${line}`),
      },
      ...extra,
    })
    t.after(() => manager.closeAll())
    return { manager, gitCalls, walkCalls, logs, refusals }
  }

  const headOf = (name = project) => gitSync(remote, 'for-each-ref', '--format=%(objectname)', `refs/tlda/source/${name}`)

  return { root, remote, checkout, bindingsFile, server, project, documentRoots, submitted, makeManager, headOf, gitconfig }
}

async function seedInitialAcceptedHead(f) {
  const first = f.makeManager()
  await first.manager.bindSource(f.project, f.checkout, { documentRoots: f.documentRoots })
  await first.manager.sync([{ name: f.project, documentRoots: f.documentRoots }])
  const rev = f.headOf()
  assert.match(rev, /^[0-9a-f]{40}$/)
  await first.manager.headChanged(f.project, rev)
  await first.manager.closeAll()
  return rev
}

test('unchanged project on restart skips network git fetch, extra disk walks, and startup settle', async t => {
  const f = createFixture(t)
  const head = await seedInitialAcceptedHead(f)

  const restarted = f.makeManager()
  await restarted.manager.sync(
    [{ name: f.project, documentRoots: f.documentRoots }],
    { serverHeads: new Map([[f.project, head]]) },
  )

  const fetches = restarted.gitCalls.filter(({ args }) => args[0] === 'fetch')
  const pushes = restarted.gitCalls.filter(({ args }) => args[0] === 'push')
  assert.equal(fetches.length, 0, `expected 0 network fetches on unchanged restart, got ${fetches.length}`)
  assert.equal(pushes.length, 0, `expected 0 pushes on unchanged restart, got ${pushes.length}`)
  assert.equal(restarted.walkCalls.length, 1, `expected exactly 1 Phase 1 disk walk, got ${restarted.walkCalls.length}`)
  assert.ok(restarted.logs.some(line => line.includes('unchanged since its last proposal; no startup settle')), restarted.logs.join('\n'))

  // A subsequent duplicate headChanged for the already-current revision is also a zero-fetch, zero-walk fast path.
  const callsBefore = restarted.gitCalls.length
  const walksBefore = restarted.walkCalls.length
  const observed = await restarted.manager.headChanged(f.project, head)
  assert.deepEqual(observed, { ok: true, status: 'observed', revision: head })
  assert.equal(restarted.gitCalls.slice(callsBefore).filter(({ args }) => args[0] === 'fetch').length, 0)
  assert.equal(restarted.walkCalls.length, walksBefore)
})

test('welcome head-changed burst does not preempt Phase 1 watcher registration, and viewed/recent projects register first', async t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'tlda-startup-order-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const bindingsFile = path.join(root, 'bindings.json')
  const server = 'https://server.example.test'
  const gitconfig = path.join(root, 'gitconfig')
  const names = ['cold-a', 'cold-b', 'recent', 'viewed']
  const remotes = new Map()
  const dirs = new Map()
  let configText = '[user]\n\tname = Test Author\n\temail = test@example.test\n[init]\n\tdefaultBranch = main\n'
  for (const name of names) {
    const remote = path.join(root, `${name}.git`)
    const dir = path.join(root, name)
    remotes.set(name, remote)
    dirs.set(name, dir)
    configText += `[url "${remote}"]\n\tinsteadOf = ${server}/git/${name}\n`
    gitSync(root, 'init', '-q', '--bare', remote)
    gitSync(root, 'init', '-q', '-b', 'main', dir)
    writeFileSync(path.join(dir, 'main.tex'), `\\documentclass{article}\n\\begin{document}\n${name}\n\\end{document}\n`)
    gitSync(dir, 'add', '-A')
    gitSync(dir, 'commit', '-qm', 'initial')
    gitSync(dir, 'checkout', '-qb', `tlda/${name}`)
  }
  writeFileSync(gitconfig, configText)
  const priorGlobal = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = gitconfig
  t.after(() => {
    if (priorGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = priorGlobal
  })

  const accept = (name, revision) => {
    gitSync(remotes.get(name), 'update-ref', `refs/tlda/source/${name}`, revision)
    return { ok: true, submissionId: revision, state: 'accepted' }
  }

  // Seed all 4 bindings so they are settled and up to date.
  const seed = createGitSyncManager({
    bindingsFile, daemonId: 'daemon:test', server, quietMs: 10,
    onProposalSubmitted: async ({ project, revision }) => accept(project, revision),
    log: { info() {}, warn() {}, error() {} },
  })
  t.after(() => seed.closeAll())
  for (const name of names) await seed.bindSource(name, dirs.get(name), { documentRoots: ['main.tex'] })
  await seed.sync(names.map(name => ({ name, documentRoots: ['main.tex'] })))
  const heads = new Map()
  for (const name of names) {
    const rev = gitSync(remotes.get(name), 'for-each-ref', '--format=%(objectname)', `refs/tlda/source/${name}`)
    assert.match(rev, /^[0-9a-f]{40}$/)
    heads.set(name, rev)
    await seed.headChanged(name, rev)
  }
  await seed.closeAll()

  const events = []
  const fetches = []
  const observedExecFile = (file, args, options) => {
    if (file === 'git' && args[0] === 'fetch') fetches.push(args)
    return realExecFile(file, args, options)
  }
  const restarted = createGitSyncManager({
    bindingsFile, daemonId: 'daemon:test', server, quietMs: 10,
    execFile: observedExecFile,
    createProjectSync: opts => createGitProjectSync({ ...opts, execFileImpl: observedExecFile }),
    onProposalSubmitted: async ({ project, revision }) => accept(project, revision),
    log: {
      info: line => {
        const watchMatch = /^\[source-watcher-ready\] (.+)$/.exec(line)
        if (watchMatch) events.push(`watch:${JSON.parse(watchMatch[1]).project}`)
        const recoverMatch = /^\[source-startup-recovery\] (.+)$/.exec(line)
        if (recoverMatch) {
          const payload = JSON.parse(recoverMatch[1])
          if (payload.phase === 'start') events.push(`recover:${payload.project}`)
        }
      },
      warn() {},
      error() {},
    },
  })
  t.after(() => restarted.closeAll())

  const now = Date.now()
  const metadata = [
    { name: 'cold-a', documentRoots: ['main.tex'], lastEditedByAt: now - 7 * 86_400_000 },
    { name: 'cold-b', documentRoots: ['main.tex'], lastEditedByAt: now - 7 * 86_400_000 },
    { name: 'recent', documentRoots: ['main.tex'], lastEditedByAt: now - 60_000 },
    { name: 'viewed', documentRoots: ['main.tex'], lastEditedByAt: now - 7 * 86_400_000 },
  ]
  const syncPromise = restarted.sync(metadata, {
    viewing: { tab1: { doc: 'viewed', updatedAt: now } },
    serverHeads: heads,
  })
  // Fire concurrent headChanged frames immediately as sync() starts.
  const headPromises = names.map(name => restarted.headChanged(name, heads.get(name)))
  await Promise.all([syncPromise, ...headPromises])

  const watchIndices = events.map((e, i) => e.startsWith('watch:') ? i : -1).filter(i => i >= 0)
  const recoverIndices = events.map((e, i) => e.startsWith('recover:') ? i : -1).filter(i => i >= 0)
  assert.equal(watchIndices.length, 4, `expected 4 watcher-ready events, got ${events.join(', ')}`)
  assert.equal(recoverIndices.length, 4, `expected 4 startup-recovery events, got ${events.join(', ')}`)
  assert.ok(Math.max(...watchIndices) < Math.min(...recoverIndices), `all watchers must register before any recovery starts: ${events.join(', ')}`)
  const watchedOrder = events.filter(e => e.startsWith('watch:')).map(e => e.slice('watch:'.length))
  assert.ok(watchedOrder.indexOf('viewed') < watchedOrder.indexOf('cold-a'), `viewed should register before cold-a: ${watchedOrder.join(', ')}`)
  assert.ok(watchedOrder.indexOf('viewed') < watchedOrder.indexOf('cold-b'), `viewed should register before cold-b: ${watchedOrder.join(', ')}`)
  assert.ok(watchedOrder.indexOf('recent') < watchedOrder.indexOf('cold-b'), `recent should register before cold-b: ${watchedOrder.join(', ')}`)
  assert.equal(fetches.length, 0, 'unchanged bindings should perform 0 network fetches')
})

test('shared-course worktrees install sandbox push hooks only once per common repository', async t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'tlda-course-hooks-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const course = path.join(root, 'course')
  const bindingsFile = path.join(root, 'bindings.json')
  const server = 'https://server.example.test'
  const gitconfig = path.join(root, 'gitconfig')
  const remoteA = path.join(root, 'item-a.git')
  const remoteB = path.join(root, 'item-b.git')
  writeFileSync(gitconfig, `[user]\n\tname = Test Author\n\temail = test@example.test\n[init]\n\tdefaultBranch = main\n[url "${remoteA}"]\n\tinsteadOf = ${server}/git/item-a\n[url "${remoteB}"]\n\tinsteadOf = ${server}/git/item-b\n`)
  const priorGlobal = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = gitconfig
  t.after(() => {
    if (priorGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = priorGlobal
  })

  gitSync(root, 'init', '-q', '--bare', remoteA)
  gitSync(root, 'init', '-q', '--bare', remoteB)
  gitSync(root, 'init', '-q', '-b', 'main', course)
  writeFileSync(path.join(course, '_quarto.yml'), 'project:\n  type: book\n')
  writeFileSync(path.join(course, 'a.qmd'), '# A\n')
  writeFileSync(path.join(course, 'b.qmd'), '# B\n')
  gitSync(course, 'add', '-A')
  gitSync(course, 'commit', '-qm', 'course base')
  mkdirSync(path.join(course, '_projects'), { recursive: true })
  const dirA = path.join(course, '_projects', 'item-a')
  const dirB = path.join(course, '_projects', 'item-b')
  gitSync(course, 'worktree', 'add', '-q', '-b', 'tlda/item-a', dirA)
  gitSync(course, 'worktree', 'add', '-q', '-b', 'tlda/item-b', dirB)

  const hookInstalls = []
  const manager = createGitSyncManager({
    bindingsFile, daemonId: 'daemon:test', server, quietMs: 10,
    installSandboxPush: async dir => {
      hookInstalls.push(dir)
      return installSandboxPush(dir)
    },
    onProposalSubmitted: async ({ project, revision }) => {
      const remote = project === 'item-a' ? remoteA : remoteB
      gitSync(remote, 'update-ref', `refs/tlda/source/${project}`, revision)
      return { ok: true, submissionId: revision, state: 'accepted' }
    },
    log: { info() {}, warn() {}, error() {} },
  })
  t.after(() => manager.closeAll())
  await manager.bindSource('item-a', dirA, { documentRoots: ['a.qmd'] })
  await manager.bindSource('item-b', dirB, { documentRoots: ['b.qmd'] })
  await manager.sync([
    { name: 'item-a', documentRoots: ['a.qmd'] },
    { name: 'item-b', documentRoots: ['b.qmd'] },
  ], { prepareOnly: true })

  assert.equal(hookInstalls.length, 1, `expected sandbox push hook setup once for shared repo, saw ${hookInstalls.length}`)
})

test('edge case: offline working-tree edit and offline local commit are both caught on startup', async t => {
  const f = createFixture(t)
  const head1 = await seedInitialAcceptedHead(f)

  // 1. Offline uncommitted edit while daemon is down.
  writeFileSync(path.join(f.checkout, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nOffline dirty edit.\n\\end{document}\n')
  const restart1 = f.makeManager()
  await restart1.manager.sync([{ name: f.project, documentRoots: f.documentRoots }], { serverHeads: new Map([[f.project, head1]]) })
  const head2 = f.headOf()
  assert.notEqual(head2, head1, 'offline working-tree edit must be proposed on startup')
  assert.match(gitSync(f.remote, 'show', `${head2}:main.tex`), /Offline dirty edit/)
  await restart1.manager.headChanged(f.project, head2)
  await restart1.manager.closeAll()

  // 2. Offline local commit directly on the work branch while daemon is down (clean working tree).
  writeFileSync(path.join(f.checkout, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nOffline committed edit.\n\\end{document}\n')
  gitSync(f.checkout, 'add', 'main.tex')
  gitSync(f.checkout, 'commit', '-qm', 'author offline commit')
  assert.equal(gitSync(f.checkout, 'status', '--porcelain'), '')

  const restart2 = f.makeManager()
  await restart2.manager.sync([{ name: f.project, documentRoots: f.documentRoots }], { serverHeads: new Map([[f.project, head2]]) })
  const head3 = f.headOf()
  assert.notEqual(head3, head2, 'offline local commit on work branch must be proposed on startup')
  assert.match(gitSync(f.remote, 'show', `${head3}:main.tex`), /Offline committed edit/)
})

test('edge case: newly-added untracked document root and referenced file are caught on startup', async t => {
  const f = createFixture(t, {
    files: { 'main.tex': '\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\nHi.\n\\includegraphics{fig.svg}\n\\end{document}\n' },
    documentRoots: ['main.tex', 'appendix.tex'],
  })
  const head1 = await seedInitialAcceptedHead(f)

  // Add an untracked declared document root AND an untracked referenced figure while daemon is down.
  writeFileSync(path.join(f.checkout, 'appendix.tex'), '\\documentclass{article}\n\\begin{document}\nNew root.\n\\end{document}\n')
  writeFileSync(path.join(f.checkout, 'fig.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n')

  const restarted = f.makeManager()
  await restarted.manager.sync([{ name: f.project, documentRoots: f.documentRoots }], { serverHeads: new Map([[f.project, head1]]) })
  const head2 = f.headOf()
  assert.notEqual(head2, head1, 'untracked document root / referenced file must trigger startup settle')
  const files = gitSync(f.remote, 'ls-tree', '-r', '--name-only', head2).split('\n')
  assert.ok(files.includes('appendix.tex'), `expected appendix.tex in revision: ${files.join(', ')}`)
  assert.ok(files.includes('fig.svg'), `expected fig.svg in revision: ${files.join(', ')}`)
})

test('edge case: offline server revision advance fetches once and fast-forwards checkout on startup', async t => {
  const f = createFixture(t)
  const head1 = await seedInitialAcceptedHead(f)

  // Simulate another writer advancing the server head while the daemon was down.
  const other = path.join(f.root, 'other')
  gitSync(f.root, 'clone', '-q', f.checkout, other)
  gitSync(other, 'checkout', '-q', `tlda/${f.project}`)
  gitSync(other, 'remote', 'add', 'tlda', f.remote)
  const otherSync = createGitProjectSync({
    sourceDir: other,
    project: f.project,
    daemonId: 'daemon:other',
    bindingId: 'other',
    remote: f.remote,
    documentRoots: f.documentRoots,
    onSubmitted: async ({ revision }) => {
      gitSync(f.remote, 'update-ref', `refs/tlda/source/${f.project}`, revision)
      return { ok: true, submissionId: revision, state: 'accepted' }
    },
    log: { info() {}, warn() {} },
  })
  await otherSync.recover()
  writeFileSync(path.join(other, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nFrom browser while down.\n\\end{document}\n')
  const settled = await otherSync.editClusterSettled({ explicitOperation: 'edit' })
  assert.equal(settled.ok, true)
  const head2 = f.headOf()
  assert.notEqual(head2, head1)

  const restarted = f.makeManager()
  await restarted.manager.sync(
    [{ name: f.project, documentRoots: f.documentRoots }],
    { serverHeads: new Map([[f.project, head2]]) },
  )

  const fetches = restarted.gitCalls.filter(({ args }) => args[0] === 'fetch')
  assert.equal(fetches.length, 1, `expected exactly 1 network fetch to catch up, got ${fetches.length}`)
  assert.match(readFileSync(path.join(f.checkout, 'main.tex'), 'utf8'), /From browser while down/)
  assert.equal(gitSync(f.checkout, 'rev-parse', `refs/tlda/project/${f.project}`), head2)
})

test('edge case: offline branch switch (not-on-work-branch) skips full settle and arms branch refusal', async t => {
  const f = createFixture(t)
  const head1 = await seedInitialAcceptedHead(f)

  // Switch off the work branch while daemon is down.
  gitSync(f.checkout, 'checkout', '-q', 'main')

  const restarted = f.makeManager({ branchRefusalAfterMs: 80 })
  await restarted.manager.sync(
    [{ name: f.project, documentRoots: f.documentRoots }],
    { serverHeads: new Map([[f.project, head1]]) },
  )

  const fetches = restarted.gitCalls.filter(({ args }) => args[0] === 'fetch')
  const pushes = restarted.gitCalls.filter(({ args }) => args[0] === 'push')
  assert.equal(fetches.length, 0)
  assert.equal(pushes.length, 0)
  assert.equal(restarted.walkCalls.length, 1, 'parked wrong-branch binding should not trigger a second disk walk')
  assert.ok(restarted.logs.some(line => line.includes('proposal not accepted: not-on-work-branch')), restarted.logs.join('\n'))

  // Branch refusal timer should fire with not-on-work-branch.
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.ok(restarted.refusals.some(r => r.status === 'not-on-work-branch'), `expected branch refusal report, got ${JSON.stringify(restarted.refusals)}`)
})

test('edge case: merge conflict on disk is caught on startup without pushing broken files', async t => {
  const f = createFixture(t)
  const head1 = await seedInitialAcceptedHead(f)

  // Create a real merge conflict in the checkout while daemon is down.
  gitSync(f.checkout, 'checkout', '-qb', 'conflict-side', 'main')
  writeFileSync(path.join(f.checkout, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nSide branch.\n\\end{document}\n')
  gitSync(f.checkout, 'add', 'main.tex')
  gitSync(f.checkout, 'commit', '-qm', 'side change')
  gitSync(f.checkout, 'checkout', '-q', `tlda/${f.project}`)
  writeFileSync(path.join(f.checkout, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nWork branch.\n\\end{document}\n')
  gitSync(f.checkout, 'add', 'main.tex')
  gitSync(f.checkout, 'commit', '-qm', 'work change')
  assert.throws(() => gitSync(f.checkout, 'merge', 'conflict-side'))
  assert.ok(gitSync(f.checkout, 'ls-files', '-u').length > 0, 'checkout should have unmerged conflict entries')

  const restarted = f.makeManager()
  await restarted.manager.sync(
    [{ name: f.project, documentRoots: f.documentRoots }],
    { serverHeads: new Map([[f.project, head1]]) },
  )

  const pushes = restarted.gitCalls.filter(({ args }) => args[0] === 'push')
  assert.equal(pushes.length, 0, 'conflicted checkout must not push')
  assert.equal(f.headOf(), head1)
  assert.ok(restarted.logs.some(line => line.includes('proposal not accepted: conflicted')), restarted.logs.join('\n'))
})

test('edge case: offline unpushed local proposal is still recovered and pushed when server head matches fetchedRef', async t => {
  const f = createFixture(t)
  const head1 = await seedInitialAcceptedHead(f)

  // Simulate a settle that created localRef (R2) whose push died before reaching the server,
  // leaving fetchedRef === server head === head1 while localRef === R2.
  const failing = createGitProjectSync({
    sourceDir: f.checkout,
    project: f.project,
    daemonId: 'daemon:test',
    bindingId: 'interrupted',
    remote: f.remote,
    documentRoots: f.documentRoots,
    onSubmitted: async () => { throw new Error('simulated disconnect during submit') },
    log: { info() {}, warn() {} },
  })
  writeFileSync(path.join(f.checkout, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nCut by deploy.\n\\end{document}\n')
  await assert.rejects(failing.editClusterSettled({ explicitOperation: 'edit' }), /simulated disconnect/)
  const unpushedLocal = gitSync(f.checkout, 'rev-parse', `refs/tlda/project/${f.project}`)
  assert.notEqual(unpushedLocal, head1)
  assert.equal(gitSync(f.checkout, 'rev-parse', `refs/tlda/fetched/${f.project}`), head1)
  assert.equal(f.headOf(), head1)

  const restarted = f.makeManager()
  await restarted.manager.sync(
    [{ name: f.project, documentRoots: f.documentRoots }],
    { serverHeads: new Map([[f.project, head1]]) },
  )

  const fetches = restarted.gitCalls.filter(({ args }) => args[0] === 'fetch')
  assert.equal(fetches.length, 0, 'fetchedRef already matches server head; no redundant fetch needed')
  assert.equal(f.headOf(), unpushedLocal, 'unpushed local proposal must be pushed during startup recovery')
})
