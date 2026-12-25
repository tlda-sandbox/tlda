// Source maps for every client build a profile may have been recorded against.
//
// A retained browser profile names minified functions at bundle positions. It
// is readable only with the map of the exact build that produced it, and a
// deploy replaces dist/ — including its maps — with the next build's. So before
// a server starts serving its dist, `archiveServedSourceMaps` copies that
// build's maps into an archive directory named by the build's git sha, with a
// manifest that maps each hashed bundle to its map and both to their SHA-256.
//
//   <archiveDir>/<sha40>/manifest.json
//   <archiveDir>/<sha40>/<asset>.js.map
//
// Once a day the server deletes the builds nothing can need any more. A build is
// kept while it is being served, for `SOURCE_MAP_KEEP_MS` after it was last
// served, and for as long as a retained CPU window or triggered profile names
// it. The days after serving are for tabs left open on an old build, which can
// still send a profile of it. Nothing is deleted while the evidence scan is
// unfinished or a retained profile names no build, because that profile could
// need any of them. A build whose manifest cannot be read is never deleted; it
// is listed. An empty directory holds nothing to keep and is removed.

import { createHash } from 'node:crypto'
import { link, lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

export const SOURCE_MAP_KEEP_MS = 14 * 24 * 60 * 60_000

async function sha256File(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

// Manifests locate candidates; their recorded hashes do not prove that the
// files still contain those bytes. Verify a candidate before sharing its inode.
async function archivedMapCandidates(archiveDir) {
  const candidates = new Map()
  for (const sha of await readdir(archiveDir)) {
    if (!/^[a-f\d]{40}$/.test(sha)) continue
    let manifest
    try { manifest = JSON.parse(await readFile(join(archiveDir, sha, 'manifest.json'), 'utf8')) } catch { continue }
    for (const asset of Object.values(manifest?.assets || {})) {
      const { map, mapSha256 } = asset || {}
      if (typeof map !== 'string' || basename(map) !== map || !map.endsWith('.js.map') || !/^[a-f\d]{64}$/.test(mapSha256)) continue
      const paths = candidates.get(mapSha256) || []
      paths.push(join(archiveDir, sha, map))
      candidates.set(mapSha256, paths)
    }
  }
  return candidates
}

// Evidence collection must not keep the app unavailable if the filesystem
// stops responding. Share one startup deadline across all asset requests.
export function createSourceMapArchiveGate(archiveReady, { maxWaitMs = 3000, onTimeout }) {
  const startedAt = performance.now()
  let complete = false
  let reported = false
  let timer
  const ready = Promise.race([
    archiveReady.then(() => { complete = true; return true }),
    new Promise(resolve => {
      timer = setTimeout(() => resolve(false), maxWaitMs)
      timer.unref?.()
    }),
  ]).finally(() => clearTimeout(timer))
  return async (req, res, next) => {
    const archived = await ready
    if (!archived && !complete && !reported) {
      reported = true
      onTimeout({ elapsedMs: Math.round(performance.now() - startedAt), maxWaitMs })
    }
    next()
  }
}

/**
 * Archive maps, sharing verified identical archived bytes across builds.
 * First occurrences are independent copies of served assets. Idempotent per sha: the files
 * already archived are kept, and `lastServedAt` is refreshed.
 *
 * @param {object} options
 * @param {string} options.distDir      the dist directory about to be served
 * @param {string} options.archiveDir   where archived builds live
 * @param {string|null} options.buildSha  40-hex git sha of the served build
 * @param {boolean} [options.dirty]
 * @param {() => Date} [options.now]
 * @returns {Promise<{sha: string|null, archived: number, alreadyPresent: number, maps: number, skipped: string|null}>}
 */
export async function archiveServedSourceMaps({ distDir, archiveDir, buildSha, dirty = false, now = () => new Date() }) {
  if (!buildSha || !/^[a-f\d]{40}$/.test(buildSha)) {
    return { sha: null, archived: 0, alreadyPresent: 0, maps: 0, skipped: `build sha ${JSON.stringify(buildSha)} is not a 40-hex git sha; maps not archived` }
  }
  const assetsDir = join(distDir, 'assets')
  let names
  try {
    names = await readdir(assetsDir)
  } catch (error) {
    return { sha: buildSha, archived: 0, alreadyPresent: 0, maps: 0, skipped: `cannot list ${assetsDir}: ${error.message}` }
  }
  const maps = names.filter(n => n.endsWith('.js.map'))
  const target = join(archiveDir, buildSha)
  await mkdir(target, { recursive: true })
  const manifestPath = join(target, 'manifest.json')
  let manifest = null
  try { manifest = JSON.parse(await readFile(manifestPath, 'utf8')) } catch { manifest = null }
  const assets = { ...(manifest?.assets || {}) }
  const candidates = await archivedMapCandidates(archiveDir)
  let archived = 0
  let alreadyPresent = 0
  for (const map of maps) {
    const bundle = map.slice(0, -'.map'.length)
    const dest = join(target, map)
    const present = await stat(dest).then(() => true, () => false)
    if (present && assets[bundle]) { alreadyPresent += 1; continue }
    // Read once so the recorded hash and copied bytes agree even if dist is
    // replaced during capture. Never link to the mutable served assets.
    const bytes = await readFile(join(assetsDir, map))
    const mapSha256 = createHash('sha256').update(bytes).digest('hex')
    const temp = `${dest}.partial`
    // A previous crash may have left a linked partial. Unlink it before any
    // write, otherwise overwriting it would corrupt an older build's map.
    await rm(temp, { force: true })
    let reused = false
    for (const candidate of candidates.get(mapSha256) || []) {
      if (candidate === dest) continue
      try {
        if (!(await lstat(candidate)).isFile() || await sha256File(candidate) !== mapSha256) continue
        await link(candidate, temp)
        reused = true
        break
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
    if (!reused) await writeFile(temp, bytes, { flag: 'wx' })
    await rename(temp, dest)
    candidates.set(mapSha256, [dest, ...(candidates.get(mapSha256) || [])])
    const bundlePath = join(assetsDir, bundle)
    assets[bundle] = {
      map,
      mapSha256,
      bundleSha256: await stat(bundlePath).then(() => sha256File(bundlePath), () => null),
    }
    archived += 1
  }
  const next = {
    version: 1,
    sha: buildSha,
    dirty: !!dirty,
    firstServedAt: manifest?.firstServedAt || now().toISOString(),
    lastServedAt: now().toISOString(),
    assets,
  }
  await writeFile(`${manifestPath}.partial`, `${JSON.stringify(next, null, 2)}\n`)
  await rename(`${manifestPath}.partial`, manifestPath)
  return { sha: buildSha, archived, alreadyPresent, maps: maps.length, skipped: null }
}

/**
 * Record that the archived build `sha` is still being served. Archiving stamps
 * a build when its server starts, and a server can run one build for weeks.
 */
export async function markSourceMapsServed({ archiveDir, sha, now = () => new Date() }) {
  const path = join(archiveDir, sha, 'manifest.json')
  const manifest = { ...JSON.parse(await readFile(path, 'utf8')), lastServedAt: now().toISOString() }
  await writeFile(`${path}.partial`, `${JSON.stringify(manifest, null, 2)}\n`)
  await rename(`${path}.partial`, path)
}

/**
 * Delete archived builds nothing can need any more. Returns what was kept and
 * why, so retention is stated exactly.
 *
 * @param {object} options
 * @param {string} options.archiveDir
 * @param {{shortShas: Set<string>, unattributed: number, complete: boolean}} options.references
 *   from clientEvidence.profileReferences()
 * @param {string|null} options.currentSha  the build being served; never deleted
 * @param {number} [options.keepMs]  how long after it was last served a build is kept
 * @param {boolean} [options.dryRun]  delete nothing; `deleted` and `empty` list what would go
 * @param {() => number} [options.now]
 */
export async function pruneSourceMapArchive({ archiveDir, references, currentSha, keepMs = SOURCE_MAP_KEEP_MS, dryRun = false, now = () => Date.now() }) {
  const result = { dryRun, kept: [], deleted: [], empty: [], unknownProvenance: [], blockedBy: [] }
  if (!references?.complete) result.blockedBy.push('client evidence scan not complete')
  if (references?.unattributed > 0) result.blockedBy.push(`${references.unattributed} retained profile(s) name no build`)
  let entries
  try { entries = await readdir(archiveDir) } catch (error) {
    if (error.code === 'ENOENT') return result
    throw error
  }
  for (const sha of entries) {
    if (!/^[a-f\d]{40}$/.test(sha)) continue
    const dir = join(archiveDir, sha)
    if (sha !== currentSha && (await readdir(dir)).length === 0) {
      if (!dryRun) await rmdir(dir)
      result.empty.push(sha)
      continue
    }
    let lastServedAt = NaN
    try { lastServedAt = Date.parse(JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')).lastServedAt) } catch { /* listed below */ }
    if (!Number.isFinite(lastServedAt)) {
      result.unknownProvenance.push(sha)
      continue
    }
    const reasons = [...result.blockedBy]
    if (sha === currentSha) reasons.push('currently served')
    if (now() - lastServedAt < keepMs) reasons.push('served recently')
    if (references?.shortShas?.has(sha.slice(0, 9))) reasons.push('named by a retained profile')
    if (reasons.length) { result.kept.push({ sha, reasons }); continue }
    if (!dryRun) await rm(dir, { recursive: true, force: true })
    result.deleted.push(sha)
  }
  return result
}
