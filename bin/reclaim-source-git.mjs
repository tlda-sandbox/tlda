#!/usr/bin/env node
// Dry-run-by-default maintenance CLI for per-project `.source-lifecycle/git`
// bare repositories.
//
// Prunes stale `refs/tlda/history-seeds/*` and superseded `refs/tlda/proposals/*`
// refs and repacks redundant/bloated packfiles while preserving every
// `refs/tlda/source/*`, `refs/tlda/applied/*`, `refs/tlda/built/*`,
// `refs/tlda/mirrored/*`, `shadow-repo`, compiled output, and annotation.
//
// Dry-run by default; pass `--apply` to delete stale refs and repack.
//
// Usage:
//   node bin/reclaim-source-git.mjs --projects <dir> [--project <name>] [--build-queue-db <path>] [--prune-expire 1.hour.ago] [--apply] [--list] [--json]

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { createSourceLifecycleStore, resolveScopeHeads } from '../server/lib/source-lifecycle.mjs'
import {
  DEFAULT_ONLINE_PRUNE_EXPIRE,
  pruneAndRepackSourceGit,
} from '../server/lib/source-git-maintenance.mjs'

function argValue(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : process.argv[index + 1]
}

const PROJECTS_ARG = argValue('projects')
const SINGLE_PROJECT = argValue('project')
const QUEUE_DB_ARG = argValue('build-queue-db')
const EXPLICIT_PRUNE_EXPIRE = argValue('prune-expire')
const APPLY = process.argv.includes('--apply')
const LIST = process.argv.includes('--list')
const JSON_OUT = process.argv.includes('--json')

if (!PROJECTS_ARG || process.argv.includes('--help') || process.argv.includes('-h')) {
  console.error('usage: reclaim-source-git.mjs --projects <dir> [--project <name>] [--build-queue-db <path>] [--prune-expire 1.hour.ago] [--apply] [--list] [--json]')
  process.exit(process.argv.includes('--help') || process.argv.includes('-h') ? 0 : 2)
}

const projectsDir = resolve(PROJECTS_ARG)
if (!existsSync(projectsDir)) {
  console.error(`projects directory does not exist: ${projectsDir}`)
  process.exit(2)
}

function readActiveQueueRevisions(dbPath) {
  const byProject = new Map()
  if (!dbPath || !existsSync(dbPath)) return { byProject, dbPath: null, available: false }
  let db = null
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true })
    const rows = db.prepare(
      "SELECT project, revision FROM build_submissions WHERE state IN ('pending', 'running')",
    ).all()
    for (const row of rows) {
      if (!row?.project || !row?.revision) continue
      if (!byProject.has(row.project)) byProject.set(row.project, new Set())
      byProject.get(row.project).add(row.revision)
    }
    return { byProject, dbPath, available: true }
  } catch (error) {
    return { byProject, dbPath, available: false, error: error.message }
  } finally {
    try { db?.close() } catch { /* closing readonly sqlite handle on exit */ }
  }
}

function readProjectMeta(projectDir) {
  const metaPath = join(projectDir, 'project.json')
  if (!existsSync(metaPath)) return { archived: false, completedBook: false }
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8'))
    return {
      archived: parsed?.archived === true,
      completedBook: Boolean(parsed?.completedBook),
    }
  } catch {
    /* unreadable project.json is treated conservatively as active */
    return { archived: false, completedBook: false }
  }
}

function readScopeProtectedRevisions(projectDir, project) {
  const protectedSet = new Set()
  const lifecycleRoot = join(projectDir, '.source-lifecycle')
  if (!existsSync(join(lifecycleRoot, 'operations.json'))) return protectedSet
  try {
    const store = createSourceLifecycleStore({ root: lifecycleRoot, project })
    const scope = resolveScopeHeads(null, store.listRevisionLifecycles(project), null, null)
    for (const rev of [scope.publishedHead, scope.scopeHead, scope.successfulBuildHead]) {
      if (rev) protectedSet.add(rev)
    }
  } catch {
    /* unreadable operations.json falls back to empty scope set */
  }
  return protectedSet
}

const candidateDbPath = QUEUE_DB_ARG ? resolve(QUEUE_DB_ARG) : join(projectsDir, '.build-queue.sqlite')
const queueInfo = readActiveQueueRevisions(candidateDbPath)

const projectNames = SINGLE_PROJECT
  ? [SINGLE_PROJECT]
  : readdirSync(projectsDir)
      .filter(name => !name.startsWith('.'))
      .filter(name => {
        try {
          return statSync(join(projectsDir, name)).isDirectory()
        } catch {
          /* entry vanished during listing */
          return false
        }
      })
      .sort()

const fmtGiB = bytes => `${(bytes / (1024 ** 3)).toFixed(2)} GiB`
const fmtMiB = bytes => `${(bytes / (1024 ** 2)).toFixed(1)} MiB`

const summary = {
  mode: APPLY ? 'apply' : 'dry-run',
  projectsDir,
  queueDbAvailable: queueInfo.available,
  queueDbPath: queueInfo.dbPath,
  projectsScanned: 0,
  projectsWithSourceGit: 0,
  projectsSkippedActiveBuild: 0,
  projectsTouched: 0,
  seedRefsToDelete: 0,
  proposalRefsToDelete: 0,
  totalRefsToDelete: 0,
  totalPackBytesBefore: 0,
  totalPackBytesAfter: 0,
  totalEstimatedReclaimBytes: 0,
  totalEstimatedDuplicatePackBytes: 0,
  totalEstimatedExclusivePrunedBytes: 0,
  totalActualReclaimedBytes: 0,
  entries: [],
}

for (const project of projectNames) {
  summary.projectsScanned += 1
  const projectDir = join(projectsDir, project)
  const gitDir = join(projectDir, '.source-lifecycle', 'git')
  if (!existsSync(join(gitDir, 'HEAD'))) continue
  summary.projectsWithSourceGit += 1

  const meta = readProjectMeta(projectDir)
  const shadowAdopted = existsSync(join(projectDir, 'shadow-repo', '.git'))
  const activeQueueRevs = queueInfo.byProject.get(project) || new Set()
  const protectedRevisions = new Set([
    ...activeQueueRevs,
    ...readScopeProtectedRevisions(projectDir, project),
  ])

  const hasActiveBuild = activeQueueRevs.size > 0
  if (hasActiveBuild && meta.archived) {
    summary.projectsSkippedActiveBuild += 1
  }

  const effectiveArchived = meta.archived && !hasActiveBuild
  const pruneExpire = EXPLICIT_PRUNE_EXPIRE
    || (effectiveArchived ? 'now' : DEFAULT_ONLINE_PRUNE_EXPIRE)

  const result = await pruneAndRepackSourceGit({
    gitDir,
    project,
    archived: effectiveArchived,
    shadowAdopted,
    protectedRevisions,
    pruneExpire,
    dryRun: !APPLY,
    forceRepack: effectiveArchived,
    estimateReclaimBytes: !APPLY,
  })

  summary.totalPackBytesBefore += result.bytesBefore
  summary.totalPackBytesAfter += APPLY ? result.bytesAfter : Math.max(0, result.bytesBefore - result.estimatedReclaimableBytes)
  summary.seedRefsToDelete += result.deleteSeedRefs.length
  summary.proposalRefsToDelete += result.deleteProposalRefs.length
  summary.totalRefsToDelete += result.deleteRefs.length
  summary.totalEstimatedReclaimBytes += result.estimatedReclaimableBytes || 0
  summary.totalEstimatedDuplicatePackBytes += result.estimatedDuplicatePackBytes || 0
  summary.totalEstimatedExclusivePrunedBytes += result.estimatedExclusivePrunedBytes || 0
  summary.totalActualReclaimedBytes += result.reclaimedBytes || 0

  const wouldAct = result.deleteRefs.length > 0 || result.shouldRepack
  if (wouldAct) summary.projectsTouched += 1

  if (wouldAct || LIST) {
    summary.entries.push({
      project,
      archived: meta.archived,
      completedBook: meta.completedBook,
      hasActiveBuild,
      pruneExpire,
      packCount: result.packCount,
      packBytesBefore: result.bytesBefore,
      packBytesAfter: APPLY ? result.bytesAfter : Math.max(0, result.bytesBefore - result.estimatedReclaimableBytes),
      deleteSeedRefs: result.deleteSeedRefs.length,
      deleteProposalRefs: result.deleteProposalRefs.length,
      repacked: APPLY ? result.repacked : result.shouldRepack,
      estimatedReclaimBytes: result.estimatedReclaimableBytes || 0,
      estimatedDuplicatePackBytes: result.estimatedDuplicatePackBytes || 0,
      estimatedExclusivePrunedBytes: result.estimatedExclusivePrunedBytes || 0,
      actualReclaimedBytes: result.reclaimedBytes || 0,
    })
  }
}

if (JSON_OUT) {
  console.log(JSON.stringify(summary, null, 2))
} else {
  console.log(`Source-lifecycle Git reclaim (${summary.mode})`)
  console.log(`  Projects dir:       ${summary.projectsDir}`)
  console.log(`  Build queue DB:     ${summary.queueDbAvailable ? summary.queueDbPath : 'not present (scope heads still protected)'}`)
  console.log(`  Repos inspected:    ${summary.projectsWithSourceGit} (of ${summary.projectsScanned} project dirs)`)
  console.log(`  Repos to act on:    ${summary.projectsTouched}`)
  console.log(`  Refs to prune:      ${summary.totalRefsToDelete} (${summary.seedRefsToDelete} history-seeds, ${summary.proposalRefsToDelete} stale proposals)`)
  console.log(`  Pack bytes before:  ${fmtGiB(summary.totalPackBytesBefore)}`)
  if (APPLY) {
    console.log(`  Pack bytes after:   ${fmtGiB(summary.totalPackBytesAfter)}`)
    console.log(`  Reclaimed:          ${fmtGiB(summary.totalActualReclaimedBytes)}`)
  } else {
    console.log(`  Est. reclaimable:   ${fmtGiB(summary.totalEstimatedReclaimBytes)} (${fmtGiB(summary.totalEstimatedDuplicatePackBytes)} duplicate/unreachable packs + ${fmtGiB(summary.totalEstimatedExclusivePrunedBytes)} exclusive pruned refs)`)
    console.log(`  Est. bytes after:   ${fmtGiB(summary.totalPackBytesAfter)}`)
    console.log('  (Dry run only — pass --apply to execute.)')
  }
  if (LIST) {
    const sorted = [...summary.entries].sort((a, b) =>
      (APPLY ? b.actualReclaimedBytes - a.actualReclaimedBytes : b.estimatedReclaimBytes - a.estimatedReclaimBytes)
      || (b.deleteSeedRefs + b.deleteProposalRefs) - (a.deleteSeedRefs + a.deleteProposalRefs))
    console.log('\nPer-project breakdown:')
    for (const row of sorted) {
      const saved = APPLY ? row.actualReclaimedBytes : row.estimatedReclaimBytes
      const tag = row.completedBook ? 'completedBook' : (row.archived ? 'archived' : 'active')
      console.log(
        `  ${fmtMiB(saved).padStart(10)}  before=${fmtMiB(row.packBytesBefore).padStart(9)}  packs=${String(row.packCount).padStart(2)}  seeds=-${String(row.deleteSeedRefs).padStart(2)}  props=-${String(row.deleteProposalRefs).padStart(3)}  [${tag}]  ${row.project}`,
      )
    }
  }
}
