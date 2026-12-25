// Checked student handout derivative serving and post-build background generation.
//
// Classroom delivery (`classroom-delivery-worker.mjs`) builds the checked
// student derivatives of a homework master at its exact recorded source
// revision and gates them through `assertCleanStudentPage` and
// `assertCleanHandoutArchive`:
//   - Student HTML page (`homework/<stem>.html`)
//   - Handout asset subtrees (`homework/<stem>.handout_files/...`,
//     `homework/<stem>_files/...`, `homework/images/...`, `_assets/<buildId>/...`)
//   - Handout archives (`homework/handouts/<stem>-handout.zip`,
//     `homework/handouts/<stem>-handout.pdf`)
//
// This module serves those checked derivatives from the owning homework
// project's `/docs/<homework>/...` route (only on a miss in the homework's own
// solutions-only output) and starts background delivery after a homework
// master's build publishes.
//
// Invariants:
//   - Only the checked delivery for the project's CURRENT retained build
//     (exact root, sourceRevision, and referencedSources) is ever served;
//     a stale derivative from another revision is never served.
//   - Solutions files are never looked up and never served from this path.
//   - All served files are strictly contained within `checked.output`.
//   - When pending, failed, skipped, or stale, the 404 says what state it is in.
//   - A reader opening a missing page or handout starts the same delivery a
//     build does (`makeMissing`), once per revision: a failure is kept until the
//     revision changes or the server restarts, so a visit never repeats it.
//   - Delivery runs at utility priority, one at a time, and skips
//     when free disk space on the delivery cache volume is under 15 GiB.

import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  DEFAULT_MIN_FREE_BYTES,
  classroomDeliveryCache,
  classroomDeliveryPath,
  classroomDeliveryStatus,
  isHomeworkMaster,
  latestPublishedRevisionForArtifact,
  readClassroomDelivery,
  resolveDeliverySourceRevision,
  startClassroomDelivery,
} from './classroom-delivery.mjs'
import { configuredArtifactStoreRoot } from './build-artifacts.mjs'
import { readIntegrationArtifact } from './preview-integration.mjs'
import { getProjectsDir, readProject } from './project-store.mjs'
import { createSourceGitStore } from './source-git-store.mjs'
import { resolveContainedPath } from './path-containment.mjs'

const HANDOUT_ARCHIVE_RE = /^homework\/handouts\/([^/]+)-handout\.(zip|pdf)$/i
const SOLUTIONS_ARCHIVE_RE = /^homework\/handouts\/[^/]*(?:-|\.)solutions(?:-handout)?\.(zip|pdf)$/i
const STUDENT_PAGE_RE = /^homework\/([^/]+)\.html$/i
const SOLUTIONS_PAGE_RE = /^homework\/[^/]*(?:-|\.)solutions\.html$/i
const HANDOUT_FILES_ASSET_RE = /^homework\/([^/]+?)(?:\.handout)?_files\/.+$/i
const SOLUTIONS_FILES_ASSET_RE = /^homework\/[^/]*(?:-|\.)solutions(?:_files|\.handout_files)\/.+$/i
const HOMEWORK_IMAGE_ASSET_RE = /^homework\/images\/.+$/i
const BUILD_ASSET_RE = /^_assets\/([^/]+)\/.+$/i

function projectRoots(project) {
  return (project?.documentRoots || [])
    .map(entry => String(typeof entry === 'string' ? entry : entry?.path || '').replace(/^\.\//, ''))
    .filter(Boolean)
}

function projectHomeworkMasters(project) {
  return projectRoots(project).filter(isHomeworkMaster)
}

/**
 * Classify a `/docs/<project>/<filePath>` request under `homework/handouts/*.{zip,pdf}`,
 * or return null when `filePath` is not a handout archive request.
 */
export function parseHandoutArchivePath(filePath) {
  if (typeof filePath !== 'string' || !filePath.startsWith('homework/handouts/') || !/\.(zip|pdf)$/i.test(filePath)) {
    return null
  }
  if (SOLUTIONS_ARCHIVE_RE.test(filePath)) {
    return { kind: 'solutions', filePath }
  }
  const match = HANDOUT_ARCHIVE_RE.exec(filePath)
  if (!match) return null
  const stem = match[1]
  const ext = match[2].toLowerCase()
  const root = `homework/${stem}.qmd`
  if (!isHomeworkMaster(root)) {
    return { kind: 'non-master', filePath, stem, ext, root }
  }
  return { kind: 'handout', filePath, stem, ext, root }
}

/**
 * Classify any `/docs/<project>/<filePath>` miss that may belong to a
 * homework project's checked classroom delivery output:
 *   - `handout-archive`: `homework/handouts/<stem>-handout.{zip,pdf}`
 *   - `student-page`: `homework/<stem>.html`
 *   - `student-asset`: `homework/<stem>.handout_files/...`, `homework/<stem>_files/...`,
 *     `homework/images/...`, or `_assets/<buildId>/...` (for homework-master projects only)
 *   - `solutions`: refused (never looked up in delivery cache)
 *   - `non-master`: refused
 * Returns null for paths unrelated to homework delivery.
 */
export function parseHandoutDerivativePath(filePath, project = null) {
  if (typeof filePath !== 'string' || !filePath) return null

  // 1. Handout archives (ZIP / PDF)
  const archive = parseHandoutArchivePath(filePath)
  if (archive) {
    if (archive.kind === 'handout') return { ...archive, kind: 'handout-archive' }
    return archive
  }

  // 2. Solutions HTML pages and solutions asset subtrees are never served from delivery
  if (SOLUTIONS_PAGE_RE.test(filePath) || SOLUTIONS_FILES_ASSET_RE.test(filePath)) {
    return { kind: 'solutions', filePath }
  }

  // 3. Student HTML page: homework/<stem>.html
  const pageMatch = STUDENT_PAGE_RE.exec(filePath)
  if (pageMatch) {
    const stem = pageMatch[1]
    const root = `homework/${stem}.qmd`
    if (!isHomeworkMaster(root)) {
      return { kind: 'non-master', filePath, stem, root }
    }
    return { kind: 'student-page', filePath, stem, root }
  }

  // 4. Stem-scoped handout asset subtree: homework/<stem>.handout_files/... or homework/<stem>_files/...
  const filesMatch = HANDOUT_FILES_ASSET_RE.exec(filePath)
  if (filesMatch) {
    const stem = filesMatch[1]
    const root = `homework/${stem}.qmd`
    if (!isHomeworkMaster(root)) {
      return { kind: 'non-master', filePath, stem, root }
    }
    return { kind: 'student-asset', filePath, stem, root }
  }

  // 5. Project-scoped assets referenced by the checked student page
  //    (homework/images/... or _assets/<buildId>/...) — only when this project
  //    declares a homework master root, so non-homework projects stay unaffected.
  const masters = projectHomeworkMasters(project)
  if (masters.length === 1) {
    const root = masters[0]
    if (HOMEWORK_IMAGE_ASSET_RE.test(filePath)) {
      return { kind: 'student-asset', filePath, root, buildIdConstraint: null }
    }
    const assetMatch = BUILD_ASSET_RE.exec(filePath)
    if (assetMatch) {
      return { kind: 'student-asset', filePath, root, buildIdConstraint: assetMatch[1] }
    }
  }

  return null
}

// A disk that was low is measured again once this has passed. The wait keeps a
// page that reloads itself from turning a skip into an endless "preparing".
const SKIPPED_RETRY_MS = 60_000

const escapeHtml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * What a person sees while a homework's student version is being made, or when
 * it could not be, or null for every other outcome. Only the first reloads.
 */
export function handoutDeliveryPage(outcome) {
  const preparing = outcome?.state === 'pending'
  if (!preparing && outcome?.state !== 'failed' && outcome?.state !== 'skipped') return null
  const title = preparing ? 'Preparing this homework' : "This homework couldn't be prepared"
  const body = preparing
    ? '<p>It usually takes a few minutes. This page opens it when it’s ready.</p>'
    : `<pre>${escapeHtml(outcome.error)}</pre>`
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">`
    + `${preparing ? '<meta http-equiv="refresh" content="5">' : ''}<title>${title}</title>`
    + '<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style>'
    + `</head><body><h1>${title}</h1>${body}</body></html>`
}

async function findOtherCachedRevision(request) {
  const target = classroomDeliveryPath(request)
  const itemDir = dirname(target)
  let entries
  try {
    entries = await readdir(itemDir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{40}(?:-[a-f0-9]{64})?$/.test(entry.name)) continue
    if (join(itemDir, entry.name) === target) continue
    try {
      const receipt = JSON.parse(await readFile(join(itemDir, entry.name, 'checked.json'), 'utf8'))
      if (receipt?.sourceRevision) return receipt.sourceRevision
    } catch {
      // Ignore incomplete or unreadable sibling cache entries.
    }
  }
  return null
}

/**
 * Resolve `GET /docs/<name>/<filePath>` for a checked student handout
 * derivative (student HTML page, handout asset subtree, handout ZIP or PDF).
 *
 * Returns null if `filePath` is not a handout derivative path. Otherwise
 * returns either `{ status: 200, kind, filePath, project, root, sourceRevision, buildId }`
 * or `{ status: 404, state, error }` stating what state the delivery is in.
 *
 * With `makeMissing`, a page or handout with no delivery for the current
 * revision has one started, and the outcome is then `pending`.
 */
export async function resolveHandoutDerivative({
  name,
  filePath,
  project = null,
  cacheRoot = null,
  storeRoot = null,
  branch = 'main',
  projectsDir = null,
  readLifecycles = null,
  getDeliveryStatus = classroomDeliveryStatus,
  readDelivery = readClassroomDelivery,
  readArtifact = readIntegrationArtifact,
  makeMissing = null,
}) {
  const parsed = parseHandoutDerivativePath(filePath, project)
  if (!parsed) return null

  if (parsed.kind === 'solutions') {
    return {
      status: 404,
      state: 'refused-solutions',
      error: `Solutions file ${filePath} is not served from classroom delivery; only checked student handouts are available`,
    }
  }
  if (parsed.kind === 'non-master') {
    return {
      status: 404,
      state: 'non-master',
      error: `Handout delivery requires a homework master root, not ${parsed.root}`,
    }
  }

  const { root } = parsed
  if (!project || !projectRoots(project).includes(root)) {
    return {
      status: 404,
      state: 'not-owner',
      error: `Project ${name} does not declare homework master ${root}`,
    }
  }

  if (!cacheRoot) {
    return {
      status: 404,
      state: 'unconfigured',
      error: `Classroom delivery cache is not configured for ${name} (${root})`,
    }
  }

  const { entry, miss } = readArtifact(name, root, branch, storeRoot)
  if (!entry) {
    return {
      status: 404,
      state: 'no-build',
      error: miss
        ? `Handout delivery for ${name} (${root}) is unavailable: selected build ${miss.buildId} has no compiled output (${miss.cause})`
        : `Handout delivery for ${name} (${root}) is unavailable: no retained build exists yet`,
    }
  }

  if (parsed.buildIdConstraint && parsed.buildIdConstraint !== entry.buildId) {
    return {
      status: 404,
      state: 'stale',
      error: `Handout asset ${filePath} is for build ${parsed.buildIdConstraint}, not current build ${entry.buildId} of ${name}`,
    }
  }

  const sourceRevision = await resolveDeliverySourceRevision(name, entry, {
    branch,
    projectsDir,
    readLifecycles,
  })
  if (!sourceRevision) {
    return {
      status: 404,
      state: 'no-revision',
      error: `Handout delivery for ${name} (${root}) is unavailable: retained build ${entry.buildId} has no recorded source revision`,
    }
  }

  const shortRev = sourceRevision.slice(0, 9)
  const referencedSources = entry.provenance?.referencedSources || []
  const request = { cacheRoot, project: name, root, sourceRevision, referencedSources }

  let checked
  try {
    checked = await readDelivery(request)
  } catch (error) {
    return {
      status: 404,
      state: 'failed',
      error: `Handout delivery for ${name} at ${shortRev} could not be read: ${error.message}`,
    }
  }

  if (checked) {
    let resolvedPath
    try {
      resolvedPath = resolveContainedPath(checked.output, filePath)
    } catch {
      return {
        status: 404,
        state: 'invalid-path',
        error: `Handout path ${filePath} escapes checked delivery output for ${name}`,
      }
    }
    try {
      const info = await stat(resolvedPath)
      if (info.isFile()) {
        return {
          status: 200,
          kind: parsed.kind,
          filePath: resolvedPath,
          project: name,
          root,
          sourceRevision,
          buildId: entry.buildId,
        }
      }
    } catch {
      // Checked delivery directory exists without this file.
    }
    return {
      status: 404,
      state: 'missing-archive',
      error: `Checked delivery for ${name} at ${shortRev} has no file at ${filePath}`,
    }
  }

  let status = getDeliveryStatus(request)
  const retrySkipped = status?.state === 'skipped' && Date.now() - Date.parse(status.skippedAt) >= SKIPPED_RETRY_MS
  if (makeMissing && (!status || retrySkipped) && (parsed.kind === 'student-page' || parsed.kind === 'handout-archive')) {
    await makeMissing(parsed.root)
    status = getDeliveryStatus(request)
  }
  if (status?.state === 'pending') {
    return {
      status: 404,
      state: 'pending',
      error: `Handout delivery for ${name} at ${shortRev} is being built`,
    }
  }
  if (status?.state === 'failed') {
    return {
      status: 404,
      state: 'failed',
      error: `Handout delivery build for ${name} at ${shortRev} failed: ${status.reason}`,
    }
  }
  if (status?.state === 'skipped') {
    return {
      status: 404,
      state: 'skipped',
      error: `Handout delivery build for ${name} at ${shortRev} was skipped: ${status.reason}`,
    }
  }

  const staleRev = await findOtherCachedRevision(request)
  if (staleRev) {
    return {
      status: 404,
      state: 'stale',
      error: `Handout delivery for ${name} at ${shortRev} is not ready (only stale revision ${staleRev.slice(0, 9)} is cached; stale handouts are not served)`,
    }
  }

  return {
    status: 404,
    state: 'missing',
    error: `Handout delivery for ${name} at ${shortRev} has not been built yet`,
  }
}

export const resolveHandoutArchive = resolveHandoutDerivative
export { latestPublishedRevisionForArtifact, resolveDeliverySourceRevision }

/**
 * Kick off checked classroom delivery in the background after a homework
 * master's build publishes, or for just `options.root` when a reader opens it. Runs at utility priority, one at a time, and skips
 * when free disk space on the delivery cache volume is under 15 GiB.
 *
 * Non-fatal by contract: a delivery failure or skip logs and never fails the
 * build that already published.
 */
export async function scheduleHomeworkHandoutDelivery(name, sourceRevision = null, options = {}) {
  const staticDir = options.staticDir ?? process.env.TLDA_STATIC_DIR ?? null
  if (!staticDir) return { triggered: false, reason: 'no TLDA_STATIC_DIR' }

  const readProjectRecord = options.readProjectRecord || readProject
  const project = await readProjectRecord(name)
  const roots = projectHomeworkMasters(project).filter(root => !options.root || root === options.root)
  if (roots.length === 0) return { triggered: false, reason: 'not a homework master' }

  const cacheRoot = classroomDeliveryCache(staticDir)
  const projectsDir = options.projectsDir || getProjectsDir()
  const storeRoot = options.storeRoot ?? configuredArtifactStoreRoot()
  const branch = options.branch || 'main'
  const minFreeBytes = options.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES
  const measureFreeBytes = options.measureFreeBytes ?? null
  const log = options.log || console.log
  const readArtifact = options.readArtifact || readIntegrationArtifact
  const readDelivery = options.readDelivery || readClassroomDelivery
  const startDelivery = options.startDelivery || startClassroomDelivery

  const started = []
  for (const root of roots) {
    const { entry } = readArtifact(name, root, branch, storeRoot)
    if (!entry) continue
    const rev = await resolveDeliverySourceRevision(name, entry, {
      branch,
      projectsDir,
      readLifecycles: options.readLifecycles ?? null,
      explicitSourceRevision: sourceRevision,
    })
    if (!rev) continue
    const referencedSources = entry.provenance?.referencedSources || []
    const request = {
      cacheRoot,
      project: name,
      root,
      sourceRevision: rev,
      referencedSources,
      buildId: entry.buildId,
      gitDir: join(projectsDir, name, '.source-lifecycle', 'git'),
      readReferencedSource: ({ project: refProject, path, sourceRevision: refRev }) =>
        createSourceGitStore({ gitDir: join(projectsDir, refProject, '.source-lifecycle', 'git') })
          .readRevisionFile(refRev, path),
      minFreeBytes,
      measureFreeBytes,
    }
    const existing = await readDelivery(request).catch(() => null)
    if (existing) continue
    const promise = startDelivery(request, log).catch(error => {
      log(`[handout-delivery] ${name} (${root}) at ${rev.slice(0, 9)} failed: ${error?.message || error}`)
    })
    started.push({ root, sourceRevision: rev, promise })
  }
  return { triggered: started.length > 0, started }
}
