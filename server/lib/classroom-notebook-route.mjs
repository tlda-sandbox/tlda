import crypto from 'node:crypto'
import express from 'express'
import { bringDrawingsIn } from './classroom-drawings.mjs'
import { answerOf, knowDrawings, placedDrawings } from '../../packages/tlda-notebook/src/core/drawings.mjs'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync, strFromU8 } from 'fflate'
import { sendFileCompressed } from './app-assets.mjs'
import { assertCleanStudentPage } from './student-companions.mjs'
import { lastBodyCloseIndex } from './html-body.mjs'
import { resolveContainedPath } from './path-containment.mjs'
import {
  classroomAttachmentLinked,
  classroomLinkedAttachmentMessage,
  classroomLinkedPaths,
} from '../../packages/tlda-notebook/src/core/library-links.mjs'
import {
  defaultClassroomChunkInfo,
  prepareClassroomQmdDraft,
  readClassroomQmdAnswerIds,
  stripClassroomAnswerPlaceholders,
} from '../../packages/tlda-notebook/src/core/qmd-chunks.mjs'
import {
  classroomDraftRevision,
  initClassroomDraftRepo,
  listClassroomDraftFiles,
  readClassroomDraftFile,
  readClassroomDraftSource,
  readHandedOutSource,
  saveClassroomDraftSource,
  zipClassroomDraft,
} from './classroom-draft-source.mjs'
import { correctedParts, firstSeen, homeworkParts } from './classroom-homework-corrections.mjs'
import { classroomRunContext, codeForBrowser } from './classroom-run-context.mjs'
import { findSharedImageInDir } from './deck-r-context.mjs'
import { CLASSROOM_TABLE_LIMIT } from '../../packages/tlda-notebook/src/core/result-table.mjs'
import { validateCropMeta, validateSafeSvgMarkup } from '../../packages/tlda-notebook/src/core/crop.mjs'
import { injectBridge } from './html-injector.mjs'
import { homeworkNotebookPage, pageRoomId, studentOverlayRoomId } from '../../shared/classroom-rooms.mjs'
import { FIRST_PARTY_CLASSROOM_COOKIE, setClassroomCookie } from './classroom-reader-session.mjs'

const MAX_PHOTO_BYTES = 8 * 1024 * 1024
const MAX_SVG_BYTES = 4 * 1024 * 1024
const MAX_PDF_BYTES = 16 * 1024 * 1024
const DEFAULT_PDFJS_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../dist/assets/pdfjs')
const MAX_QMD_CHARS = 512_000
const MAX_RUN_CHARS = 8 * 1024 * 1024
const MAX_RUNS = 500
const DEVICE_TRANSFER_TTL_MS = 10 * 60 * 1000
const UUID_OR_SHA = /^[a-f0-9-]{36,64}$/
const SAFE_QUESTION_ID = /^[A-Za-z0-9_-]{1,128}$/
const SOLUTIONS_PATH_RE = /(?:^|\/)[^/]*(?:-|\.)solutions(?:\.html|_files\/|\.handout_files\/|-handout\.(?:zip|pdf))/i
const DRAFT_PICTURE = /\.(?:png|jpe?g|gif|webp|svg|heic|heif|bmp|tiff?|pdf)$/i
const RUN_FILE = /\.(?:csv|tsv|wav|rds|rdata|json|txt|r)$/i
const JUNK_ZIP_ENTRY = /(^|\/)(?:__MACOSX\/|\.DS_Store$|Thumbs\.db$)/

function safeSlug(questionId) {
  return String(questionId || '')
    .replace(/^exr-/, '')
    .replace(/[^a-z0-9_-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'q'
}

function normalizeBookPage(bookPageFile) {
  if (typeof bookPageFile !== 'string') return null
  const clean = bookPageFile.replace(/^\/+/, '').replace(/^(?:app|_book|static\/book|static)\//, '')
  if (!clean || clean.split('/').some(part => !part || part === '.' || part === '..')) return null
  return clean
}

const postedNames = new Map()
/** The homework a posted page's own .qmd says it is, read again only when the page changes. */
async function postedHomeworkName(file) {
  const { ctimeMs, ino } = await stat(file)
  const known = postedNames.get(file)
  if (known?.ctimeMs === ctimeMs && known.ino === ino) return known.name
  const source = /<script\b[^>]*\bapplication\/x-quarto-qmd\b[^>]*>([\s\S]*?)<\/script>/i.exec(await readFile(file, 'utf8'))?.[1] || ''
  const header = /^\s*---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(source)?.[1] || ''
  const name = /^tlda-classroom-assignment[ \t]*:[ \t]*(["']?)(.+?)\1[ \t]*$/m.exec(header)?.[2] || null
  postedNames.set(file, { ctimeMs, ino, name })
  return name
}

/**
 * The homework with its page. One that was given only a name and a due date has
 * the posted page whose .qmd carries that name, also when it is posted later.
 */
async function withPostedPage(assignment, publicationDir) {
  if (!assignment || assignment.bookPageFile || !publicationDir) return assignment
  for (const root of ['static/book', 'static', '.']) {
    const folder = join(publicationDir, root, 'homework')
    const pages = (await readdir(folder).catch(() => [])).filter(name => name.endsWith('.html') && !SOLUTIONS_PATH_RE.test(name)).sort()
    for (const name of pages) {
      if (await postedHomeworkName(join(folder, name)) === assignment.id) return { ...assignment, bookPageFile: `homework/${name}` }
    }
  }
  return assignment
}

function escapeAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function draftKey(assignmentId, studentId) {
  return crypto.createHash('sha256').update(JSON.stringify([assignmentId, studentId])).digest('hex')
}

function decodeBase64Payload(dataUrl) {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return null
  return Buffer.from(dataUrl.slice(comma + 1), 'base64')
}

function validateAttachment({ questionId, kind, data, name }) {
  const slug = safeSlug(questionId)
  if (kind === 'table') {
    if (typeof data !== 'string' || !data.startsWith('| ') || data.length > CLASSROOM_TABLE_LIMIT) {
      return { error: 'The table must be a Markdown table under 96,000 characters.' }
    }
    return { kind: 'table', mimeType: 'text/markdown', name: null, data, pathForSeq: null }
  }
  if (kind === 'photo' || kind === 'plot' || kind === 'pdf') {
    const raw = String(data || '')
    const isPdfData = /^data:application\/pdf(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw)
    if (kind === 'pdf' || (kind === 'photo' && isPdfData)) {
      if (!isPdfData) return { error: 'Choose a PDF file under 16 MB.' }
      const cleaned = isPdfData[1].replace(/\s+/g, '')
      if (cleaned.length > Math.ceil(MAX_PDF_BYTES * 4 / 3) + 64) {
        return { error: 'Choose a PDF file under 16 MB.' }
      }
      const bytes = Buffer.from(cleaned, 'base64')
      if (bytes.length === 0 || bytes.length > MAX_PDF_BYTES || bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
        return { error: 'The uploaded file is not a valid PDF document.' }
      }
      const label = typeof name === 'string' && name.trim() ? name.trim().slice(0, 120) : null
      return {
        kind: 'pdf',
        mimeType: 'application/pdf',
        name: label,
        data: `data:application/pdf;base64,${cleaned}`,
        pathForSeq: seq => `photos/${slug}-${String(seq).padStart(2, '0')}.pdf`,
      }
    }
    const svgMatch = /^data:image\/svg\+xml(?:;charset=[^;,]*)?;base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw)
    if (svgMatch) {
      if (kind !== 'plot' && kind !== 'photo') return { error: 'SVG uploads are supported only for plots and cropped figures.' }
      const cleaned = svgMatch[1].replace(/\s+/g, '')
      if (cleaned.length > Math.ceil(MAX_SVG_BYTES * 4 / 3) + 64) {
        return { error: 'The rendered SVG plot exceeds 4 MB.' }
      }
      const bytes = Buffer.from(cleaned, 'base64')
      if (bytes.length === 0 || bytes.length > MAX_SVG_BYTES) {
        return { error: 'The rendered SVG plot exceeds 4 MB.' }
      }
      const checkedSvg = validateSafeSvgMarkup(bytes.toString('utf8'))
      if (!checkedSvg.ok) return { error: checkedSvg.error }
      const normalizedBase64 = Buffer.from(checkedSvg.value, 'utf8').toString('base64')
      const tag = kind === 'plot' ? '-plot' : ''
      return {
        kind,
        mimeType: 'image/svg+xml',
        name: null,
        data: `data:image/svg+xml;base64,${normalizedBase64}`,
        pathForSeq: seq => `photos/${slug}${tag}-${String(seq).padStart(2, '0')}.svg`,
      }
    }
    const match = /^data:image\/(jpeg|png|webp|heic|heif);base64,([A-Za-z0-9+/=]+)$/i.exec(raw)
    if (!match || raw.length > Math.ceil(MAX_PHOTO_BYTES * 4 / 3) + 64) {
      return { error: kind === 'plot' ? 'The rendered plot must be a PNG or SVG under 8 MB.' : 'Choose a JPEG, PNG, WebP, HEIF photo (under 8 MB) or PDF (under 16 MB).' }
    }
    const subtype = match[1].toLowerCase()
    if (kind === 'plot' && subtype !== 'png') return { error: 'The rendered plot must be a PNG or SVG under 8 MB.' }
    const suffix = subtype === 'jpeg' ? 'jpg' : subtype
    const tag = kind === 'plot' ? '-plot' : ''
    return {
      kind,
      mimeType: `image/${subtype}`,
      name: null,
      data: `data:image/${subtype};base64,${match[2]}`,
      pathForSeq: seq => `photos/${slug}${tag}-${String(seq).padStart(2, '0')}.${suffix}`,
    }
  }
  return { error: 'Unsupported library attachment type.' }
}

function formatQuestionLibrary(items, apiBase) {
  let photoCount = 0
  let plotCount = 0
  let pdfCount = 0
  let tableCount = 0
  const photos = []
  const tables = []
  for (const item of items) {
    if (item.kind === 'photo' || item.kind === 'plot' || item.kind === 'pdf') {
      const name = item.kind === 'plot'
        ? `Plot ${++plotCount}`
        : item.kind === 'pdf'
          ? (item.name || `PDF ${++pdfCount}`)
          : item.meta?.ink ? `Drawing ${item.meta.ink.number}` : item.meta?.handwriting ? 'Handwriting' : `Photo ${++photoCount}`
      photos.push({
        id: item.id,
        kind: item.kind,
        mimeType: item.mimeType || null,
        path: item.path,
        name,
        url: `${apiBase}/${item.path}`,
        meta: item.meta || null,
        removed: item.removed === true,
      })
    } else if (item.kind === 'table' && !item.removed) {
      tables.push({
        id: item.id,
        markdown: item.data,
        name: `Table ${++tableCount}`,
      })
    }
  }
  const byId = new Map(photos.map(item => [item.id, item]))
  for (const photo of photos) {
    if (photo.meta?.parentId) {
      const parent = byId.get(photo.meta.parentId)
      photo.parentName = parent?.name || null
      photo.parentRemoved = parent ? parent.removed : true
    } else {
      photo.parentName = null
      photo.parentRemoved = false
    }
  }
  return { photos, tables }
}

function extractSeedFromArchive(archiveBytes, assignmentId) {
  const unpacked = unzipSync(new Uint8Array(archiveBytes))
  const entries = Object.entries(unpacked).filter(([name]) => !JUNK_ZIP_ENTRY.test(name) && !name.endsWith('/'))
  if (!entries.length) throw new Error(`The handout archive for ${assignmentId} is empty.`)
  const firstSegments = new Set(entries.map(([name]) => name.includes('/') ? name.split('/')[0] : ''))
  const commonPrefix = firstSegments.size === 1 && !firstSegments.has('') ? `${[...firstSegments][0]}/` : ''
  const files = entries.map(([name, bytes]) => ({
    path: commonPrefix && name.startsWith(commonPrefix) ? name.slice(commonPrefix.length) : name,
    bytes: Buffer.from(bytes),
  })).filter(entry => entry.path && !entry.path.split('/').some(part => !part || part === '.' || part === '..' || part === '.git'))

  const qmdCandidates = files.filter(file =>
    /\.qmd$/i.test(file.path)
    && !/(?:^|\/)(?:shared|\.support)\//i.test(file.path)
    && !/\.qmd\.support\//i.test(file.path),
  )
  const withAnswers = qmdCandidates.filter(file => readClassroomQmdAnswerIds(file.bytes.toString('utf8')).length > 0)
  const chosen = withAnswers.length === 1
    ? withAnswers[0]
    : withAnswers.find(file => basename(file.path, '.qmd') === assignmentId)
      || qmdCandidates.find(file => basename(file.path, '.qmd') === assignmentId)
      || (qmdCandidates.length === 1 ? qmdCandidates[0] : withAnswers[0] || qmdCandidates[0])
  if (!chosen) throw new Error(`The handout archive for ${assignmentId} does not contain an editable .qmd file.`)

  const preparedSource = stripClassroomAnswerPlaceholders(prepareClassroomQmdDraft(chosen.bytes.toString('utf8')))
  const seededFiles = files.map(file =>
    file.path === chosen.path ? { path: file.path, bytes: Buffer.from(preparedSource, 'utf8') } : file,
  )
  return { qmdFile: chosen.path, files: seededFiles, parts: homeworkParts(chosen.bytes.toString('utf8'), files) }
}

const sums = new Map()
/** A file's SHA-256, worked out again only when the file changes. */
async function sumOf(file) {
  const { mtimeMs, size } = await stat(file), known = sums.get(file)
  if (known?.mtimeMs === mtimeMs && known.size === size) return known.sum
  const sum = crypto.createHash('sha256').update(await readFile(file)).digest('hex')
  sums.set(file, { mtimeMs, size, sum })
  return sum
}

/**
 * The R packages posted beside the page's own R runtime, when the course posts
 * them. `posted` is where the public copy is, for a page that checks both sums: its
 * own list may be newer by then than the one it was told of.
 */
async function pageSharedImage(page, site) {
  const runtime = page && /<script\b[^>]*\bsrc=["']([^"']*\/)live-runtime\.js["']/i.exec(page.html)?.[1]
  if (!runtime || /^(?:[a-z]+:|\/)/i.test(runtime)) return null
  const folder = posix.join(posix.dirname(page.relPage), runtime)
  try {
    const here = resolveContainedPath(page.rootDir, folder), found = await findSharedImageInDir(here)
    return found && site ? { ...found, posted: `${site}/book/${folder}`, sha256: await sumOf(join(here, found.dataFile)), metadataSha256: await sumOf(join(here, found.metadataFile)) } : found
  }
  catch { return null }
}

const checkedPages = new Map()
/**
 * A homework's page, refused if it shows a solution or teaching notes. Each file of
 * the page asks for this, so it is read and checked again only when it has changed.
 */
async function readCheckedPage(file, label) {
  const { ctimeMs, mtimeMs, size, ino } = await stat(file), version = [ctimeMs, mtimeMs, size, ino].join()
  const known = checkedPages.get(file)
  if (known?.version === version) return known.html
  const html = await readFile(file, 'utf8')
  assertCleanStudentPage(html, label)
  checkedPages.set(file, { version, html })
  return html
}

/**
 * Resolve the checked student HTML page and asset root for an assignment.
 * Refuses any solutions or teaching-notes leak via `assertCleanStudentPage`.
 */
export async function resolveAssignmentHandoutPage(assignment, {
  resolveHandoutDerivative = null,
  classroomPublicationDir = null,
  projectDir = null,
  readProject = null,
  cacheRoot = null,
  storeRoot = null,
  projectsDir = null,
  readLifecycles = null,
} = {}) {
  const relPage = normalizeBookPage(assignment?.bookPageFile)
  const stem = relPage ? basename(relPage, '.html') : null
  const resolvedCacheRoot = typeof cacheRoot === 'function' ? cacheRoot() : cacheRoot
  const resolvedPublicationDir = typeof classroomPublicationDir === 'function' ? classroomPublicationDir() : classroomPublicationDir

  // 1. Checked classroom delivery cache (for homework master projects)
  const docCandidates = [...new Set([assignment?.handoutDocKey, assignment?.sourceDocKey].filter(Boolean))]
  if (resolveHandoutDerivative && relPage && resolvedCacheRoot) {
    for (const docKey of docCandidates) {
      const project = readProject ? await readProject(docKey).catch(() => null) : null
      if (!project) continue
      const outcome = await resolveHandoutDerivative({
        name: docKey,
        filePath: relPage,
        project,
        cacheRoot: resolvedCacheRoot,
        storeRoot,
        projectsDir,
        readLifecycles,
      }).catch(() => null)
      if (outcome?.status === 200 && existsSync(outcome.filePath)) {
        const suffix = join(...relPage.split('/'))
        const rootDir = outcome.filePath.endsWith(suffix)
          ? outcome.filePath.slice(0, -suffix.length).replace(/[/\\]+$/, '')
          : dirname(outcome.filePath)
        const html = await readCheckedPage(outcome.filePath, `${assignment.id}:${relPage}`)
        return { rootDir, relPage, html, stem, source: 'delivery-cache' }
      }
    }
  }

  // 2. Mounted static publication directory
  if (resolvedPublicationDir && relPage) {
    const candidates = [
      { rootDir: join(resolvedPublicationDir, 'static', 'book'), rel: relPage },
      { rootDir: join(resolvedPublicationDir, 'static'), rel: relPage },
      { rootDir: resolvedPublicationDir, rel: relPage },
    ]
    for (const candidate of candidates) {
      if (!existsSync(candidate.rootDir)) continue
      let full
      try { full = resolveContainedPath(candidate.rootDir, candidate.rel) } catch { continue }
      if (existsSync(full) && statSync(full).isFile()) {
        const html = await readCheckedPage(full, `${assignment.id}:${candidate.rel}`)
        return { rootDir: candidate.rootDir, relPage: candidate.rel, html, stem, source: 'publication' }
      }
    }
  }

  // 3. Dedicated handout project output directory (if configured)
  if (assignment?.handoutDocKey && projectDir && relPage) {
    const baseDir = projectDir(assignment.handoutDocKey)
    const candidates = [
      join(baseDir, 'output'),
      join(baseDir, 'html'),
      baseDir,
    ]
    for (const rootDir of candidates) {
      if (!existsSync(rootDir)) continue
      let full
      try { full = resolveContainedPath(rootDir, relPage) } catch { continue }
      if (existsSync(full) && statSync(full).isFile()) {
        const html = await readCheckedPage(full, `${assignment.id}:${relPage}`)
        return { rootDir, relPage, html, stem, source: 'handout-project' }
      }
    }
  }

  return null
}

/**
 * Resolve the handout ZIP archive used to seed a student's initial Git draft.
 */
export async function resolveAssignmentHandoutArchive(assignment, {
  readIssuedTemplate = null,
  deriveHandout = null,
  resolveHandoutDerivative = null,
  classroomPublicationDir = null,
  readProject = null,
  cacheRoot = null,
  storeRoot = null,
  projectsDir = null,
  readLifecycles = null,
} = {}) {
  if (assignment?.templateSourceEnvironment && readIssuedTemplate) {
    const issued = await readIssuedTemplate(assignment, { includeArchive: true })
    if (issued?.archive) return Buffer.from(issued.archive)
  }

  const relPage = normalizeBookPage(assignment?.bookPageFile)
  const stem = relPage ? basename(relPage, '.html') : null
  const archiveRel = stem ? `homework/handouts/${stem}-handout.zip` : null
  const resolvedCacheRoot = typeof cacheRoot === 'function' ? cacheRoot() : cacheRoot
  const resolvedPublicationDir = typeof classroomPublicationDir === 'function' ? classroomPublicationDir() : classroomPublicationDir

  if (resolveHandoutDerivative && archiveRel && resolvedCacheRoot) {
    for (const docKey of [...new Set([assignment?.handoutDocKey, assignment?.sourceDocKey].filter(Boolean))]) {
      const project = readProject ? await readProject(docKey).catch(() => null) : null
      if (!project) continue
      const outcome = await resolveHandoutDerivative({
        name: docKey,
        filePath: archiveRel,
        project,
        cacheRoot: resolvedCacheRoot,
        storeRoot,
        projectsDir,
        readLifecycles,
      }).catch(() => null)
      if (outcome?.status === 200 && existsSync(outcome.filePath)) {
        return readFile(outcome.filePath)
      }
    }
  }

  if (resolvedPublicationDir && archiveRel) {
    for (const base of [
      join(resolvedPublicationDir, 'static', 'book'),
      join(resolvedPublicationDir, 'static'),
      resolvedPublicationDir,
    ]) {
      if (!existsSync(base)) continue
      let full
      try { full = resolveContainedPath(base, archiveRel) } catch { continue }
      if (existsSync(full) && statSync(full).isFile()) return readFile(full)
    }
  }

  if (deriveHandout && (assignment?.templateDocKey || assignment?.sourceDocKey) && assignment?.templateVersion && assignment?.handoutFilter) {
    return Buffer.from(await deriveHandout({
      sourceDocKey: assignment.templateDocKey || assignment.sourceDocKey,
      sourceVersion: assignment.templateVersion,
      handoutFilter: assignment.handoutFilter,
      templateSourceFile: assignment.templateSourceFile,
      assignmentId: assignment.id,
    }))
  }

  return null
}

/**
 * Shared draft manager used by both the browser notebook API and the Git HTTP
 * endpoint (`/git/classroom/assignments/:assignmentId/draft.git/*`).
 */
export function createClassroomDraftManager({
  store,
  draftsRoot,
  resolveHandoutPage = null,
  resolveHandoutArchive = null,
  handoutDeps = {},
}) {
  const inflightInit = new Map()
  let readRoomRecords = null
  const drawing = new Map()

  function draftPaths(assignmentId, studentId) {
    const dir = join(draftsRoot, 'classroom-drafts', draftKey(assignmentId, studentId))
    return { dir, repoPath: join(dir, 'draft.git'), metaPath: join(dir, 'meta.json') }
  }

  const publicationDir = () => typeof handoutDeps.classroomPublicationDir === 'function' ? handoutDeps.classroomPublicationDir() : handoutDeps.classroomPublicationDir

  const withPage = assignment => withPostedPage(assignment, publicationDir())

  /** Where these pages are posted for everybody, if their manifest says. */
  async function postedSite() {
    const text = publicationDir() && await readFile(join(publicationDir(), 'manifest.json'), 'utf8').catch(() => null)
    const sites = Object.values((text && JSON.parse(text).documents) || {}).map(document => document?.classSiteUrl)
    return sites.find(url => /^https:\/\//.test(url || ''))?.replace(/\/$/, '') || null
  }

  async function resolvePage(assignment) {
    assignment = await withPage(assignment)
    return resolveHandoutPage
      ? resolveHandoutPage(assignment)
      : resolveAssignmentHandoutPage(assignment, handoutDeps)
  }

  async function resolveArchive(assignment) {
    assignment = await withPage(assignment)
    return resolveHandoutArchive
      ? resolveHandoutArchive(assignment)
      : resolveAssignmentHandoutArchive(assignment, handoutDeps)
  }

  /** The student's draft, with the handwriting in its answers as it is now. */
  async function ensureStudentDraft(assignment, studentId) {
    const draft = await findStudentDraft(assignment, studentId)
    if (!readRoomRecords) return draft
    // One at a time for each homework: those who ask meanwhile wait for the same answer.
    const key = `${assignment.id}\0${studentId}`
    if (!drawing.has(key)) {
      drawing.set(key, bringDrawingsIn({ ...draft, assignmentId: assignment.id, studentId, readRoomRecords, store })
        // The strokes are kept whatever happens here, and the next reader tries again.
        .catch(error => console.error(`[classroom] the handwriting in ${assignment.id} could not be brought up to date:`, error))
        .finally(() => drawing.delete(key)))
    }
    await drawing.get(key)
    return draft
  }

  async function findStudentDraft(assignment, studentId) {
    const key = `${assignment.id}\0${studentId}`
    const existing = inflightInit.get(key)
    if (existing) return existing
    const task = (async () => {
      const { dir, repoPath, metaPath } = draftPaths(assignment.id, studentId)
      if (existsSync(join(repoPath, 'HEAD')) && existsSync(metaPath)) {
        const meta = JSON.parse(await readFile(metaPath, 'utf8'))
        if (meta?.qmdFile) return { repoPath, qmdFile: meta.qmdFile }
      }
      const archive = await resolveArchive(assignment)
      if (!archive) {
        throw Object.assign(new Error(`No student handout archive is available yet for assignment "${assignment.id}".`), { status: 409 })
      }
      const { qmdFile, files, parts: began } = extractSeedFromArchive(archive, assignment.id)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await initClassroomDraftRepo(repoPath, files)
      await writeFile(metaPath, JSON.stringify({ qmdFile, began }) + '\n', { mode: 0o600 })
      return { repoPath, qmdFile }
    })()
    inflightInit.set(key, task)
    try { return await task }
    finally { inflightInit.delete(key) }
  }

  const postedHomeworks = new Map()
  /** The homework as it is posted now: its parts, a name for this version, and when its files came. Read again only when they change. */
  async function posted(assignment) {
    const page = normalizeBookPage((await withPage(assignment))?.bookPageFile)
    for (const root of page && publicationDir() ? ['static/book', 'static', '.'] : []) {
      const file = join(publicationDir(), root, 'homework/handouts', `${basename(page, '.html')}-handout.zip`)
      const found = await stat(file).catch(() => null)
      if (!found) continue
      const known = postedHomeworks.get(file)
      // Not its own time and size: two versions can share those.
      if (known?.ctimeMs === found.ctimeMs && known.ino === found.ino) return known
      const { parts } = extractSeedFromArchive(await readFile(file), assignment.id)
      const now = { ctimeMs: found.ctimeMs, ino: found.ino, mtimeMs: found.mtimeMs, parts, version: crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16) }
      postedHomeworks.set(file, now)
      return now
    }
    return null
  }

  /** What was corrected in this homework since the student began it, or null. */
  async function corrections(assignment, studentId, source) {
    const { began } = JSON.parse(await readFile(draftPaths(assignment.id, studentId).metaPath, 'utf8'))
    const now = began && await posted(assignment)
    if (!now) return null
    const at = await firstSeen(join(draftsRoot, 'classroom-posted', `${draftKey(assignment.id, '')}.json`), now.version, now.mtimeMs)
    const corrected = correctedParts({ began, posted: now.parts, own: homeworkParts(source) })
    return Object.values(corrected).some(parts => parts.length) ? { at, version: now.version, ...corrected } : null
  }

  async function resolveGitDraftForToken(token, assignmentId) {
    const student = store.studentForToken(token)
    if (!student) return null
    const assignment = store.getAssignment(assignmentId)
    if (!assignment || assignment.courseId !== student.courseId) return null
    const { repoPath } = await ensureStudentDraft(assignment, student.id)
    return repoPath
  }

  return {
    draftPaths,
    corrections,
    posted,
    resolvePage,
    postedSite,
    resolveArchive,
    ensureStudentDraft,
    resolveGitDraftForToken,
    /** Where the canvas's strokes are read from. */
    drawingsFrom(read) { readRoomRecords = read },
  }
}

/** A name for whose page this is, for what the browser keeps. It says nothing about who that is. */
const draftReader = studentId => crypto.createHash('sha256').update(`draft-reader:${studentId}`).digest('hex').slice(0, 16)

/** Whether a request from an open homework page is refused because another student has signed in since. */
export function refuseOtherReader(req, res) {
  const reader = req.headers['x-tlda-draft-reader']
  if (!reader || reader === draftReader(req.classroomPrincipal.studentId)) return false
  res.set('x-tlda-other-reader', '1').status(409).json({ error: 'Somebody else is signed in on this browser now. Sign in as yourself again to go on with this homework.' })
  return true
}

/**
 * Mount the student draft API under `/assignments/:assignmentId/draft/...`
 * inside `createClassroomRouter` (already gated by `classroomPrincipal`).
 */
export function attachClassroomDraftApiRoutes(router, { store, draftManager, qrSvg, readRoomRecords = null }) {
  draftManager.drawingsFrom?.(readRoomRecords)
  const resolveStudentAssignment = (req, res, next) => {
    // Before anything else is refused: an open page has to hear that its student
    // is gone, whoever is signed in now.
    if (refuseOtherReader(req, res)) return
    const principal = req.classroomPrincipal
    if (principal?.role !== 'student') {
      return res.status(403).json({ error: 'Student sign-in is required to edit a homework draft.' })
    }
    const assignment = store.getAssignment(req.params.assignmentId)
    if (!assignment) return res.status(404).json({ error: 'Assignment not found' })
    if (assignment.courseId !== principal.courseId) return res.status(403).json({ error: 'Forbidden' })
    req.classroomDraftAssignment = assignment
    next()
  }

  // A cell written in an editor has no name yet, and the page finds cells by name.
  const readPreparedSource = async (repoPath, qmdFile) => {
    const current = await readClassroomDraftSource(repoPath, qmdFile)
    let prepared
    try { prepared = prepareClassroomQmdDraft(current.source) }
    catch (error) {
      throw Object.assign(new Error(`This homework cannot be shown here until it is fixed in your editor. ${error.message} Fix it there, then sync again.`), { status: 409 })
    }
    if (prepared === current.source) return current
    const saved = await saveClassroomDraftSource(repoPath, qmdFile, { expectedRevision: current.revision, source: prepared })
    return { revision: saved.revision, source: saved.source ?? prepared }
  }

  const basePathFor = assignmentId => `/api/classroom/assignments/${encodeURIComponent(assignmentId)}/draft`

  router.get('/assignments/:assignmentId/draft/source', resolveStudentAssignment, async (req, res, next) => {
    try {
      const assignment = req.classroomDraftAssignment
      const studentId = req.classroomPrincipal.studentId
      const { repoPath, qmdFile } = await draftManager.ensureStudentDraft(assignment, studentId)
      res.set('Cache-Control', 'private, no-store')
      // So that a page left open learns that its homework was corrected.
      const version = await draftManager.posted(assignment).then(now => now?.version, () => null)
      if (version) res.set('x-tlda-homework', version)
      // An open page asks every few seconds whether anything changed.
      if (req.query?.since && req.query.since === await classroomDraftRevision(repoPath)) return res.sendStatus(204)
      const { revision, source } = await readPreparedSource(repoPath, qmdFile)
      const files = await listClassroomDraftFiles(repoPath, revision)
      const runContext = await classroomRunContext(qmdFile, async path =>
        files.includes(path) ? (await readClassroomDraftFile(repoPath, path, revision)).toString('utf8') : null)
      res.json({
        assignmentId: assignment.id,
        title: assignment.title,
        revision,
        document: source,
        handedOut: await readHandedOutSource(repoPath, qmdFile),
        qmdFile,
        defaultFence: defaultClassroomChunkInfo(source),
        questions: readClassroomQmdAnswerIds(source),
        runContext,
        sharedImage: await pageSharedImage(await draftManager.resolvePage(assignment), await draftManager.postedSite()),
        resources: files.filter(path => RUN_FILE.test(path)),
        corrected: await draftManager.corrections(assignment, studentId, source).catch(error => { console.error(`[classroom] Corrections to ${assignment.id} were not read: ${error.message}`); return null }),
      })
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message })
      next(error)
    }
  })

  router.put('/assignments/:assignmentId/draft/source', resolveStudentAssignment, async (req, res, next) => {
    const assignment = req.classroomDraftAssignment
    const studentId = req.classroomPrincipal.studentId
    const { document: sent, revision, changeId } = req.body || {}
    let document = sent
    if (typeof document !== 'string' || document.length > MAX_QMD_CHARS
      || typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision)
      || typeof changeId !== 'string' || !/^[a-f0-9-]{36}$/.test(changeId)) {
      return res.status(422).json({ error: 'The draft is missing its QMD source, revision or change ID.' })
    }
    try {
      const { repoPath, qmdFile } = await draftManager.ensureStudentDraft(assignment, studentId)
      // A page that has made room for its first stroke, and the picture already made of it here.
      document = knowDrawings(sent, placedDrawings((await readClassroomDraftSource(repoPath, qmdFile)).source))
      const apiBase = basePathFor(assignment.id)
      const pageBase = `/classroom/assignments/${encodeURIComponent(assignment.id)}/draft`
      const linkedPaths = classroomLinkedPaths(document, [apiBase, pageBase])
      const library = store.listDraftLibrary(assignment.id, studentId)
      const attachments = library
        .filter(item => item.path && linkedPaths.has(item.path))
        .map(item => ({ path: item.path, bytes: decodeBase64Payload(item.data) }))
        .filter(item => Buffer.isBuffer(item.bytes))
      const result = await saveClassroomDraftSource(repoPath, qmdFile, { expectedRevision: revision, source: document, attachments, changeId })
      if (result.conflict) {
        return res.status(409).json({
          error: `The server has a newer draft at ${result.revision.slice(0, 8)}.`,
          revision: result.revision,
        })
      }
      if (document !== sent && result.source === undefined) Object.assign(result, { source: document, base: result.revision, keptBoth: [] })
      res.set('Cache-Control', 'private, no-store')
      return res.json({ revision: result.revision, changeId,
        ...(result.source === undefined ? {} : { document: result.source, base: result.base, keptBoth: result.keptBoth }) })
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message })
      next(error)
    }
  })

  // Whether the student has drawn on the homework outside its answers, for a page that cannot show that.
  router.get('/assignments/:assignmentId/draft/drawing', resolveStudentAssignment, async (req, res, next) => {
    const { documentKey, file } = homeworkNotebookPage(req.classroomDraftAssignment.id)
    try {
      const records = !readRoomRecords ? [] : await readRoomRecords(studentOverlayRoomId(pageRoomId(`doc-${documentKey}`, file), req.classroomPrincipal.studentId))
        .catch(error => { if (error.code === 'ENOENT') return []; throw error })
      res.set('Cache-Control', 'private, no-store')
      return res.json({ drawn: records.some(record => record.typeName === 'shape' && !answerOf(record)) })
    } catch (error) { next(error) }
  })

  // The homework's data and R files, for code run on the page.
  router.get('/assignments/:assignmentId/draft/files/{*filePath}', resolveStudentAssignment, async (req, res, next) => {
    const path = [req.params.filePath].flat().join('/')
    if (!RUN_FILE.test(path) || path.split('/').some(part => !part || part.startsWith('.'))) return res.sendStatus(404)
    try {
      const { repoPath, qmdFile } = await draftManager.ensureStudentDraft(req.classroomDraftAssignment, req.classroomPrincipal.studentId)
      let bytes = await readClassroomDraftFile(repoPath, path)
      if (!bytes) return res.sendStatus(404)
      // The homework's own R files load the class's packages, as its chunks do.
      if (/\.r$/i.test(path)) bytes = Buffer.from(codeForBrowser(bytes.toString('utf8'), qmdFile))
      res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'attachment' })
      return res.type('application/octet-stream').send(bytes)
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message })
      next(error)
    }
  })

  // What a piece of code printed when it was last run on the page, for the
  // student's other devices. It is beside the draft, not in it: running code
  // is not a change to the homework.
  const runFile = (req, res) => {
    const { questionId, cellId } = req.params
    if (!SAFE_QUESTION_ID.test(questionId) || !SAFE_QUESTION_ID.test(cellId)) { res.sendStatus(404); return null }
    const { dir } = draftManager.draftPaths(req.classroomDraftAssignment.id, req.classroomPrincipal.studentId)
    return join(dir, 'runs', `${questionId}.${cellId}.json`)
  }
  // When each cell was last run, for a page that is waiting for a result.
  router.get('/assignments/:assignmentId/draft/runs', resolveStudentAssignment, async (req, res, next) => {
    const directory = join(draftManager.draftPaths(req.classroomDraftAssignment.id, req.classroomPrincipal.studentId).dir, 'runs')
    try {
      const names = (await readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error }))
        .filter(name => name.endsWith('.json'))
      const runs = await Promise.all(names.map(async name => [name.slice(0, -'.json'.length), (await stat(join(directory, name))).mtimeMs]))
      res.set('Cache-Control', 'private, no-store')
      return res.json(Object.fromEntries(runs))
    } catch (error) { next(error) }
  })
  router.get('/assignments/:assignmentId/draft/runs/:questionId/:cellId', resolveStudentAssignment, async (req, res, next) => {
    const file = runFile(req, res)
    if (!file) return
    try {
      const run = await readFile(file, 'utf8').catch(error => { if (error.code === 'ENOENT') return 'null'; throw error })
      res.set('Cache-Control', 'private, no-store')
      return res.type('json').send(run)
    } catch (error) { next(error) }
  })
  router.put('/assignments/:assignmentId/draft/runs/:questionId/:cellId', resolveStudentAssignment, async (req, res, next) => {
    const file = runFile(req, res)
    if (!file) return
    const { source, results } = req.body || {}
    if (typeof source !== 'string' || !Array.isArray(results)) return res.status(422).json({ error: 'A result needs the code it came from.' })
    const run = JSON.stringify({ source, results })
    if (run.length > MAX_RUN_CHARS) return res.status(413).json({ error: 'This result is too large to show on your other devices.' })
    try {
      await draftManager.ensureStudentDraft(req.classroomDraftAssignment, req.classroomPrincipal.studentId)
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      if (!existsSync(file) && (await readdir(dirname(file))).length >= MAX_RUNS) return res.status(409).json({ error: 'This homework has too many results saved.' })
      const partial = `${file}.${crypto.randomUUID()}`
      await writeFile(partial, run, { mode: 0o600 })
      await rename(partial, file)
      return res.sendStatus(204)
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message })
      next(error)
    }
  })

  router.get('/assignments/:assignmentId/draft/homework.zip', resolveStudentAssignment, async (req, res, next) => {
    try {
      const { repoPath, qmdFile } = await draftManager.ensureStudentDraft(req.classroomDraftAssignment, req.classroomPrincipal.studentId)
      const folder = basename(qmdFile, '.qmd')
      res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' })
      // `own` is the version being handed in: what the student wrote, as of that version.
      const own = req.query?.own
      if (own !== undefined && own !== await classroomDraftRevision(repoPath)) {
        return res.status(409).json({ error: 'This homework changed while it was being handed in.' })
      }
      return res.attachment(`${folder}.zip`).type('application/zip')
        .send(await zipClassroomDraft(repoPath, folder, own ? { revision: own, ownOnly: qmdFile } : {}))
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message })
      next(error)
    }
  })

  router.get('/assignments/:assignmentId/draft/library', resolveStudentAssignment, (req, res) => {
    const assignment = req.classroomDraftAssignment
    const studentId = req.classroomPrincipal.studentId
    const apiBase = basePathFor(assignment.id)
    const byQuestion = new Map()
    for (const item of store.listDraftLibrary(assignment.id, studentId)) {
      if (!byQuestion.has(item.questionId)) byQuestion.set(item.questionId, [])
      byQuestion.get(item.questionId).push(item)
    }
    const questions = {}
    for (const [questionId, items] of byQuestion) {
      questions[questionId] = formatQuestionLibrary(items, apiBase)
    }
    res.set('Cache-Control', 'private, no-store')
    res.json({
      tableLibrary: true,
      libraryRemoval: true,
      pdfLibrary: true,
      questions,
    })
  })

  router.post('/assignments/:assignmentId/draft/questions/:questionId/library', resolveStudentAssignment, (req, res) => {
    const assignment = req.classroomDraftAssignment
    const studentId = req.classroomPrincipal.studentId
    const { questionId } = req.params
    if (!SAFE_QUESTION_ID.test(questionId)) return res.status(400).json({ error: 'Invalid question identifier.' })
    const { id, kind, data, name, meta } = req.body || {}
    if (typeof id !== 'string' || !UUID_OR_SHA.test(id)) {
      return res.status(422).json({ error: 'A library item requires a valid unique ID.' })
    }
    const checkedMeta = validateCropMeta(meta)
    if (!checkedMeta.ok) {
      return res.status(422).json({ error: checkedMeta.error })
    }
    let normalizedMeta = checkedMeta.value
    if (normalizedMeta?.parentId) {
      const existingItems = store.listDraftLibrary(assignment.id, studentId, { questionId })
      const parent = existingItems.find(item => item.id === normalizedMeta.parentId && item.kind !== 'table')
      if (!parent) {
        return res.status(422).json({ error: 'Crop parent item was not found in this question’s library.' })
      }
      if (parent.kind === 'pdf' && !normalizedMeta.page) {
        return res.status(422).json({ error: 'Cropping a PDF requires a positive page number.' })
      }
      if (parent.kind !== 'pdf' && normalizedMeta.page !== undefined) {
        return res.status(422).json({ error: 'Crop page number applies only to PDF sources.' })
      }
    }
    const validated = validateAttachment({ questionId, kind, data, name })
    if (validated.error) return res.status(422).json({ error: validated.error })
    store.addDraftLibraryItem({
      assignmentId: assignment.id,
      studentId,
      questionId,
      id,
      kind: validated.kind,
      pathForSeq: validated.pathForSeq,
      mimeType: validated.mimeType,
      name: validated.name,
      data: validated.data,
      meta: normalizedMeta,
    })
    const items = store.listDraftLibrary(assignment.id, studentId, { questionId })
    res.set('Cache-Control', 'private, no-store')
    return res.json(formatQuestionLibrary(items, basePathFor(assignment.id)))
  })

  router.delete('/assignments/:assignmentId/draft/questions/:questionId/library/:kind/:id', resolveStudentAssignment, async (req, res, next) => {
    const assignment = req.classroomDraftAssignment
    const studentId = req.classroomPrincipal.studentId
    const { questionId, kind, id } = req.params
    if (!SAFE_QUESTION_ID.test(questionId) || !['image', 'pdf', 'table'].includes(kind) || !UUID_OR_SHA.test(id)) {
      return res.sendStatus(404)
    }
    try {
      const apiBase = basePathFor(assignment.id)
      const currentItems = store.listDraftLibrary(assignment.id, studentId, { questionId })
      const formatted = formatQuestionLibrary(currentItems, apiBase)
      if (kind === 'image' || kind === 'pdf') {
        const target = formatted.photos.find(item => item.id === id && !item.removed)
        if (!target) return res.json(formatted)
        const { repoPath, qmdFile } = await draftManager.ensureStudentDraft(assignment, studentId)
        const { source } = await readClassroomDraftSource(repoPath, qmdFile)
        const pageBase = `/classroom/assignments/${encodeURIComponent(assignment.id)}/draft`
        if (classroomAttachmentLinked(source, target.path, [apiBase, pageBase])) {
          return res.status(409).json({ error: classroomLinkedAttachmentMessage(target.name) })
        }
      }
      const updated = store.removeDraftLibraryItem(assignment.id, studentId, questionId, id)
      res.set('Cache-Control', 'private, no-store')
      return res.json(formatQuestionLibrary(updated, apiBase))
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message })
      next(error)
    }
  })

  const serveAttachment = folder => (req, res) => {
    const assignment = req.classroomDraftAssignment
    const studentId = req.classroomPrincipal.studentId
    const name = String(req.params.name || '')
    if (!/^[A-Za-z0-9_-]+\.(?:png|jpg|webp|heic|heif|svg|pdf)$/i.test(name)) return res.sendStatus(404)
    const record = store.getDraftLibraryAttachmentByPath(assignment.id, studentId, `${folder}/${name}`)
    if (!record) return res.sendStatus(404)
    const bytes = decodeBase64Payload(record.data)
    if (!bytes) return res.sendStatus(404)
    const headers = {
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
    }
    if (record.mimeType === 'image/svg+xml') {
      headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox"
    }
    res.set(headers)
    return res.type(record.mimeType || 'application/octet-stream').send(bytes)
  }

  router.get('/assignments/:assignmentId/draft/photos/:name', resolveStudentAssignment, serveAttachment('photos'))

  router.get('/assignments/:assignmentId/draft/qr', resolveStudentAssignment, (req, res) => {
    const assignment = req.classroomDraftAssignment
    const principal = req.classroomPrincipal
    const createdAt = new Date().toISOString()
    const expiresAt = new Date(Date.parse(createdAt) + DEVICE_TRANSFER_TTL_MS).toISOString()
    const transferCode = crypto.randomBytes(32).toString('base64url')
    store.createDeviceTransfer({
      studentId: principal.studentId,
      courseId: principal.courseId,
      transferCode,
      createdAt,
      expiresAt,
    })
    const protocol = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim()
    const origin = `${protocol}://${req.get('host')}`
    const url = new URL(`/classroom/assignments/${encodeURIComponent(assignment.id)}/draft`, origin)
    url.searchParams.set('phone', '1')
    url.searchParams.set('course', principal.courseId)
    url.searchParams.set('transfer', transferCode)
    res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' })
    res.type('image/svg+xml').send(qrSvg(url.href))
  })
}

/** The class website's page for joining this homework's class, which leads back to the homework. */
function joinClassUrl(reader, assignment) {
  if (!reader) return null
  const url = new URL('app.html', reader)
  url.searchParams.set('workspace', 'classroom-register')
  url.searchParams.set('course', assignment.courseId)
  url.searchParams.set('homework', assignment.id)
  return url.href
}

/**
 * Create the student homework draft page router mounted at
 * `/classroom/assignments/:assignmentId/draft`.
 */
export function createClassroomDraftPageRouter({
  store,
  draftManager,
  resolvePrincipal,
  bundleScriptUrl = '/classroom-notebook.js',
  bundleFilePath = null,
  pdfjsDir = null,
  readerShell = () => null,
}) {
  const router = express.Router()
  const resolvedPdfjsDir = pdfjsDir || (bundleFilePath ? join(dirname(bundleFilePath), 'assets', 'pdfjs') : DEFAULT_PDFJS_DIR)

  // Public PDF.js runtime/worker/cmap assets for in-browser PDF page cropping.
  router.get('/notebook-assets/pdfjs/{*assetPath}', (req, res) => {
    const rawParam = req.params.assetPath
    const requested = Array.isArray(rawParam) ? rawParam.join('/') : String(rawParam || '')
    if (!requested) return res.sendStatus(404)
    let full
    try { full = resolveContainedPath(resolvedPdfjsDir, requested) }
    catch { return res.sendStatus(404) }
    if (!full || !existsSync(full) || !statSync(full).isFile()) return res.sendStatus(404)
    const ext = extname(full).toLowerCase()
    if (ext === '.mjs' || ext === '.js') res.type('text/javascript; charset=utf-8')
    else if (ext === '.wasm') res.type('application/wasm')
    else if (ext === '.json') res.type('application/json')
    else res.type('application/octet-stream')
    res.set({
      'Cache-Control': 'public, max-age=3600',
      'Cross-Origin-Resource-Policy': 'same-origin',
    })
    return res.sendFile(full)
  })

  router.use('/assignments/:assignmentId/draft', async (req, res, next) => {
    // Allow single-use device transfer redemption directly on the phone draft link.
    if (req.method === 'GET' && req.path === '/' && req.query?.transfer && req.query?.course) {
      const courseId = String(req.query.course)
      const transferCode = String(req.query.transfer)
      const enrollmentToken = crypto.randomBytes(32).toString('hex')
      const redeemed = store.redeemDeviceTransfer({ courseId, transferCode, enrollmentToken })
      if (redeemed.status !== 'redeemed') {
        const code = redeemed.status === 'expired' ? 410 : redeemed.status === 'used' ? 409 : 404
        return res.status(code).type('text/plain').send(`Phone transfer link ${redeemed.status}. Scan a fresh QR code from your computer.`)
      }
      setClassroomCookie(req, res, FIRST_PARTY_CLASSROOM_COOKIE, enrollmentToken)
      const clean = new URL(req.originalUrl, 'http://localhost')
      clean.searchParams.delete('transfer')
      clean.searchParams.delete('course')
      res.set('Cache-Control', 'private, no-store')
      return res.redirect(302, `${clean.pathname}${clean.search}`)
    }

    const principal = resolvePrincipal(req, store)
    const wanted = store.getAssignment(req.params.assignmentId)
    // Somebody opening the page who is not in its class, or is signed in to an
    // earlier one, is sent to join it. What the page itself loads is refused.
    const opening = req.method === 'GET' && (req.path === '/' || /\.html$/i.test(req.path))
    const joining = opening && wanted && (!principal || (principal.role === 'student' && principal.courseId !== wanted.courseId))
      ? joinClassUrl(req.app?.locals?.classroomReaderUrls?.[0], wanted) : null
    if (joining) {
      res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' })
      return res.redirect(302, joining)
    }
    if (!principal) {
      return res.status(401).type('text/plain').send('Classroom sign-in is required to open this homework draft.')
    }
    const queryToken = req.query?.classroomToken ? String(req.query.classroomToken) : ''
    const carriedToken = req.headers['x-tlda-student-token'] || queryToken
    if (queryToken) {
      setClassroomCookie(req, res, FIRST_PARTY_CLASSROOM_COOKIE, queryToken)
      if (req.method === 'GET' && req.path === '/') {
        const clean = new URL(req.originalUrl, 'http://localhost')
        clean.searchParams.delete('classroomToken')
        res.set('Cache-Control', 'private, no-store')
        return res.redirect(302, `${clean.pathname}${clean.search}`)
      }
    } else if (carriedToken && !String(req.headers?.cookie || '').includes(`${FIRST_PARTY_CLASSROOM_COOKIE}=`)) {
      setClassroomCookie(req, res, FIRST_PARTY_CLASSROOM_COOKIE, String(carriedToken))
    }
    const assignment = store.getAssignment(req.params.assignmentId)
    if (!assignment) return res.status(404).type('text/plain').send('Assignment not found.')
    if (principal.role === 'student' && principal.courseId !== assignment.courseId) {
      return res.status(403).type('text/plain').send('Forbidden.')
    }
    if (principal.role === 'instructor' && !store.isInstructorOf(principal, assignment.courseId)) {
      return res.status(403).type('text/plain').send('Forbidden.')
    }
    req.classroomPrincipal = principal
    req.classroomDraftAssignment = assignment
    res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' })
    next()
  })

  // Optional direct bundle serving when running an isolated server without dist/ static middleware.
  if (bundleFilePath) {
    router.get('/assignments/:assignmentId/draft/classroom-notebook.js', async (req, res, next) => {
      try {
        if (!existsSync(bundleFilePath)) return res.status(404).type('text/plain').send('Notebook client bundle is not built yet.')
        res.set('Cache-Control', 'no-cache')
        return await sendFileCompressed(req, res, bundleFilePath)
      } catch (error) { next(error) }
    })
  }

  // Enable SharedArrayBuffer for parallel WebR browser workers while keeping
  // third-party CDN assets loadable without CORP headers. The canvas has to
  // allow it as well as the page on it.
  const isolated = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless' }

  // The homework's address opens tlda's reader, with the homework on its canvas.
  router.get('/assignments/:assignmentId/draft', async (req, res, next) => {
    try {
      const assignment = req.classroomDraftAssignment
      if (req.query?.course !== assignment.courseId) {
        const url = new URL(req.originalUrl, 'http://localhost')
        url.searchParams.set('course', assignment.courseId)
        return res.redirect(302, `${url.pathname}${url.search}`)
      }
      if (!await draftManager.resolvePage(assignment)) {
        return res.status(404).type('text/plain').send(`The checked student handout page for "${assignment.id}" is not ready yet.`)
      }
      const shell = readerShell()
      if (!shell) return res.status(503).type('text/plain').send('This server has no built front end to open the homework in: dist/classroom.html is missing.')
      res.set(isolated)
      return res.type('html').send(shell)
    } catch (error) { next(error) }
  })

  // The page itself is at `/page/<relPage>` so all Quarto relative links
  // (`../_assets/...`, `*_files/...`, `signals-pilot-tones.wav`, `images/...`)
  // resolve cleanly without rewriting the rendered HTML.
  router.get('/assignments/:assignmentId/draft/page', async (req, res, next) => {
    try {
      const assignment = req.classroomDraftAssignment
      const resolved = await draftManager.resolvePage(assignment)
      if (!resolved) {
        return res.status(404).type('text/plain').send(`The checked student handout page for "${assignment.id}" is not ready yet.`)
      }
      const { search } = new URL(req.originalUrl, 'http://localhost')
      const pagePath = resolved.relPage.split('/').map(encodeURIComponent).join('/')
      return res.redirect(302, `/classroom/assignments/${encodeURIComponent(assignment.id)}/draft/page/${pagePath}${search}`)
    } catch (error) { next(error) }
  })

  // Serve the student HTML page (with notebook script injected) and its sibling assets.
  router.get('/assignments/:assignmentId/draft/page/{*assetPath}', async (req, res, next) => {
    try {
      const assignment = req.classroomDraftAssignment
      const resolved = await draftManager.resolvePage(assignment)
      if (!resolved) {
        return res.status(404).type('text/plain').send(`The checked student handout page for "${assignment.id}" is not ready yet.`)
      }
      const rawParam = req.params.assetPath
      const requested = Array.isArray(rawParam) ? rawParam.join('/') : String(rawParam || '')
      if (!requested || SOLUTIONS_PATH_RE.test(requested)) {
        return res.status(404).type('text/plain').send('Not found.')
      }

      // Main student handout HTML page
      if (requested === resolved.relPage) {
        const studentHtml = resolved.html
          .replace(/<!--tlda-file-app-switch-->[\s\S]*?<!--\/tlda-file-app-switch-->/g, '')
          // When a student handout was rendered by `hw-notebook`, strip its
          // standalone runtime tag before injecting Classroom's server-backed
          // `<script data-api-base="...">` so the page never double-mounts or
          // falls back to browser-only storage inside Classroom.
          .replace(/<script\b[^>]*\bdata-hw-notebook\b[^>]*>[\s\S]*?<\/script>\s*/gi, '')
          .replace(/<script\b(?![^>]*\bdata-api-base\b)[^>]*\bsrc=["'][^"']*(?:^|\/)classroom-notebook\.js(?:[?#][^"']*)?["'][^>]*>[\s\S]*?<\/script>\s*/gi, '')
        // The homework as it is posted now, to read beside one begun before.
        if (req.query?.posted) { res.set(isolated); return res.type('html').send(studentHtml) }
        const apiBase = `/api/classroom/assignments/${encodeURIComponent(assignment.id)}/draft`
        const scriptSrc = bundleFilePath
          ? `/classroom/assignments/${encodeURIComponent(assignment.id)}/draft/classroom-notebook.js`
          : bundleScriptUrl
        const pdfjsBase = '/classroom/notebook-assets/pdfjs/'
        const controls = `<script src="${escapeAttr(scriptSrc)}" data-assignment="${escapeAttr(assignment.id)}" data-api-base="${escapeAttr(apiBase)}" data-pdfjs-base="${escapeAttr(pdfjsBase)}" data-role="${escapeAttr(req.classroomPrincipal.role)}"${req.classroomPrincipal.role === 'student' ? ` data-reader="${draftReader(req.classroomPrincipal.studentId)}"` : ''}></script>`
        const body = lastBodyCloseIndex(studentHtml)
        const withControls = body < 0 ? studentHtml + controls : studentHtml.slice(0, body) + controls + studentHtml.slice(body)
        // A page posted without the canvas's own script could not say how tall it is.
        const html = withControls.includes("'tlda-resize'") ? withControls : injectBridge(withControls, '')
        res.set(isolated)
        return res.type('html').send(html)
      }

      // Serve student draft photos/attachments if referenced relatively from the page
      const pageDir = posix.dirname(resolved.relPage)
      const relativeDraftAsset = pageDir && pageDir !== '.' && requested.startsWith(`${pageDir}/`)
        ? requested.slice(pageDir.length + 1)
        : requested
      if (req.classroomPrincipal.role === 'student' && relativeDraftAsset.startsWith('photos/')) {
        const record = store.getDraftLibraryAttachmentByPath(assignment.id, req.classroomPrincipal.studentId, relativeDraftAsset)
        if (record) {
          const bytes = decodeBase64Payload(record.data)
          if (bytes) {
            res.set('X-Content-Type-Options', 'nosniff')
            if (record.mimeType === 'image/svg+xml') {
              res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
            }
            return res.type(record.mimeType || 'application/octet-stream').send(bytes)
          }
        }
      }

      // A picture the student put in the folder with their editor
      if (req.classroomPrincipal.role === 'student' && DRAFT_PICTURE.test(relativeDraftAsset)
        && !relativeDraftAsset.split('/').some(part => !part || part.startsWith('.'))) {
        const { repoPath } = await draftManager.ensureStudentDraft(assignment, req.classroomPrincipal.studentId)
        const bytes = await readClassroomDraftFile(repoPath, relativeDraftAsset)
        if (bytes) {
          res.set('X-Content-Type-Options', 'nosniff')
          if (/\.svg$/i.test(relativeDraftAsset)) res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
          return res.type(extname(relativeDraftAsset)).send(bytes)
        }
      }

      // Otherwise serve checked handout asset strictly contained in `resolved.rootDir`
      let target
      try { target = resolveContainedPath(resolved.rootDir, requested) }
      catch { return res.status(404).type('text/plain').send('Not found.') }
      if (!existsSync(target) || !statSync(target).isFile()) {
        return res.status(404).type('text/plain').send('Not found.')
      }
      if (/\.html?$/i.test(target)) {
        assertCleanStudentPage(readFileSync(target, 'utf8'), `${assignment.id}:${requested}`)
      }
      // Kept by the browser, which asks each time whether it is still the same: R's packages are 20 MB.
      res.set('Cache-Control', 'private, no-cache')
      return await sendFileCompressed(req, res, target, { dotfiles: 'allow' })
    } catch (error) { next(error) }
  })

  return router
}

export { listClassroomDraftFiles }
