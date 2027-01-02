import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as callbackExecFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, writeFile, readFile, rm, mkdir, stat, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { MintStore } from './mint-store.mjs'
import { PermissionLedger } from '../agent-launch/permission-ledger.mjs'
import { prepareProjectAgentDirectoryMove } from './project-agent-directory-move.mjs'
import { createDaemonWakeCore } from './wake-core.mjs'
import { oncePerTurn } from './jsonl-local-bindings.mjs'

const execFile = promisify(callbackExecFile)
const git = async (cwd, ...args) => (await execFile('git', args, { cwd, encoding: 'utf8' })).stdout.trim()

async function setup(t, worktree = false) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'tlda-directory-rename-')))
  const repository = path.join(root, 'repository')
  const source = worktree ? path.join(root, 'checkout') : repository
  const remote = path.join(root, 'remote.git')
  await execFile('git', ['init', '-b', 'main', repository])
  await execFile('git', ['init', '--bare', remote])
  await git(repository, 'config', 'user.name', 'Directory rename test')
  await git(repository, 'config', 'user.email', 'test@example.test')
  await writeFile(path.join(repository, 'main.md'), '# Document\n')
  await writeFile(path.join(repository, 'notes.txt'), 'Other tracked content\n')
  await git(repository, 'add', '.')
  await git(repository, 'commit', '-qm', 'original')
  if (worktree) await git(repository, 'worktree', 'add', '-b', 'tlda/paper', source)
  else await git(source, 'checkout', '-b', 'tlda/paper')
  await writeFile(path.join(source, 'scratch.txt'), 'Untracked content\n')
  const bindingsFile = path.join(root, 'bindings.json')
  let beforeCommand = null
  const manager = createGitSyncManager({ bindingsFile, daemonId: 'rename-test', server: 'http://unused.example.test',
    remoteUrlFor: () => remote, automaticEdits: false, watch: () => ({ close() {} }),
    execFile: async (file, args, options) => { await beforeCommand?.(file, args, options); return execFile(file, args, options) },
    log: { info() {}, warn() {}, error() {} },
  })
  t.after(async () => { await manager.closeAll(); await rm(root, { recursive: true, force: true }) })
  manager.bindSource('paper', source, { documentRoots: ['main.md'] })
  await manager.sync([{ name: 'paper', mainFile: 'main.md' }], { prepareOnly: true })
  return { root, source, repository, manager, bindingsFile, beforeCommand: callback => { beforeCommand = callback } }
}

for (const worktree of [false, true]) {
  test(`move ${worktree ? 'linked Git worktree' : 'repository'} under a course preserves branch, untracked work and binding`, async t => {
    const s = await setup(t, worktree)
    const before = s.manager.bindingRecords()[0]
    const refs = await git(s.source, 'show-ref')
    const parent = path.join(s.root, 'course', '_projects')
    await mkdir(parent, { recursive: true })
    const destinationDir = path.join(parent, 'paper')
    const result = await s.manager.renameDirectory('paper', undefined, { destinationDir })
    assert.equal(result.sourceDir, destinationDir)
    assert.equal(await git(destinationDir, 'show-ref'), refs)
    assert.equal(await git(destinationDir, 'branch', '--show-current'), 'tlda/paper')
    assert.equal(await readFile(path.join(destinationDir, 'scratch.txt'), 'utf8'), 'Untracked content\n')
    assert.equal(s.manager.bindingRecords()[0].bindingId, before.bindingId)
    assert.deepEqual(s.manager.watchedProjects(), [{ project: 'paper', sourceDir: destinationDir }])
    await assert.rejects(stat(s.source), { code: 'ENOENT' })
    await writeFile(path.join(destinationDir, 'main.md'), '# Subsequent edit\n')
    await git(destinationDir, 'add', 'main.md')
    await git(destinationDir, 'commit', '-qm', 'edit after course move')
    assert.equal(await git(destinationDir, 'show', 'HEAD:main.md'), '# Subsequent edit')
  })

  test(`rename preserves ${worktree ? 'linked Git worktree' : 'Git checkout'}, refs, all files, and binding identity`, async t => {
    const s = await setup(t, worktree)
    const before = s.manager.bindingRecords()[0]
    const refs = await git(s.source, 'show-ref')
    const renamed = path.join(s.root, 'renamed with spaces')
    const result = await s.manager.renameDirectory('paper', 'renamed with spaces')
    assert.equal(result.sourceDir, renamed)
    assert.equal(result.renamed, true)
    await assert.rejects(stat(s.source), { code: 'ENOENT' })
    assert.equal(await git(renamed, 'show-ref'), refs)
    assert.equal(await readFile(path.join(renamed, 'main.md'), 'utf8'), '# Document\n')
    assert.equal(await readFile(path.join(renamed, 'notes.txt'), 'utf8'), 'Other tracked content\n')
    assert.equal(await readFile(path.join(renamed, 'scratch.txt'), 'utf8'), 'Untracked content\n')
    assert.equal(s.manager.bindingRecords()[0].bindingId, before.bindingId)
    assert.equal(JSON.parse(await readFile(s.bindingsFile, 'utf8')).paper.sourceDir, renamed)
    assert.deepEqual(s.manager.watchedProjects(), [{ project: 'paper', sourceDir: renamed }])
    // Git must remain usable from the new path, including real worktree registration.
    await writeFile(path.join(renamed, 'main.md'), '# Edited after rename\n')
    await git(renamed, 'add', 'main.md')
    await git(renamed, 'commit', '-qm', 'subsequent edit')
    assert.equal(await git(renamed, 'show', 'HEAD:main.md'), '# Edited after rename')
    if (worktree) assert.ok((await git(s.repository, 'worktree', 'list', '--porcelain')).includes(renamed))
  })
}

test('invalid names and occupied destinations leave the binding and files in place', async t => {
  const s = await setup(t)
  const before = await readFile(s.bindingsFile, 'utf8')
  for (const name of ['', ' ', '.', '..', '../escape', 'nested/name', 'nested\\name', ' name']) {
    await assert.rejects(s.manager.renameDirectory('paper', name), /Directory name/)
  }
  for (const destinationDir of ['', 'relative/path', 1, '/path\0bad']) {
    await assert.rejects(s.manager.renameDirectory('paper', undefined, { destinationDir }), /absolute destination/)
  }
  await assert.rejects(s.manager.renameDirectory('paper', 'name', { destinationDir: '/other/path' }), /without a directory name/)
  await mkdir(path.join(s.root, 'occupied'))
  await assert.rejects(s.manager.renameDirectory('paper', 'occupied'), /destination already exists/)
  assert.equal(await readFile(s.bindingsFile, 'utf8'), before)
  assert.equal(await readFile(path.join(s.source, 'notes.txt'), 'utf8'), 'Other tracked content\n')
  assert.deepEqual(s.manager.watchedProjects(), [{ project: 'paper', sourceDir: s.source }])
})

test('a failed binding write rolls a linked worktree move back and restarts its watcher', async t => {
  const s = await setup(t, true)
  const parent = path.join(s.root, 'course', '_projects')
  await mkdir(parent, { recursive: true })
  const destinationDir = path.join(parent, 'rolled-back')
  const original = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === s.bindingsFile) throw new Error('Binding write refused for test')
    return original(from, to)
  })
  await assert.rejects(s.manager.renameDirectory('paper', undefined, { destinationDir }), /Binding write refused/)
  assert.equal(s.manager.getSourceDir('paper'), s.source)
  assert.equal(await git(s.source, 'show', 'HEAD:main.md'), '# Document')
  await assert.rejects(stat(destinationDir), { code: 'ENOENT' })
  assert.deepEqual(s.manager.watchedProjects(), [{ project: 'paper', sourceDir: s.source }])
})

test('a running Git command refuses the move before any directory or binding change', async t => {
  const s = await setup(t)
  let entered
  let release
  const started = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  s.beforeCommand(async (_file, args) => { if (args.includes('show')) { entered(); await gate } })
  const read = s.manager.remoteOperation('paper', 'read-file', { revision: 'HEAD', file: 'main.md' })
  await started
  try {
    await assert.rejects(s.manager.renameDirectory('paper', 'busy'), /source synchronization is busy/)
    assert.equal(s.manager.getSourceDir('paper'), s.source)
    assert.equal(await readFile(path.join(s.source, 'main.md'), 'utf8'), '# Document\n')
  } finally { release(); await read }
})

test('filesystem rollback still runs when agent directory restoration fails', async t => {
  const s = await setup(t)
  const original = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === s.bindingsFile) throw new Error('Binding write refused for test')
    return original(from, to)
  })
  await assert.rejects(s.manager.renameDirectory('paper', 'agent-rollback-failure', {
    onMoved: () => () => { throw new Error('Agent directory restore refused for test') },
  }), error => {
    assert.match(error.message, /Agent directory restore refused/)
    assert.ok(error.message.includes(`directory is ${s.source}`))
    return true
  })
  assert.equal(s.manager.getSourceDir('paper'), s.source)
  assert.equal(await git(s.source, 'show', 'HEAD:main.md'), '# Document')
  await assert.rejects(stat(path.join(s.root, 'agent-rollback-failure')), { code: 'ENOENT' })
})

test('moving a repository repairs its nested and external linked worktrees', async t => {
  const s = await setup(t)
  const external = path.join(s.root, 'external')
  await git(s.source, 'worktree', 'add', '-b', 'external', external)
  await git(s.source, 'worktree', 'add', '-b', 'nested', path.join(s.source, 'nested'))
  const parent = path.join(s.root, 'course', '_projects')
  await mkdir(parent, { recursive: true })
  const result = await s.manager.renameDirectory('paper', undefined, { destinationDir: path.join(parent, 'moved-repository') })
  assert.equal(await git(path.join(result.sourceDir, 'nested'), 'show', 'HEAD:main.md'), '# Document')
  assert.equal(await git(external, 'show', 'HEAD:main.md'), '# Document')
  const registrations = await git(result.sourceDir, 'worktree', 'list', '--porcelain')
  assert.ok(registrations.includes(path.join(result.sourceDir, 'nested')))
  assert.ok(registrations.includes(external))
})

test('every affected watcher restart is attempted after an earlier restart fails', async t => {
  const s = await setup(t)
  const child = path.join(s.source, 'child')
  await git(s.source, 'init', '-b', 'main', child)
  await git(child, 'config', 'user.name', 'Directory test')
  await git(child, 'config', 'user.email', 'test@example.test')
  await writeFile(path.join(child, 'main.md'), '# Child\n')
  await git(child, 'add', '.')
  await git(child, 'commit', '-qm', 'child')
  s.manager.bindSource('child', child, { documentRoots: ['main.md'] })
  await s.manager.sync([{ name: 'paper' }, { name: 'child' }], { prepareOnly: true })
  const renamed = path.join(s.root, 'restart-failure')
  s.beforeCommand((_file, args, options) => {
    if (options.cwd === renamed && args.includes('--git-common-dir')) throw new Error('First watcher refused for test')
  })
  await assert.rejects(s.manager.renameDirectory('paper', 'restart-failure'), error => {
    assert.ok(error.message.includes(renamed))
    assert.match(error.message, /First watcher refused/)
    return true
  })
  assert.deepEqual(s.manager.watchedProjects(), [{ project: 'child', sourceDir: path.join(renamed, 'child') }])
})

test('directory rename carries agent cwd through wake and leaves session identity and permissions intact', async t => {
  const s = await setup(t)
  const mints = new MintStore(path.join(s.root, 'mints.sqlite'), { defaultEnvName: 'testing' })
  const ledger = new PermissionLedger(path.join(s.root, 'permissions.sqlite'))
  t.after(async () => { mints.close(); await ledger.close() })
  for (const [id, env] of [['ours', 'testing'], ['other-environment', 'stable']]) {
    mints.ensure(id)
    mints.setFact(id, 'env_name', env)
    mints.setFact(id, 'fleet_id', `fleet:${id}`)
    mints.setFact(id, 'launch_recipe', { cwd: s.source, kind: 'codex', model: 'test-model', permissionGrant: 'app-dev' })
    mints.updateProcessState(id, { cwd: s.source, harness: 'codex', tmux_session: `test-${id}`, permission_grant: 'app-dev' })
    mints.updateSessionFacts(id, { sessionId: `session-${id}`, sessionPath: `/sessions/${id}.jsonl` })
    mints.markJoined(id)
    ledger.setSyncForTest(`fleet:${id}`, { permissionGrant: 'app-dev', source: 'test' })
    ledger.setSessionSync(`fleet:${id}`, { cwd: s.source, envName: env, sessionId: `session-${id}`, sessionKind: 'codex', tmuxSession: `test-${id}`, daemonKey: `machine:${env}`, machineId: 'machine' })
  }
  const parent = path.join(s.root, 'course', '_projects')
  await mkdir(parent, { recursive: true })
  const destinationDir = path.join(parent, 'agents-moved')
  const projectWorldsFile = path.join(s.root, 'project-worlds.json')
  const untouchedDir = path.join(s.root, 'untouched-world')
  await writeFile(projectWorldsFile, JSON.stringify({
    [s.source]: 'paper',
    [untouchedDir]: 'untouched',
  }, null, 2) + '\n')
  const onMoved = await prepareProjectAgentDirectoryMove({
    sourceDir: s.source,
    destinationDir,
    envName: 'testing',
    mintStore: mints,
    permissionLedger: ledger,
    projectWorldsFile,
  })
  const result = await s.manager.renameDirectory('paper', undefined, { onMoved, destinationDir })
  assert.equal(mints.get('ours').launchRecipe.cwd, result.sourceDir)
  assert.equal(mints.get('ours').processState.cwd, result.sourceDir)
  assert.equal(mints.get('ours').sessionPath, '/sessions/ours.jsonl')
  assert.equal(ledger.get('fleet:ours').cwd, result.sourceDir)
  assert.equal(ledger.get('fleet:ours').permissionGrant, 'app-dev')
  assert.equal(mints.get('other-environment').launchRecipe.cwd, s.source)
  assert.equal(ledger.get('fleet:other-environment').cwd, s.source)
  assert.deepEqual(JSON.parse(await readFile(projectWorldsFile, 'utf8')), {
    [result.sourceDir]: 'paper',
    [untouchedDir]: 'untouched',
  })
  let alive = false
  const wake = createDaemonWakeCore({ store: mints, processAlive: async () => alive, resumeSession: async facts => {
    assert.equal(facts.launchRecipe.cwd, result.sourceDir)
    assert.equal(facts.sessionId, 'session-ours')
    alive = true
    return facts.processState
  } })
  assert.equal((await wake({ fleet_id: 'fleet:ours' })).ok, true)
  const rollbackAgents = await prepareProjectAgentDirectoryMove({
    sourceDir: result.sourceDir,
    directoryName: 'refused-agent-move',
    envName: 'testing',
    mintStore: mints,
    permissionLedger: ledger,
    projectWorldsFile,
  })
  const originalRename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === s.bindingsFile) throw new Error('Binding write refused for agent rollback test')
    return originalRename(from, to)
  })
  await assert.rejects(s.manager.renameDirectory('paper', 'refused-agent-move', { onMoved: rollbackAgents }), /Binding write refused/)
  assert.equal(mints.get('ours').launchRecipe.cwd, result.sourceDir)
  assert.equal(mints.get('ours').processState.cwd, result.sourceDir)
  assert.equal(ledger.get('fleet:ours').cwd, result.sourceDir)
  assert.deepEqual(JSON.parse(await readFile(projectWorldsFile, 'utf8')), {
    [result.sourceDir]: 'paper',
    [untouchedDir]: 'untouched',
  })
  assert.equal(await git(result.sourceDir, 'show', 'HEAD:main.md'), '# Document')
})

// A paper that is its own repository, inside another repository that does not
// track it: survival/survival-paper. Each has unsaved work and a worktree.
async function nestedSetup(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'tlda-outer-rename-')))
  const outer = path.join(root, 'outer'), paper = path.join(outer, 'paper')
  for (const [dir, file] of [[outer, 'analysis.R'], [paper, 'main.md']]) {
    await mkdir(dir, { recursive: true })
    await git(dir, 'init', '-q', '-b', 'main')
    await git(dir, 'config', 'user.name', 'Outer rename test')
    await git(dir, 'config', 'user.email', 'test@example.test')
    await writeFile(path.join(dir, file), `${file}\n`)
    await git(dir, 'add', file)
    await git(dir, 'commit', '-qm', file)
  }
  await git(paper, 'checkout', '-qb', 'tlda/paper')
  await git(outer, 'worktree', 'add', '-qb', 'outer-extra', path.join(root, 'outer-extra'))
  await git(paper, 'worktree', 'add', '-qb', 'paper-extra', path.join(outer, 'paper-extra'))
  await writeFile(path.join(outer, 'analysis.R'), 'edited\n')
  await writeFile(path.join(outer, 'notes.txt'), 'untracked\n')
  await writeFile(path.join(paper, 'loose.txt'), 'untracked\n')
  const bindingsFile = path.join(root, 'bindings.json')
  const manager = createGitSyncManager({ bindingsFile, daemonId: 'outer-rename-test', server: 'http://unused.example.test',
    remoteUrlFor: () => path.join(root, 'remote.git'), automaticEdits: false, watch: () => ({ close() {} }), log: { info() {}, warn() {}, error() {} } })
  t.after(async () => { await manager.closeAll(); await rm(root, { recursive: true, force: true }) })
  manager.bindSource('paper', paper, { documentRoots: ['main.md'] })
  await manager.sync([{ name: 'paper' }], { prepareOnly: true })
  const state = async at => Object.fromEntries(await Promise.all([['outer', at], ['paper', path.join(at, 'paper')], ['outerExtra', path.join(root, 'outer-extra')], ['paperExtra', path.join(at, 'paper-extra')]]
    .map(async ([name, dir]) => [name, [await git(dir, 'rev-parse', 'HEAD'), await git(dir, 'status', '--porcelain'), await git(dir, 'branch', '--show-current')]])))
  return { root, outer, paper, manager, bindingsFile, state }
}

test('an outer directory is renamed with the paper repository inside it, its agents, and every worktree', async t => {
  const s = await nestedSetup(t)
  const mints = new MintStore(path.join(s.root, 'mints.sqlite'), { defaultEnvName: 'testing' })
  const ledger = new PermissionLedger(path.join(s.root, 'permissions.sqlite'))
  t.after(async () => { mints.close(); await ledger.close() })
  for (const [id, cwd] of [['in-outer', s.outer], ['in-paper', s.paper]]) {
    mints.ensure(id)
    mints.setFact(id, 'env_name', 'testing')
    mints.setFact(id, 'launch_recipe', { cwd })
  }
  const before = await s.state(s.outer)
  assert.match(before.outer[1], /analysis\.R/, 'positive control: the outer repository has unsaved work')
  const binding = s.manager.bindingRecords()[0]
  const move = async (from, name) => s.manager.renameDirectory('paper', name, { outer: true,
    onMoved: await prepareProjectAgentDirectoryMove({ sourceDir: from, directoryName: name, envName: 'testing', mintStore: mints, permissionLedger: ledger }) })
  const renamed = path.join(s.root, 'renamed')
  const result = await move(s.outer, 'renamed')
  assert.deepEqual([result.previousOuterDir, result.outerDir, result.sourceDir], [s.outer, renamed, path.join(renamed, 'paper')])
  assert.deepEqual(await s.state(renamed), before)
  assert.equal(await readFile(path.join(renamed, 'notes.txt'), 'utf8'), 'untracked\n')
  assert.deepEqual(['in-outer', 'in-paper'].map(id => mints.get(id).launchRecipe.cwd), [renamed, path.join(renamed, 'paper')])
  assert.equal(s.manager.bindingRecords()[0].bindingId, binding.bindingId)
  assert.deepEqual(s.manager.watchedProjects(), [{ project: 'paper', sourceDir: path.join(renamed, 'paper') }])
  await assert.rejects(stat(s.outer), { code: 'ENOENT' })
  // The same command with the old name puts it back.
  await move(renamed, 'outer')
  assert.deepEqual(await s.state(s.outer), before)
  assert.deepEqual(['in-outer', 'in-paper'].map(id => mints.get(id).launchRecipe.cwd), [s.outer, s.paper])
})

test('an outer directory is renamed when the checkout is a plain folder of its repository, and rolls back', async t => {
  const s = await setup(t)
  const plain = path.join(s.repository, 'paper')
  await mkdir(plain)
  await writeFile(path.join(plain, 'inner.md'), '# Inner\n')
  await git(s.repository, 'add', 'paper')
  await git(s.repository, 'commit', '-qm', 'inner document')
  s.manager.unbindSource('paper', s.source)
  s.manager.bindSource('paper', plain, { documentRoots: ['inner.md'] })
  const status = await git(s.repository, 'status', '--porcelain')
  const renamed = path.join(s.root, 'renamed')
  const original = fs.renameSync
  const refusing = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === s.bindingsFile) throw new Error('Binding write refused for test')
    return original(from, to)
  })
  await assert.rejects(s.manager.renameDirectory('paper', 'renamed', { outer: true }), /Binding write refused/)
  refusing.mock.restore()
  assert.equal(await git(s.repository, 'status', '--porcelain'), status)
  const result = await s.manager.renameDirectory('paper', 'renamed', { outer: true })
  assert.deepEqual([result.outerDir, result.sourceDir], [renamed, path.join(renamed, 'paper')])
  assert.equal(await git(renamed, 'status', '--porcelain'), status)
  assert.equal(await readFile(path.join(renamed, 'paper', 'inner.md'), 'utf8'), '# Inner\n')
  assert.equal(s.manager.getSourceDir('paper'), path.join(renamed, 'paper'))
})

test('a failed binding write rolls an outer directory rename back', async t => {
  const s = await nestedSetup(t)
  const before = await s.state(s.outer)
  const original = fs.renameSync
  const refusing = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === s.bindingsFile) throw new Error('Binding write refused for test')
    return original(from, to)
  })
  let restored = 0
  await assert.rejects(s.manager.renameDirectory('paper', 'renamed', { outer: true, onMoved: () => () => { restored++ } }), /Binding write refused/)
  refusing.mock.restore()
  assert.equal(restored, 1, 'the agents were put back')
  assert.deepEqual(await s.state(s.outer), before)
  assert.equal(s.manager.getSourceDir('paper'), s.paper)
  await assert.rejects(stat(path.join(s.root, 'renamed')), { code: 'ENOENT' })
})

test('an outer directory rename refuses a parent it may not move, changing nothing', async t => {
  const s = await nestedSetup(t)
  const before = await s.state(s.outer)
  const rename = () => s.manager.renameDirectory('paper', 'renamed', { outer: true })

  for (const [dir, where] of [[s.outer, 'outer'], [s.paper, 'paper']]) {
    const lock = path.join(dir, '.git', 'index.lock')
    await writeFile(lock, '')
    await assert.rejects(rename(), new RegExp(`Git is busy in .*${where} \\(`))
    await rm(lock)
  }

  const other = path.join(s.outer, 'other-paper')
  await mkdir(other)
  await git(other, 'init', '-q', '-b', 'main')
  s.manager.bindSource('other', other, { documentRoots: ['main.md'] })
  await assert.rejects(rename(), /another project is linked inside it \(other\)/)
  s.manager.unbindSource('other', other)
  await rm(other, { recursive: true })

  await assert.rejects(s.manager.renameDirectory('paper', undefined, { outer: true, destinationDir: path.join(s.root, 'elsewhere') }), /renamed in place/)
  assert.deepEqual(await s.state(s.outer), before)

  const gitDir = path.join(s.outer, '.git'), aside = path.join(s.root, 'outer-git')
  await fs.promises.rename(gitDir, aside)
  await assert.rejects(rename(), /was not renamed: it is not a Git repository/)
  await fs.promises.rename(aside, gitDir)
  await git(s.root, 'init', '-q', '-b', 'main')
  await fs.promises.rename(gitDir, aside)
  await assert.rejects(rename(), /it is inside the Git repository .*, not the top of its own/)
  await fs.promises.rename(aside, gitDir)
  assert.deepEqual(await s.state(s.outer), before)
  assert.equal(s.manager.getSourceDir('paper'), s.paper)
})

test('finding the agents in a directory decodes no launch payload and leaves the daemon answering', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'tlda-agent-directories-')))
  const mints = new MintStore(path.join(root, 'mints.sqlite'), { defaultEnvName: 'testing' })
  const ledger = new PermissionLedger(path.join(root, 'permissions.sqlite'))
  t.after(async () => { mints.close(); await ledger.close(); await rm(root, { recursive: true, force: true }) })
  const paper = path.join(root, 'paper'), elsewhere = path.join(root, 'elsewhere')
  for (const dir of [path.join(paper, 'inner'), elsewhere]) fs.mkdirSync(dir, { recursive: true })
  for (let i = 0; i < 120; i++) {
    mints.ensure(`m${i}`)
    mints.setFact(`m${i}`, 'env_name', 'testing')
    mints.setFact(`m${i}`, 'launch_recipe', { cwd: i % 40 ? elsewhere : i ? path.join(paper, 'inner') : paper, payload: 'x'.repeat(60_000) })
  }
  mints.ensure('unreadable')
  mints.setFact('unreadable', 'env_name', 'testing')
  mints.setFact('unreadable', 'launch_recipe', 'not json')
  t.mock.method(mints, 'list', () => { throw new Error('decoded every launch payload') })
  let turns = 0, finished = false
  const count = () => { if (!finished) { turns++; setImmediate(count) } }
  setImmediate(count)
  const moved = await prepareProjectAgentDirectoryMove({ sourceDir: paper, directoryName: 'renamed', envName: 'testing', mintStore: mints, permissionLedger: ledger })
  finished = true
  assert.ok(turns >= 4, `the event loop ran ${turns} times while 121 mints were read`)
  const restore = moved()
  const at = id => mints.get(id).launchRecipe.cwd
  assert.deepEqual(['m0', 'm40', 'm80', 'm1'].map(at), [path.join(root, 'renamed'), path.join(root, 'renamed', 'inner'), path.join(root, 'renamed', 'inner'), elsewhere])
  assert.equal(mints.get('m40').launchRecipe.payload.length, 60_000)
  restore()
  assert.deepEqual(['m0', 'm40'].map(at), [paper, path.join(paper, 'inner')])
})

test('moving a directory of agents, and putting it back, each reads the agent list once', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'tlda-agents-together-')))
  const paper = path.join(root, 'paper')
  await mkdir(paper)
  const mints = new MintStore(path.join(root, 'mints.sqlite'), { defaultEnvName: 'testing' })
  let changes = 0
  const seen = []
  const read = oncePerTurn(() => { seen.push(ledger.listProcessBindingSummaries().filter(row => row.cwd !== paper).length) })
  const ledger = new PermissionLedger(path.join(root, 'permissions.sqlite'), { onProcessBindingChange: () => { changes++; read() } })
  t.after(async () => { mints.close(); await ledger.close(); await rm(root, { recursive: true, force: true }) })
  for (let i = 0; i < 12; i++) {
    ledger.setSyncForTest(`fleet:${i}`, { permissionGrant: 'app-dev', source: 'test' })
    ledger.setSessionSync(`fleet:${i}`, { cwd: paper, envName: 'testing', sessionId: `s${i}`, sessionKind: 'codex', tmuxSession: `t${i}`, daemonKey: 'machine:testing', machineId: 'machine' })
  }
  const settle = () => new Promise(resolve => setImmediate(resolve))
  await settle()
  const move = await prepareProjectAgentDirectoryMove({ sourceDir: paper, directoryName: 'renamed', envName: 'testing', mintStore: mints, permissionLedger: ledger })
  changes = 0; seen.length = 0
  const restore = move()
  assert.equal(changes, 12, 'positive control: every agent announced its change')
  await settle()
  assert.deepEqual(seen, [12], 'one read, after all of them had moved')
  restore()
  await settle()
  assert.deepEqual(seen, [12, 0], 'one more read, after all of them were back')
  ledger.setWorkingDirectorySync('fleet:3', root)
  await settle()
  assert.deepEqual(seen, [12, 0, 1], 'a later change is read too')
})

test('the daemon reads its agent list once per turn when agents change', () => {
  const daemon = fs.readFileSync(new URL('../daemon/agents-process.mjs', import.meta.url), 'utf8')
  assert.match(daemon, /_onPermissionLedgerProcessBindingChange = oncePerTurn\(\(\) => \{\s+if \(!_serverReady\) return\s+reconcileJsonlProcessBindings\(/)
})
