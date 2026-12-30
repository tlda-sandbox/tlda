// Bounded expiry of old deployed release trees (e.g. `testing-releases/<sha>`).
//
// Matches the live invariants of `deploy/_utils/post-receive-deploy.sh`:
// - NEVER remove the release currently targeted by `currentLink`;
// - NEVER remove any release referenced by a live process command line;
// - Keep up to `keepRollback` newest unreferenced releases for rollback
//   (default 2: active + 2 recent rollbacks);
// - Remove older unreferenced releases safely (contained inside `releasesDir`,
//   using `git worktree remove --force` when backed by a deploy git dir).

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  existsSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

const execFileAsync = promisify(execFile)

export const DEFAULT_KEEP_ROLLBACK_RELEASES = 2

function isInside(root, candidate) {
  const rel = relative(root, candidate)
  return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function sizeOfDir(dir) {
  let total = 0
  const walk = (current) => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) walk(full)
      else {
        try {
          total += statSync(full).size
        } catch {
          // vanished mid-walk
        }
      }
    }
  }
  walk(dir)
  return total
}

async function readLiveProcessTable() {
  const { stdout } = await execFileAsync('ps', ['-Ao', 'pid,command'], {
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 16 * 1024 * 1024,
  })
  return stdout
}

function parseProcessRows(psText) {
  const rows = []
  for (const line of String(psText || '').split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(.*)$/)
    if (!match) continue
    rows.push({ pid: match[1], command: match[2] })
  }
  return rows
}

function resolveLiveReleaseName(currentLink, releasesDir) {
  if (!currentLink || !existsSync(currentLink)) return null
  let target
  try {
    const raw = lstatSync(currentLink).isSymbolicLink() ? readlinkSync(currentLink) : currentLink
    target = isAbsolute(raw) ? raw : resolve(join(currentLink, '..'), raw)
    if (existsSync(target)) target = realpathSync(target)
  } catch {
    return null
  }
  const realReleases = existsSync(releasesDir) ? realpathSync(releasesDir) : resolve(releasesDir)
  const rel = relative(realReleases, target)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.split(sep)[0] || null
}

function findProcessHolders(rows, candidatePrefixes) {
  const pids = []
  for (const row of rows) {
    if (candidatePrefixes.some(prefix => row.command.includes(prefix))) {
      pids.push(row.pid)
    }
  }
  return pids
}

/**
 * Compute which release directories under `releasesDir` should be kept and
 * which may be expired. Does not mutate disk.
 */
export async function planReleaseExpiry({
  releasesDir,
  currentLink = null,
  keepRollback = DEFAULT_KEEP_ROLLBACK_RELEASES,
  psSnapshot = null,
} = {}) {
  if (!releasesDir) throw new Error('planReleaseExpiry requires releasesDir')
  if (!existsSync(releasesDir)) {
    return { kept: [], removable: [], liveRelease: null }
  }
  const st = lstatSync(releasesDir)
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`releasesDir ${releasesDir} must be a real directory`)
  }
  const keepCount = Math.max(0, Math.floor(Number(keepRollback)))
  if (!Number.isFinite(keepCount)) {
    throw new Error(`keepRollback must be a non-negative integer (got ${JSON.stringify(keepRollback)})`)
  }

  // If currentLink was given, refuse to proceed when its target cannot be
  // read: never risk deleting the live release blindly.
  if (currentLink && !existsSync(currentLink)) {
    throw new Error(`currentLink ${currentLink} does not exist; refusing release expiry`)
  }
  const liveRelease = currentLink ? resolveLiveReleaseName(currentLink, releasesDir) : null
  const realReleases = realpathSync(releasesDir)

  const psText = psSnapshot !== null && psSnapshot !== undefined ? String(psSnapshot) : await readLiveProcessTable()
  const processRows = parseProcessRows(psText)

  const dirs = readdirSync(releasesDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
    .map(entry => {
      const full = join(releasesDir, entry.name)
      const stat = lstatSync(full)
      return { name: entry.name, path: full, mtimeMs: stat.mtimeMs }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs) // newest first

  const kept = []
  const removable = []
  let rollbackKept = 0

  for (const dir of dirs) {
    if (liveRelease && dir.name === liveRelease) {
      kept.push({ ...dir, why: 'active current release' })
      continue
    }
    const prefixes = [...new Set([
      `${resolve(releasesDir, dir.name)}${sep}`,
      `${join(realReleases, dir.name)}${sep}`,
    ])]
    const holders = findProcessHolders(processRows, prefixes)
    if (holders.length > 0) {
      kept.push({ ...dir, holders, why: `referenced by live pid(s) ${holders.join(' ')}` })
      continue
    }
    if (rollbackKept < keepCount) {
      rollbackKept++
      kept.push({ ...dir, why: `retained rollback release (${rollbackKept}/${keepCount})` })
      continue
    }
    removable.push({
      ...dir,
      bytes: sizeOfDir(dir.path),
      why: `unreferenced release beyond rollback retention (keeping active + ${keepCount})`,
    })
  }

  return { kept, removable, liveRelease }
}

async function defaultRemoveWorktree(deployGitDir, releasePath) {
  const env = { ...process.env }
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_QUARANTINE_PATH',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  ]) {
    delete env[key]
  }
  await execFileAsync('git', ['--git-dir', deployGitDir, 'worktree', 'remove', '--force', releasePath], {
    env,
    timeout: 30_000,
  })
}

/**
 * Plan and optionally apply release expiry.
 */
export async function expireReleases({
  releasesDir,
  currentLink = null,
  keepRollback = DEFAULT_KEEP_ROLLBACK_RELEASES,
  psSnapshot = null,
  apply = false,
  deployGitDir = null,
  removeWorktree = defaultRemoveWorktree,
} = {}) {
  const plan = await planReleaseExpiry({ releasesDir, currentLink, keepRollback, psSnapshot })
  if (!apply) {
    return { ...plan, removed: [], failed: [] }
  }
  const realReleases = realpathSync(releasesDir)
  const removed = []
  const failed = []

  for (const entry of plan.removable) {
    try {
      const st = lstatSync(entry.path, { throwIfNoEntry: false })
      if (!st || !st.isDirectory() || st.isSymbolicLink()) continue
      const realTarget = realpathSync(entry.path)
      if (!isInside(realReleases, realTarget)) {
        throw new Error(`refusing ${entry.path}: resolves outside ${realReleases}`)
      }
      // Recheck currentLink immediately before removing.
      if (currentLink) {
        const nowLive = resolveLiveReleaseName(currentLink, releasesDir)
        if (nowLive === entry.name) continue
      }
      if (deployGitDir && existsSync(join(entry.path, '.git'))) {
        await removeWorktree(deployGitDir, entry.path)
      } else {
        rmSync(entry.path, { recursive: true, force: true })
      }
      removed.push(entry)
    } catch (error) {
      failed.push({ ...entry, error: error?.message || String(error) })
    }
  }

  return { ...plan, removed, failed }
}
