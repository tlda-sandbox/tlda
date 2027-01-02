import { unzipSync, zipSync, strToU8 } from 'fflate'
import { classroomAttachmentLinked, classroomLinkedAttachmentMessage, classroomLinkedPaths } from './library-links.mjs'
import { validateCropMeta, validateSafeSvgMarkup } from './crop.mjs'
import { CLASSROOM_TABLE_LIMIT } from './result-table.mjs'
import { fillClassroomHandout } from './qmd-chunks.mjs'

const MAX_PHOTO_BYTES = 8 * 1024 * 1024
const MAX_SVG_BYTES = 4 * 1024 * 1024
const MAX_PDF_BYTES = 16 * 1024 * 1024
const DISALLOWED_ARCHIVE_BINARIES = /(?:^|\/)(?:pdfjs\/|webr\/|.*\.wasm(?:\.gz)?$|tlda-notebook\.js$|classroom-notebook\.js$)/i

function safeSlug(questionId) {
  return String(questionId || '')
    .replace(/^exr-/, '')
    .replace(/[^a-z0-9_-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'nb'
}

export function safeDownloadStem(name, fallback = 'notebook-draft') {
  return String(name || '')
    .replace(/\.html?$/i, '')
    .replace(/\.qmd$/i, '')
    .replace(/[^a-z0-9_-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || fallback
}

/**
 * Preserve an original `.qmd` source filename (e.g. `index.qmd`, `analysis.qmd`)
 * safely for downloads and ZIP archives, rejecting traversal or path separators.
 */
export function safeQmdFilename(filename, fallbackStem = 'notebook-draft') {
  const raw = String(filename || '').trim()
  if (raw && !raw.includes('/') && !raw.includes('\\') && !raw.includes('..') && !raw.includes('\0')) {
    const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
    if (cleaned && /\.qmd$/i.test(cleaned)) return cleaned
    if (cleaned) return `${cleaned}.qmd`
  }
  return `${safeDownloadStem(fallbackStem, 'notebook-draft')}.qmd`
}

/**
 * Normalize a page URL or pathname into its base directory pathname (trailing `/`)
 * so sibling forks hosted on the same origin (e.g. `<user>.github.io/fork-a/`
 * vs `<user>.github.io/fork-b/`) never share local storage keys.
 */
export function normalizeStorageScopePath(hrefOrPath = '') {
  const raw = String(hrefOrPath || '').trim()
  if (!raw) return '/'
  try {
    const parsed = /^https?:\/\//i.test(raw)
      ? new URL('./', raw)
      : new URL('./', `https://notebook.invalid${raw.startsWith('/') ? raw : `/${raw}`}`)
    const decoded = decodeURIComponent(parsed.pathname || '/')
    return decoded.endsWith('/') ? decoded : `${decoded}/`
  } catch {
    const bare = raw.split(/[?#]/, 1)[0]
    const slash = bare.lastIndexOf('/')
    return slash >= 0 ? bare.slice(0, slash + 1) || '/' : '/'
  }
}

/**
 * Derive a fork-isolated IndexedDB/localStorage key that ALWAYS incorporates
 * the normalized base directory pathname (and canonical page name so `/dir/`
 * and `/dir/index.html` match while `/dir/a.html` and `/dir/b.html` stay distinct).
 * An optional `notebookId` is appended rather than overriding path isolation.
 */
export function resolveStandaloneStorageKey({ pathname = '', href = '', notebookId = '' } = {}) {
  const raw = String(href || pathname || '').trim()
  let dir = '/'
  let page = 'index.html'
  if (raw) {
    try {
      const parsed = /^https?:\/\//i.test(raw)
        ? new URL(raw)
        : new URL(raw.startsWith('/') ? raw : `/${raw}`, 'https://notebook.invalid')
      const cleanPath = decodeURIComponent(parsed.pathname || '/')
      if (cleanPath.endsWith('/')) {
        dir = cleanPath
        page = 'index.html'
      } else {
        const lastSlash = cleanPath.lastIndexOf('/')
        dir = lastSlash >= 0 ? cleanPath.slice(0, lastSlash + 1) || '/' : '/'
        page = cleanPath.slice(lastSlash + 1) || 'index.html'
      }
    } catch {
      dir = normalizeStorageScopePath(raw)
    }
  }
  const scopedPath = `${dir}${page}`
  const cleanId = String(notebookId || '').trim()
  return cleanId ? `${scopedPath}::${cleanId}` : scopedPath
}

/**
 * Detect when a rendered `tlda-notebook-html` page is hosted inside a TLDA
 * authoring workspace `HtmlPageShape` iframe (as opposed to a standalone static
 * page or Classroom's in-canvas student view with `#classroom-notebook-overlay-host`).
 *
 * Inside the TLDA authoring workspace, `FleetSourceEditorShape`'s Yjs source room
 * is the single authoritative draft for `.qmd` editing; standalone IndexedDB
 * shadowing MUST be suppressed so reopening an edited fork never splits drafts.
 */
export function isTldaWorkspaceIframe(win = typeof window !== 'undefined' ? window : null) {
  if (!win) return false
  let inTldaShape = false
  try {
    inTldaShape = new URLSearchParams(win.location?.search || '').has('_tldaShape')
  } catch {
    inTldaShape = false
  }
  let hasClassroomOverlay = false
  let hasTldrawEditor = false
  try {
    if (win.parent && win.parent !== win) {
      hasClassroomOverlay = Boolean(win.parent.document?.getElementById('classroom-notebook-overlay-host'))
      hasTldrawEditor = Boolean(win.parent.__tldraw_editor__)
    }
  } catch {
    // Cross-origin parent: cannot inspect parent globals; rely on `_tldaShape` query flag.
  }
  if (hasClassroomOverlay) return false
  return inTldaShape || hasTldrawEditor
}

export function decodeDataUrlBytes(dataUrl) {
  const raw = String(dataUrl || '')
  const comma = raw.indexOf(',')
  if (comma < 0) return null
  const b64 = raw.slice(comma + 1).replace(/\s+/g, '')
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'))
  }
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function utf8FromBytes(bytes) {
  return new TextDecoder().decode(bytes)
}

/**
 * Unescape `<\/script` inside `<script type="application/x-quarto-qmd">` blocks
 * and strip at most one legacy leading/trailing wrapper newline without altering
 * YAML frontmatter (`---`) at line 1.
 */
export function decodeEmbeddedQmdText(rawText) {
  let text = String(rawText || '').replace(/<\\\/(script)/gi, '</$1')
  // Legacy hw-notebook.lua wrapped body in `\n...\n`; strip only if a single
  // leading newline directly precedes YAML frontmatter `---` or content.
  if (text.startsWith('\n---') || text.startsWith('\r\n---')) {
    text = text.replace(/^\r?\n/, '')
  }
  return text
}

/**
 * Compute staleness and provenance state for a saved output belonging to an
 * unsupported-engine cell (e.g. `{julia}`), comparing current cell source and
 * upstream cell hashes against the published build snapshot.
 */
export function evaluateSavedOutputProvenance({
  savedSource = '',
  currentSource = '',
  savedUpstreamHash = '',
  currentUpstreamHash = '',
  provenance = '',
  engine = 'julia',
  dataFiles = [],
} = {}) {
  const norm = value => String(value || '').replace(/\r\n/g, '\n').trim()
  const sourceChanged = norm(savedSource) !== norm(currentSource)
  const upstreamChanged = Boolean(savedUpstreamHash && currentUpstreamHash && savedUpstreamHash !== currentUpstreamHash)
  const stale = sourceChanged || upstreamChanged
  const reasons = []
  if (sourceChanged) reasons.push(`this ${engine} cell's code changed`)
  if (upstreamChanged) reasons.push('upstream code changed')
  const baseLabel = provenance || `Published build (${engine})`
  return {
    stale,
    sourceChanged,
    upstreamChanged,
    engine,
    provenance: baseLabel,
    dataFiles: Array.isArray(dataFiles) ? [...dataFiles] : [],
    summary: stale
      ? `Stale saved output (${reasons.join(' and ')} since ${baseLabel}; browser cannot re-run ${engine}; your edits are preserved)`
      : `Saved output from ${baseLabel}`,
  }
}

/**
 * Synthesize a canonical editable `.qmd` document from a rendered Quarto HTML
 * page's `#ans-<id>` callouts when no server or embedded `.qmd` template is
 * provided (standalone static HTML / GitHub Pages fallback).
 */
export function synthesizeStandaloneQmd({ title = 'Notebook', questions = [] } = {}) {
  const safeTitle = String(title || 'Notebook').replace(/["\r\n]+/g, ' ').trim() || 'Notebook'
  const blocks = [
    '---',
    `title: "${safeTitle}"`,
    'format: html',
    '---',
    '',
  ]
  for (const q of questions) {
    const id = String(q?.id || '').trim()
    if (!id) continue
    blocks.push(`::: {#ans-${id} .callout-answer}`)
    const starterCode = String(q?.starterCode || '').trim()
    const starterText = String(q?.starterText || '').trim()
    if (starterText) {
      blocks.push('')
      blocks.push(starterText)
    }
    if (starterCode) {
      const fence = q?.starterFence || '{r}'
      blocks.push('')
      blocks.push(`\`\`\`${fence}`)
      blocks.push(starterCode)
      blocks.push('```')
    }
    blocks.push('')
    blocks.push(':::')
    blocks.push('')
  }
  return blocks.join('\n')
}

/**
 * Validate and normalize an attachment added to a standalone library
 * using the exact same format, size, and SVG safety rules as the server route.
 */
export function validateStandaloneMedia({ questionId, kind, data, name }) {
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
      const bytes = decodeDataUrlBytes(`data:application/pdf;base64,${cleaned}`)
      if (!bytes || bytes.length === 0 || bytes.length > MAX_PDF_BYTES
        || String.fromCharCode(...bytes.subarray(0, 5)) !== '%PDF-') {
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
      const bytes = decodeDataUrlBytes(`data:image/svg+xml;base64,${cleaned}`)
      if (!bytes || bytes.length === 0 || bytes.length > MAX_SVG_BYTES) {
        return { error: 'The rendered SVG plot exceeds 4 MB.' }
      }
      const checked = validateSafeSvgMarkup(utf8FromBytes(bytes))
      if (!checked.ok) return { error: checked.error }
      const tag = kind === 'plot' ? '-plot' : ''
      return {
        kind,
        mimeType: 'image/svg+xml',
        name: null,
        data: `data:image/svg+xml;base64,${cleaned}`,
        pathForSeq: seq => `photos/${slug}${tag}-${String(seq).padStart(2, '0')}.svg`,
      }
    }
    const match = /^data:image\/(jpeg|png|webp|heic|heif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw)
    if (!match || raw.length > Math.ceil(MAX_PHOTO_BYTES * 4 / 3) + 64) {
      return { error: kind === 'plot' ? 'The rendered plot must be a PNG or SVG under 8 MB.' : 'Choose a JPEG, PNG, WebP, HEIF photo (under 8 MB) or PDF (under 16 MB).' }
    }
    const subtype = match[1].toLowerCase()
    if (kind === 'plot' && subtype !== 'png') return { error: 'The rendered plot must be a PNG or SVG under 8 MB.' }
    const suffix = subtype === 'jpeg' ? 'jpg' : subtype
    const tag = kind === 'plot' ? '-plot' : ''
    const cleaned = match[2].replace(/\s+/g, '')
    return {
      kind,
      mimeType: `image/${subtype}`,
      name: null,
      data: `data:image/${subtype};base64,${cleaned}`,
      pathForSeq: seq => `photos/${slug}${tag}-${String(seq).padStart(2, '0')}.${suffix}`,
    }
  }
  return { error: 'Unsupported library attachment type.' }
}

/**
 * Format raw stored library items for one section/question into the
 * notebook-core `{ photos, tables }` shape, resolving `parentName` and `parentRemoved`.
 */
export function formatStandaloneQuestionLibrary(items = []) {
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
          : item.meta?.ink ? `Drawing ${item.meta.ink.number}` : `Photo ${++photoCount}`
      photos.push({
        id: item.id,
        kind: item.kind,
        mimeType: item.mimeType || null,
        path: item.path,
        name,
        url: item.data,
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

/**
 * Pure state machine for a standalone notebook library (backed by IndexedDB or
 * memory in tests). Enforces crop provenance, parent ownership, and linked-file
 * removal refusal identically to the Classroom server API.
 */
export function createStandaloneLibraryState(initialRows = [], { taken = () => false } = {}) {
  const rows = Array.isArray(initialRows) ? initialRows.map(r => ({ ...r })) : []

  function rowsFor(questionId) {
    return rows.filter(r => r.questionId === questionId)
  }

  function listAll() {
    const byQuestion = new Map()
    for (const row of rows) {
      if (!byQuestion.has(row.questionId)) byQuestion.set(row.questionId, [])
      byQuestion.get(row.questionId).push(row)
    }
    const questions = {}
    for (const [qId, list] of byQuestion) {
      questions[qId] = formatStandaloneQuestionLibrary(list)
    }
    return { tableLibrary: true, libraryRemoval: true, pdfLibrary: true, questions }
  }

  function add(questionId, { id, kind, data, name = null, meta = null }) {
    const existing = rows.find(r => r.questionId === questionId && r.id === id)
    if (existing) return formatStandaloneQuestionLibrary(rowsFor(questionId))
    const checkedMeta = validateCropMeta(meta)
    if (!checkedMeta.ok) throw new Error(checkedMeta.error)
    const normalizedMeta = checkedMeta.value
    if (normalizedMeta?.parentId) {
      const parent = rowsFor(questionId).find(r => r.id === normalizedMeta.parentId && r.kind !== 'table')
      if (!parent) throw new Error('Crop parent item was not found in this section’s library.')
      if (parent.kind === 'pdf' && !normalizedMeta.page) throw new Error('Cropping a PDF requires a positive page number.')
      if (parent.kind !== 'pdf' && normalizedMeta.page !== undefined) throw new Error('Crop page number applies only to PDF sources.')
    }
    const validated = validateStandaloneMedia({ questionId, kind, data, name })
    if (validated.error) throw new Error(validated.error)
    const groupKinds = validated.kind === 'table' ? ['table'] : ['photo', 'plot', 'pdf']
    const maxSeq = rowsFor(questionId)
      .filter(r => groupKinds.includes(r.kind))
      .reduce((max, r) => Math.max(max, Number(r.seq) || 0), 0)
    const pathFor = seq => typeof validated.pathForSeq === 'function' ? validated.pathForSeq(seq) : null
    let seq = maxSeq + 1
    // A picture the notebook came with has its name already.
    while (taken(pathFor(seq))) seq++
    const path = pathFor(seq)
    rows.push({
      questionId,
      id,
      kind: validated.kind,
      seq,
      path,
      mimeType: validated.mimeType,
      name: validated.name,
      data: validated.data,
      meta: normalizedMeta,
      removed: false,
    })
    return formatStandaloneQuestionLibrary(rowsFor(questionId))
  }

  function remove(questionId, kind, id, { source = '' } = {}) {
    const qRows = rowsFor(questionId)
    const formatted = formatStandaloneQuestionLibrary(qRows)
    if (kind === 'image' || kind === 'pdf') {
      const target = formatted.photos.find(item => item.id === id && !item.removed)
      if (!target) return formatted
      if (classroomAttachmentLinked(source, target.path)) {
        throw new Error(classroomLinkedAttachmentMessage(target.name))
      }
    }
    const row = rows.find(r => r.questionId === questionId && r.id === id)
    if (row) row.removed = true
    return formatStandaloneQuestionLibrary(rowsFor(questionId))
  }

  function snapshot() {
    return rows.map(r => ({ ...r }))
  }

  return { listAll, add, remove, snapshot }
}

function normalizeArchiveRelativePath(rawPath) {
  const clean = String(rawPath || '').replaceAll('\\', '/').replace(/^\.\//, '').trim()
  if (!clean || clean.startsWith('/') || clean.includes('\0')) return null
  const parts = clean.split('/')
  if (parts.some(seg => !seg || seg === '.' || seg === '..')) return null
  return parts.join('/')
}

export function isNotebookResource(path) {
  return typeof path === 'string' && normalizeArchiveRelativePath(path) === path &&
    !path.includes(':') && /\.(?:csv|tsv|wav|rds|rdata|json|txt)$/i.test(path)
}

/**
 * Relative files safe to mount into WebR's virtual filesystem for standalone
 * notebooks (data files plus explicitly declared helper `.R` source files).
 */
export function isStandaloneMountableAsset(path) {
  if (isNotebookResource(path)) return true
  return typeof path === 'string' && normalizeArchiveRelativePath(path) === path &&
    !path.includes(':') && /\.r$/i.test(path)
}

// The checked handout is also the base for a portable download. Only its
// data directory is mounted in WebR. Render support stays inside the ZIP.
export function readStandaloneHandout(bytes, stem) {
  const files = unzipSync(bytes, {
    filter: ({ name }) => name.startsWith(`${stem}/`) && normalizeArchiveRelativePath(name) === name &&
      (name === `${stem}/solution-callout.lua` || !solutionPath.test(name)),
  })
  return Object.entries(files).map(([name, bytes]) => ({ path: name.slice(stem.length + 1), bytes }))
}

const solutionPath = /(?:^|[/. _-])solutions?(?:[/. _-]|$)/i

/**
 * Package a standalone `.qmd` draft, any relative document dependencies
 * (`baseFiles`, preserving relative paths and excluding WASM/engine payloads),
 * and every linked `photos/*` upload/crop into a self-contained ZIP archive
 * (`Uint8Array`) via `fflate`.
 */
export function buildStandaloneZipBytes({
  stem = 'notebook-draft',
  qmdFilename = '',
  documentText = '',
  libraryRows = [],
  baseFiles = [],
  handout = [],
  excludeSolutions = true,
} = {}) {
  const folder = safeDownloadStem(stem, 'notebook-draft')
  const targetQmdName = qmdFilename ? safeQmdFilename(qmdFilename, folder) : `${folder}.qmd`
  const files = {}
  if (handout.length) {
    const source = handout.find(file => file.path === targetQmdName) || handout.find(file => file.path === `${folder}.qmd`)
    if (!source) throw new Error(`The downloaded handout is missing ${folder}/${targetQmdName}.`)
    documentText = fillClassroomHandout(new TextDecoder().decode(source.bytes), documentText)
    for (const file of handout) {
      if (DISALLOWED_ARCHIVE_BINARIES.test(file.path)) continue
      files[`${folder}/${file.path}`] = file.bytes
    }
  }
  if (Array.isArray(baseFiles)) {
    for (const entry of baseFiles) {
      const rel = normalizeArchiveRelativePath(entry?.path)
      if (!rel) continue
      if (DISALLOWED_ARCHIVE_BINARIES.test(rel)) continue
      if (excludeSolutions && solutionPath.test(rel)) continue
      const bytes = entry?.bytes instanceof Uint8Array
        ? entry.bytes
        : (typeof entry?.text === 'string' ? strToU8(entry.text) : null)
      if (bytes) files[`${folder}/${rel}`] = bytes
    }
  }
  files[`${folder}/${targetQmdName}`] = strToU8(String(documentText || ''))
  const linked = classroomLinkedPaths(documentText)
  for (const row of libraryRows) {
    if (!row?.path || !linked.has(row.path)) continue
    const rel = normalizeArchiveRelativePath(row.path)
    if (!rel) continue
    const bytes = decodeDataUrlBytes(row.data)
    if (bytes) files[`${folder}/${rel}`] = bytes
  }
  return zipSync(files)
}
