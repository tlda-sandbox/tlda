import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  checkCheckoutDependencies,
  formatDependencyCheckReport,
  parseNfsMounts,
} from '../shared/checkout-dependency-check.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI = path.join(HERE, '..', 'bin', 'check-checkout-dependencies.mjs')
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

function initRepo(dir) {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@example.invalid')
  git(dir, 'config', 'user.name', 'Test')
  writeFileSync(path.join(dir, 'README.md'), '# test\n')
  git(dir, 'add', 'README.md')
  git(dir, 'commit', '-qm', 'initial')
}

function makeSandbox(t) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'dep-check-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const configDir = path.join(root, 'config')
  mkdirSync(configDir, { recursive: true })
  return { root, configDir }
}

test('parseNfsMounts extracts remoteRoot and mountpoint pairs', () => {
  const sample = [
    '/dev/disk3s1s1 on / (apfs, sealed, local, read-only)',
    'mini.local:/Users/skip/work on /Volumes/mini-work (nfs, nodev, nosuid)',
    '100.64.0.1:/Users/skip/.config/tlda on /Volumes/mini-cfg (nfs)',
  ].join('\n')
  assert.deepEqual(parseNfsMounts(sample), [
    { remoteRoot: '/Users/skip/work', mountpoint: '/Volumes/mini-work' },
    { remoteRoot: '/Users/skip/.config/tlda', mountpoint: '/Volumes/mini-cfg' },
  ])
})

test('candy-oct27 scenario: refuses removing owner repo or its parent when live bound worktrees depend on it', async t => {
  const { root, configDir } = makeSandbox(t)
  const container = path.join(root, 'old', 'standalone-projects')
  const owner = path.join(container, 'candy-oct27')
  initRepo(owner)

  const boundProjects = path.join(root, 'work', 'teaching', '_projects')
  mkdirSync(boundProjects, { recursive: true })
  const georgia = path.join(boundProjects, 'georgia-oct29')
  const nsw = path.join(boundProjects, 'nsw-precision-nov05')
  git(owner, 'worktree', 'add', '-q', '-b', 'tlda/georgia-oct29', georgia)
  git(owner, 'worktree', 'add', '-q', '-b', 'tlda/nsw-precision-nov05', nsw)

  writeFileSync(path.join(configDir, 'source-bindings.testing.json'), JSON.stringify({
    'georgia-oct29': { project: 'georgia-oct29', sourceDir: georgia },
    'nsw-precision-nov05': { project: 'nsw-precision-nov05', sourceDir: nsw },
  }))

  const report = await checkCheckoutDependencies([owner, container], { configDir, mounts: [] })
  assert.equal(report.ok, false)
  assert.equal(report.bindingErrors.length, 0)
  assert.equal(report.unresolvedBindings.length, 0)

  for (const row of report.targets) {
    assert.equal(row.ok, false, row.target)
    const kinds = new Set(row.holds.map(h => h.kind))
    assert.ok(kinds.has('bound-git-pointer'), `${row.target} catches file-level .git pointer`)
    assert.ok(kinds.has('bound-git-common-dir'), `${row.target} catches git common dir`)
    assert.ok(kinds.has('external-worktree'), `${row.target} catches external registered worktree`)
    const projects = new Set(row.holds.map(h => h.project).filter(Boolean))
    assert.ok(projects.has('georgia-oct29'))
    assert.ok(projects.has('nsw-precision-nov05'))
  }
})

test('catches Git alternates dependency on target object store', async t => {
  const { root, configDir } = makeSandbox(t)
  const sharedOwner = path.join(root, 'old', 'shared-objects-repo')
  const liveBound = path.join(root, 'work', 'live-paper')
  initRepo(sharedOwner)
  initRepo(liveBound)

  const altFile = path.join(liveBound, '.git', 'objects', 'info', 'alternates')
  mkdirSync(path.dirname(altFile), { recursive: true })
  writeFileSync(altFile, `# shared objects\n${path.join(sharedOwner, '.git', 'objects')}\n`)

  writeFileSync(path.join(configDir, 'source-bindings.testing.json'), JSON.stringify({
    'live-paper': { project: 'live-paper', sourceDir: liveBound },
  }))

  const report = await checkCheckoutDependencies([sharedOwner], { configDir, mounts: [] })
  assert.equal(report.ok, false)
  assert.equal(report.targets[0].ok, false)
  assert.ok(report.targets[0].holds.some(h => h.kind === 'bound-git-alternate' && h.project === 'live-paper'))
})

test('translates NFS-mounted paths for both config bindings and .git pointers', async t => {
  const { root, configDir } = makeSandbox(t)
  const mountedRoot = path.join(root, 'mounted')
  const ownerLocal = path.join(mountedRoot, 'old', 'candy-oct27')
  const liveLocal = path.join(mountedRoot, 'work', 'georgia-oct29')
  initRepo(ownerLocal)
  mkdirSync(liveLocal, { recursive: true })

  // Simulate a .git file written on the remote machine using its unmounted path.
  const remoteRoot = '/Users/remote-mini'
  const mounts = [{ remoteRoot, mountpoint: mountedRoot }]
  const wtAdmin = path.join(ownerLocal, '.git', 'worktrees', 'georgia-oct29')
  mkdirSync(wtAdmin, { recursive: true })
  writeFileSync(path.join(wtAdmin, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(path.join(wtAdmin, 'commondir'), '../..\n')
  writeFileSync(path.join(wtAdmin, 'gitdir'), `${remoteRoot}/work/georgia-oct29/.git\n`)
  writeFileSync(path.join(liveLocal, '.git'), `gitdir: ${remoteRoot}/old/candy-oct27/.git/worktrees/georgia-oct29\n`)

  writeFileSync(path.join(configDir, 'source-bindings.testing.json'), JSON.stringify({
    'georgia-oct29': { project: 'georgia-oct29', sourceDir: `${remoteRoot}/work/georgia-oct29` },
  }))

  const report = await checkCheckoutDependencies([ownerLocal], { configDir, mounts })
  assert.equal(report.ok, false)
  assert.equal(report.unresolvedBindings.length, 0)
  assert.ok(report.targets[0].holds.some(h => h.kind === 'bound-git-pointer' && h.project === 'georgia-oct29'))
  assert.ok(report.targets[0].holds.some(h => h.kind === 'external-worktree'))
})

test('fails closed on malformed binding file, unreachable server registry, or broken live .git pointer', async t => {
  const { root, configDir } = makeSandbox(t)
  const cleanTarget = path.join(root, 'clean-repo')
  initRepo(cleanTarget)

  // 1. Malformed local binding file
  const badFile = path.join(configDir, 'source-bindings.testing.json')
  writeFileSync(badFile, '{not valid json')
  const r1 = await checkCheckoutDependencies([cleanTarget], { configDir, mounts: [] })
  assert.equal(r1.ok, false)
  assert.equal(r1.bindingErrors.length, 1)
  assert.match(formatDependencyCheckReport(r1), /FAIL-CLOSED binding source error/)

  // 2. Corrupted live bound checkout `.git` file
  const brokenCheckout = path.join(root, 'work', 'broken-live')
  mkdirSync(brokenCheckout, { recursive: true })
  writeFileSync(path.join(brokenCheckout, '.git'), 'gitdir: /nonexistent/missing/.git/worktrees/x\n')
  writeFileSync(badFile, JSON.stringify({
    'broken-live': { project: 'broken-live', sourceDir: brokenCheckout },
  }))
  const r2 = await checkCheckoutDependencies([cleanTarget], { configDir, mounts: [] })
  assert.equal(r2.ok, false)
  assert.equal(r2.unresolvedBindings.length, 1)
  assert.match(r2.unresolvedBindings[0].detail, /broken \.git worktree pointer/)

  // 3. Unreachable server registry command
  writeFileSync(badFile, JSON.stringify({}))
  const r3 = await checkCheckoutDependencies([cleanTarget], {
    configDir,
    mounts: [],
    serverRegistryCommand: ['sh', '-c', 'echo boom >&2; exit 1'],
  })
  assert.equal(r3.ok, false)
  assert.equal(r3.bindingErrors.length, 1)
  assert.match(r3.bindingErrors[0].detail, /cannot fetch server binding registry/)
})

test('negative control: clean unreferenced repo and CLI exit codes (0, 1, 2)', async t => {
  const { root, configDir } = makeSandbox(t)
  const cleanRepo = path.join(root, 'clean-repo')
  const otherBound = path.join(root, 'other-bound')
  initRepo(cleanRepo)
  initRepo(otherBound)

  const bindingsFile = path.join(configDir, 'source-bindings.testing.json')
  writeFileSync(bindingsFile, JSON.stringify({
    'other-bound': { project: 'other-bound', sourceDir: otherBound },
  }))

  // Exit 0 on clean target
  const out0 = execFileSync(process.execPath, [CLI, '--local-only', '--config-dir', configDir, '--json', cleanRepo], { encoding: 'utf8' })
  assert.equal(JSON.parse(out0).ok, true)

  // Exit 1 on held target
  let exit1 = null
  try {
    execFileSync(process.execPath, [CLI, '--local-only', '--config-dir', configDir, otherBound], { encoding: 'utf8', stdio: 'pipe' })
  } catch (error) {
    exit1 = error.status
    assert.match(error.stdout, /HOLD/)
  }
  assert.equal(exit1, 1)

  // Exit 2 on fail-closed binding error
  writeFileSync(bindingsFile, 'corrupt')
  chmodSync(bindingsFile, 0o644)
  let exit2 = null
  try {
    execFileSync(process.execPath, [CLI, '--local-only', '--config-dir', configDir, cleanRepo], { encoding: 'utf8', stdio: 'pipe' })
  } catch (error) {
    exit2 = error.status
    assert.match(error.stdout, /FAIL-CLOSED/)
  }
  assert.equal(exit2, 2)
})
