/**
 * Browser client for authoring-canvas reverse Library capture (`src/libraryCaptureClient.ts`).
 *
 * Bridges the live tldraw editor, same-origin HTML/PDF page backdrops, active
 * source editor (insert-at-cursor), open chat composer (insert without auto-send),
 * and the server capture routes (`/api/projects/:name/library/capture[s]`).
 */

import { AssetRecordType, createShapeId, type Editor, type TLShape, type TLShapeId } from 'tldraw'
import {
  computeRelativeAssetPath,
  prepareEnvelopeShapesForReopen,
  sanitizeSvgMarkup,
  type LibraryCaptureBounds,
  type LibraryCaptureEnvelope,
  type LibraryCaptureItem,
  type LibraryCaptureOrigin,
} from '../shared/library-capture.mjs'
import { copyToClipboardAndVimRegister as copyLibraryReference } from './deckLibraryCopy'
import { htmlIframeElements } from './htmlIframeRegistry'

export { copyLibraryReference }

const CAPTURABLE_NATIVE_TYPES = new Set([
  'draw', 'highlight', 'geo', 'line', 'arrow', 'text', 'note', 'math-note', 'frame', 'image',
])

export function isCapturableNativeShape(shape: TLShape | null | undefined): boolean {
  if (!shape) return false
  return CAPTURABLE_NATIVE_TYPES.has(String(shape.type || ''))
}

export function getCapturableSelectedShapes(editor: Editor): TLShape[] {
  return editor.getSelectedShapes().filter(isCapturableNativeShape)
}

export function detectReopenedOrigin(shapes: readonly TLShape[]): LibraryCaptureOrigin | null {
  const origins = new Map<string, LibraryCaptureOrigin>()
  for (const s of shapes) {
    const raw = (s.meta as Record<string, unknown> | undefined)?.libraryCaptureOrigin as LibraryCaptureOrigin | undefined
    if (raw?.itemId && typeof raw.itemId === 'string') {
      origins.set(raw.itemId, raw)
    }
  }
  return origins.size === 1 ? [...origins.values()][0] : null
}

function defaultTitleForShapes(shapes: readonly TLShape[], origin: LibraryCaptureOrigin | null): string {
  if (origin?.title) return origin.title
  const frame = shapes.find(s => s.type === 'frame')
  const frameName = (frame?.props as Record<string, unknown> | undefined)?.name
  if (typeof frameName === 'string' && frameName.trim()) return frameName.trim()
  for (const s of shapes) {
    const props = s.props as Record<string, unknown> | undefined
    const rich = props?.richText as { content?: Array<{ content?: Array<{ text?: string }> }> } | undefined
    const firstLine = rich?.content?.[0]?.content?.map(c => c.text || '').join('').trim()
      || (typeof props?.text === 'string' ? props.text.split('\n')[0]?.trim() : '')
    if (firstLine) return firstLine.slice(0, 64)
  }
  return 'Canvas diagram'
}

function collectEditorRecordsForCapture(editor: Editor): Array<Record<string, unknown>> {
  const currentPageId = editor.getCurrentPageId()
  const pageShapes = editor.getCurrentPageShapes()
  const records: Array<Record<string, unknown>> = []
  const neededAssets = new Set<string>()

  for (const shape of pageShapes) {
    records.push(shape as unknown as Record<string, unknown>)
    const assetId = (shape.props as Record<string, unknown> | undefined)?.assetId
    if (typeof assetId === 'string' && assetId) neededAssets.add(assetId)
  }
  // Include nested shapes parented to frames/groups on this page
  const allRecords = editor.store.allRecords()
  const includedIds = new Set(pageShapes.map(s => s.id as string))
  let added = true
  while (added) {
    added = false
    for (const rec of allRecords) {
      if (rec.typeName !== 'shape') continue
      const shape = rec as TLShape
      if (includedIds.has(shape.id)) continue
      if (shape.parentId === currentPageId || includedIds.has(shape.parentId as string)) {
        includedIds.add(shape.id)
        records.push(shape as unknown as Record<string, unknown>)
        const assetId = (shape.props as Record<string, unknown> | undefined)?.assetId
        if (typeof assetId === 'string' && assetId) neededAssets.add(assetId)
        added = true
      }
    }
  }
  for (const rec of allRecords) {
    if (rec.typeName === 'asset' && neededAssets.has(rec.id)) {
      records.push(rec as unknown as Record<string, unknown>)
    }
  }
  return records
}

function loadImageElement(src: string, timeoutMs = 5000): Promise<HTMLImageElement | null> {
  return new Promise(resolve => {
    let settled = false
    const finish = (val: HTMLImageElement | null) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      resolve(val)
    }
    const timer = window.setTimeout(() => finish(null), timeoutMs)
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => finish(img)
    img.onerror = () => finish(null)
    img.src = src
  })
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

/**
 * Snapshot a strict sub-region of a same-origin `html-page` iframe onto a
 * Canvas 2D bitmap without `<foreignObject>` tainting (works identically in
 * Chromium and WebKit/iPad). Only elements and text rects intersecting
 * `cropRect` are painted — zero off-selection leakage.
 */
async function captureHtmlPageBackdrop(
  pageShape: TLShape,
  region: LibraryCaptureBounds,
): Promise<{
  kind: 'raster'
  sourceKind: 'doc-region' | 'pdf-region'
  dataUrl: string
  bounds: LibraryCaptureBounds
  sourceFile: string | null
  mimeType: string
} | null> {
  const iframe = htmlIframeElements.get(pageShape.id)
  const doc = iframe?.contentDocument
  const win = iframe?.contentWindow
  if (!doc || !win || !doc.body) return null

  const props = (pageShape.props || {}) as Record<string, unknown>
  const pageX = Number(pageShape.x) || 0
  const pageY = Number(pageShape.y) || 0
  const scale = Number(props.scale) || 1
  const localX = (region.x - pageX) / scale
  const localY = (region.y - pageY) / scale
  const localW = Math.max(1, region.w / scale)
  const localH = Math.max(1, region.h / scale)
  const scrollX = win.scrollX || 0
  const scrollY = win.scrollY || 0

  const cropMinX = localX
  const cropMinY = localY
  const cropMaxX = localX + localW
  const cropMaxY = localY + localH

  const maxEdge = 1600
  const dpr = Math.min(window.devicePixelRatio || 1, 2, maxEdge / Math.max(localW, localH, 1))
  const outW = Math.max(1, Math.round(localW * dpr))
  const outH = Math.max(1, Math.round(localH * dpr))

  const canvas = document.createElement('canvas')
  canvas.width = outW
  canvas.height = outH
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  const bodyBg = win.getComputedStyle(doc.body).backgroundColor
  const docBg = win.getComputedStyle(doc.documentElement).backgroundColor
  const fillBg = (bodyBg && bodyBg !== 'rgba(0, 0, 0, 0)' && bodyBg !== 'transparent')
    ? bodyBg
    : (docBg && docBg !== 'rgba(0, 0, 0, 0)' && docBg !== 'transparent')
      ? docBg
      : '#ffffff'

  ctx.save()
  ctx.scale(dpr, dpr)
  ctx.fillStyle = fillBg
  ctx.fillRect(0, 0, localW, localH)

  const intersects = (r: DOMRect) => {
    const x0 = r.left + scrollX
    const y0 = r.top + scrollY
    const x1 = r.right + scrollX
    const y1 = r.bottom + scrollY
    return x1 > cropMinX && x0 < cropMaxX && y1 > cropMinY && y0 < cropMaxY && r.width > 0 && r.height > 0
  }

  // 1. Paint intersecting containers' backgrounds & borders (figures, code blocks, callouts)
  const boxes = doc.body.querySelectorAll('div, section, figure, pre, blockquote, table, th, td, code')
  for (const el of boxes) {
    const rect = el.getBoundingClientRect()
    if (!intersects(rect)) continue
    const cs = win.getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) continue
    const dx = rect.left + scrollX - cropMinX
    const dy = rect.top + scrollY - cropMinY
    if (cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent') {
      ctx.fillStyle = cs.backgroundColor
      ctx.fillRect(dx, dy, rect.width, rect.height)
    }
    const bw = parseFloat(cs.borderTopWidth || '0')
    if (bw > 0 && cs.borderTopStyle !== 'none' && cs.borderTopColor) {
      ctx.strokeStyle = cs.borderTopColor
      ctx.lineWidth = bw
      ctx.strokeRect(dx, dy, rect.width, rect.height)
    }
  }

  // 2. Paint intersecting <img>, <canvas>, and inline <svg>
  const mediaEls = doc.body.querySelectorAll('img, canvas, svg')
  for (const el of mediaEls) {
    const rect = el.getBoundingClientRect()
    if (!intersects(rect)) continue
    const cs = win.getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) continue
    const dx = rect.left + scrollX - cropMinX
    const dy = rect.top + scrollY - cropMinY
    try {
      if (el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0) {
        ctx.drawImage(el, dx, dy, rect.width, rect.height)
      } else if (el instanceof HTMLCanvasElement && el.width > 0 && el.height > 0) {
        ctx.drawImage(el, dx, dy, rect.width, rect.height)
      } else if (el.tagName.toLowerCase() === 'svg') {
        const sanitized = sanitizeSvgMarkup(el.outerHTML)
        if (sanitized.ok) {
          const img = await loadImageElement(`data:image/svg+xml;base64,${utf8ToBase64(sanitized.value)}`)
          if (img) ctx.drawImage(img, dx, dy, rect.width, rect.height)
        }
      }
    } catch {
      /* cross-origin or unreadable media skipped safely */
    }
  }

  // 3. Paint intersecting visible text nodes strictly inside cropRect
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
  let textNode = walker.nextNode()
  while (textNode) {
    const parent = textNode.parentElement
    const rawText = textNode.textContent || ''
    if (parent && rawText.trim()) {
      const cs = win.getComputedStyle(parent)
      if (cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0) {
        const range = doc.createRange()
        range.selectNodeContents(textNode)
        const rect = range.getBoundingClientRect()
        if (intersects(rect)) {
          const fontSize = cs.fontSize || '14px'
          const fontWeight = cs.fontWeight || '400'
          const fontStyle = cs.fontStyle || 'normal'
          const fontFamily = cs.fontFamily || 'sans-serif'
          ctx.font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`
          ctx.fillStyle = cs.color || '#1f2328'
          ctx.textBaseline = 'top'
          const dx = rect.left + scrollX - cropMinX
          const dy = rect.top + scrollY - cropMinY
          ctx.fillText(rawText.replace(/\s+/g, ' ').trim(), dx, dy)
        }
      }
    }
    textNode = walker.nextNode()
  }

  ctx.restore()
  let dataUrl = ''
  try {
    dataUrl = canvas.toDataURL('image/png')
  } catch {
    return null
  }
  canvas.width = canvas.height = 0
  if (!dataUrl.startsWith('data:image/png;base64,')) return null

  const sourceFile = typeof props.source === 'string'
    ? props.source
    : (typeof props.url === 'string' ? props.url : null)

  return {
    kind: 'raster',
    sourceKind: /\.pdf$/i.test(sourceFile || '') ? 'pdf-region' : 'doc-region',
    dataUrl,
    bounds: region,
    sourceFile,
    mimeType: 'image/png',
  }
}

function findOverlappingPageShape(editor: Editor, region: LibraryCaptureBounds, type: 'svg-page' | 'html-page'): TLShape | null {
  const rx0 = region.x
  const ry0 = region.y
  const rx1 = region.x + region.w
  const ry1 = region.y + region.h
  let best: { shape: TLShape; area: number } | null = null
  for (const shape of editor.getCurrentPageShapes()) {
    if (String(shape.type) !== type) continue
    const b = editor.getShapePageBounds(shape.id)
    if (!b) continue
    const ix = Math.max(0, Math.min(rx1, b.maxX) - Math.max(rx0, b.minX))
    const iy = Math.max(0, Math.min(ry1, b.maxY) - Math.max(ry0, b.minY))
    const area = ix * iy
    if (area > 0 && (!best || area > best.area)) best = { shape, area }
  }
  return best?.shape || null
}

export interface CanvasCaptureSaveOptions {
  project: string
  title?: string
  shapeIds?: string[]
  frameId?: string | null
  region?: LibraryCaptureBounds | null
  parentId?: string | null
  libraryFile?: string
}

// A save on the live server has taken 14 seconds. The second try waits for the
// first one's save if that is still going, so the two together give it 30.
const LIBRARY_CAPTURE_ATTEMPT_TIMEOUT_MS = 15_000
const LIBRARY_CAPTURE_MAX_ATTEMPTS = 2

function createCaptureIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `cap-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export async function saveCanvasCaptureToLibrary(
  editor: Editor,
  options: CanvasCaptureSaveOptions,
): Promise<LibraryCaptureItem> {
  const records = collectEditorRecordsForCapture(editor)
  const selected = options.shapeIds?.length
    ? options.shapeIds.map(id => editor.getShape(id as TLShapeId)).filter((s): s is TLShape => Boolean(s))
    : (!options.region ? getCapturableSelectedShapes(editor) : [])

  const origin = detectReopenedOrigin(selected)
  let frameId = options.frameId ?? null
  if (!frameId && !options.region && selected.length === 1 && selected[0].type === 'frame') {
    frameId = selected[0].id
  }

  let backdrop: Record<string, unknown> | null = null
  let page: number | null = null
  if (options.region) {
    const svgPage = findOverlappingPageShape(editor, options.region, 'svg-page')
    if (svgPage) {
      const idx = Number((svgPage.props as Record<string, unknown> | undefined)?.pageIndex)
      if (Number.isInteger(idx) && idx >= 0) page = idx + 1
    } else {
      const htmlPage = findOverlappingPageShape(editor, options.region, 'html-page')
      if (htmlPage) {
        backdrop = await captureHtmlPageBackdrop(htmlPage, options.region)
      }
    }
  }

  const title = (options.title || '').trim()
    || (options.region
      ? (page ? `Page ${page} region` : 'Document region')
      : defaultTitleForShapes(selected, origin))

  const idempotencyKey = createCaptureIdempotencyKey()
  const payload = {
    title,
    libraryFile: options.libraryFile || undefined,
    shapeIds: !options.region && !frameId && selected.length ? selected.map(s => s.id) : undefined,
    frameId: frameId || undefined,
    region: options.region || undefined,
    page: page || undefined,
    backdrop: backdrop || undefined,
    parentId: options.parentId ?? origin?.itemId ?? undefined,
    idempotencyKey,
    records,
  }
  const body = JSON.stringify(payload)
  const url = `/api/projects/${encodeURIComponent(options.project)}/library/capture`

  let lastError: Error | null = null
  for (let attempt = 1; attempt <= LIBRARY_CAPTURE_MAX_ATTEMPTS; attempt++) {
    const controller = new AbortController()
    let timedOut = false
    const timer = window.setTimeout(() => {
      timedOut = true
      controller.abort()
    }, LIBRARY_CAPTURE_ATTEMPT_TIMEOUT_MS)

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: controller.signal,
      })
      const data = await res.json().catch(() => {
        // The answer broke off halfway, so ask again: the same key gives the same capture.
        if (res.ok) throw new TypeError('the answer broke off')
        return { ok: false, error: `HTTP ${res.status}` }
      }) as Record<string, unknown>
      if (!res.ok || !data?.ok) {
        const msg = String(data?.error || `Library capture failed (HTTP ${res.status})`)
        if (res.status >= 500 && attempt < LIBRARY_CAPTURE_MAX_ATTEMPTS) {
          lastError = new Error(msg)
          continue
        }
        throw new Error(msg)
      }
      const saved = data as unknown as LibraryCaptureItem
      window.dispatchEvent(new CustomEvent('tlda-library-capture-saved', { detail: { project: options.project, item: saved } }))
      return saved
    } catch (err) {
      if (timedOut) {
        lastError = new Error('Not saved — the connection timed out. Try again.')
      } else if (err instanceof TypeError) {
        lastError = new Error('Not saved — the connection dropped. Try again.')
      } else {
        throw err
      }
      if (attempt < LIBRARY_CAPTURE_MAX_ATTEMPTS) {
        await new Promise(resolve => window.setTimeout(resolve, 600))
        continue
      }
    } finally {
      window.clearTimeout(timer)
    }
  }
  throw lastError || new Error('Not saved — try again.')
}

export async function listCanvasLibraryCaptures(project: string, libraryFile = ''): Promise<LibraryCaptureItem[]> {
  const q = libraryFile ? `?libraryFile=${encodeURIComponent(libraryFile)}` : ''
  const res = await fetch(`/api/projects/${encodeURIComponent(project)}/library/captures${q}`)
  if (!res.ok) return []
  const data = await res.json().catch(() => null)
  return Array.isArray(data?.items) ? (data.items as LibraryCaptureItem[]) : []
}

export async function readCanvasLibraryCapture(
  project: string,
  itemId: string,
  libraryFile = '',
): Promise<{ item: LibraryCaptureItem; svg: string | null; envelope: LibraryCaptureEnvelope | null }> {
  const q = libraryFile ? `?libraryFile=${encodeURIComponent(libraryFile)}` : ''
  const res = await fetch(`/api/projects/${encodeURIComponent(project)}/library/captures/${encodeURIComponent(itemId)}${q}`)
  const data = await res.json().catch(() => null)
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `Could not read library capture "${itemId}" (HTTP ${res.status})`)
  }
  return {
    item: data.item as LibraryCaptureItem,
    svg: typeof data.svg === 'string' ? data.svg : null,
    envelope: (data.envelope as LibraryCaptureEnvelope | null) ?? null,
  }
}

export async function reopenLibraryCaptureOnCanvas(
  editor: Editor,
  project: string,
  itemId: string,
  libraryFile = '',
): Promise<{ item: LibraryCaptureItem; shapeIds: TLShapeId[] }> {
  const loaded = await readCanvasLibraryCapture(project, itemId, libraryFile)
  if (!loaded.envelope || !loaded.item.editable) {
    throw new Error(loaded.item.fidelityNote || 'This capture is a non-editable document/PDF backdrop and cannot be reopened as editable internals.')
  }
  const vp = editor.getViewportPageBounds()
  const w = Number(loaded.envelope.bounds?.w) || 240
  const h = Number(loaded.envelope.bounds?.h) || 180
  const insertAt = {
    x: Math.round(vp.minX + Math.max(40, (vp.width - w) / 2)),
    y: Math.round(vp.minY + Math.max(40, (vp.height - h) / 2)),
  }
  const prepared = prepareEnvelopeShapesForReopen(loaded.envelope, {
    origin: {
      itemId: loaded.item.itemId,
      version: loaded.item.version,
      libraryFile: loaded.item.libraryFile,
      title: loaded.item.title,
      project,
    },
    insertAt,
    pageId: editor.getCurrentPageId(),
    createShapeId: () => createShapeId(),
    createAssetId: () => AssetRecordType.createId(),
  })
  if (!prepared.ok) throw new Error(prepared.error)

  if (prepared.assets.length) {
    editor.createAssets(prepared.assets as unknown as Parameters<Editor['createAssets']>[0])
  }
  editor.createShapes(prepared.shapes as unknown as Parameters<Editor['createShapes']>[0])
  const ids = prepared.shapeIds as TLShapeId[]
  // Select only top-level reopened shapes so user can immediately drag/edit or save v+1
  const topIds = prepared.shapes
    .filter(s => s.parentId === editor.getCurrentPageId())
    .map(s => s.id as TLShapeId)
  editor.select(...(topIds.length ? topIds : ids))
  return { item: loaded.item, shapeIds: ids }
}

/**
 * Insert a Library reference into an open Fleet chat composer without
 * auto-sending (matching `feat/generalized-library` `insertTextIntoOpenChatComposer`).
 */
export async function insertLibraryReferenceIntoChat(text: string): Promise<'inserted' | 'copied' | 'unavailable'> {
  const textareas = Array.from(document.querySelectorAll<HTMLTextAreaElement>('.fleet-chat-shape textarea'))
  const target = textareas.find(el => !el.disabled && el.offsetParent !== null) || textareas[0] || null
  if (!target) return await copyLibraryReference(text) ? 'copied' : 'unavailable'
  void copyLibraryReference(text)
  const start = target.selectionStart ?? target.value.length
  const end = target.selectionEnd ?? target.value.length
  const before = target.value.slice(0, start)
  const after = target.value.slice(end)
  const needsLead = before.length > 0 && !/\s$/.test(before)
  const needsTrail = after.length > 0 && !/^\s/.test(after)
  const insert = `${needsLead ? '\n' : ''}${text}${needsTrail ? '\n' : ''}`
  const nextVal = before + insert + after
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
  if (setter) setter.call(target, nextVal)
  else target.value = nextVal
  target.dispatchEvent(new Event('input', { bubbles: true }))
  target.focus()
  const caret = before.length + insert.length
  target.setSelectionRange(caret, caret)
  return 'inserted'
}

/**
 * Insert a relative Markdown image reference at the active cursor of an open
 * `FleetSourceEditorShape`. Returns true if inserted into an open editor;
 * falls back to copying `![Title](assetPath)` otherwise.
 */
export async function insertLibraryReferenceIntoDocument(
  project: string,
  assetPath: string,
  title: string,
): Promise<{ inserted: boolean; markdown: string }> {
  const detail = {
    project,
    assetPath,
    title,
    inserted: false,
    markdown: `![${title}](${computeRelativeAssetPath('', assetPath)})`,
  }
  window.dispatchEvent(new CustomEvent('tlda-source-editor-insert', { detail }))
  if (!detail.inserted) {
    await copyLibraryReference(detail.markdown)
  }
  return { inserted: detail.inserted, markdown: detail.markdown }
}

/** Keep a background handwriting reading with its saved item, marked not checked. */
export async function attachLibraryTranscription(
  project: string,
  itemId: string,
  latex: string,
): Promise<void> {
  const res = await fetch(`/api/projects/${encodeURIComponent(project)}/library/captures/${encodeURIComponent(itemId)}/transcription`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ latex }),
  })
  const data = await res.json().catch(() => null) as Record<string, unknown> | null
  if (!res.ok || !data?.ok) {
    throw new Error(String(data?.error || `Library transcription failed (HTTP ${res.status})`))
  }
}

/**
 * Insert a saved item's reading into an open document as an equation;
 * falls back to copying `$latex$` when no editor for the project is open.
 */
export async function insertLibraryEquationIntoDocument(
  project: string,
  latex: string,
): Promise<{ inserted: boolean; markdown: string }> {
  const detail = { project, latex, inserted: false, markdown: `$${latex}$` }
  window.dispatchEvent(new CustomEvent('tlda-source-editor-insert', { detail }))
  if (!detail.inserted) {
    await copyLibraryReference(detail.markdown)
  }
  return { inserted: detail.inserted, markdown: detail.markdown }
}
