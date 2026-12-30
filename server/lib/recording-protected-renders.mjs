// Recording-safe shadow render expiry.
//
// Historical renders cached under `projects/<name>/history/shadow-<hash7>/` are
// rebuildable from `shadow-repo` — EXCEPT when a lecture recording references
// them. `server/lib/classroom-recorded-svg.mjs` (`retainedRecordingSvg`) reads
// ONLY the already-saved `history/shadow-<hash7>/*-page-*.svg` files and never
// regenerates them. Deleting a recording-referenced shadow directory (or a
// newer shadow directory that a recording's forward deduplication symlink
// points into) permanently breaks lecture playback.
//
// Fail-closed rule: if a project's `recordings/` directory exists and cannot be
// listed, or if ANY `*.json` file in `recordings/` cannot be read or parsed,
// every `history/shadow-*` directory in that project is protected.

import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { recordedSvgPages } from '../../shared/recorded-svg-page.mjs'

export const DEFAULT_SHADOW_CACHE_MAX_BYTES = 100 * 1024 * 1024
export const DEFAULT_SHADOW_CACHE_MAX_AGE_DAYS = 7

const SHADOW_DIR_RE = /^shadow-([a-f0-9]{7,40})$/i
const SHADOW_URL_RE = /(?:^|\/)history\/shadow-([a-f0-9]{7,40})(?:\/|$)/gi

function isInside(root, candidate) {
  const rel = relative(root, candidate)
  return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function addShadowHash(set, hash) {
  const clean = String(hash || '').trim().toLowerCase()
  if (/^[a-f0-9]{7,40}$/.test(clean)) {
    set.add(`shadow-${clean.slice(0, 7)}`)
  }
}

function collectShadowUrlsFromValue(value, out) {
  if (typeof value === 'string') {
    if (!value.includes('shadow-')) return
    SHADOW_URL_RE.lastIndex = 0
    let match
    while ((match = SHADOW_URL_RE.exec(value)) !== null) {
      addShadowHash(out, match[1])
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectShadowUrlsFromValue(item, out)
    return
  }
  if (value && typeof value === 'object') {
    for (const nested of Object.values(value)) collectShadowUrlsFromValue(nested, out)
  }
}

function collectSymlinkedShadowTargets(histDir, startDirName) {
  const targets = new Set()
  let realHist
  try {
    realHist = realpathSync(histDir)
  } catch {
    return targets
  }
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      let st
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) {
        try {
          const linkTarget = readlinkSync(full)
          const resolved = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(full), linkTarget)
          const candidate = existsSync(resolved) ? realpathSync(resolved) : resolved
          const rel = relative(realHist, candidate)
          if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
            const top = rel.split(sep)[0]
            if (SHADOW_DIR_RE.test(top)) targets.add(top)
          }
        } catch {
          // A broken or unreadable symlink does not name a live target.
        }
      } else if (st.isDirectory()) {
        walk(full)
      }
    }
  }
  walk(join(histDir, startDirName))
  return targets
}

/**
 * Return every `history/shadow-<hash7>` directory name referenced by a
 * project's lecture recordings, including transitive forward-symlink targets.
 * Fails closed (`protectAll: true`) if `recordings/` or any recording JSON is
 * unreadable.
 */
export function collectRecordingProtectedShadowDirs(projectPath) {
  const protectedDirs = new Set()
  const unreadableFiles = []
  const recDir = join(projectPath, 'recordings')
  if (!existsSync(recDir)) {
    return { protectedDirs, protectAll: false, unreadableFiles }
  }
  let entries
  try {
    entries = readdirSync(recDir, { withFileTypes: true })
  } catch {
    return { protectedDirs, protectAll: true, unreadableFiles: ['recordings/'] }
  }

  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue
    if (!entry.name.endsWith('.json')) continue
    const metaPath = join(recDir, entry.name)
    let recording
    try {
      recording = JSON.parse(readFileSync(metaPath, 'utf8'))
    } catch {
      unreadableFiles.push(entry.name)
      continue
    }
    if (!recording || typeof recording !== 'object') {
      unreadableFiles.push(entry.name)
      continue
    }
    for (const page of recordedSvgPages(recording)) {
      addShadowHash(protectedDirs, page.version)
    }
    for (const candidate of [recording.version, recording.commitHash, recording.shadowHash, recording.docVersion]) {
      addShadowHash(protectedDirs, candidate)
    }
    collectShadowUrlsFromValue(recording, protectedDirs)
  }

  if (unreadableFiles.length > 0) {
    return { protectedDirs, protectAll: true, unreadableFiles }
  }

  // Transitive closure of deduplication symlinks inside `history/`.
  // `cacheSvgSnapshot` replaces unchanged older pages with forward symlinks
  // into a newer `shadow-*` directory; deleting that target would break the
  // recording's older `shadow-*` page even though the older dir itself stayed.
  const histDir = join(projectPath, 'history')
  if (existsSync(histDir) && protectedDirs.size > 0) {
    const queue = [...protectedDirs]
    while (queue.length > 0) {
      const current = queue.shift()
      const dirPath = join(histDir, current)
      if (!existsSync(dirPath)) continue
      for (const target of collectSymlinkedShadowTargets(histDir, current)) {
        if (!protectedDirs.has(target)) {
          protectedDirs.add(target)
          queue.push(target)
        }
      }
    }
  }

  return { protectedDirs, protectAll: false, unreadableFiles }
}

function dirRealBytesAndNewestMtime(dirPath) {
  let bytes = 0
  let newestMtime = 0
  try {
    const rootSt = lstatSync(dirPath)
    newestMtime = rootSt.mtimeMs
  } catch {
    return { bytes: 0, newestMtime: 0 }
  }
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      let st
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.mtimeMs > newestMtime) newestMtime = st.mtimeMs
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) bytes += st.size
    }
  }
  walk(dirPath)
  return { bytes, newestMtime }
}

function removeContainedDir(root, dirPath) {
  const st = lstatSync(dirPath, { throwIfNoEntry: false })
  if (!st || !st.isDirectory() || st.isSymbolicLink()) return false
  const realRoot = realpathSync(root)
  const realTarget = realpathSync(dirPath)
  if (!isInside(realRoot, realTarget)) {
    throw new Error(`refusing to remove ${dirPath}: resolves outside ${realRoot}`)
  }
  rmSync(dirPath, { recursive: true, force: true })
  return true
}

/**
 * Plan (and optionally apply) expiry of unreferenced `history/shadow-*` render
 * caches inside one project.
 *
 * Never removes:
 * - any `shadow-*` directory referenced by any recording (or symlink-referenced
 *   from one);
 * - any `shadow-*` directory when a recording metadata file is unreadable;
 * - any `shadow-*` directory in `protectedHashes` (e.g. active compare);
 * - the newest `shadow-*` directory when `keepNewest` is true (default true,
 *   unless explicitly set false).
 */
export function pruneProjectShadowCache(projectPath, {
  maxBytes = DEFAULT_SHADOW_CACHE_MAX_BYTES,
  maxAgeMs = null,
  protectedHashes = [],
  keepNewest = true,
  now = Date.now(),
  apply = true,
} = {}) {
  const histDir = join(projectPath, 'history')
  if (!existsSync(histDir)) {
    return { removed: [], kept: [], protectAll: false, unreadableFiles: [] }
  }
  let histStat
  try {
    histStat = lstatSync(histDir)
  } catch {
    return { removed: [], kept: [], protectAll: false, unreadableFiles: [] }
  }
  if (!histStat.isDirectory() || histStat.isSymbolicLink()) {
    return { removed: [], kept: [], protectAll: false, unreadableFiles: [] }
  }

  const recordingProtection = collectRecordingProtectedShadowDirs(projectPath)
  const protectedDirs = new Set(recordingProtection.protectedDirs)
  for (const hash of protectedHashes || []) {
    if (!hash) continue
    const normalized = String(hash).replace(/^shadow-/i, '').slice(0, 7).toLowerCase()
    if (/^[a-f0-9]{7}$/.test(normalized)) protectedDirs.add(`shadow-${normalized}`)
  }

  // Also expand symlink protection for explicitly protected hashes (compare refs).
  const queue = [...protectedDirs]
  while (queue.length > 0) {
    const current = queue.shift()
    const dirPath = join(histDir, current)
    if (!existsSync(dirPath)) continue
    for (const target of collectSymlinkedShadowTargets(histDir, current)) {
      if (!protectedDirs.has(target)) {
        protectedDirs.add(target)
        queue.push(target)
      }
    }
  }

  let dirNames
  try {
    dirNames = readdirSync(histDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && SHADOW_DIR_RE.test(entry.name))
      .map(entry => entry.name)
  } catch {
    return { removed: [], kept: [], protectAll: true, unreadableFiles: recordingProtection.unreadableFiles }
  }

  const entries = dirNames.map(name => {
    const path = join(histDir, name)
    const { bytes, newestMtime } = dirRealBytesAndNewestMtime(path)
    return { name, path, bytes, mtime: newestMtime }
  }).sort((a, b) => a.mtime - b.mtime)

  if (recordingProtection.protectAll) {
    return {
      removed: [],
      kept: entries.map(entry => ({
        name: entry.name,
        path: entry.path,
        bytes: entry.bytes,
        why: `recording metadata unreadable (${recordingProtection.unreadableFiles.join(', ')})`,
      })),
      protectAll: true,
      unreadableFiles: recordingProtection.unreadableFiles,
    }
  }

  const newestName = keepNewest && entries.length > 0 ? entries[entries.length - 1].name : null
  const ageCutoff = Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? now - maxAgeMs : null

  const plannedRemove = new Map()
  const kept = []

  // Pass 1: age-based expiry of unreferenced old renders.
  for (const entry of entries) {
    if (protectedDirs.has(entry.name)) continue
    if (newestName && entry.name === newestName) continue
    if (ageCutoff !== null && entry.mtime < ageCutoff) {
      const ageDays = Math.floor((now - entry.mtime) / 86400000)
      plannedRemove.set(entry.name, { ...entry, why: `old render cache idle ${ageDays} day(s)` })
    }
  }

  // Pass 2: size-cap expiry (oldest first) on remaining unreferenced dirs.
  let remainingBytes = entries.reduce((sum, entry) => sum + (plannedRemove.has(entry.name) ? 0 : entry.bytes), 0)
  if (Number.isFinite(maxBytes) && maxBytes >= 0 && remainingBytes > maxBytes) {
    for (const entry of entries) {
      if (remainingBytes <= maxBytes) break
      if (plannedRemove.has(entry.name)) continue
      if (protectedDirs.has(entry.name)) continue
      if (newestName && entry.name === newestName) continue
      plannedRemove.set(entry.name, { ...entry, why: `over shadow render cache cap (${Math.round(maxBytes / (1024 * 1024))} MB)` })
      remainingBytes -= entry.bytes
    }
  }

  const removed = []
  for (const entry of entries) {
    const plan = plannedRemove.get(entry.name)
    if (!plan) {
      const why = recordingProtection.protectedDirs.has(entry.name)
        ? 'referenced by lecture recording'
        : protectedDirs.has(entry.name)
          ? 'protected compare reference'
          : newestName && entry.name === newestName
            ? 'newest cached render'
            : 'within retention policy'
      kept.push({ name: entry.name, path: entry.path, bytes: entry.bytes, why })
      continue
    }
    if (apply) {
      const gone = removeContainedDir(histDir, entry.path)
      if (!gone) continue
    }
    removed.push(plan)
  }

  return {
    removed,
    kept,
    protectAll: false,
    unreadableFiles: [],
  }
}
