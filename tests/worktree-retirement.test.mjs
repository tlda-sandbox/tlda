import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  inspectLandedWorktrees,
  readWorktreeOwnerMetadata,
} from '../shared/worktree-retirement.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const BRANCH_LANDED = path.join(REPO, 'bin', 'branch-landed.mjs')
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

function makeRepo(t) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'wt-retire-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const mainRepo = path.join(root, 'repo')
  const shelf = path.join(root, 'worktrees')
  const configDir = path.join(root, 'config')
  const devWorktreeDir = path.join(root, 'dev-worktree')
  for (const d of [mainRepo, shelf, configDir, devWorktreeDir]) mkdirSync(d, { recursive: true })

  git(mainRepo, 'init', '-q', '-b', 'main')
  git(mainRepo, 'config', 'user.email', 'test@example.invalid')
  git(mainRepo, 'config', 'user.name', 'Test')
  writeFileSync(path.join(mainRepo, 'app.txt'), 'v1\n')
  git(mainRepo, 'add', 'app.txt')
  git(mainRepo, 'commit', '-qm', 'init')
  return { root, mainRepo, shelf, configDir, devWorktreeDir }
}

test('branch-landed reports retirable, held-dirty, held-dependency, held-unmerged, and retires clean merged worktrees safely', async t => {
  const { root, mainRepo, shelf, configDir, devWorktreeDir } = makeRepo(t)

  // 1. Clean merged worktree -> retirable
  const wtClean = path.join(shelf, 'feat-clean')
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat/clean', wtClean)
  writeFileSync(path.join(wtClean, 'clean.txt'), 'done\n')
  git(wtClean, 'add', 'clean.txt')
  git(wtClean, 'commit', '-qm', 'feat clean')
  git(mainRepo, 'merge', '--ff-only', 'feat/clean')

  // 2. Merged worktree with remaining local edits -> held-dirty
  const wtDirty = path.join(shelf, 'feat-dirty')
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat/dirty', wtDirty)
  writeFileSync(path.join(wtDirty, 'dirty-committed.txt'), 'done\n')
  git(wtDirty, 'add', 'dirty-committed.txt')
  git(wtDirty, 'commit', '-qm', 'feat dirty')
  git(mainRepo, 'merge', '--ff-only', 'feat/dirty')
  writeFileSync(path.join(wtDirty, 'untracked-notes.md'), 'keep me\n')

  // 3. Merged worktree held by a live binding -> held-dependency
  const wtBound = path.join(shelf, 'feat-bound')
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat/bound', wtBound)
  writeFileSync(path.join(wtBound, 'bound.txt'), 'done\n')
  git(wtBound, 'add', 'bound.txt')
  git(wtBound, 'commit', '-qm', 'feat bound')
  git(mainRepo, 'merge', '--ff-only', 'feat/bound')
  writeFileSync(path.join(configDir, 'source-bindings.testing.json'), JSON.stringify({
    'live-proj': { project: 'live-proj', sourceDir: wtBound },
  }))

  // 4. Merged worktree held by an active preview server PID -> held-dependency
  const wtPreview = path.join(shelf, 'feat-preview')
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat/preview', wtPreview)
  const previewState = path.join(devWorktreeDir, 'feat-preview')
  mkdirSync(previewState, { recursive: true })
  writeFileSync(path.join(previewState, 'manifest.json'), JSON.stringify({ worktreeDir: wtPreview, port: 5199 }))
  writeFileSync(path.join(previewState, 'server.pid'), `${process.pid}\n`)

  // 5. Unmerged worktree -> held-unmerged
  const wtOpen = path.join(shelf, 'feat-open')
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat/open', wtOpen)
  writeFileSync(path.join(wtOpen, 'open.txt'), 'wip\n')
  git(wtOpen, 'add', 'open.txt')
  git(wtOpen, 'commit', '-qm', 'wip')

  // Inspect without retiring
  const reportRaw = execFileSync(process.execPath, [
    BRANCH_LANDED, '--fast', '--json',
    '--repo', mainRepo,
    '--config-dir', configDir,
    '--dev-worktree-dir', devWorktreeDir,
  ], { encoding: 'utf8' })
  const report = JSON.parse(reportRaw)
  const byBranch = Object.fromEntries(report.rows.map(r => [r.branch, r]))

  assert.equal(byBranch['feat/clean'].checkoutStatus, 'retirable')
  assert.equal(byBranch['feat/clean'].branchRetained, true)
  assert.equal(byBranch['feat/dirty'].checkoutStatus, 'held-dirty')
  assert.match(byBranch['feat/dirty'].holdReason, /untracked-notes\.md/)
  assert.equal(byBranch['feat/bound'].checkoutStatus, 'held-dependency')
  assert.match(byBranch['feat/bound'].holdReason, /live-proj/)
  assert.equal(byBranch['feat/preview'].checkoutStatus, 'held-dependency')
  assert.match(byBranch['feat/preview'].holdReason, /preview-server PID/)
  assert.equal(byBranch['feat/open'].checkoutStatus, 'held-unmerged')

  // Negative control: primary checkout (main) is never listed for retirement
  const landed = await inspectLandedWorktrees(mainRepo, {
    dependencyCheckOptions: { configDir, mounts: [] },
    devWorktreeBaseDir: devWorktreeDir,
  })
  assert.equal(landed.some(item => item.realPath === mainRepo), false)

  // Retire with --keep-branch first on feat/clean? Test default delete-branch AND --keep-branch!
  // Create a second clean merged worktree to test --keep-branch separately.
  const wtKeep = path.join(shelf, 'feat-keep-branch')
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat/keep-branch', wtKeep)

  const keepOut = JSON.parse(execFileSync(process.execPath, [
    BRANCH_LANDED, '--fast', '--retire', '--keep-branch', '--json',
    '--repo', mainRepo,
    '--config-dir', configDir,
    '--dev-worktree-dir', devWorktreeDir,
    'feat/keep-branch',
  ], { encoding: 'utf8' }))
  assert.equal(keepOut.rows[0].checkoutStatus, 'retired')
  assert.equal(keepOut.rows[0].branchRetained, true)
  assert.equal(existsSync(wtKeep), false)
  assert.ok(git(mainRepo, 'show-ref', '--verify', 'refs/heads/feat/keep-branch'))

  // Retire all: removes feat/clean AND deletes its merged branch, leaves dirty/bound/preview/open untouched
  const retireOut = JSON.parse(execFileSync(process.execPath, [
    BRANCH_LANDED, '--fast', '--retire', '--json',
    '--repo', mainRepo,
    '--config-dir', configDir,
    '--dev-worktree-dir', devWorktreeDir,
  ], { encoding: 'utf8' }))
  const retiredByBranch = Object.fromEntries(retireOut.rows.map(r => [r.branch, r]))
  assert.equal(retiredByBranch['feat/clean'].checkoutStatus, 'retired')
  assert.equal(retiredByBranch['feat/clean'].branchRetained, false)
  assert.equal(existsSync(wtClean), false)
  assert.throws(() => git(mainRepo, 'show-ref', '--verify', 'refs/heads/feat/clean'))
  assert.equal(existsSync(wtDirty), true)
  assert.equal(existsSync(wtBound), true)
  assert.equal(existsSync(wtPreview), true)
  assert.equal(existsSync(wtOpen), true)
  // Also confirm root still exists
  assert.ok(existsSync(root))
})

test('post-checkout stamps tlda-owner.json and post-merge reports landed worktrees on main only (report-only)', t => {
  const { root, mainRepo, shelf, configDir } = makeRepo(t)
  const hooksDir = path.join(mainRepo, '.git', 'hooks')
  mkdirSync(hooksDir, { recursive: true })
  git(mainRepo, 'config', 'core.hooksPath', hooksDir)

  // Install post-checkout & post-merge hooks + link bin/ and shared/ so post-merge invokes branch-landed.mjs.
  copyFileSync(path.join(REPO, 'bin', 'git-hooks', 'post-checkout'), path.join(hooksDir, 'post-checkout'))
  copyFileSync(path.join(REPO, 'bin', 'git-hooks', 'post-merge'), path.join(hooksDir, 'post-merge'))
  mkdirSync(path.join(mainRepo, 'bin'), { recursive: true })
  mkdirSync(path.join(mainRepo, 'shared'), { recursive: true })
  copyFileSync(path.join(REPO, 'bin', 'branch-landed.mjs'), path.join(mainRepo, 'bin', 'branch-landed.mjs'))
  copyFileSync(path.join(REPO, 'shared', 'worktree-retirement.mjs'), path.join(mainRepo, 'shared', 'worktree-retirement.mjs'))
  copyFileSync(path.join(REPO, 'shared', 'checkout-dependency-check.mjs'), path.join(mainRepo, 'shared', 'checkout-dependency-check.mjs'))

  // Create worktree under HOME/worktrees so post-checkout succeeds and stamps owner metadata.
  const wt = path.join(shelf, 'owner-check')
  const add = spawnSync('git', ['-C', mainRepo, 'worktree', 'add', '-q', '-b', 'feat/owner-check', wt], {
    env: { ...process.env, HOME: root, FLEET_NAME: 'guard-tester', FLEET_ID: 'fleet:test1234', TLDA_CONFIG_DIR: configDir },
    encoding: 'utf8',
  })
  assert.equal(add.status, 0, add.stderr)
  const meta = readWorktreeOwnerMetadata(wt)
  assert.equal(meta?.owner, 'guard-tester')
  assert.equal(meta?.fleetId, 'fleet:test1234')
  assert.equal(meta?.branch, 'feat/owner-check')
  assert.match(meta?.closeCondition || '', /retire after branch lands on main/)

  // Commit in worktree and merge onto main -> post-merge prints retirement report and does NOT delete worktree
  writeFileSync(path.join(wt, 'change.txt'), 'ok\n')
  git(wt, 'add', 'change.txt')
  git(wt, 'commit', '-qm', 'feature change')
  const merge = spawnSync('git', ['-C', mainRepo, 'merge', '--ff-only', 'feat/owner-check'], {
    env: { ...process.env, HOME: root, TLDA_CONFIG_DIR: configDir },
    encoding: 'utf8',
  })
  assert.equal(merge.status, 0, merge.stderr)
  assert.match(merge.stderr, /Landed feature worktrees on disk/)
  assert.match(merge.stderr, /feat\/owner-check/)
  assert.match(merge.stderr, /guard-tester/)
  assert.equal(existsSync(wt), true, 'post-merge must stay report-only and never auto-delete')

  // Negative control: merging onto a non-main branch stays silent
  git(mainRepo, 'checkout', '-qb', 'other-branch')
  const hookNonMain = spawnSync('git', ['-C', mainRepo, 'hook', 'run', 'post-merge', '--', '0'], {
    env: { ...process.env, HOME: root, TLDA_CONFIG_DIR: configDir },
    encoding: 'utf8',
  })
  assert.equal(hookNonMain.status, 0)
  assert.equal(hookNonMain.stderr.includes('Landed feature worktrees'), false)

  // Verify the metadata file sits inside the worktree's own gitdir and disappears on worktree remove
  const ptr = readFileSync(path.join(wt, '.git'), 'utf8').match(/gitdir:\s*(.+)/)[1].trim()
  const ownerFile = path.join(path.resolve(wt, ptr), 'tlda-owner.json')
  assert.equal(existsSync(ownerFile), true)
  git(mainRepo, 'worktree', 'remove', wt)
  assert.equal(existsSync(ownerFile), false, 'git worktree remove cleans up tlda-owner.json automatically')
})
