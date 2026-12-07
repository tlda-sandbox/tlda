// Safe, async maintenance for per-project `.source-lifecycle/git` bare repos.
//
// Why this exists:
// 1. Every `tlda project link` pushes `refs/tlda/history-seeds/<daemon>/<sha>`
//    (both the filtered shadow-history seed and the unfiltered negotiation
//    prime). Once shadow history is adopted into `shadow-repo` AND the first
//    proposal lands on `refs/tlda/source/<project>` (which carries the
//    unfiltered branch commit as its parent / `Tlda-Build-Tree`), those seed
//    refs are never read again — and the filtered seed's objects sit stranded
//    in a separate packfile forever.
// 2. Every push writes a new `refs/tlda/proposals/<daemon>/<branch>/<sha>` ref
//    and a new packfile via `git-receive-pack`. Without periodic ref pruning
//    and repacking, superseded proposal refs accumulate by the hundreds and
//    duplicate multi-hundred-MB packfiles stay on disk indefinitely.
//
// Safety invariants:
// - NEVER touches `refs/tlda/source/*`, `refs/tlda/applied/*`,
//   `refs/tlda/built/*`, `refs/tlda/mirrored/*`, `shadow-repo`, `output/`, or
//   annotations.
// - On an active project, deletes `refs/tlda/history-seeds/*` ONLY when BOTH
//   shadow history is already adopted AND `refs/tlda/source/<project>` exists
//   (so the first proposal still negotiates against the prime before acceptance,
//   and subsequent proposals negotiate against `refs/tlda/source/<project>`).
// - On an active project, deletes `refs/tlda/proposals/*` ONLY when strictly an
//   ancestor of `refs/tlda/source/<project>` (`sha !== sourceHead`), and NEVER
//   when `sha` is in `protectedRevisions` (active/queued builds or live scope
//   heads). Keeping the current `sourceHead`'s proposal ref costs 0 bytes and
//   keeps `source-proposal-admit` retries / `forceRebuild` intact.
// - On an archived / completedBook project (with zero active/queued builds),
//   deletes all non-protected `refs/tlda/history-seeds/*` and
//   `refs/tlda/proposals/*`.
// - Online repacking defaults to `pruneExpire = '1.hour.ago'` with
//   `git -c pack.threads=1 repack -A -d -q --unpack-unreachable=<expire>` +
//   `git prune --expire=<expire>`, so concurrent `git-receive-pack` or
//   `acceptRevision` writes cannot lose newly written objects.
// - All git and filesystem calls are asynchronous (zero event-loop blocking)
//   and serialized per `gitDir`.

import { spawn } from 'node:child_process'
import { access, readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { encodeRefComponent } from './source-git-store.mjs'

export const DEFAULT_ONLINE_PRUNE_EXPIRE = '1.hour.ago'
export const DEFAULT_REPACK_PACK_THRESHOLD = 4
export const DEFAULT_REPACK_BYTES_THRESHOLD = 50 * 1024 * 1024
const BIG_PACK_BYTES = 100 * 1024 * 1024

const maintenanceQueues = new Map()

function runGitAsync(gitDir, args, { timeoutMs = 300000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', ['--git-dir', gitDir, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout = []
    const stderr = []
    let settled = false
    let timer = null
    const finish = (err, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (err) reject(err)
      else resolvePromise(value)
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        child.kill('SIGTERM')
        finish(new Error(`git ${args.join(' ')} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
    }
    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    child.on('error', err => finish(err))
    child.on('close', code => {
      const out = Buffer.concat(stdout).toString('utf8')
      const err = Buffer.concat(stderr).toString('utf8')
      if (code === 0) finish(null, { stdout: out, stderr: err })
      else finish(Object.assign(new Error(err.trim() || `git ${args.join(' ')} exited ${code}`), { code, stdout: out, stderr: err }))
    })
  })
}

async function pathExists(target) {
  try {
    await access(target)
    return true
  } catch {
    /* missing path is treated as absent */
    return false
  }
}

async function isAncestor(gitDir, ancestor, descendant) {
  try {
    await runGitAsync(gitDir, ['merge-base', '--is-ancestor', ancestor, descendant], { timeoutMs: 30000 })
    return true
  } catch {
    /* non-zero exit from merge-base --is-ancestor means not an ancestor */
    return false
  }
}

/**
 * List all `refs/tlda/` refs in `gitDir`.
 */
export async function listSourceGitRefs(gitDir) {
  const { stdout } = await runGitAsync(gitDir, [
    'for-each-ref', '--format=%(refname) %(objectname)', 'refs/tlda/',
  ], { timeoutMs: 30000 })
  return stdout
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      const space = line.lastIndexOf(' ')
      if (space <= 0) return null
      return { ref: line.slice(0, space), sha: line.slice(space + 1) }
    })
    .filter(Boolean)
}

/**
 * Measure `.pack` files currently stored in `gitDir/objects/pack`.
 */
export async function measurePackFiles(gitDir) {
  const packDir = join(gitDir, 'objects', 'pack')
  let entries
  try {
    entries = await readdir(packDir)
  } catch {
    /* absent pack directory means zero packs */
    return { packCount: 0, bigPackCount: 0, packBytes: 0 }
  }
  let packCount = 0
  let bigPackCount = 0
  let packBytes = 0
  for (const name of entries) {
    if (!name.endsWith('.pack')) continue
    try {
      const info = await stat(join(packDir, name))
      packCount += 1
      packBytes += info.size
      if (info.size >= BIG_PACK_BYTES) bigPackCount += 1
    } catch {
      /* pack file vanished mid-scan (e.g. concurrent repack) */
    }
  }
  return { packCount, bigPackCount, packBytes }
}

async function measureDiskUsageForRefs(gitDir, refs) {
  if (!refs.length) return 0
  const { stdout } = await runGitAsync(
    gitDir,
    ['rev-list', '--disk-usage', '--objects', ...refs],
    { timeoutMs: 120000 },
  )
  const parsed = Number(stdout.trim())
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Inspect a project's `.source-lifecycle/git` bare repository and compute the
 * exact set of stale `refs/tlda/history-seeds/*` and `refs/tlda/proposals/*`
 * refs that are safe to delete, plus whether repacking is warranted.
 */
export async function inspectSourceGitPrunePlan({
  gitDir,
  project,
  archived = false,
  shadowAdopted = false,
  protectedRevisions = new Set(),
  forceRepack = false,
  estimateReclaimBytes = false,
  minRepackPackCount = DEFAULT_REPACK_PACK_THRESHOLD,
  minRepackBytes = DEFAULT_REPACK_BYTES_THRESHOLD,
}) {
  if (!gitDir || !project) throw new Error('inspectSourceGitPrunePlan requires gitDir and project')
  const protectedSet = protectedRevisions instanceof Set
    ? protectedRevisions
    : new Set(protectedRevisions || [])

  if (!(await pathExists(join(gitDir, 'HEAD')))) {
    return {
      exists: false,
      project,
      gitDir,
      sourceHead: null,
      seedRefCount: 0,
      proposalRefCount: 0,
      deleteRefs: [],
      deleteSeedRefs: [],
      deleteProposalRefs: [],
      keptRefs: [],
      packCount: 0,
      bigPackCount: 0,
      packBytes: 0,
      shouldRepack: false,
      estimatedReclaimableBytes: 0,
      estimatedDuplicatePackBytes: 0,
      estimatedExclusivePrunedBytes: 0,
    }
  }

  const [refs, packs] = await Promise.all([
    listSourceGitRefs(gitDir),
    measurePackFiles(gitDir),
  ])

  const sourceRefName = `refs/tlda/source/${encodeRefComponent(project)}`
  const sourceEntry = refs.find(entry => entry.ref === sourceRefName) || null
  const sourceHead = sourceEntry?.sha || null

  const seedRefs = refs.filter(entry => entry.ref.startsWith('refs/tlda/history-seeds/'))
  const proposalRefs = refs.filter(entry => entry.ref.startsWith('refs/tlda/proposals/'))

  const deleteSeedRefs = []
  const deleteProposalRefs = []
  const deleteRefNames = new Set()

  const canPruneSeeds = archived || (shadowAdopted && Boolean(sourceHead))
  if (canPruneSeeds) {
    for (const entry of seedRefs) {
      if (protectedSet.has(entry.sha)) continue
      deleteSeedRefs.push(entry)
      deleteRefNames.add(entry.ref)
    }
  }

  for (const entry of proposalRefs) {
    if (protectedSet.has(entry.sha)) continue
    if (archived) {
      deleteProposalRefs.push(entry)
      deleteRefNames.add(entry.ref)
      continue
    }
    // Active project: never delete the proposal ref matching the current
    // accepted head (keeps admission retry / rebuild lookup intact at 0 bytes),
    // and only delete proposals strictly superseded by the accepted head.
    if (!sourceHead || entry.sha === sourceHead) continue
    if (await isAncestor(gitDir, entry.sha, sourceHead)) {
      deleteProposalRefs.push(entry)
      deleteRefNames.add(entry.ref)
    }
  }

  const deleteRefs = [...deleteSeedRefs, ...deleteProposalRefs]
  const keptRefs = refs.filter(entry => !deleteRefNames.has(entry.ref))

  const hasDuplicateBigPacks = packs.packCount >= 2 && packs.packBytes >= minRepackBytes
  const hasManyPacks = packs.packCount >= minRepackPackCount
  const shouldRepack = deleteRefs.length > 0
    || hasDuplicateBigPacks
    || hasManyPacks
    || (forceRepack && (packs.packCount > 1 || (packs.packBytes > 0 && keptRefs.length === 0)))

  let estimatedReclaimableBytes = 0
  let estimatedDuplicatePackBytes = 0
  let estimatedExclusivePrunedBytes = 0
  if (estimateReclaimBytes && packs.packBytes > 0) {
    const allRepoRefsOut = (await runGitAsync(gitDir, ['for-each-ref', '--format=%(refname)'], { timeoutMs: 30000 })).stdout
    const allRepoRefs = allRepoRefsOut.split('\n').map(line => line.trim()).filter(Boolean)
    const keptRepoRefs = allRepoRefs.filter(refName => !deleteRefNames.has(refName))
    const allReachable = allRepoRefs.length ? await measureDiskUsageForRefs(gitDir, ['--all']) : 0
    const keptReachable = keptRepoRefs.length
      ? (keptRepoRefs.length === allRepoRefs.length ? allReachable : await measureDiskUsageForRefs(gitDir, keptRepoRefs))
      : 0
    estimatedDuplicatePackBytes = Math.max(0, packs.packBytes - allReachable)
    estimatedExclusivePrunedBytes = Math.max(0, allReachable - keptReachable)
    estimatedReclaimableBytes = Math.max(0, packs.packBytes - keptReachable)
  }

  return {
    exists: true,
    project,
    gitDir,
    sourceHead,
    seedRefCount: seedRefs.length,
    proposalRefCount: proposalRefs.length,
    deleteRefs,
    deleteSeedRefs,
    deleteProposalRefs,
    keptRefs,
    ...packs,
    shouldRepack,
    estimatedReclaimableBytes,
    estimatedDuplicatePackBytes,
    estimatedExclusivePrunedBytes,
  }
}

async function deleteRefCas(gitDir, ref, expectedSha) {
  try {
    await runGitAsync(gitDir, ['update-ref', '-d', ref, expectedSha], { timeoutMs: 15000 })
    return true
  } catch {
    /* ref already deleted or moved concurrently; leave untouched */
    return false
  }
}

async function repackAndPrune(gitDir, pruneExpire) {
  if (pruneExpire === 'now') {
    await runGitAsync(gitDir, ['-c', 'pack.threads=1', 'repack', '-a', '-d', '-q'], { timeoutMs: 600000 })
    await runGitAsync(gitDir, ['prune', '--expire=now'], { timeoutMs: 300000 })
  } else {
    await runGitAsync(
      gitDir,
      ['-c', 'pack.threads=1', 'repack', '-A', '-d', '-q', `--unpack-unreachable=${pruneExpire}`],
      { timeoutMs: 600000 },
    )
    await runGitAsync(gitDir, ['prune', `--expire=${pruneExpire}`], { timeoutMs: 300000 })
  }
}

/**
 * Serialize async maintenance operations per normalized `gitDir` so concurrent
 * triggers on the same `.source-lifecycle/git` never overlap `git repack`.
 */
export function serializeSourceGitMaintenance(gitDir, operation) {
  const key = resolve(gitDir)
  const previous = maintenanceQueues.get(key) || Promise.resolve()
  const next = previous.then(operation, operation)
  const clear = () => {
    if (maintenanceQueues.get(key) === tracked) maintenanceQueues.delete(key)
  }
  const tracked = next.then(clear, clear)
  maintenanceQueues.set(key, tracked)
  return next
}

/**
 * Await any in-flight maintenance queued for `gitDir` (useful in tests and
 * graceful shutdown).
 */
export async function waitForSourceGitMaintenance(gitDir) {
  if (!gitDir) {
    await Promise.allSettled([...maintenanceQueues.values()])
    return
  }
  const pending = maintenanceQueues.get(resolve(gitDir))
  if (pending) await pending.catch(() => {
    /* caller is only waiting for queue drain; errors were already handled by the operation */
  })
}

/**
 * Prune stale `refs/tlda/history-seeds/*` and superseded `refs/tlda/proposals/*`
 * refs and optionally repack `.source-lifecycle/git`.
 */
export async function pruneAndRepackSourceGit({
  gitDir,
  project,
  archived = false,
  shadowAdopted = false,
  protectedRevisions = new Set(),
  pruneExpire = DEFAULT_ONLINE_PRUNE_EXPIRE,
  dryRun = false,
  forceRepack = false,
  estimateReclaimBytes = dryRun,
  minRepackPackCount = DEFAULT_REPACK_PACK_THRESHOLD,
  minRepackBytes = DEFAULT_REPACK_BYTES_THRESHOLD,
  log = null,
}) {
  if (dryRun) {
    const plan = await inspectSourceGitPrunePlan({
      gitDir,
      project,
      archived,
      shadowAdopted,
      protectedRevisions,
      forceRepack,
      estimateReclaimBytes,
      minRepackPackCount,
      minRepackBytes,
    })
    return {
      ...plan,
      dryRun: true,
      deletedRefs: [],
      repacked: false,
      bytesBefore: plan.packBytes,
      bytesAfter: plan.packBytes,
      reclaimedBytes: 0,
    }
  }

  return serializeSourceGitMaintenance(gitDir, async () => {
    try {
      const plan = await inspectSourceGitPrunePlan({
        gitDir,
        project,
        archived,
        shadowAdopted,
        protectedRevisions,
        forceRepack,
        estimateReclaimBytes: false,
        minRepackPackCount,
        minRepackBytes,
      })
      if (!plan.exists) {
        return {
          ...plan,
          dryRun: false,
          deletedRefs: [],
          repacked: false,
          bytesBefore: 0,
          bytesAfter: 0,
          reclaimedBytes: 0,
        }
      }

      const deletedRefs = []
      for (const entry of plan.deleteRefs) {
        if (await deleteRefCas(gitDir, entry.ref, entry.sha)) {
          deletedRefs.push(entry)
        }
      }

      let repacked = false
      if (plan.shouldRepack) {
        await repackAndPrune(gitDir, pruneExpire)
        repacked = true
      }

      const after = repacked ? await measurePackFiles(gitDir) : {
        packCount: plan.packCount,
        bigPackCount: plan.bigPackCount,
        packBytes: plan.packBytes,
      }
      const reclaimedBytes = Math.max(0, plan.packBytes - after.packBytes)

      if ((deletedRefs.length > 0 || repacked) && log) {
        const beforeMb = (plan.packBytes / (1024 * 1024)).toFixed(1)
        const afterMb = (after.packBytes / (1024 * 1024)).toFixed(1)
        log(`[source-git] ${project}: pruned ${deletedRefs.length} stale ref(s)${repacked ? `, repacked (${beforeMb} -> ${afterMb} MiB, expire=${pruneExpire})` : ''}`)
      }

      return {
        ...plan,
        dryRun: false,
        deletedRefs,
        repacked,
        bytesBefore: plan.packBytes,
        bytesAfter: after.packBytes,
        packCountAfter: after.packCount,
        reclaimedBytes,
      }
    } catch (error) {
      // A project deleted (or a test temp directory removed) while background
      // maintenance was queued or running is not an error.
      if (!(await pathExists(join(gitDir, 'HEAD')))) {
        return {
          exists: false,
          project,
          gitDir,
          dryRun: false,
          deletedRefs: [],
          repacked: false,
          bytesBefore: 0,
          bytesAfter: 0,
          reclaimedBytes: 0,
        }
      }
      throw error
    }
  })
}

/**
 * Prune stale refs right away (awaited, fast) and run any needed `git repack`
 * asynchronously in the background serialized per `gitDir`. Intended for
 * archive / `completeBook` routes so stale refs are gone immediately without
 * blocking the HTTP response on a multi-hundred-MB repack.
 */
export async function pruneSourceGitRefsAndScheduleRepack({
  gitDir,
  project,
  archived = false,
  shadowAdopted = false,
  protectedRevisions = new Set(),
  pruneExpire = DEFAULT_ONLINE_PRUNE_EXPIRE,
  forceRepack = false,
  log = message => console.log(message),
  onError = error => console.error(`[source-git] ${project}: background maintenance failed: ${error?.message || error}`),
}) {
  let deletedRefs = []
  let shouldRepack = false
  let bytesBefore = 0
  await serializeSourceGitMaintenance(gitDir, async () => {
    const plan = await inspectSourceGitPrunePlan({
      gitDir,
      project,
      archived,
      shadowAdopted,
      protectedRevisions,
      forceRepack,
    })
    if (!plan.exists) return
    bytesBefore = plan.packBytes
    for (const entry of plan.deleteRefs) {
      if (await deleteRefCas(gitDir, entry.ref, entry.sha)) {
        deletedRefs.push(entry)
      }
    }
    shouldRepack = plan.shouldRepack
  })

  if (shouldRepack) {
    void serializeSourceGitMaintenance(gitDir, async () => {
      if (!(await pathExists(join(gitDir, 'HEAD')))) return
      try {
        await repackAndPrune(gitDir, pruneExpire)
        const after = await measurePackFiles(gitDir)
        if (log) {
          const beforeMb = (bytesBefore / (1024 * 1024)).toFixed(1)
          const afterMb = (after.packBytes / (1024 * 1024)).toFixed(1)
          log(`[source-git] ${project}: pruned ${deletedRefs.length} stale ref(s), repacked (${beforeMb} -> ${afterMb} MiB, expire=${pruneExpire})`)
        }
      } catch (error) {
        if (!(await pathExists(join(gitDir, 'HEAD')))) return
        throw error
      }
    }).catch(error => {
      onError?.(error)
    })
  } else if (deletedRefs.length > 0 && log) {
    log(`[source-git] ${project}: pruned ${deletedRefs.length} stale ref(s)`)
  }

  return { deletedRefs, scheduledRepack: shouldRepack }
}

/**
 * Fire-and-forget post-publish maintenance hook: never blocks or fails the
 * caller, and serializes per `gitDir`.
 */
export function scheduleSourceGitMaintenance(options) {
  const { project = 'project', onError = error => console.error(`[source-git] ${project}: maintenance failed: ${error?.message || error}`) } = options || {}
  void pruneAndRepackSourceGit({
    log: message => console.log(message),
    ...options,
  }).catch(error => {
    onError?.(error)
  })
}
