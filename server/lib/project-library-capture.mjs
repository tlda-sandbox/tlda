/**
 * Server-side project Library capture orchestration (`server/lib/project-library-capture.mjs`).
 *
 * Powers both:
 *   - Browser authoring canvas (`POST /api/projects/:name/library/capture`,
 *     `GET /api/projects/:name/library/captures`, `GET /api/projects/:name/library/captures/:itemId`)
 *   - Headless MCP agent tool (`library_capture`)
 *
 * Every capture runs through `shared/library-capture.mjs` for strict selection
 * clipping, active-SVG sanitization, native editable envelope extraction, and
 * immutable versioned Library entries (`library.md` + `library-assets/<itemId>.svg`
 * + optional `library-assets/<itemId>.tlda-capture.json`).
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  LIBRARY_ASSETS_DIR,
  appendLibraryCaptureSection,
  buildLibraryCaptureId,
  captureTldrawToSvg,
  formatLibraryCaptureReferences,
  formatLibraryCaptureSection,
  parseLibraryCaptureSections,
  pickCaptureLibraryFile,
} from '../../shared/library-capture.mjs'
import { resolveContainedPath } from './path-containment.mjs'

const SAFE_ITEM_ID_RE = /^[a-z0-9][a-z0-9_-]{1,120}$/i

function normalizeRelPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim()
}

function isSafeRelativeFile(p) {
  const clean = normalizeRelPath(p)
  if (!clean || clean.startsWith('/') || clean.includes('\0')) return false
  return !clean.split('/').some(part => !part || part === '.' || part === '..' || part === '.git')
}

function inferParentFromShapes(records, shapeIds, frameId) {
  const wanted = new Set(Array.isArray(shapeIds) ? shapeIds : [])
  if (frameId) wanted.add(frameId)
  if (!wanted.size) return null
  const origins = new Set()
  for (const rec of records) {
    if (rec?.typeName !== 'shape') continue
    if (!wanted.has(rec.id) && !(rec.parentId && wanted.has(rec.parentId))) continue
    const itemId = rec.meta?.libraryCaptureOrigin?.itemId
    if (typeof itemId === 'string' && SAFE_ITEM_ID_RE.test(itemId)) origins.add(itemId)
  }
  return origins.size === 1 ? [...origins][0] : null
}

function computeNextVersion(existingEntries, parentId) {
  if (!parentId) return 1
  const byId = new Map(existingEntries.map(e => [e.itemId, e]))
  const parent = byId.get(parentId)
  let maxVersion = parent ? (Number(parent.version) || 1) : 1
  // Walk any sibling versions that already descend from the same lineage root
  const lineageRoot = (() => {
    let cur = parent
    const seen = new Set()
    while (cur?.parentId && byId.has(cur.parentId) && !seen.has(cur.itemId)) {
      seen.add(cur.itemId)
      cur = byId.get(cur.parentId)
    }
    return cur?.itemId || parentId
  })()
  for (const entry of existingEntries) {
    let cur = entry
    const seen = new Set()
    while (cur && !seen.has(cur.itemId)) {
      seen.add(cur.itemId)
      if (cur.itemId === lineageRoot || cur.itemId === parentId || cur.parentId === parentId) {
        maxVersion = Math.max(maxVersion, Number(entry.version) || 1)
        break
      }
      cur = cur.parentId ? byId.get(cur.parentId) : null
    }
  }
  return maxVersion + 1
}

function pageSvgFilenameFromShape(shape, project) {
  const candidates = [
    shape?.props?.svgFile,
    shape?.props?.file,
    shape?.props?.src,
    shape?.props?.url,
  ].filter(v => typeof v === 'string' && v.trim())
  for (const raw of candidates) {
    const clean = raw.split('?')[0].split('#')[0]
    const match = clean.match(/\/([^/]+\.svg)$/i) || clean.match(/^([^/]+\.svg)$/i)
    if (match) return decodeURIComponent(match[1])
  }
  const idx = Number(shape?.props?.pageIndex)
  if (Number.isInteger(idx) && idx >= 0) {
    const texBase = project?.targets?.[0]?.texBase || project?.mainFile?.replace(/\.tex$/i, '')
    if (texBase) return `${texBase}-page-${idx + 1}.svg`
  }
  return null
}

async function resolveSvgPageBackdrop({ records, region, page, project, outputDir }) {
  if (!outputDir) return null
  const svgPages = records.filter(r => r?.typeName === 'shape' && r.type === 'svg-page')
  if (!svgPages.length) return null

  let chosen = null
  if (Number.isInteger(page) && page >= 1) {
    chosen = svgPages.find(s => Number(s.props?.pageIndex ?? -1) + 1 === page) || null
  }
  if (!chosen && region && Number(region.w) > 0 && Number(region.h) > 0) {
    const rx0 = Number(region.x) || 0
    const ry0 = Number(region.y) || 0
    const rx1 = rx0 + Number(region.w)
    const ry1 = ry0 + Number(region.h)
    let bestArea = 0
    for (const s of svgPages) {
      const sx0 = Number(s.x) || 0
      const sy0 = Number(s.y) || 0
      const sw = Math.max(0, Number(s.props?.w) || 0)
      const sh = Math.max(0, Number(s.props?.h) || 0)
      const ix = Math.max(0, Math.min(rx1, sx0 + sw) - Math.max(rx0, sx0))
      const iy = Math.max(0, Math.min(ry1, sy0 + sh) - Math.max(ry0, sy0))
      const area = ix * iy
      if (area > bestArea) {
        bestArea = area
        chosen = s
      }
    }
  }
  if (!chosen) return null

  const svgFilename = pageSvgFilenameFromShape(chosen, project)
  if (!svgFilename) return null
  let fullPath
  try {
    fullPath = resolveContainedPath(outputDir, svgFilename)
  } catch {
    return null
  }
  let svgMarkup
  try {
    svgMarkup = await readFile(fullPath, 'utf8')
  } catch {
    return null
  }
  const pageNum = Number.isInteger(Number(chosen.props?.pageIndex)) ? Number(chosen.props.pageIndex) + 1 : (page || null)
  return {
    kind: 'svg',
    sourceKind: 'pdf-page',
    svgMarkup,
    bounds: {
      x: Number(chosen.x) || 0,
      y: Number(chosen.y) || 0,
      w: Number(chosen.props?.w) || 612,
      h: Number(chosen.props?.h) || 792,
    },
    sourceFile: svgFilename,
    page: pageNum,
  }
}

async function readProjectTextFile({ project, relPath, readAcceptedFile, readDiskFile }) {
  if (readAcceptedFile) {
    try {
      const accepted = await readAcceptedFile(project, relPath)
      if (accepted?.content != null) {
        return {
          text: Buffer.isBuffer(accepted.content) ? accepted.content.toString('utf8') : String(accepted.content),
          revision: accepted.sourceRevision || null,
        }
      }
    } catch {
      /* fall through to disk */
    }
  }
  if (readDiskFile) {
    try {
      const content = await readDiskFile(project, relPath)
      if (content != null) {
        return {
          text: Buffer.isBuffer(content) ? content.toString('utf8') : String(content),
          revision: null,
        }
      }
    } catch (error) {
      if (error?.code && error.code !== 'ENOENT') throw error
    }
  }
  return { text: null, revision: null }
}

const RECENT_CAPTURES_MAX = 200
const capturesByKey = new Map()

/**
 * One capture for each key, however often it is asked for. The promise is kept
 * from the start, because a browser that gave up waiting asks again while the
 * first is still being saved.
 */
export function saveProjectLibraryCapture(options) {
  const { project, idempotencyKey } = options
  const key = typeof idempotencyKey === 'string' && idempotencyKey.trim()
    ? `${project}\0${idempotencyKey.trim().slice(0, 128)}` : ''
  if (!key) return captureToLibrary(options)
  if (capturesByKey.has(key)) return capturesByKey.get(key)
  const saving = captureToLibrary(options)
  capturesByKey.set(key, saving)
  saving.catch(() => capturesByKey.delete(key))
  if (capturesByKey.size > RECENT_CAPTURES_MAX) capturesByKey.delete(capturesByKey.keys().next().value)
  return saving
}

/**
 * Capture selected canvas shapes, a frame, or a region (optionally over a
 * document/PDF page with overlaid ink) into an immutable versioned Library
 * entry in `project`.
 */
async function captureToLibrary({
  project,
  title = '',
  libraryFile = '',
  shapeIds = null,
  frameId = null,
  region = null,
  page = null,
  backdrop = null,
  parentId = null,
  detachParent = false,
  targetFile = '',
  background = 'transparent',
  padding = 8,
  records: explicitRecords = null,
  editedBy = null,
  readProject,
  listSourceFiles,
  getHeadRevision,
  readAcceptedFile,
  readDiskFile,
  readRoomRecords,
  getOutputDir,
  getSourceDir,
  submitFiles,
}) {
  const projectRecord = await readProject(project)
  if (!projectRecord) {
    throw Object.assign(new Error(`Project "${project}" not found.`), { status: 404 })
  }

  if (libraryFile && !isSafeRelativeFile(libraryFile)) {
    throw Object.assign(new Error(`Invalid libraryFile path: ${libraryFile}`), { status: 400 })
  }
  if (parentId != null && (typeof parentId !== 'string' || !SAFE_ITEM_ID_RE.test(parentId))) {
    throw Object.assign(new Error(`Invalid parentId: ${parentId}`), { status: 400 })
  }

  const records = Array.isArray(explicitRecords) && explicitRecords.length
    ? explicitRecords
    : (await readRoomRecords(project)) || []

  let resolvedBackdrop = backdrop || null
  if (!resolvedBackdrop && (region || page)) {
    const outputDir = getOutputDir ? getOutputDir(project) : null
    resolvedBackdrop = await resolveSvgPageBackdrop({
      records,
      region,
      page: page != null ? Number(page) : null,
      project: projectRecord,
      outputDir,
    })
  }

  // If page was requested with no explicit region, capture the whole page bounds
  let effectiveRegion = region || null
  if (!effectiveRegion && !frameId && !(Array.isArray(shapeIds) && shapeIds.length) && resolvedBackdrop?.bounds) {
    effectiveRegion = resolvedBackdrop.bounds
  }

  const effectiveTitle = String(title || '').trim()
    || (frameId && records.find(r => r?.id === frameId)?.props?.name)
    || (resolvedBackdrop?.page ? `Page ${resolvedBackdrop.page} capture` : 'Canvas capture')

  const captured = captureTldrawToSvg({
    records,
    shapeIds: Array.isArray(shapeIds) && shapeIds.length ? shapeIds : null,
    frameId: frameId || null,
    bounds: effectiveRegion,
    backdrop: resolvedBackdrop,
    padding: effectiveRegion ? 0 : padding,
    background,
    title: effectiveTitle,
  })
  if (!captured.ok) {
    throw Object.assign(new Error(captured.error), { status: 422 })
  }

  const sourceFiles = (await listSourceFiles(project)) || []
  const resolvedLibraryFile = pickCaptureLibraryFile(sourceFiles, libraryFile)
  const inferredParent = detachParent ? null : (parentId || inferParentFromShapes(records, shapeIds, frameId))

  const attemptCommit = async (attempt = 0) => {
    const headRevision = getHeadRevision ? await getHeadRevision(project) : null
    const existing = await readProjectTextFile({
      project,
      relPath: resolvedLibraryFile,
      readAcceptedFile,
      readDiskFile,
    })
    const existingEntries = parseLibraryCaptureSections(existing.text || '')
    const existingIds = new Set(existingEntries.map(e => e.itemId))

    const version = computeNextVersion(existingEntries, inferredParent)
    let itemId = buildLibraryCaptureId({
      title: effectiveTitle,
      version,
      svgText: captured.svg,
    })
    while (existingIds.has(itemId)) {
      itemId = `${itemId}-${randomBytes(2).toString('hex')}`
    }

    const assetPath = `${LIBRARY_ASSETS_DIR}/${itemId}.svg`
    const envelopePath = captured.envelope ? `${LIBRARY_ASSETS_DIR}/${itemId}.tlda-capture.json` : null
    const capturedAt = new Date().toISOString()

    const provenance = {
      schemaVersion: 1,
      itemId,
      title: effectiveTitle,
      version,
      parentId: inferredParent || null,
      captureKind: captured.captureKind,
      editable: captured.editable,
      hasNativeOverlay: captured.hasNativeOverlay,
      assetPath,
      envelopePath,
      libraryFile: resolvedLibraryFile,
      sourceProject: project,
      sourceRevision: headRevision || existing.revision || null,
      sourceFile: resolvedBackdrop?.sourceFile || null,
      page: resolvedBackdrop?.page || (page != null ? Number(page) : null),
      bounds: captured.bounds,
      nativeShapeCount: captured.nativeShapeCount,
      excludedShapeCount: captured.excludedShapeCount,
      fidelityNote: captured.fidelityNote,
      capturedAt,
    }

    const sectionMarkdown = formatLibraryCaptureSection(provenance)
    const nextLibraryMd = appendLibraryCaptureSection(existing.text || '', sectionMarkdown)

    const files = [
      { path: assetPath, content: captured.svg, encoding: 'utf8' },
      { path: resolvedLibraryFile, content: nextLibraryMd, encoding: 'utf8' },
    ]
    if (envelopePath && captured.envelope) {
      const envelopeDoc = {
        ...captured.envelope,
        provenance,
      }
      files.push({
        path: envelopePath,
        content: JSON.stringify(envelopeDoc, null, 2) + '\n',
        encoding: 'utf8',
      })
    }

    let committedRevision = headRevision || null
    let commitMode = 'source-room'

    if (submitFiles) {
      const submitted = await submitFiles(project, {
        files,
        expectedRevision: headRevision,
        ...(editedBy ? { editedBy } : {}),
      })
      if (submitted?.status === 409 && attempt < 3 && /expectedRevision|WrongHead|newer|stale base/i.test(String(submitted?.body?.error || ''))) {
        return attemptCommit(attempt + 1)
      }
      const canFallbackUnlinked = !headRevision && !projectRecord.sourceOwner && getSourceDir && submitted?.status === 409 && /is not syncing/i.test(String(submitted?.body?.error || ''))
      if (canFallbackUnlinked) {
        await writeFilesToLocalSourceDir(getSourceDir(project), files)
        commitMode = 'local-source-dir'
      } else if (!submitted?.body?.ok && submitted?.status !== 202 && submitted?.status !== 200) {
        throw Object.assign(
          new Error(submitted?.body?.error || `Failed to commit library capture (HTTP ${submitted?.status || 500})`),
          { status: submitted?.status || 500 },
        )
      } else {
        committedRevision = submitted?.body?.revision || committedRevision
        // `sourceRoomDaemon.submitFiles` returns 202 once the proposal is admitted;
        // verify the committed asset is actually readable from accepted source
        // before replying 201 so immediate image loads, list reads, and Reopen
        // never observe a transient 404 or stale library list.
        if (readAcceptedFile && submitted?.body?.status !== 'unchanged') {
          const deadline = Date.now() + 12_000
          while (Date.now() < deadline) {
            let visible = null
            try {
              visible = await readAcceptedFile(project, assetPath)
            } catch {
              // Accepted head may still be advancing while the proposal settles.
              visible = null
            }
            if (visible?.content != null) {
              committedRevision = visible.sourceRevision || committedRevision
              break
            }
            await new Promise(resolve => setTimeout(resolve, 60))
          }
        }
      }
    } else if (!projectRecord.sourceOwner && getSourceDir) {
      await writeFilesToLocalSourceDir(getSourceDir(project), files)
      commitMode = 'local-source-dir'
    } else {
      throw Object.assign(new Error('source-room Git submission is not configured'), { status: 503 })
    }

    const references = formatLibraryCaptureReferences({
      project,
      libraryFile: resolvedLibraryFile,
      itemId,
      title: effectiveTitle,
      assetPath,
      version,
      targetFile,
    })

    return {
      ok: true,
      itemId,
      title: effectiveTitle,
      version,
      parentId: inferredParent || null,
      libraryFile: resolvedLibraryFile,
      assetPath,
      envelopePath,
      captureKind: captured.captureKind,
      editable: captured.editable,
      hasNativeOverlay: captured.hasNativeOverlay,
      nativeShapeCount: captured.nativeShapeCount,
      excludedShapeCount: captured.excludedShapeCount,
      fidelityNote: captured.fidelityNote,
      width: captured.width,
      height: captured.height,
      bounds: captured.bounds,
      sourceRevision: committedRevision,
      commitMode,
      provenance,
      ...references,
    }
  }

  return attemptCommit(0)
}

async function writeFilesToLocalSourceDir(sourceDir, files) {
  for (const file of files) {
    const dest = resolveContainedPath(sourceDir, file.path)
    await mkdir(dirname(dest), { recursive: true })
    const data = file.encoding === 'base64'
      ? Buffer.from(String(file.content || ''), 'base64')
      : Buffer.from(String(file.content || ''), 'utf8')
    await writeFile(dest, data)
  }
}

/**
 * List saved Library capture entries in `project` (reading `libraryFile` or all
 * candidate Markdown library files).
 */
export async function listProjectLibraryCaptures({
  project,
  libraryFile = '',
  readProject,
  listSourceFiles,
  readAcceptedFile,
  readDiskFile,
}) {
  const projectRecord = await readProject(project)
  if (!projectRecord) {
    throw Object.assign(new Error(`Project "${project}" not found.`), { status: 404 })
  }
  const sourceFiles = (await listSourceFiles(project)) || []
  const candidates = libraryFile
    ? [normalizeRelPath(libraryFile)]
    : [...new Set([
      pickCaptureLibraryFile(sourceFiles, ''),
      ...sourceFiles.filter(f => /\.(?:md|markdown|qmd)$/i.test(f) && /(?:^|\/|\.)library\./i.test(f)),
    ])]

  const items = []
  const seen = new Set()
  for (const file of candidates) {
    if (!isSafeRelativeFile(file)) continue
    const { text } = await readProjectTextFile({ project, relPath: file, readAcceptedFile, readDiskFile })
    if (!text) continue
    for (const entry of parseLibraryCaptureSections(text)) {
      if (seen.has(entry.itemId)) continue
      seen.add(entry.itemId)
      const refs = formatLibraryCaptureReferences({
        project,
        libraryFile: entry.libraryFile || file,
        itemId: entry.itemId,
        title: entry.title,
        assetPath: entry.assetPath,
        version: entry.version,
      })
      const item = { ...entry, ...refs }
      // A background reading kept beside the item, never inside its immutable
      // section. Present only when a save of handwriting was read afterwards.
      const sidecarPath = `${LIBRARY_ASSETS_DIR}/${entry.itemId}.transcription.json`
      if (sourceFiles.map(normalizeRelPath).includes(sidecarPath)) {
        const sidecar = await readProjectTextFile({ project, relPath: sidecarPath, readAcceptedFile, readDiskFile })
        if (sidecar.text) {
          try {
            const parsed = JSON.parse(sidecar.text)
            if (typeof parsed?.latex === 'string' && parsed.latex.trim()) {
              item.transcription = parsed.latex
              item.transcriptionVerified = parsed.verified === true
            }
          } catch { /* a malformed sidecar reads as no transcription */ }
        }
      }
      items.push(item)
    }
  }
  return { ok: true, project, items }
}

/**
 * Read one saved Library capture entry, its SVG, and (when present) its native
 * editable envelope JSON for reopening onto the canvas.
 */
export async function readProjectLibraryCapture({
  project,
  itemId,
  libraryFile = '',
  readProject,
  listSourceFiles,
  readAcceptedFile,
  readDiskFile,
}) {
  if (typeof itemId !== 'string' || !SAFE_ITEM_ID_RE.test(itemId)) {
    throw Object.assign(new Error(`Invalid capture itemId: ${itemId}`), { status: 400 })
  }
  const { items } = await listProjectLibraryCaptures({
    project,
    libraryFile,
    readProject,
    listSourceFiles,
    readAcceptedFile,
    readDiskFile,
  })
  const entry = items.find(i => i.itemId === itemId)
  if (!entry) {
    throw Object.assign(new Error(`Library capture "${itemId}" not found in "${project}".`), { status: 404 })
  }
  const svgRead = entry.assetPath && isSafeRelativeFile(entry.assetPath)
    ? await readProjectTextFile({ project, relPath: entry.assetPath, readAcceptedFile, readDiskFile })
    : { text: null }
  let envelope = null
  if (entry.envelopePath && isSafeRelativeFile(entry.envelopePath)) {
    const envRead = await readProjectTextFile({ project, relPath: entry.envelopePath, readAcceptedFile, readDiskFile })
    if (envRead.text) {
      try {
        envelope = JSON.parse(envRead.text)
      } catch {
        envelope = null
      }
    }
  }
  return {
    ok: true,
    item: entry,
    svg: svgRead.text,
    envelope,
  }
}

/**
 * Keep a background handwriting reading with its saved item. The item's own
 * section is immutable, so the LaTeX lands in a sidecar asset committed on
 * its own; list/read merge it back in, always marked not checked.
 */
export async function attachProjectLibraryTranscription({
  project,
  itemId,
  latex,
  readProject,
  listSourceFiles,
  getHeadRevision,
  readAcceptedFile,
  readDiskFile,
  getSourceDir,
  submitFiles,
  editedBy = null,
}) {
  if (typeof itemId !== 'string' || !SAFE_ITEM_ID_RE.test(itemId)) {
    throw Object.assign(new Error(`Invalid capture itemId: ${itemId}`), { status: 400 })
  }
  const text = typeof latex === 'string' ? latex.trim() : ''
  if (!text || text.length > 4000) {
    throw Object.assign(new Error('A non-empty latex transcription of at most 4000 characters is required.'), { status: 400 })
  }
  const projectRecord = await readProject(project)
  if (!projectRecord) {
    throw Object.assign(new Error(`Project "${project}" not found.`), { status: 404 })
  }
  const { items } = await listProjectLibraryCaptures({ project, readProject, listSourceFiles, readAcceptedFile, readDiskFile })
  if (!items.some(item => item.itemId === itemId)) {
    throw Object.assign(new Error(`Library capture "${itemId}" not found in "${project}".`), { status: 404 })
  }
  const sidecarPath = `${LIBRARY_ASSETS_DIR}/${itemId}.transcription.json`
  const files = [{
    path: sidecarPath,
    content: JSON.stringify({ latex: text, verified: false, updatedAt: new Date().toISOString() }, null, 2) + '\n',
    encoding: 'utf8',
  }]
  if (submitFiles) {
    const headRevision = getHeadRevision ? await getHeadRevision(project) : null
    const submitted = await submitFiles(project, { files, expectedRevision: headRevision, ...(editedBy ? { editedBy } : {}) })
    if (!submitted?.body?.ok && submitted?.status !== 202 && submitted?.status !== 200) {
      if (!(!headRevision && !projectRecord.sourceOwner && getSourceDir && submitted?.status === 409 && /is not syncing/i.test(String(submitted?.body?.error || '')))) {
        throw Object.assign(new Error(submitted?.body?.error || `Failed to attach transcription (HTTP ${submitted?.status || 500})`), { status: submitted?.status || 500 })
      }
      await writeFilesToLocalSourceDir(getSourceDir(project), files)
    }
  } else if (!projectRecord.sourceOwner && getSourceDir) {
    await writeFilesToLocalSourceDir(getSourceDir(project), files)
  } else {
    throw Object.assign(new Error('source-room Git submission is not configured'), { status: 503 })
  }
  return { ok: true, itemId, transcription: text, transcriptionVerified: false, transcriptionPath: sidecarPath }
}
