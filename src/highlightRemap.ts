/**
 * Source-span highlight remapping across document rebuilds.
 *
 * Unlike drawn pen ink (which stays where it was drawn), highlights are tagged
 * to actual source text spans (`meta.sourceLines` + `meta.highlightedText`).
 * After a rebuild:
 *   - On Markdown / Quarto / HTML pages (`html-page`): re-locates the tagged
 *     text in the reloaded iframe DOM, measures exact per-visual-line rects via
 *     `Range.getClientRects()`, and re-projects `props.segments` onto those
 *     rects if (and only if) the tagged text actually moved or reflowed.
 *   - On LaTeX / SVG pages (`svg-page`): batches tagged highlights to
 *     `POST /api/projects/:name/resolve-highlight-spans` (which searches the
 *     updated `.tex` source and resolves exact multi-line `pdfSpans` via
 *     word-level SyncTeX / `sourceTextSpanToPdfSpans`), then re-projects
 *     `props.segments` if the rendered span moved or wrapped.
 *   - If the tagged text was deleted/rewritten: leaves the stroke stationary
 *     and marks `meta.sourceDetached = true`.
 *   - If the tagged text did not move/reflow: preserves the user's hand-drawn
 *     stroke geometry untouched.
 */

import { b64Vecs } from '@tldraw/tlschema'
import type { Editor, JsonObject, TLHighlightShape, TLShapePartial } from 'tldraw'
import { STORE_HTTP } from './activeConfig'
import { hasSourceMapping } from '../shared/document-formats.mjs'
import { buildSavedSpanRef, resolveSavedSpanInCandidates } from '../shared/highlight-span-match.mjs'
import { htmlReadyAnchorContext } from './htmlSourceAnchors'
import { normalizeWithMap } from './htmlHighlightSpan.mjs'
import { anchoredSourceLocation, normalizeSourceFile, type SourceLineMeta } from './sourceLocation'
import { pdfToCanvas, SYNCTEX_VIEWBOX_OFFSET } from './synctexAnchor'
import type { SvgDocument } from './svgDocumentLoader'

export type CanvasHighlightRect = {
  x: number
  y: number
  w: number
  h: number
}

type HighlightMeta = {
  highlightText?: string
  highlightedText?: string
  highlightLines?: string[]
  sourceLines?: SourceLineMeta[]
  sourceAnchor?: { anchored?: boolean; file?: string; line?: number; shapeId?: string; page?: number; content?: string }
  htmlPageShapeId?: string
  pageShapeId?: string
  glowRects?: Array<{ x: number; y: number; w: number; h: number }>
  anchoredRects?: CanvasHighlightRect[]
  sourceDetached?: boolean
  onEmbedded?: unknown
  unresolved?: boolean
}

/** Merge rects that share the same visual line into one horizontal run per line. */
export function mergeVisualLineRects(rects: CanvasHighlightRect[]): CanvasHighlightRect[] {
  const valid = rects
    .filter(r => Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.w) && Number.isFinite(r.h) && r.w > 0 && r.h > 0)
    .sort((a, b) => a.y - b.y || a.x - b.x)
  const merged: CanvasHighlightRect[] = []
  for (const r of valid) {
    const rMid = r.y + r.h / 2
    const last = merged[merged.length - 1]
    if (last) {
      const lastMid = last.y + last.h / 2
      const tol = Math.max(4, Math.min(last.h, r.h) * 0.45)
      if (Math.abs(rMid - lastMid) <= tol) {
        const minX = Math.min(last.x, r.x)
        const minY = Math.min(last.y, r.y)
        const maxX = Math.max(last.x + last.w, r.x + r.w)
        const maxY = Math.max(last.y + last.h, r.y + r.h)
        last.x = minX
        last.y = minY
        last.w = maxX - minX
        last.h = maxY - minY
        continue
      }
    }
    merged.push({ x: r.x, y: r.y, w: r.w, h: r.h })
  }
  return merged
}

/**
 * Determine whether a highlight's resolved text rects changed enough to require
 * re-projecting the stroke geometry. Returns false when the text stayed put so
 * the user's hand-drawn stroke is preserved intact.
 */
export function highlightRectsChanged(
  prev: CanvasHighlightRect[] | undefined,
  next: CanvasHighlightRect[],
  currentBounds?: { minX: number; minY: number; maxX: number; maxY: number } | null,
): boolean {
  if (next.length === 0) return false
  if (Array.isArray(prev) && prev.length > 0) {
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i++) {
      if (
        Math.abs(prev[i].x - next[i].x) > 2 ||
        Math.abs(prev[i].y - next[i].y) > 2 ||
        Math.abs(prev[i].w - next[i].w) > 4 ||
        Math.abs(prev[i].h - next[i].h) > 4
      ) {
        return true
      }
    }
    return false
  }
  if (!currentBounds) return true
  const minX = Math.min(...next.map(r => r.x))
  const minY = Math.min(...next.map(r => r.y))
  const maxX = Math.max(...next.map(r => r.x + r.w))
  const maxY = Math.max(...next.map(r => r.y + r.h))
  const nextW = maxX - minX
  const nextH = maxY - minY
  const curW = currentBounds.maxX - currentBounds.minX
  const curH = currentBounds.maxY - currentBounds.minY
  if (next.length > 1 && curH < nextH * 0.65) return true
  const nextCx = (minX + maxX) / 2
  const nextCy = (minY + maxY) / 2
  const curCx = (currentBounds.minX + currentBounds.maxX) / 2
  const curCy = (currentBounds.minY + currentBounds.maxY) / 2
  return Math.abs(nextCx - curCx) > 6 || Math.abs(nextCy - curCy) > 6 || Math.abs(nextW - curW) > 16
}

/**
 * Build a highlight shape's canvas origin `(x, y)` and tldraw v4 freehand
 * segments covering every visual-line rect in `rects`.
 */
export function projectHighlightFromRects(
  rects: CanvasHighlightRect[],
): { x: number; y: number; segments: Array<{ type: 'free'; path: string }> } | null {
  const lines = mergeVisualLineRects(rects)
  if (lines.length === 0) return null
  const shapeX = Math.min(...lines.map(r => r.x))
  const shapeY = Math.min(...lines.map(r => r.y + r.h / 2))
  const segments = lines.map(r => {
    const segY = (r.y + r.h / 2) - shapeY
    const x0 = r.x - shapeX
    const x1 = (r.x + Math.max(4, r.w)) - shapeX
    return {
      type: 'free' as const,
      path: b64Vecs.encodePoints([
        { x: x0, y: segY, z: 0.5 },
        { x: x1, y: segY, z: 0.5 },
      ]),
    }
  })
  return { x: shapeX, y: shapeY, segments }
}

/** Extract the exact tagged source span substring and offsets from a highlight's meta. */
export function extractTaggedSourceSpan(meta: HighlightMeta): {
  file: string
  startLine: number
  endLine: number
  spanText: string
  contextLine: string
  hlStart?: number
  hlEnd?: number
} | null {
  const all = Array.isArray(meta.sourceLines) ? meta.sourceLines : []
  const anchored = all.filter(
    (sl): sl is Extract<SourceLineMeta, { anchored: true }> =>
      sl?.anchored === true && typeof sl.file === 'string' && sl.file.length > 0 && Number.isFinite(Number(sl.line)),
  )
  const highlighted = anchored.filter(sl => sl.highlighted === true)
  const chosen = highlighted.length > 0 ? highlighted : anchored

  if (chosen.length > 0) {
    const pieces: string[] = []
    for (const sl of chosen) {
      const content = typeof sl.content === 'string' ? sl.content : ''
      if (!content) continue
      if (sl.hlStart != null && sl.hlEnd != null && sl.hlEnd > sl.hlStart) {
        pieces.push(content.slice(sl.hlStart, sl.hlEnd))
      } else {
        pieces.push(content)
      }
    }
    const spanText = pieces.join('\n').trim() || String(meta.highlightedText || meta.highlightText || '').trim()
    if (!spanText) return null
    const contextLine = chosen.length === 1
      ? (typeof chosen[0].content === 'string' ? chosen[0].content : '')
      : chosen.map(sl => (typeof sl.content === 'string' ? sl.content : '')).join('\n')
    let hlStart: number | undefined
    let hlEnd: number | undefined
    if (chosen.length === 1) {
      if (chosen[0].hlStart != null && chosen[0].hlEnd != null && chosen[0].hlEnd > chosen[0].hlStart) {
        hlStart = chosen[0].hlStart
        hlEnd = chosen[0].hlEnd
      }
    } else if (contextLine.length > 0) {
      const firstStart = chosen[0].hlStart != null && chosen[0].hlStart >= 0 ? chosen[0].hlStart : 0
      const lastContent = typeof chosen[chosen.length - 1].content === 'string' ? chosen[chosen.length - 1].content! : ''
      const rawLastEnd = chosen[chosen.length - 1].hlEnd
      const lastEnd = rawLastEnd != null && rawLastEnd > 0 ? rawLastEnd : lastContent.length
      const endOffset = contextLine.length - Math.max(0, lastContent.length - lastEnd)
      if (endOffset > firstStart) {
        hlStart = firstStart
        hlEnd = endOffset
      }
    }
    return {
      file: normalizeSourceFile(chosen[0].file),
      startLine: Number(chosen[0].line),
      endLine: Number(chosen[chosen.length - 1].line),
      spanText,
      contextLine,
      ...(hlStart != null && hlEnd != null ? { hlStart, hlEnd } : {}),
    }
  }

  const anchor = meta.sourceAnchor
  const text = String(meta.highlightedText || meta.highlightText || '').trim()
  if (anchor && anchor.anchored !== false && anchor.file && Number.isFinite(Number(anchor.line)) && text) {
    return {
      file: normalizeSourceFile(anchor.file),
      startLine: Number(anchor.line),
      endLine: Number(anchor.line),
      spanText: text,
      contextLine: typeof anchor.content === 'string' ? anchor.content : '',
    }
  }
  return null
}

// ---- HTML / Markdown / Quarto DOM Range span resolution ----

function textFromHtmlElement(el: Element): string {
  const clone = el.cloneNode(true) as Element
  clone.querySelectorAll('.katex').forEach(node => node.remove())
  return (clone.textContent || '').replace(/\s+/g, ' ').trim()
}

function lineFromHtmlElement(el: Element): number | undefined {
  const raw = el.getAttribute('data-source-line') || el.getAttribute('data-line') || el.id.match(/^line-(\d+)$/)?.[1]
  const line = raw == null ? NaN : Number(raw)
  return Number.isFinite(line) && line > 0 ? Math.floor(line) : undefined
}

function fileFromHtmlElement(el: Element, pageFile: string): string {
  return normalizeSourceFile(el.getAttribute('data-source-file') || '') || pageFile
}

function collectNonKatexTextNodes(doc: Document, el: Element): Text[] {
  const nodes: Text[] = []
  const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode(node: Node) {
      if (!node.textContent) return NodeFilter.FILTER_REJECT
      let p: Element | null = node.parentElement
      while (p && p !== el) {
        if (p.classList?.contains('katex')) return NodeFilter.FILTER_REJECT
        p = p.parentElement
      }
      return NodeFilter.FILTER_ACCEPT
    },
  })
  let cur: Node | null = walker.nextNode()
  while (cur) {
    nodes.push(cur as Text)
    cur = walker.nextNode()
  }
  return nodes
}

/**
 * Given a normalized character range `[hlStart, hlEnd)` inside `el`'s non-KaTeX
 * text, build a DOM `Range` and return its exact per-visual-line client rects
 * converted to canvas coordinates.
 */
export function rangeCanvasRectsForElementSpan(
  doc: Document,
  el: Element,
  hlStart: number,
  hlEnd: number,
  metrics: { pageX: number; pageY: number; scaleX: number; scaleY: number },
): CanvasHighlightRect[] {
  if (!(hlEnd > hlStart)) return []
  const nodes = collectNonKatexTextNodes(doc, el)
  if (nodes.length === 0) return []
  const rawText = nodes.map(t => t.textContent || '').join('')
  const { rawIndexOf } = normalizeWithMap(rawText)
  if (hlStart < 0 || hlStart >= rawIndexOf.length) return []
  const startRaw = rawIndexOf[hlStart]
  const endNormIdx = Math.min(hlEnd - 1, rawIndexOf.length - 1)
  const endRaw = (rawIndexOf[endNormIdx] ?? startRaw) + 1

  let startNode: Text | null = null
  let startOffset = 0
  let endNode: Text | null = null
  let endOffset = 0
  let offset = 0
  for (const node of nodes) {
    const len = (node.textContent || '').length
    if (!startNode && startRaw >= offset && startRaw < offset + len) {
      startNode = node
      startOffset = startRaw - offset
    }
    if (!endNode && endRaw > offset && endRaw <= offset + len) {
      endNode = node
      endOffset = endRaw - offset
    }
    offset += len
  }
  if (!startNode || !endNode) return []

  const range = doc.createRange()
  range.setStart(startNode, startOffset)
  range.setEnd(endNode, endOffset)
  const rects: CanvasHighlightRect[] = []
  for (const r of Array.from(range.getClientRects())) {
    if (!(r.width > 0) || !(r.height > 0)) continue
    rects.push({
      x: metrics.pageX + r.left * metrics.scaleX,
      y: metrics.pageY + r.top * metrics.scaleY,
      w: r.width * metrics.scaleX,
      h: r.height * metrics.scaleY,
    })
  }
  return mergeVisualLineRects(rects)
}

function renderedHtmlCandidates(doc: Document): Element[] {
  const marked = Array.from(doc.querySelectorAll('[data-source-line], [data-line], [id^="line-"]'))
    .filter(el => el.getClientRects().length > 0 && textFromHtmlElement(el).length > 0)
  if (marked.length > 0) return marked
  return Array.from(doc.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td, th'))
    .filter(el => el.getClientRects().length > 0 && textFromHtmlElement(el).length > 0)
}

type HtmlResolveResult =
  | { status: 'unavailable' }
  | { status: 'detached' }
  | {
      status: 'resolved'
      rects: CanvasHighlightRect[]
      sourceLines: SourceLineMeta[]
      sourceAnchor: { anchored: true; file: string; line: number; page: 0; shapeId: string }
    }

/**
 * Re-locate a highlight's tagged text span(s) in an `html-page`'s loaded iframe
 * DOM and return exact canvas rects (via `Range.getClientRects()`) plus updated
 * `sourceLines` and `sourceAnchor`.
 */
export function resolveHtmlHighlightInPage(
  htmlPage: { id: string; props?: { h?: number; source?: string; url?: string } },
  meta: HighlightMeta,
): HtmlResolveResult {
  const ctx = htmlReadyAnchorContext(htmlPage)
  if (!ctx) return { status: 'unavailable' }

  const metrics = {
    pageX: ctx.pageX,
    pageY: ctx.pageY,
    scaleX: ctx.pageW / (ctx.iframeW || ctx.pageW || 1),
    scaleY: ctx.pageH / (ctx.iframeH || ctx.pageH || 1),
  }

  // Build list of tagged segments to locate.
  const allLines = Array.isArray(meta.sourceLines) ? meta.sourceLines : []
  const anchored = allLines.filter(
    (sl): sl is Extract<SourceLineMeta, { anchored: true }> =>
      sl?.anchored === true && Number.isFinite(Number(sl.line)),
  )
  const highlighted = anchored.filter(sl => sl.highlighted !== false)
  const queries: Array<{
    file: string
    line: number
    span: string
    context: string
    hlStart: number | null
    hlEnd: number | null
  }> = []

  if (highlighted.length > 0) {
    for (const sl of highlighted) {
      const content = typeof sl.content === 'string' ? sl.content : ''
      const hasSlice = sl.hlStart != null && sl.hlEnd != null && sl.hlEnd > sl.hlStart && content.length > 0
      const span = hasSlice
        ? content.slice(sl.hlStart!, sl.hlEnd!).trim()
        : (content || String(meta.highlightedText || meta.highlightText || '')).trim()
      if (!span) continue
      queries.push({
        file: normalizeSourceFile(sl.file || '') || ctx.file,
        line: Number(sl.line),
        span,
        context: content,
        hlStart: hasSlice ? sl.hlStart! : null,
        hlEnd: hasSlice ? sl.hlEnd! : null,
      })
    }
  } else {
    const text = String(meta.highlightedText || meta.highlightText || '').trim()
    if (!text) return { status: 'unavailable' }
    queries.push({
      file: normalizeSourceFile(meta.sourceAnchor?.file || '') || ctx.file,
      line: Number(meta.sourceAnchor?.line) || 1,
      span: text,
      context: text,
      hlStart: null,
      hlEnd: null,
    })
  }

  if (queries.length === 0) return { status: 'unavailable' }

  const candidates = renderedHtmlCandidates(ctx.doc).map(el => ({
    el,
    text: textFromHtmlElement(el),
    line: lineFromHtmlElement(el),
    file: fileFromHtmlElement(el, ctx.file),
  }))

  const allRects: CanvasHighlightRect[] = []
  const nextSourceLines: SourceLineMeta[] = []
  let firstResolved: { file: string; line: number } | null = null

  for (const q of queries) {
    // 1) Try prose/block elements matching this file (or any file if single-file doc).
    //    Honor saved `[hlStart, hlEnd)` offsets on unchanged paragraphs and
    //    require positive disambiguating boundary context on changed text
    //    rather than silently snapping to the first substring occurrence.
    const fileCandidates = candidates.filter(c => c.file === q.file)
    const pool = fileCandidates.length > 0 ? fileCandidates : candidates
    const savedRef = buildSavedSpanRef({
      span: q.span,
      content: q.context,
      hlStart: q.hlStart,
      hlEnd: q.hlEnd,
    })
    const resolved = resolveSavedSpanInCandidates(
      savedRef,
      pool.map(cand => ({
        cand,
        text: cand.text,
        lineDist: cand.line != null ? Math.abs(cand.line - q.line) : 10_000,
      })),
    )

    if (resolved) {
      const matchedCand = resolved.candidate.cand
      const spanRects = rangeCanvasRectsForElementSpan(ctx.doc, matchedCand.el, resolved.start, resolved.end, metrics)
      if (spanRects.length > 0) {
        allRects.push(...spanRects)
        const resolvedLine = matchedCand.line ?? q.line
        const resolvedFile = matchedCand.file || q.file
        if (!firstResolved) firstResolved = { file: resolvedFile, line: resolvedLine }
        const loc = anchoredSourceLocation(resolvedFile, resolvedLine, ctx.file)
        if (loc && loc.anchored) {
          nextSourceLines.push({
            ...loc,
            content: matchedCand.text,
            highlighted: true,
            hlStart: resolved.start,
            hlEnd: resolved.end,
          })
        }
        continue
      }
    }

    // 2) Fallback: KaTeX formula annotation (`$tex$` / `$$tex$$`).
    const mathMatch = q.span.match(/^\${1,2}([\s\S]+?)\${1,2}$/)
    if (mathMatch) {
      const wantTex = mathMatch[1].trim()
      let bestMath: { el: Element; line: number; file: string; lineDist: number } | null = null
      for (const mathEl of Array.from(ctx.doc.querySelectorAll('.katex'))) {
        if (mathEl.getClientRects().length === 0) continue
        const tex = mathEl.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim()
        if (tex !== wantTex) continue
        const lineEl = mathEl.closest('[data-source-line], [data-line], [id^="line-"]')
        const mLine = (lineEl ? lineFromHtmlElement(lineEl) : undefined) ?? q.line
        const mFile = lineEl ? fileFromHtmlElement(lineEl, ctx.file) : ctx.file
        const lineDist = Math.abs(mLine - q.line)
        if (!bestMath || lineDist < bestMath.lineDist) {
          bestMath = { el: mathEl, line: mLine, file: mFile, lineDist }
        }
      }
      if (bestMath) {
        const mRects: CanvasHighlightRect[] = []
        for (const r of Array.from(bestMath.el.getClientRects())) {
          if (!(r.width > 0) || !(r.height > 0)) continue
          mRects.push({
            x: metrics.pageX + r.left * metrics.scaleX,
            y: metrics.pageY + r.top * metrics.scaleY,
            w: r.width * metrics.scaleX,
            h: r.height * metrics.scaleY,
          })
        }
        if (mRects.length > 0) {
          allRects.push(...mergeVisualLineRects(mRects))
          if (!firstResolved) firstResolved = { file: bestMath.file, line: bestMath.line }
          const loc = anchoredSourceLocation(bestMath.file, bestMath.line, ctx.file)
          if (loc && loc.anchored) {
            nextSourceLines.push({ ...loc, content: q.span, highlighted: true })
          }
          continue
        }
      }
    }

    return { status: 'detached' }
  }

  const mergedRects = mergeVisualLineRects(allRects)
  if (mergedRects.length === 0 || !firstResolved) return { status: 'detached' }

  return {
    status: 'resolved',
    rects: mergedRects,
    sourceLines: nextSourceLines,
    sourceAnchor: {
      anchored: true,
      file: firstResolved.file,
      line: firstResolved.line,
      page: 0,
      shapeId: String(htmlPage.id),
    },
  }
}

// ---- LaTeX / SVG span resolution ----

type ResolvedSpanResponseItem =
  | { id: string; status: 'unavailable' }
  | { id: string; status: 'detached' }
  | {
      id: string
      status: 'resolved'
      file: string
      startLine: number
      endLine: number
      page: number
      pdfSpans: Array<{ page: number; line?: number; xStart: number; xEnd: number; y: number; h?: number }>
      sourceLines: SourceLineMeta[]
    }

function pdfSpansToCanvasRects(
  pdfSpans: Array<{ page: number; xStart: number; xEnd: number; y: number; h?: number }>,
  pages: SvgDocument['pages'],
): { rects: CanvasHighlightRect[]; glowRects: Array<{ x: number; y: number; w: number; h: number }> } {
  const rects: CanvasHighlightRect[] = []
  const glowRects: Array<{ x: number; y: number; w: number; h: number }> = []
  for (const span of pdfSpans) {
    const startPt = pdfToCanvas(span.page, span.xStart, span.y, pages)
    const endPt = pdfToCanvas(span.page, Math.max(span.xEnd, span.xStart + 4), span.y, pages)
    if (!startPt || !endPt) continue
    const pageInfo = pages[span.page - 1]
    const pdfH = span.h && span.h > 0 ? span.h : 10
    const pageH = pageInfo?.pdfHeight ?? 792
    const scaleY = pageInfo ? pageInfo.bounds.height / pageH : 1
    const canvasH = Math.max(8, pdfH * scaleY)
    // `span.y` is the TeX baseline; shift up by ~80% of line height so the rect
    // covers the glyphs vertically and its centerline runs through the x-height.
    rects.push({
      x: Math.min(startPt.x, endPt.x),
      y: startPt.y - canvasH * 0.8,
      w: Math.max(4, Math.abs(endPt.x - startPt.x)),
      h: canvasH * 1.1,
    })
    const offset = pageInfo?.viewBoxOffset ?? SYNCTEX_VIEWBOX_OFFSET
    glowRects.push({
      x: Math.min(span.xStart, span.xEnd) + offset,
      y: span.y + offset - pdfH * 0.85,
      w: Math.max(4, Math.abs(span.xEnd - span.xStart)),
      h: pdfH * 1.15,
    })
  }
  return { rects: mergeVisualLineRects(rects), glowRects }
}

function findHtmlPageForHighlight(editor: Editor, meta: HighlightMeta) {
  const pageId = meta.htmlPageShapeId || meta.sourceAnchor?.shapeId
  const shapes = editor.getCurrentPageShapes()
  if (pageId) {
    const found = shapes.find(s => (s.type as string) === 'html-page' && String(s.id) === String(pageId))
    if (found) return found as unknown as { id: string; props?: { h?: number; source?: string; url?: string } }
  }
  const file = normalizeSourceFile(meta.sourceAnchor?.file || '')
  if (file) {
    const found = shapes.find(s => (s.type as string) === 'html-page' && normalizeSourceFile((s.props as { source?: string })?.source || '') === file)
    if (found) return found as unknown as { id: string; props?: { h?: number; source?: string; url?: string } }
  }
  return null
}

function sameSourceLines(a: SourceLineMeta[] | undefined, b: SourceLineMeta[] | undefined): boolean {
  if (!a && !b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as Record<string, unknown>
    const y = b[i] as Record<string, unknown>
    if (
      x.anchored !== y.anchored ||
      x.file !== y.file ||
      x.line !== y.line ||
      x.content !== y.content ||
      x.highlighted !== y.highlighted ||
      x.hlStart !== y.hlStart ||
      x.hlEnd !== y.hlEnd
    ) {
      return false
    }
  }
  return true
}

/**
 * Re-anchor every source-tagged highlight shape on the current page after a
 * document rebuild. Handles both HTML/Markdown/Quarto highlights (via DOM
 * `Range.getClientRects()`) and LaTeX/SVG highlights (via server batch
 * `/resolve-highlight-spans`).
 *
 * Pen strokes and other drawn shapes are never touched here.
 */
export async function remapHighlights(
  editor: Editor,
  document: SvgDocument,
  options?: {
    fetchImpl?: typeof fetch
    serverBase?: string
  },
): Promise<{ remapped: number; detached: number; unchanged: number; total: number }> {
  const allShapes = editor.getCurrentPageShapes()
  const highlights = allShapes.filter(s => {
    if ((s.type as string) !== 'highlight') return false
    const meta = s.meta as HighlightMeta | undefined
    if (!meta || meta.onEmbedded) return false
    return true
  }) as TLHighlightShape[]

  if (highlights.length === 0) return { remapped: 0, detached: 0, unchanged: 0, total: 0 }

  const updates: TLShapePartial[] = []
  let remapped = 0
  let detached = 0
  let unchanged = 0

  const svgBatch: Array<{
    shape: TLHighlightShape
    meta: HighlightMeta
    query: {
      id: string
      file: string
      startLine: number
      endLine: number
      spanText: string
      contextLine: string
      neighbors: { offset: number; content: string }[]
      hlStart?: number
      hlEnd?: number
    }
  }> = []

  // 1) Route each highlight to HTML (if it sits on an html-page) or SVG batch.
  for (const shape of highlights) {
    const meta = (shape.meta || {}) as HighlightMeta
    const htmlPage = findHtmlPageForHighlight(editor, meta)

    if (htmlPage) {
      const result = resolveHtmlHighlightInPage(htmlPage, meta)
      if (result.status === 'unavailable') continue
      if (result.status === 'detached') {
        detached += 1
        if (meta.sourceDetached !== true) {
          updates.push({
            id: shape.id,
            type: shape.type,
            meta: { ...shape.meta, sourceDetached: true },
          })
        }
        continue
      }

      const bounds = editor.getShapePageBounds(shape.id)
      const moved = highlightRectsChanged(meta.anchoredRects, result.rects, bounds)
      const projected = moved ? projectHighlightFromRects(result.rects) : null
      const metaChanged =
        meta.sourceDetached === true ||
        !meta.anchoredRects ||
        !sameSourceLines(meta.sourceLines, result.sourceLines) ||
        meta.sourceAnchor?.line !== result.sourceAnchor.line ||
        meta.sourceAnchor?.shapeId !== result.sourceAnchor.shapeId

      if (projected) {
        remapped += 1
        updates.push({
          id: shape.id,
          type: shape.type,
          x: projected.x,
          y: projected.y,
          props: {
            ...shape.props,
            segments: projected.segments,
            scaleX: 1,
            scaleY: 1,
          },
          meta: {
            ...shape.meta,
            sourceLines: result.sourceLines as unknown as JsonObject[],
            sourceAnchor: result.sourceAnchor as unknown as JsonObject,
            anchoredRects: result.rects as unknown as JsonObject[],
            htmlPageShapeId: htmlPage.id,
            sourceDetached: false,
          },
        })
      } else {
        unchanged += 1
        if (metaChanged) {
          updates.push({
            id: shape.id,
            type: shape.type,
            meta: {
              ...shape.meta,
              sourceLines: result.sourceLines as unknown as JsonObject[],
              sourceAnchor: result.sourceAnchor as unknown as JsonObject,
              anchoredRects: result.rects as unknown as JsonObject[],
              htmlPageShapeId: htmlPage.id,
              sourceDetached: false,
            },
          })
        }
      }
      continue
    }

    // SVG / LaTeX highlight
    if (!hasSourceMapping(document)) continue
    if (meta.unresolved) continue
    const tagged = extractTaggedSourceSpan(meta)
    if (!tagged) continue
    svgBatch.push({
      shape,
      meta,
      query: {
        id: String(shape.id),
        file: tagged.file,
        startLine: tagged.startLine,
        endLine: tagged.endLine,
        spanText: tagged.spanText,
        contextLine: tagged.contextLine,
        neighbors: (meta.sourceLines || []).flatMap(line =>
          line.anchored && !line.highlighted && normalizeSourceFile(line.file) === tagged.file &&
          line.content?.trim() && Math.abs(line.line - tagged.startLine) <= 5
            ? [{ offset: line.line - tagged.startLine, content: line.content }] : []),
        ...(tagged.hlStart != null && tagged.hlEnd != null ? { hlStart: tagged.hlStart, hlEnd: tagged.hlEnd } : {}),
      },
    })
  }

  // 2) Resolve all LaTeX/SVG highlights in one batched server request.
  if (svgBatch.length > 0) {
    const base = options?.serverBase ?? STORE_HTTP
    const doFetch = options?.fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
    if (doFetch) {
      try {
        const resp = await doFetch(`${base}/api/projects/${encodeURIComponent(document.name)}/resolve-highlight-spans`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ highlights: svgBatch.map(entry => entry.query) }),
        })
        if (resp.ok) {
          const body = await resp.json() as { results?: ResolvedSpanResponseItem[] }
          const byId = new Map((body.results || []).map(r => [r.id, r]))
          for (const { shape, meta, query } of svgBatch) {
            const current = editor.getShape(shape.id) as TLHighlightShape | undefined
            if (!current) continue
            const result = byId.get(query.id)
            if (!result || result.status === 'unavailable') continue
            if (result.status === 'detached') {
              detached += 1
              if (meta.sourceDetached !== true) {
                updates.push({
                  id: current.id,
                  type: current.type,
                  meta: { ...current.meta, sourceDetached: true },
                })
              }
              continue
            }

            const { rects, glowRects } = pdfSpansToCanvasRects(result.pdfSpans, document.pages)
            if (rects.length === 0) continue

            const bounds = editor.getShapePageBounds(current.id)
            const moved = highlightRectsChanged(meta.anchoredRects, rects, bounds)
            const projected = moved ? projectHighlightFromRects(rects) : null
            const pageShapeId = document.pages[result.page - 1]?.shapeId || meta.pageShapeId
            const firstHl = result.sourceLines.find(sl => sl.anchored && sl.highlighted)
            const nextAnchor = {
              anchored: true as const,
              file: result.file,
              line: result.startLine,
              ...(firstHl && firstHl.anchored && typeof firstHl.content === 'string' ? { content: firstHl.content } : {}),
            }
            const metaChanged =
              meta.sourceDetached === true ||
              !meta.anchoredRects ||
              !sameSourceLines(meta.sourceLines, result.sourceLines) ||
              meta.sourceAnchor?.line !== nextAnchor.line ||
              meta.pageShapeId !== pageShapeId

            if (projected) {
              remapped += 1
              updates.push({
                id: current.id,
                type: current.type,
                x: projected.x,
                y: projected.y,
                props: {
                  ...current.props,
                  segments: projected.segments,
                  scaleX: 1,
                  scaleY: 1,
                },
                meta: {
                  ...current.meta,
                  sourceLines: result.sourceLines as unknown as JsonObject[],
                  sourceAnchor: nextAnchor as unknown as JsonObject,
                  anchoredRects: rects as unknown as JsonObject[],
                  ...(pageShapeId ? { pageShapeId } : {}),
                  ...(glowRects.length > 0 ? { glowRects: glowRects as unknown as JsonObject[] } : {}),
                  sourceDetached: false,
                },
              })
            } else {
              unchanged += 1
              if (metaChanged) {
                updates.push({
                  id: current.id,
                  type: current.type,
                  meta: {
                    ...current.meta,
                    sourceLines: result.sourceLines as unknown as JsonObject[],
                    sourceAnchor: nextAnchor as unknown as JsonObject,
                    anchoredRects: rects as unknown as JsonObject[],
                    ...(pageShapeId ? { pageShapeId } : {}),
                    ...(glowRects.length > 0 ? { glowRects: glowRects as unknown as JsonObject[] } : {}),
                    sourceDetached: false,
                  },
                })
              }
            }
          }
        }
      } catch (e) {
        console.warn('[HighlightRemap] Failed to resolve LaTeX highlight spans:', (e as Error).message)
      }
    }
  }

  if (updates.length > 0) {
    console.log(`[HighlightRemap] Applying ${updates.length} highlight update(s) (remapped=${remapped}, detached=${detached}, unchanged=${unchanged})`)
    editor.updateShapes(updates)
  }

  return { remapped, detached, unchanged, total: highlights.length }
}
