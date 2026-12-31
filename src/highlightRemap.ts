/**
 * Source-span highlight remapping across document rebuilds.
 *
 * Unlike other pen ink (which stays where it was drawn), highlights are tagged
 * to actual source text spans (`meta.sourceLines` + `meta.highlightedText`), and
 * so are lines drawn under or through words and rings around them
 * (`penLineWords.ts`). What is said of highlights here goes for those too,
 * except that the ink itself is moved, never redrawn (`penLines.ts`).
 * After a rebuild:
 *   - On Markdown / Quarto / HTML pages (`html-page`): re-locates the tagged
 *     text in the reloaded iframe DOM, measures exact per-visual-line rects via
 *     `Range.getClientRects()`, and re-projects `props.segments` onto those
 *     rects if (and only if) the tagged text actually moved or reflowed.
 *   - On LaTeX / SVG pages (`svg-page`): finds the letters it was drawn over on
 *     the rebuilt pages (`paperLetters.ts`), then re-projects `props.segments`
 *     if they moved or wrapped. `POST /api/projects/:name/resolve-highlight-spans`
 *     says whether the words are still in the source, on which line, and near
 *     which page. Where along the line it can only estimate.
 *   - If the tagged text was deleted/rewritten: leaves the stroke stationary
 *     and marks `meta.sourceDetached = true`.
 *   - If the tagged text did not move/reflow: preserves the user's hand-drawn
 *     stroke geometry untouched.
 */

import { b64Vecs } from '@tldraw/tlschema'
import type { Editor, JsonObject, TLDrawShape, TLHighlightShape, TLShapePartial } from 'tldraw'
import { STORE_HTTP } from './activeConfig'
import { hasSourceMapping } from '../shared/document-formats.mjs'
import { buildSavedSpanRef, resolveSavedSpanInCandidates } from '../shared/highlight-span-match.mjs'
import { blockWords, htmlReadyAnchorContext } from './htmlSourceAnchors'
import { normalizeWithMap } from './htmlHighlightSpan.mjs'
import { anchoredSourceLocation, normalizeSourceFile, type SourceLineMeta } from './sourceLocation'
import { currentPaperBuild, readPaperPageSvg } from './pageSvgCache'
import { farFrom, findLetters, letterBoxes, lettersOf, measureLetters, readPaperPage, rememberLetters, roughly, type HighlightLetters, type Letter, type MeasureLetters, type PaperPage } from './paperLetters'
import { besideWords, isTiedToWords, moveLine, moveRing, partOfDrawing, ringHolds, strokeInk } from './penLines'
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
  /** On a paper: the letters under it, one entry for each stretch of text it is drawn over. */
  letters?: HighlightLetters[]
  sourceDetached?: boolean
  onEmbedded?: { version?: string | null }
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
    .filter(el => el.getClientRects().length > 0 && blockWords(el).length > 0)
  if (marked.length > 0) return marked
  return Array.from(doc.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td, th'))
    .filter(el => el.getClientRects().length > 0 && blockWords(el).length > 0)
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
    text: blockWords(el),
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
      sourceLines: SourceLineMeta[]
    }

/** TeX source as the letters it prints, near enough to compare a few words of prose. */
const printed = (tex: string) => lettersOf(tex
  .replace(/\\(?:\w*ref|\w*cite\w*|label)\*?(?:\[[^\]]*\])*\{[^}]*\}/g, '')
  .replace(/\\[a-zA-Z]+\*?|\\./g, '')
  .replace(/``/g, '“').replace(/''/g, '”').replace(/[{}$^_~]/g, ''))

/** The words around a highlight in the source, unless its span there is whole lines, which says nothing about where on them it is. */
function sourceAround(lines: SourceLineMeta[]): { before: string; after: string } {
  const anchored = lines.flatMap(line => line.anchored ? [line] : [])
  const first = anchored.findIndex(line => line.highlighted), last = anchored.map(line => line.highlighted === true).lastIndexOf(true)
  if (first < 0) return { before: '', after: '' }
  const text = (from: number, to: number) => anchored.slice(from, to).map(line => line.content ?? '').join('\n')
  const start = anchored[first].hlStart ?? 0, end = anchored[last].hlEnd ?? anchored[last].content?.length ?? 0
  if (start === 0 && end >= (anchored[last].content?.trimEnd().length ?? 0)) return { before: '', after: '' }
  return {
    before: printed(`${text(0, first)}\n${(anchored[first].content ?? '').slice(0, start)}`),
    after: printed(`${(anchored[last].content ?? '').slice(end)}\n${text(last + 1, anchored.length)}`),
  }
}

/**
 * The letters to look for, best guess first. A highlight from before `letters`
 * was kept has only the text it was drawn over, one string for each baseline;
 * over several lines those may be far apart in the paper's order.
 */
function wantedLetters(meta: HighlightMeta, around: { before: string; after: string }): HighlightLetters[][] {
  if (meta.letters?.length) return [meta.letters]
  const text = String(meta.highlightText || meta.highlightedText || '')
  // An agent's highlight holds the source passage, with its words marked.
  const marked = text.match(/⟦([\s\S]*)⟧/)?.[1]
  const whole = [{ ...around, ink: marked !== undefined ? printed(marked) : lettersOf(text) }]
  if (marked !== undefined || !meta.highlightLines || meta.highlightLines.length < 2) return [whole]
  return [whole, meta.highlightLines.map(line => ({ before: '', ink: lettersOf(line), after: '' }))]
}

type FoundOnPaper = { found: Letter[][]; letters: HighlightLetters[] }

/** Finds and measures highlights' letters on the pages of the current build. */
type PaperWord = { text: string; baseline: number; glow: CanvasHighlightRect; rect: CanvasHighlightRect }

export class PaperLetters {
  private pages = new Map<number, Promise<PaperPage | null>>()
  unreadable = false

  private editor: Editor
  private paper: SvgDocument
  private read: (index: number) => Promise<string | null>
  private measure: MeasureLetters

  constructor(editor: Editor, paper: SvgDocument, read: (index: number) => Promise<string | null>, measure: MeasureLetters) {
    this.editor = editor
    this.paper = paper
    this.read = read
    this.measure = measure
  }

  private page(index: number) {
    let page = this.pages.get(index)
    if (!page) {
      page = this.read(index).catch(() => null).then(text => (text ? readPaperPage(text, index) : null))
      this.pages.set(index, page)
    }
    return page
  }

  /** From a page's own units to the canvas. */
  private toCanvas(page: PaperPage) {
    const { shapeId, bounds } = this.paper.pages[page.index]
    const on = this.editor.getShapePageBounds(shapeId) ?? bounds
    const view = (page.svg.getAttribute('viewBox') || '').split(/\s+/).map(Number)
    const [left, top, width, height] = view.length === 4 && view.every(Number.isFinite) ? view : [0, 0, on.width, on.height]
    const scaleX = on.width / width, scaleY = on.height / height
    return ({ x, y, w, h }: CanvasHighlightRect) => ({ x: on.x + (x - left) * scaleX, y: on.y + (y - top) * scaleY, w: w * scaleX, h: h * scaleY })
  }

  async find(was: CanvasHighlightRect[], wanted: HighlightLetters[][], near: number[], inSource: boolean, everywhere: boolean): Promise<FoundOnPaper | null> {
    const every = this.paper.pages.map((_, index) => index)
    const nearby = every.filter(index => near.some(page => Math.abs(page - index) <= 1))
    for (const indices of everywhere ? [nearby, every] : [nearby]) {
      if (indices.length === 0) continue
      const read = await Promise.all(indices.map(index => this.page(index)))
      const pages = read.flatMap(page => page ? [page] : [])
      if (pages.length < read.length) this.unreadable = true
      const letters = pages.flatMap(page => page.letters)
      const toCanvas = new Map(pages.map(page => [page.index, this.toCanvas(page)]))
      for (const parts of wanted) {
        const found = parts.map((part, i) => {
          const old = was[parts.length === was.length ? i : 0]
          return findLetters(letters, part, {
            inSource,
            distance: letter => {
              if (!old) return 0
              return farFrom(old, toCanvas.get(letter.run.page)!(roughly(letter)))
            },
          })
        })
        if (found.every(part => part !== null)) return { found, letters: found.map(part => rememberLetters(letters, part)) }
      }
    }
    return null
  }

  /** The words printed near some ink, with where each is. */
  async wordsNear(index: number, ink: CanvasHighlightRect): Promise<PaperWord[]> {
    const page = await this.page(index)
    if (!page) return []
    const toCanvas = this.toCanvas(page)
    const near = page.letters.filter(({ run }) => {
      const { y, h } = toCanvas({ x: run.x, y: run.y - run.size * 0.85, w: 0, h: run.size * 1.15 })
      return y < ink.y + ink.h && y + h * 2 > ink.y
    })
    if (near.length === 0) return []
    const edges = await this.measure(page, near)
    const placed = near.map((letter, i) => ({ letter, left: edges[i][0], right: edges[i][1] }))
      .sort((a, b) => a.letter.run.y - b.letter.run.y || a.left - b.left)
    const words: Array<typeof placed> = []
    for (const next of placed) {
      const last = words.at(-1)?.at(-1)
      if (last && last.letter.run.y === next.letter.run.y && next.left - last.right <= next.letter.run.size * 0.1) words.at(-1)!.push(next)
      else words.push([next])
    }
    return words.map(word => {
      const { run } = word[0].letter
      const left = word[0].left, right = Math.max(...word.map(letter => letter.right))
      const glow = { x: left, y: run.y - run.size * 0.85, w: right - left, h: run.size * 1.15 }
      // A ligature is one character and several letters.
      const text = word.filter(({ letter }, i) => i === 0 || letter.run !== word[i - 1].letter.run || letter.at !== word[i - 1].letter.at)
        .map(({ letter }) => page.texts[letter.run.text].childNodes[letter.run.node].textContent![letter.at]).join('')
      return { text, baseline: run.y, glow, rect: toCanvas(glow) }
    })
  }

  /** What a mark over some of a page's words remembers of them, or null if they can't be found again. */
  async tie(index: number, text: string, box: CanvasHighlightRect) {
    const page = await this.page(index)
    const ink = lettersOf(text)
    const found = page && findLetters(page.letters, { before: '', ink, after: '' }, { inSource: true, distance: letter => farFrom(box, roughly(letter)) })
    if (!page || !found) return null
    const [{ rects, glowRects }] = await this.boxes([found])
    return { letters: [rememberLetters(page.letters, found)], anchoredRects: rects, glowRects }
  }

  /** Where found letters are, on the canvas and in their page's own units. */
  async boxes(all: Letter[][]): Promise<Array<{ page: number; rects: CanvasHighlightRect[]; glowRects: CanvasHighlightRect[] }>> {
    const edges = new Map<Letter, [number, number]>()
    for (const index of new Set(all.flat().map(letter => letter.run.page))) {
      const page = (await this.page(index))!
      const letters = [...new Set(all.flat().filter(letter => letter.run.page === index))]
      const measured = await this.measure(page, letters)
      letters.forEach((letter, i) => edges.set(letter, measured[i]))
    }
    return Promise.all(all.map(async letters => {
      const page = letters[0].run.page
      const rects: CanvasHighlightRect[] = [], glowRects: CanvasHighlightRect[] = []
      for (const index of new Set(letters.map(letter => letter.run.page))) {
        const here = letters.filter(letter => letter.run.page === index)
        const boxes = letterBoxes(here, here.map(letter => edges.get(letter)!))
        if (index === page) glowRects.push(...boxes)
        rects.push(...boxes.map(this.toCanvas((await this.page(index))!)))
      }
      return { page, rects: mergeVisualLineRects(rects), glowRects }
    }))
  }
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
 * `Range.getClientRects()`) and LaTeX/SVG highlights (via the letters on the
 * page).
 *
 * `placed` names the highlights it could answer for: moved, left where they
 * belong, or detached. One it could not check, because its page or the server
 * could not be reached, is not there, nor is one whose words it did not find.
 *
 * Of what is drawn with the pen, only lines tied to words are touched here.
 */
export function remapHighlights(editor: Editor, document: SvgDocument, options?: RemapOptions): Promise<RemapResult> {
  // One at a time: two overlapping passes could finish in the wrong order and
  // leave the marks where the older build had their words.
  const next = (passes.get(editor) ?? Promise.resolve()).then(() => remapNow(editor, document, options))
  passes.set(editor, next.catch(() => {}))
  return next
}

type WordMark = TLHighlightShape | TLDrawShape

/** Where a mark goes when its words are now in `rects`, or null if it stays. */
function follow(editor: Editor, shape: WordMark, was: CanvasHighlightRect[] | undefined, rects: CanvasHighlightRect[]): Pick<TLShapePartial<WordMark>, 'x' | 'y' | 'rotation' | 'props'> | null {
  if (shape.type === 'highlight') {
    const projected = highlightRectsChanged(was, rects, editor.getShapePageBounds(shape.id)) ? projectHighlightFromRects(rects) : null
    return projected && { x: projected.x, y: projected.y, props: { ...shape.props, segments: projected.segments, scaleX: 1, scaleY: 1 } }
  }
  if (!was?.length || !highlightRectsChanged(was, rects)) return null
  const pieces = strokeInk(editor, shape), ringed = shape.meta.ringed === true
  // One that somebody has since dragged off its words stays where they put it,
  // and one that has become part of a drawing stays with that.
  if (ringed ? !ringHolds(pieces, was) : !besideWords(pieces, was) || partOfDrawing(editor, shape, was)) return null
  const [old, next] = [was[0], rects[0]]
  if (shape.parentId !== editor.getCurrentPageId() || (was.length === 1 && rects.length === 1 && Math.abs(old.w - next.w) <= 4)) {
    return { x: shape.x + next.x - old.x, y: shape.y + next.y + next.h / 2 - old.y - old.h / 2 }
  }
  const ink = (ringed ? moveRing : moveLine)(pieces, was, rects), points = ink.flat()
  if (points.length === 0) return null
  const x = Math.min(...points.map(point => point.x)), y = Math.min(...points.map(point => point.y))
  const segments = ink.map(piece => ({ type: 'free' as const, path: b64Vecs.encodePoints(piece.map(point => ({ x: point.x - x, y: point.y - y, z: point.z ?? 0.5 }))) }))
  return { x, y, rotation: 0, props: { ...shape.props, segments, scaleX: 1, scaleY: 1 } }
}

type RemapOptions = {
  /** Look at just these highlights. */
  only?: ReadonlySet<string>
  fetchImpl?: typeof fetch
  serverBase?: string
  readPage?: (index: number) => Promise<string | null>
  measure?: MeasureLetters
}
type RemapResult = { remapped: number; detached: number; unchanged: number; total: number; placed: string[] }
const passes = new WeakMap<Editor, Promise<unknown>>()

async function remapNow(editor: Editor, document: SvgDocument, options?: RemapOptions): Promise<RemapResult> {
  const allShapes = editor.getCurrentPageShapes()
  const highlights = allShapes.filter(s => {
    if (((s.type as string) !== 'highlight' && !isTiedToWords(s)) || (options?.only && !options.only.has(s.id))) return false
    const meta = s.meta as HighlightMeta | undefined
    // On a card pinned to one build, the words stay where they are.
    if (!meta || meta.onEmbedded?.version) return false
    return true
  }) as WordMark[]

  if (highlights.length === 0) return { remapped: 0, detached: 0, unchanged: 0, total: 0, placed: [] }

  const placed: string[] = []
  let updates: TLShapePartial[] = []
  let remapped = 0
  let detached = 0
  let unchanged = 0

  const svgBatch: Array<{
    shape: WordMark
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
    } | null
  }> = []

  // 1) Route each highlight to HTML (if it sits on an html-page) or SVG batch.
  for (const shape of highlights) {
    const meta = (shape.meta || {}) as HighlightMeta
    const htmlPage = findHtmlPageForHighlight(editor, meta)

    if (htmlPage) {
      const result = resolveHtmlHighlightInPage(htmlPage, meta)
      if (result.status === 'unavailable') continue
      placed.push(shape.id)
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

      const projected = follow(editor, shape, meta.anchoredRects, result.rects)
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
          ...projected,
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
              // Kept, so that differences too small to follow can't add up.
              anchoredRects: (meta.anchoredRects ?? result.rects) as unknown as JsonObject[],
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
    if (!(meta.highlightText || meta.highlightedText)) continue
    const tagged = meta.unresolved ? null : extractTaggedSourceSpan(meta)
    svgBatch.push({
      shape,
      meta,
      query: tagged && {
        id: String(shape.id),
        // Some old highlights hold the server's own path, `…/<project>/source/<path>`,
        // with the name the project had then. One of those fails the whole request.
        file: tagged.file.replace(/^\/.*\/source\//, ''),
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

  const apply = () => {
    const now = updates
    updates = []
    // Undo is for what a reader did.
    if (now.length > 0) editor.run(() => editor.updateShapes(now), { history: 'ignore' })
  }
  apply()

  // 2) Find the rest on the paper's pages.
  if (svgBatch.length > 0) {
    try {
      const build = JSON.stringify(currentPaperBuild(editor))
      const byId = await askSource(document, svgBatch.flatMap(({ query }) => query ? [query] : []), options)
      const paper = new PaperLetters(editor, document, options?.readPage ?? (index => readPaperPageSvg(editor, document, index)), options?.measure ?? measureLetters)
      const pageAt = (y: number) => document.pages.findIndex(({ bounds }) => y >= bounds.y && y < bounds.y + bounds.height)

      const results: Array<{ shape: WordMark; meta: HighlightMeta; source: ResolvedSpanResponseItem | undefined; on: FoundOnPaper | null; checked: boolean }> = []
      for (const { shape, meta } of svgBatch) {
        const source = byId.get(shape.id)
        const inSource = source?.status === 'resolved'
        const bounds = editor.getShapePageBounds(shape.id)
        const was = meta.anchoredRects?.length ? meta.anchoredRects : bounds ? [{ x: bounds.minX, y: bounds.minY, w: bounds.maxX - bounds.minX, h: bounds.maxY - bounds.minY }] : []
        // Reading a whole paper is for words that may have gone far. The source
        // says roughly where, and one already known to be deleted isn't anywhere.
        const near = [
          document.pages.findIndex(page => page.shapeId === meta.pageShapeId),
          was[0] ? pageAt(was[0].y + was[0].h / 2) : -1,
          inSource ? source.page - 1 : -1,
        ].filter(index => index >= 0)
        paper.unreadable = false
        const on = await paper.find(was, wantedLetters(meta, inSource ? sourceAround(source.sourceLines) : { before: '', after: '' }), near, inSource, !inSource && meta.sourceDetached !== true)
        results.push({ shape, meta, source, on, checked: !paper.unreadable })
      }
      const found = results.flatMap(({ on }) => on ? [on.found.flat()] : [])
      const boxes = new Map(found.length ? (await paper.boxes(found)).map((box, i) => [results.filter(({ on }) => on)[i], box]) : [])

      // Another build arrived meanwhile, and its own pass is waiting.
      const superseded = editor.isDisposed || JSON.stringify(currentPaperBuild(editor)) !== build
      for (const entry of superseded ? [] : results) {
        const { meta, source, on, checked } = entry
        const current = editor.getShape(entry.shape.id) as WordMark | undefined
        // Somebody moved or removed it while its letters were looked up.
        if (!current || current.x !== entry.shape.x || current.y !== entry.shape.y || current.props.segments !== entry.shape.props.segments) continue
        if (!on) {
          if (!checked) continue
          // Neither on the page nor known to be deleted, as when the text under
          // it and the source text it was matched to are different words.
          if (source?.status !== 'detached') { unchanged += 1; continue }
          placed.push(current.id)
          detached += 1
          if (meta.sourceDetached !== true) updates.push({ id: current.id, type: current.type, meta: { ...current.meta, sourceDetached: true } })
          continue
        }
        const { page, rects, glowRects } = boxes.get(entry)!
        if (rects.length === 0) continue
        placed.push(current.id)
        const projected = follow(editor, current, meta.anchoredRects, rects)
        const pageShapeId = document.pages[page].shapeId
        const firstHl = source?.status === 'resolved' ? source.sourceLines.find(sl => sl.anchored && sl.highlighted) : undefined
        const sourceMeta = source?.status === 'resolved' ? {
          sourceLines: source.sourceLines as unknown as JsonObject[],
          sourceAnchor: {
            anchored: true, file: source.file, line: source.startLine,
            ...(firstHl?.anchored && typeof firstHl.content === 'string' ? { content: firstHl.content } : {}),
          } as JsonObject,
        } : {}
        const metaChanged =
          meta.sourceDetached === true ||
          !meta.anchoredRects ||
          JSON.stringify(meta.letters) !== JSON.stringify(on.letters) ||
          (source?.status === 'resolved' && (!sameSourceLines(meta.sourceLines, source.sourceLines) || meta.sourceAnchor?.line !== source.startLine)) ||
          meta.pageShapeId !== pageShapeId
        if (projected) remapped += 1
        else unchanged += 1
        if (!projected && !metaChanged) continue
        updates.push({
          id: current.id,
          type: current.type,
          ...projected,
          meta: {
            ...current.meta,
            ...sourceMeta,
            // Kept as they were when it stays put, so that small differences
            // between browsers can't add up.
            ...(projected || !meta.anchoredRects ? { anchoredRects: rects as unknown as JsonObject[], glowRects: glowRects as unknown as JsonObject[] } : {}),
            letters: on.letters as unknown as JsonObject[],
            pageShapeId,
            sourceDetached: false,
          },
        })
      }
      apply()
    } catch (e) {
      console.warn('[HighlightRemap] Could not place the highlights on this paper:', (e as Error).message)
    }
  }

  if (remapped || detached) console.log(`[HighlightRemap] remapped=${remapped}, detached=${detached}, unchanged=${unchanged}`)
  return { remapped, detached, unchanged, total: highlights.length, placed }
}

/** Asks the server which highlights' words are still in the source, and where. */
async function askSource(document: SvgDocument, highlights: Array<{ id: string }>, options?: RemapOptions): Promise<Map<string, ResolvedSpanResponseItem>> {
  if (highlights.length === 0) return new Map()
  const response = await (options?.fetchImpl ?? fetch)(`${options?.serverBase ?? STORE_HTTP}/api/projects/${encodeURIComponent(document.name)}/resolve-highlight-spans`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ highlights }),
  })
  if (!response.ok) throw new Error(`the server answered HTTP ${response.status}`)
  const body = await response.json() as { results?: ResolvedSpanResponseItem[] }
  return new Map((body.results || []).map(result => [result.id, result]))
}
