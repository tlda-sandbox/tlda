import { unzipSync, zipSync, strToU8 } from 'fflate'
import { classroomAttachmentLinked, classroomLinkedAttachmentMessage, classroomLinkedPaths } from './classroom-library-links.mjs'
import { validateCropMeta, validateSafeSvgMarkup } from './classroom-crop.mjs'
import { CLASSROOM_TABLE_LIMIT } from './classroom-result-table.mjs'
import { fillClassroomHandout } from './classroom-qmd-chunks.mjs'

const MAX_PHOTO_BYTES = 8 * 1024 * 1024
const MAX_SVG_BYTES = 4 * 1024 * 1024
const MAX_PDF_BYTES = 16 * 1024 * 1024

function safeSlug(questionId) {
  return String(questionId || '')
    .replace(/^exr-/, '')
    .replace(/[^a-z0-9_-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'q'
}

export function safeDownloadStem(name) {
  return String(name || '')
    .replace(/\.html?$/i, '')
    .replace(/\.qmd$/i, '')
    .replace(/[^a-z0-9_-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'homework-draft'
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
 * Synthesize a canonical editable `.qmd` document from a rendered Quarto HTML
 * page's `#ans-<id>` callouts when no server or embedded `.qmd` template is
 * provided (standalone static HTML / GitHub Pages fallback).
 */
export function synthesizeStandaloneQmd({ title = 'Homework', questions = [] } = {}) {
  const safeTitle = String(title || 'Homework').replace(/["\r\n]+/g, ' ').trim() || 'Homework'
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
 * Validate and normalize an attachment added to a standalone question library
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
 * Format raw stored library items for one question into the notebook-core
 * `{ photos, tables }` shape, resolving `parentName` and `parentRemoved`.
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
          : `Photo ${++photoCount}`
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
export function createStandaloneLibraryState(initialRows = []) {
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
      if (!parent) throw new Error('Crop parent item was not found in this question’s library.')
      if (parent.kind === 'pdf' && !normalizedMeta.page) throw new Error('Cropping a PDF requires a positive page number.')
      if (parent.kind !== 'pdf' && normalizedMeta.page !== undefined) throw new Error('Crop page number applies only to PDF sources.')
    }
    const validated = validateStandaloneMedia({ questionId, kind, data, name })
    if (validated.error) throw new Error(validated.error)
    const groupKinds = validated.kind === 'table' ? ['table'] : ['photo', 'plot', 'pdf']
    const maxSeq = rowsFor(questionId)
      .filter(r => groupKinds.includes(r.kind))
      .reduce((max, r) => Math.max(max, Number(r.seq) || 0), 0)
    const seq = maxSeq + 1
    const path = typeof validated.pathForSeq === 'function' ? validated.pathForSeq(seq) : null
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
 * Package a standalone student draft `.qmd`, any staged solution-free
 * assignment dependencies (`baseFiles`, preserving relative paths), and every
 * linked `photos/*` upload/crop into a self-contained ZIP archive (`Uint8Array`)
 * via `fflate`. The edited `.qmd` and linked uploads overlay `baseFiles`.
 */
export function buildStandaloneZipBytes({
  stem = 'homework-draft',
  documentText = '',
  libraryRows = [],
  baseFiles = [],
  handout = [],
} = {}) {
  const folder = safeDownloadStem(stem)
  const files = {}
  if (handout.length) {
    const source = handout.find(file => file.path === `${folder}.qmd`)
    if (!source) throw new Error(`The downloaded handout is missing ${folder}/${folder}.qmd.`)
    documentText = fillClassroomHandout(new TextDecoder().decode(source.bytes), documentText)
    for (const file of handout) files[`${folder}/${file.path}`] = file.bytes
  }
  if (Array.isArray(baseFiles)) {
    for (const entry of baseFiles) {
      const rel = normalizeArchiveRelativePath(entry?.path)
      if (!rel) continue
      if (solutionPath.test(rel)) continue
      const bytes = entry?.bytes instanceof Uint8Array
        ? entry.bytes
        : (typeof entry?.text === 'string' ? strToU8(entry.text) : null)
      if (bytes) files[`${folder}/${rel}`] = bytes
    }
  }
  files[`${folder}/${folder}.qmd`] = strToU8(String(documentText || ''))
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
