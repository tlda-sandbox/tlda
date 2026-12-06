/**
 * App feature worktree retirement reporting and safe cleanup after landing.
 *
 * Reuses `shared/checkout-dependency-check.mjs` so no worktree with a live
 * binding, file-level `.git` dependency, alternate, external worktree, or live
 * `tlda-dev serve` preview PID can ever be retired silently.
 *
 * Also reads lightweight `<worktree-git-dir>/tlda-owner.json` metadata stamped
 * by `bin/git-hooks/post-checkout` when a linked worktree is created (Git
 * removes `<worktree-git-dir>` automatically on `git worktree remove`, so there
 * is no external registry to drift).
 */

import { execFile as execFileCb } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  checkCheckoutDependencies,
  isWithinPath,
  parseGitPointerFile,
  realOrResolved,
} from './checkout-dependency-check.mjs'

const execFileP = promisify(execFileCb)

async function git(repoDir, args, { execFile = execFileP } = {}) {
  const { stdout } = await execFile('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 32 * 1024 * 1024,
  })
  return stdout
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function readWorktreeOwnerMetadata(worktreePath) {
  const ptr = parseGitPointerFile(worktreePath)
  if (!ptr || (ptr.kind !== 'file' && ptr.kind !== 'dir') || !ptr.gitDir) return null
  const file = path.join(ptr.gitDir, 'tlda-owner.json')
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Inspect `~/.config/tlda/dev-worktree/<key>/manifest.json` + pidfiles to find
 * any running preview/sandbox server or daemon anchored to `worktreePath`.
 */
export function activePreviewPidsForWorktree(worktreePath, {
  devWorktreeBaseDir = path.join(os.homedir(), '.config', 'tlda', 'dev-worktree'),
  isAlive = isPidAlive,
} = {}) {
  const realWt = realOrResolved(worktreePath)
  if (!devWorktreeBaseDir || !existsSync(devWorktreeBaseDir)) return []
  let entries = []
  try {
    entries = readdirSync(devWorktreeBaseDir, { withFileTypes: true })
  } catch {
    return []
  }
  const active = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = path.join(devWorktreeBaseDir, entry.name)
    let manifest
    try {
      manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
    } catch {
      continue
    }
    if (!manifest?.worktreeDir) continue
    const realManifestWt = realOrResolved(manifest.worktreeDir)
    if (!isWithinPath(realWt, realManifestWt) && !isWithinPath(realManifestWt, realWt)) continue
    for (const [role, file] of [['preview-server', 'server.pid'], ['sandbox-daemon', 'daemon.pid']]) {
      const pidPath = path.join(dir, file)
      if (!existsSync(pidPath)) continue
      try {
        const pid = parseInt(readFileSync(pidPath, 'utf8').trim(), 10)
        if (isAlive(pid)) {
          active.push({ role, pid, key: entry.name, port: manifest.port || null, worktreeDir: manifest.worktreeDir })
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    }
  }
  return active
}

/**
 * Parse `git worktree list --porcelain` for `repoDir`, marking the primary
 * checkout (`isPrimary: true`) and attaching any stamped `tlda-owner.json`.
 */
export async function listGitWorktrees(repoDir, { execFile = execFileP } = {}) {
  const out = await git(repoDir, ['worktree', 'list', '--porcelain'], { execFile })
  const commonRaw = (await git(repoDir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { execFile })).trim()
  const primaryRoot = realOrResolved(path.dirname(commonRaw))

  const blocks = out.trim().split(/\n\s*\n/).filter(Boolean)
  const worktrees = []
  for (const block of blocks) {
    const wt = {
      path: null,
      realPath: null,
      head: null,
      branch: null,
      detached: false,
      bare: false,
      locked: false,
      lockReason: null,
      prunable: false,
      pruneReason: null,
      isPrimary: false,
      ownerMeta: null,
    }
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) {
        wt.path = line.slice('worktree '.length).trim()
        wt.realPath = realOrResolved(wt.path)
      } else if (line.startsWith('HEAD ')) {
        wt.head = line.slice('HEAD '.length).trim()
      } else if (line.startsWith('branch refs/heads/')) {
        wt.branch = line.slice('branch refs/heads/'.length).trim()
      } else if (line === 'detached') {
        wt.detached = true
      } else if (line === 'bare') {
        wt.bare = true
      } else if (line === 'locked' || line.startsWith('locked ')) {
        wt.locked = true
        wt.lockReason = line.slice('locked'.length).trim() || 'locked'
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        wt.prunable = true
        wt.pruneReason = line.slice('prunable'.length).trim() || 'prunable'
      }
    }
    if (!wt.path) continue
    wt.isPrimary = wt.realPath === primaryRoot
    if (!wt.isPrimary && existsSync(wt.path)) {
      wt.ownerMeta = readWorktreeOwnerMetadata(wt.path)
    }
    worktrees.push(wt)
  }
  return worktrees
}

/**
 * Evaluate the on-disk retirement status of a single linked worktree.
 */
export async function evaluateWorktreeRetirement(wt, {
  repoDir,
  trunk = 'main',
  landedState,
  dependencyCheckOptions = {},
  devWorktreeBaseDir = path.join(os.homedir(), '.config', 'tlda', 'dev-worktree'),
  skipDependencyCheck = false,
  execFile = execFileP,
  isAlive = isPidAlive,
} = {}) {
  const base = {
    path: wt.path,
    realPath: wt.realPath,
    branch: wt.branch,
    detached: wt.detached,
    head: wt.head,
    branchRetained: Boolean(wt.branch),
    landedState,
    owner: wt.ownerMeta?.owner || null,
    fleetId: wt.ownerMeta?.fleetId || null,
    closeCondition: wt.ownerMeta?.closeCondition || null,
    dirtyEntries: [],
    dependencies: [],
    unresolved: [],
  }

  if (wt.isPrimary) {
    return { ...base, checkoutStatus: 'primary', holdReason: null }
  }
  if (!existsSync(wt.path) || wt.prunable) {
    return {
      ...base,
      checkoutStatus: 'missing-prunable',
      holdReason: wt.pruneReason || 'worktree directory is missing on disk (prunable)',
    }
  }
  if (wt.locked) {
    return {
      ...base,
      checkoutStatus: 'held-locked',
      holdReason: `worktree is locked (${wt.lockReason || 'git worktree lock'})`,
    }
  }

  const landed = landedState === 'merged' || landedState === 'empty' || landedState === 'landed'
  if (!landed) {
    return {
      ...base,
      checkoutStatus: 'held-unmerged',
      holdReason: `branch is ${landedState || 'unmerged'} relative to ${trunk}`,
    }
  }

  // Check local edits (tracked, staged, and untracked).
  let statusOut = ''
  try {
    statusOut = await git(wt.path, ['status', '--porcelain', '--untracked-files=all'], { execFile })
  } catch (error) {
    return {
      ...base,
      checkoutStatus: 'held-dependency',
      unresolved: [`git status failed in ${wt.path}: ${String(error?.stderr || error.message).trim()}`],
      holdReason: `cannot inspect local edits in ${wt.path}: ${String(error?.stderr || error.message).trim()}`,
    }
  }
  const dirtyEntries = statusOut.split('\n').map(l => l.trimEnd()).filter(Boolean)

  // Check active preview/sandbox processes anchored to this worktree.
  const previewPids = activePreviewPidsForWorktree(wt.path, { devWorktreeBaseDir, isAlive })
  const dependencies = previewPids.map(p => `active ${p.role} PID ${p.pid} (key ${p.key}${p.port ? `, port ${p.port}` : ''})`)
  const unresolved = []

  // Reuse the Fix 4 live-binding / external-worktree / alternates pre-check.
  if (!skipDependencyCheck) {
    const depReport = await checkCheckoutDependencies([wt.path], {
      ...dependencyCheckOptions,
      execFile,
    })
    for (const err of depReport.bindingErrors) unresolved.push(`binding source error: ${err.detail}`)
    for (const err of depReport.unresolvedBindings) unresolved.push(`unresolved binding "${err.project}" (${err.sourceDir}): ${err.detail}`)
    const row = depReport.targets[0]
    if (row) {
      for (const h of row.holds) dependencies.push(`[${h.kind}] ${h.detail}`)
      for (const u of row.unresolved) unresolved.push(u)
    }
  }

  if (dependencies.length > 0 || unresolved.length > 0) {
    const reasons = [...dependencies, ...unresolved]
    return {
      ...base,
      dirtyEntries,
      dependencies,
      unresolved,
      checkoutStatus: 'held-dependency',
      holdReason: reasons.join('; '),
    }
  }

  if (dirtyEntries.length > 0) {
    const sample = dirtyEntries.slice(0, 5).map(l => l.trim()).join(', ')
    const suffix = dirtyEntries.length > 5 ? `, … (+${dirtyEntries.length - 5} more)` : ''
    return {
      ...base,
      dirtyEntries,
      checkoutStatus: 'held-dirty',
      holdReason: `${dirtyEntries.length} local edit(s): ${sample}${suffix}`,
    }
  }

  if (landedState === 'landed') {
    return {
      ...base,
      checkoutStatus: 'retirable-non-ancestor',
      holdReason: `landed via patch-id (not an ancestor of ${trunk}); verify before removing`,
    }
  }

  return {
    ...base,
    checkoutStatus: 'retirable',
    holdReason: null,
  }
}

/**
 * Fast ancestor-only scan of all linked worktrees whose HEAD is already in
 * `trunk`. Used by `bin/git-hooks/post-merge` and `bin/branch-landed.mjs --fast`.
 */
export async function inspectLandedWorktrees(repoDir, {
  trunk = 'main',
  dependencyCheckOptions = {},
  devWorktreeBaseDir = path.join(os.homedir(), '.config', 'tlda', 'dev-worktree'),
  skipDependencyCheck = false,
  execFile = execFileP,
  isAlive = isPidAlive,
} = {}) {
  const worktrees = await listGitWorktrees(repoDir, { execFile })
  const linked = worktrees.filter(wt => !wt.isPrimary && !wt.bare)
  const results = []
  for (const wt of linked) {
    let landedState = 'open'
    if (wt.head) {
      const isAnc = await git(repoDir, ['merge-base', '--is-ancestor', wt.head, trunk], { execFile })
        .then(() => true, () => false)
      if (isAnc) landedState = 'merged'
    }
    if (landedState !== 'merged') continue
    results.push(await evaluateWorktreeRetirement(wt, {
      repoDir,
      trunk,
      landedState,
      dependencyCheckOptions,
      devWorktreeBaseDir,
      skipDependencyCheck,
      execFile,
      isAlive,
    }))
  }
  return results
}

/**
 * Safely retire one clean, dependency-free, ancestor-merged linked worktree
 * (and delete its ancestor-merged branch ref by default unless `keepBranch`).
 */
export async function retireLandedWorktree(wt, {
  repoDir,
  trunk = 'main',
  keepBranch = false,
  dependencyCheckOptions = {},
  devWorktreeBaseDir = path.join(os.homedir(), '.config', 'tlda', 'dev-worktree'),
  skipDependencyCheck = false,
  execFile = execFileP,
  isAlive = isPidAlive,
} = {}) {
  const isAnc = wt.head
    ? await git(repoDir, ['merge-base', '--is-ancestor', wt.head, trunk], { execFile }).then(() => true, () => false)
    : false
  const landedState = isAnc ? 'merged' : 'open'
  const fresh = await evaluateWorktreeRetirement(wt, {
    repoDir,
    trunk,
    landedState,
    dependencyCheckOptions,
    devWorktreeBaseDir,
    skipDependencyCheck,
    execFile,
    isAlive,
  })
  if (fresh.checkoutStatus !== 'retirable') {
    return {
      ok: false,
      path: wt.path,
      branch: wt.branch,
      checkoutStatus: fresh.checkoutStatus,
      holdReason: fresh.holdReason,
      worktreeRemoved: false,
      branchDeleted: false,
      branchRetained: Boolean(wt.branch),
    }
  }

  await git(repoDir, ['worktree', 'remove', wt.path], { execFile })

  let branchDeleted = false
  let branchRetained = Boolean(wt.branch)
  if (!keepBranch && wt.branch && wt.branch !== trunk) {
    const branchAnc = await git(repoDir, ['merge-base', '--is-ancestor', `refs/heads/${wt.branch}`, trunk], { execFile })
      .then(() => true, () => false)
    if (branchAnc) {
      await git(repoDir, ['branch', '-d', wt.branch], { execFile })
      branchDeleted = true
      branchRetained = false
    }
  }

  return {
    ok: true,
    path: wt.path,
    branch: wt.branch,
    checkoutStatus: 'retired',
    holdReason: null,
    worktreeRemoved: true,
    branchDeleted,
    branchRetained,
  }
}

export function formatPostMergeWorktreeReport(items, { trunk = 'main' } = {}) {
  if (!items.length) return ''
  const lines = [
    '',
    `  Landed feature worktrees on disk (${items.length}, already in ${trunk}):`,
  ]
  for (const item of items) {
    const branchLabel = item.branch ? `branch ${item.branch} (retained)` : '(detached HEAD)'
    const ownerLabel = item.owner ? ` [owner: ${item.owner}]` : ''
    if (item.checkoutStatus === 'retirable') {
      lines.push(`    retirable  ${item.path}  ${branchLabel}${ownerLabel}`)
      lines.push(`               retire: node bin/branch-landed.mjs --fast --retire ${item.branch || ''}`.trimEnd())
    } else {
      lines.push(`    ${item.checkoutStatus.padEnd(10)} ${item.path}  ${branchLabel}${ownerLabel}`)
      if (item.holdReason) lines.push(`               hold: ${item.holdReason}`)
    }
  }
  lines.push('')
  return lines.join('\n')
}
