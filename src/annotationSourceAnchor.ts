import type { Editor, TLShapeId, TLShapePartial } from 'tldraw'
import { htmlReadyAnchorContext, htmlSourceLineAnchorAtCanvasPoint, htmlSourceLineCanvasPosition, htmlSourceLineWords, type HtmlSourceLineAnchor } from './htmlSourceAnchors'
import { getSourceAnchor, canvasToPdf, pdfToCanvas, resolvAnchor, SYNCTEX_VIEWBOX_OFFSET, type SourceAnchor } from './synctexAnchor'
import { PDF_WIDTH } from './layoutConstants'
import { PAGE_SVG } from './pageSvg'
import { unanchoredSourceLocation, type SourceLocationReason } from './sourceLocation'
import { hasSourceMapping } from '../shared/document-formats.mjs'

export type AnchorDocument = {
  name: string
  format?: 'svg' | 'png' | 'html' | 'slides' | 'markdown' | 'qmd' | 'pdf'
  pages: Parameters<typeof canvasToPdf>[2]
}

export type AnnotationSourceAnchor =
  | (SourceAnchor & { anchored?: true })
  | HtmlSourceLineAnchor
  | ({ anchored: false; reason: SourceLocationReason; file?: string; page?: 0; shapeId?: string })

export type ResolvedAnnotationAnchor =
  /** `line` and `content` are given for a rendered page, where the line can have changed. */
  | { anchored: true; canvasX?: number; canvasY: number; line?: number; content?: string }
  | (Extract<AnnotationSourceAnchor, { anchored: false }>)

type HtmlPageSourceShape = {
  id: TLShapeId
  type: 'html-page'
  props: { source: string; h?: number; url?: string }
}

/** Max horizontal distance outside a non-deck html-page that still counts as its canvas margin. */
const HTML_CANVAS_MARGIN_REACH = 600

function isHtmlPageSourceShape(shape: unknown): shape is HtmlPageSourceShape {
  const candidate = shape as { type?: unknown; props?: { source?: unknown } }
  return candidate.type === 'html-page' && typeof candidate.props?.source === 'string' && !!candidate.props.source
}

function boundsValue(bounds: any, key: 'x' | 'y' | 'w' | 'h') {
  if (!bounds) return 0
  if (key === 'x') return Number(bounds.x ?? bounds.minX ?? 0)
  if (key === 'y') return Number(bounds.y ?? bounds.minY ?? 0)
  if (key === 'w') return Number(bounds.w ?? bounds.width ?? 0)
  return Number(bounds.h ?? bounds.height ?? 0)
}

/** The rendered page a point is on, or beside in its margin. */
export function htmlPageAtCanvasPoint(editor: Editor, x: number, y: number) {
  const candidates = (editor.getCurrentPageShapes() as unknown[])
    .filter(isHtmlPageSourceShape)

  // 1) Exact containment wins first.
  for (const shape of candidates) {
    const bounds = editor.getShapePageBounds(shape.id)
    const bx = boundsValue(bounds, 'x')
    const by = boundsValue(bounds, 'y')
    const bw = boundsValue(bounds, 'w')
    const bh = boundsValue(bounds, 'h')
    if (!bw || !bh) continue
    if (x >= bx && x <= bx + bw && y >= by && y <= by + bh) {
      return { shape, bounds, inCanvasMargin: false as const }
    }
  }

  // 2) Canvas margin beside a non-deck html-page whose vertical span covers `y`.
  //    Previously, margin notes and margin pen strokes placed left/right of a
  //    Markdown or Quarto page returned null and failed to anchor at all.
  //    A point on a paper page is on that page, never in the margin of the
  //    Paper ⇄ Lean section beside it: a note on the paper anchors to the paper.
  const onPaper = editor.getCurrentPageShapes().some(shape => {
    if ((shape.type as string) !== 'svg-page') return false
    const bounds = editor.getShapePageBounds(shape.id)
    return !!bounds && x >= bounds.minX && x <= bounds.maxX && y >= bounds.minY && y <= bounds.maxY
  })
  if (onPaper) return null
  let nearest: { shape: HtmlPageSourceShape; bounds: any; dist: number } | null = null
  for (const shape of candidates) {
    if (shape.props.url?.includes('_tldaDeck=1')) continue
    const bounds = editor.getShapePageBounds(shape.id)
    const bx = boundsValue(bounds, 'x')
    const by = boundsValue(bounds, 'y')
    const bw = boundsValue(bounds, 'w')
    const bh = boundsValue(bounds, 'h')
    if (!bw || !bh) continue
    if (y < by || y > by + bh) continue
    const dist = x < bx ? bx - x : x - (bx + bw)
    if (dist > HTML_CANVAS_MARGIN_REACH) continue
    if (!nearest || dist < nearest.dist) nearest = { shape, bounds, dist }
  }
  return nearest ? { shape: nearest.shape, bounds: nearest.bounds, inCanvasMargin: true as const } : null
}

function htmlPageForSource(editor: Editor, anchor: { shapeId?: string; file?: string }) {
  const shapes = (editor.getCurrentPageShapes() as unknown[])
    .filter(isHtmlPageSourceShape)

  let shape = anchor.shapeId ? shapes.find(s => String(s.id) === String(anchor.shapeId)) : undefined
  if (!shape && anchor.file) shape = shapes.find(s => s.props.source === anchor.file)
  if (!shape) return null
  return { shape, bounds: editor.getShapePageBounds(shape.id) }
}

/**
 * Horizontal canvas span `[minX, maxX]` of the rendered text column on an
 * `html-page`, or null if the iframe is not ready / has no measurable blocks.
 */
function htmlTextColumnSpanX(
  shape: HtmlPageSourceShape,
  point: { x: number; y: number },
): { minX: number; maxX: number } | null {
  const ctx = htmlReadyAnchorContext(shape)
  if (!ctx) return null
  const sx = ctx.pageW / (ctx.iframeW || ctx.pageW || 1)
  const sy = ctx.pageH / (ctx.iframeH || ctx.pageH || 1)

  let scope: ParentNode = ctx.doc
  if (shape.props.url?.includes('_tldaDeck=1')) {
    const slides = Array.from(ctx.doc.querySelectorAll<HTMLElement>('.scroll-page'))
    if (slides.length > 0) {
      const localX = (point.x - ctx.pageX) / sx
      const localY = (point.y - ctx.pageY) / sy
      const writing = shape.props.url.includes('_tldaWriting=1')
      const dist = (rect: DOMRect) => writing
        ? Math.abs(localY - Math.max(rect.top, Math.min(localY, rect.bottom)))
        : Math.abs(localX - Math.max(rect.left, Math.min(localX, rect.right)))
      const nearestSlide = slides
        .map(el => ({ el, rect: el.getBoundingClientRect() }))
        .sort((a, b) => dist(a.rect) - dist(b.rect))[0]?.el
      if (nearestSlide) scope = nearestSlide
    }
  }

  let els = Array.from(scope.querySelectorAll<HTMLElement>('[data-source-line], [id^="line-"]'))
    .filter(el => el.getClientRects().length > 0 && (el.textContent || '').trim().length > 0)
  if (els.length === 0) {
    els = Array.from(scope.querySelectorAll<HTMLElement>('p, li, h1, h2, h3, h4, h5, h6, blockquote, pre'))
      .filter(el => el.getClientRects().length > 0 && (el.textContent || '').trim().length > 0)
  }
  if (els.length === 0) return null

  let minX = Infinity
  let maxX = -Infinity
  for (const el of els) {
    for (const r of Array.from(el.getClientRects())) {
      if (!(r.width > 0) || !(r.height > 0)) continue
      const left = ctx.pageX + r.left * sx
      const right = ctx.pageX + r.right * sx
      if (left < minX) minX = left
      if (right > maxX) maxX = right
    }
  }
  return minX < maxX ? { minX, maxX } : null
}

/**
 * Horizontal canvas span `[minX, maxX]` of the typeset text column on a LaTeX
 * `svg-page`. Measures live SVG `<text>` elements when mounted; falls back to
 * the standard TeX margin (`viewBoxOffset`, 72pt) when unmounted.
 */
function svgTextColumnSpanX(
  editor: Editor,
  page: AnchorDocument['pages'][number] & { shapeId?: string },
): { minX: number; maxX: number } {
  const b = page.bounds
  let shapeId = (page as { shapeId?: string }).shapeId
  if (!shapeId && typeof editor?.getCurrentPageShapes === 'function') {
    const match = editor.getCurrentPageShapes().find(s => {
      if ((s.type as string) !== 'svg-page') return false
      const sb = editor.getShapePageBounds(s.id)
      return sb && Math.abs(boundsValue(sb, 'y') - b.y) < 4 && Math.abs(boundsValue(sb, 'x') - b.x) < 4
    })
    if (match) shapeId = String(match.id)
  }
  if (shapeId && typeof document !== 'undefined') {
    const candidates = document.querySelectorAll(`[data-shape-id="${shapeId}"]:not(.tl-shape-background)`)
    let svgEl: SVGSVGElement | null = null
    for (const cand of Array.from(candidates)) {
      const s = cand.querySelector(PAGE_SVG)
      if (s) { svgEl = s as SVGSVGElement; break }
    }
    const vb = svgEl?.viewBox?.baseVal
    if (svgEl && vb && vb.width > 0) {
      const scaleX = b.width / vb.width
      let minX = Infinity
      let maxX = -Infinity
      for (const textEl of Array.from(svgEl.querySelectorAll('text'))) {
        if (textEl.closest('defs')) continue
        const content = (textEl.textContent || '').trim()
        if (!content) continue
        const x = parseFloat(textEl.getAttribute('x') || 'NaN')
        if (!Number.isFinite(x)) continue
        const w = (textEl as SVGTextContentElement).getComputedTextLength?.() || content.length * 5
        const left = b.x + (x - vb.x) * scaleX
        const right = b.x + (x + w - vb.x) * scaleX
        if (left < minX) minX = left
        if (right > maxX) maxX = right
      }
      if (minX < maxX) return { minX, maxX }
    }
  }
  // Fallback: standard TeX 1-inch margins (72pt on each side of the page).
  const pdfW = page.pdfWidth ?? PDF_WIDTH
  const marginPts = page.viewBoxOffset ?? SYNCTEX_VIEWBOX_OFFSET
  const marginPx = (marginPts / pdfW) * b.width
  return { minX: b.x + marginPx, maxX: b.x + b.width - marginPx }
}

/**
 * Whether canvas point `(x, y)` sits in the MARGIN (canvas margin beside the
 * page, or white page margin left/right of the text column) rather than
 * directly on top of the text column.
 *
 * Margin marks (`draw`, `arrow`, `geo`, `text`, `line`) are vertically
 * associated with the document and may cluster & shift vertically on rebuild.
 * On-text marks sit directly over words (underlines, cross-outs) and must NOT
 * be blindly shifted vertically when text reflows horizontally.
 */
export function isCanvasPointInMargin(
  editor: Editor,
  doc: AnchorDocument,
  x: number,
  y: number,
): boolean {
  const htmlPage = htmlPageAtCanvasPoint(editor, x, y)
  if (htmlPage) {
    if (htmlPage.inCanvasMargin) return true
    const col = htmlTextColumnSpanX(htmlPage.shape, { x, y })
    if (!col) return false
    return x < col.minX || x > col.maxX
  }

  for (const page of doc.pages) {
    const b = page.bounds
    if (y < b.y || y >= b.y + b.height) continue
    if (x < b.x || x > b.x + b.width) return true
    const col = svgTextColumnSpanX(editor, page)
    return x < col.minX || x > col.maxX
  }
  return false
}

export async function annotationSourceAnchorAtCanvasPoint(
  editor: Editor,
  document: AnchorDocument,
  x: number,
  y: number,
): Promise<AnnotationSourceAnchor | null> {
  // What the annotation is placed ON (or beside in its margin) decides which
  // source it anchors to, not what the project as a whole is.
  const htmlPage = htmlPageAtCanvasPoint(editor, x, y)
  if (htmlPage) {
    const anchor = htmlSourceLineAnchorAtCanvasPoint(htmlPage.shape, htmlPage.bounds, { x, y }, false)
    if (!anchor?.anchored) return anchor
    const content = htmlSourceLineWords(htmlPage.shape, anchor.line, anchor.file)
    return content ? { ...anchor, content } : anchor
  }

  if (!hasSourceMapping(document)) return null

  const pdfPos = canvasToPdf(x, y, document.pages)
  if (!pdfPos) return null
  const anchor = await getSourceAnchor(document.name, pdfPos.page, pdfPos.x, pdfPos.y)
  return anchor ? { ...anchor, anchored: true } : unanchoredSourceLocation('missing-synctex')
}

export async function resolveAnnotationSourceAnchor(
  editor: Editor,
  document: AnchorDocument,
  anchor: AnnotationSourceAnchor,
  slideId?: string,
): Promise<ResolvedAnnotationAnchor | null> {
  if (anchor.anchored === false) return anchor

  if ('shapeId' in anchor && anchor.shapeId) {
    const htmlAnchor = anchor as Extract<HtmlSourceLineAnchor, { anchored: true }>
    const page = htmlPageForSource(editor, htmlAnchor)
    if (!page) return { anchored: false, reason: 'unresolved', file: htmlAnchor.file, page: 0, shapeId: htmlAnchor.shapeId || '' }
    const resolved = htmlSourceLineCanvasPosition(page.shape, page.bounds, htmlAnchor.line, htmlAnchor.file, htmlAnchor.content, slideId)
    if (!resolved) return null
    if (resolved.anchored) {
      const content = resolved.content ?? htmlAnchor.content ?? htmlSourceLineWords(page.shape, resolved.line, resolved.file)
      return { anchored: true, canvasY: resolved.canvasY, line: resolved.line, ...(content ? { content } : {}) }
    }
    return resolved
  }

  const pdfPos = await resolvAnchor(document.name, anchor as SourceAnchor)
  if (!pdfPos) return null
  const canvasPos = pdfToCanvas(pdfPos.page, pdfPos.x, pdfPos.y, document.pages)
  return canvasPos ? { anchored: true, canvasX: canvasPos.x, canvasY: canvasPos.y, ...(pdfPos.edited ?? {}) } : null
}

const shownBuilds = new WeakMap<Editor, string>()

/** The build this window is showing. A paused preview keeps it behind the room's newest. */
export function shownBuild(editor: Editor): string | undefined {
  return shownBuilds.get(editor)
}

export function setShownBuild(editor: Editor, commitHash: string) {
  shownBuilds.set(editor, commitHash.slice(0, 7))
}

/**
 * What a mark keeps beside its anchor so that it can follow its line: where the
 * line was when the mark was last placed, and in which build.
 */
export function linePlace(editor: Editor, canvasY: number): { anchorCanvasY: number; anchorBuild?: string } {
  const anchorBuild = shownBuild(editor)
  return { anchorCanvasY: canvasY, ...(anchorBuild ? { anchorBuild } : {}) }
}

/** Rebase existing margin-cluster source-position metadata against the old deck
 *  render, without moving ink. Highlights and on-text marks are never clustered. */
export async function captureDeckClusterAnchorPositions(editor: Editor, document: AnchorDocument) {
  const positions = new Map<string, number | null>()
  const updates: TLShapePartial[] = []
  for (const shape of editor.getCurrentPageShapes()) {
    if ((shape.type as string) === 'highlight') continue
    const meta = shape.meta as {
      clusterId?: string
      clusterScope?: string
      anchorCanvasX?: number
      anchorCanvasY?: number
      sourceAnchor?: AnnotationSourceAnchor
    }
    const anchor = meta.sourceAnchor
    if (!meta.clusterId || !anchor || anchor.anchored === false || !('shapeId' in anchor) || !anchor.shapeId) continue
    if (meta.clusterScope && meta.clusterScope !== 'margin') continue
    if (!meta.clusterScope && typeof meta.anchorCanvasX === 'number' && typeof meta.anchorCanvasY === 'number') {
      if (!isCanvasPointInMargin(editor, document, meta.anchorCanvasX, meta.anchorCanvasY)) continue
    }
    const page = htmlPageForSource(editor, anchor)
    if (!page?.shape.props.url?.includes('_tldaDeck=1')) continue
    if (!positions.has(meta.clusterId)) {
      const resolved = await resolveAnnotationSourceAnchor(editor, document, anchor)
      positions.set(meta.clusterId, resolved?.anchored ? resolved.canvasY : null)
    }
    const y = positions.get(meta.clusterId)
    if (y != null && shape.meta.anchorCanvasY !== y) updates.push({ id: shape.id, type: shape.type, meta: { ...shape.meta, anchorCanvasY: y } })
  }
  if (updates.length) editor.run(() => editor.updateShapes(updates), { history: 'ignore' })
  return new Set([...positions].filter(([, y]) => y === null).map(([id]) => id))
}
