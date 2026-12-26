/**
 * Magic Highlighter: extract text under freehand highlight strokes.
 *
 * When user draws a highlighter stroke across text, this module:
 * 1. Finds which SVG page the stroke overlaps
 * 2. Hit-tests against <text>/<tspan> elements in that page's DOM
 * 3. Attaches matched text + source line as metadata on the highlight shape
 * 4. Briefly tints matched text elements, then fades back to original color
 *
 * The stroke itself is unchanged — it stays as a freehand highlight.
 */

import { PAGE_SVG } from './pageSvg'
import { createShapeId, getPointsFromDrawSegments, type Editor, type TLShapeId, type TLViewportId } from 'tldraw'
import { sustainedLine } from './highlightStroke'
import { canvasToPdf } from './synctexAnchor'
import { STORE_HTTP } from './activeConfig'

// API calls (synctex-path, outline) go to the active config's STORE (the doc
// server), injected by the server.
function serverBase(): string {
  return STORE_HTTP
}
import { visibleSourceEditor } from './sourceEditorJump'
import { showSourceJumpNotice } from './texsync'
import { chatInsertBus, chipContentStore, dropPillOnTarget } from './shapes/FleetPillShape'
import { deleteFleetPill } from './shapes/fleet-pill-forensics'
import { markFleetPillActive, markFleetPillInactive, transientFleetPillProps } from './shapes/fleet-pill-transient'
import { dragCoordinator } from './shapes/dragCoordinator'
import { FLEET_HUD_VIEWPORT_ID } from './wm/fleet-hud-layer'
import { fleetInteractionFrame, fleetPointerEventPagePoint } from './wm/fleet-interaction-frame'
import type { TargetInfo } from './loaders/types'
import { log } from './logger'
import { anchoredSourceLocation, normalizeSourceFile, sourceLineMetaFromRankerLine, type SourceLineMeta } from './sourceLocation'
import { mergeVisualLineRects } from './highlightRemap'
import { lettersUnder } from './paperLetters'
import { getSvgText } from './stores/svgTextStore'
import { commentingOn, showHighlightComments } from './highlightVoice'
import { highlightComments } from './highlightCards'
import { canDictateHighlight } from './voice.mjs'

// Word-space heuristic matching svg-text.mjs: gap > 0.1 * fontSize → space
const SPACE_THRESHOLD = 0.1

// Tint colors for the text glow (solid, not translucent — applied to text fill)
const TINT_COLORS: Record<string, string> = {
  'yellow': '#ca8a04',
  'light-green': '#16a34a',
  'light-blue': '#2563eb',
  'light-violet': '#7c3aed',
  'light-red': '#dc2626',
  'orange': '#ea580c',
  'green': '#16a34a',
  'blue': '#2563eb',
  'violet': '#7c3aed',
  'red': '#dc2626',
  'grey': '#6b7280',
  'black': '#6b7280',
}

interface TextFragment {
  text: string
  x: number
  y: number
  width: number
  fontSize: number
  /** The actual DOM element (text or tspan) for direct tinting */
  el: SVGTextContentElement
}

// The freehand polygon includes round caps extending beyond the nib. At
// either endpoint even a tiny overlap can pick up a whole SVG text run.
// Count letters crossed by the path itself, using their actual advances.
function clipRun(f: TextFragment, left: number, right: number): TextFragment[] {
  if (f.x >= right || f.x + f.width <= left) return []
  if (f.x >= left && f.x + f.width <= right) return [f]
  const n = f.el.getNumberOfChars()
  if (!n || n !== f.text.length) {
    const center = f.x + f.width / 2
    return center >= left && center <= right ? [f] : []
  }
  let start = -1, end = -1
  for (let i = 0; i < n; i++) {
    const mid = (f.el.getStartPositionOfChar(i).x + f.el.getEndPositionOfChar(i).x) / 2
    if (mid < left || mid > right) continue
    if (start < 0) start = i
    end = i
  }
  if (start < 0) return []
  const x = f.el.getStartPositionOfChar(start).x
  return [{ ...f, x, width: f.el.getEndPositionOfChar(end).x - x, text: f.text.slice(start, end + 1) }]
}

/** Per-line rect in SVG viewBox coordinates, stored in shape meta for hover. */
export interface GlowRect {
  x: number
  y: number
  w: number
  h: number
}

/** A resolved source line, stored in highlight meta. */
export type SourceLine = SourceLineMeta

type AnchoredSourceLine = SourceLine & { anchored: true; content: string }

function anchoredSourceLines(sourceLines: SourceLine[]): AnchoredSourceLine[] {
  return sourceLines.filter((line: any): line is AnchoredSourceLine => (
    line?.anchored === true &&
    Number.isFinite(Number(line?.line)) &&
    typeof line?.content === 'string' &&
    typeof line?.file === 'string' &&
    line.file.length > 0
  ))
}

/**
 * Attempt to extract text under a highlight shape and attach as metadata.
 * Call this after a highlight stroke is completed.
 */
export { PAGE_SVG }

// dvisvgm can leave the first glyph (or a whole word) directly in <text>
// alongside positioned spans. Give each such run its own unpositioned span
// so measurement and hover tint see the same ink. Preserve the text nodes.
function svgHighlightRuns(svg: SVGSVGElement) {
  const elements = svg.querySelectorAll('text')
  for (const el of elements) {
    if (!el.querySelector('tspan') || el.closest('defs')) continue
    for (const n of Array.from(el.childNodes)) {
      if (n.nodeType !== Node.TEXT_NODE || !n.textContent?.trim()) continue
      const span = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'tspan')
      el.insertBefore(span, n)
      span.append(n)
    }
  }
  return elements
}

function runX(span: SVGTSpanElement, parent: SVGTextElement) {
  const x = span.getAttribute('x')
  if (x) return parseFloat(x)
  if (span.getNumberOfChars?.()) return span.getStartPositionOfChar(0).x
  return parseFloat(parent.getAttribute('x') || '0')
}

// Settles when the snap has stored what it found, or found nothing.
export function snapHighlighterToText(editor: Editor, shapeId: string, projectName?: string, targets?: TargetInfo[]): Promise<void> {
  try {
    return Promise.resolve(_snapHighlighterToText(editor, shapeId, projectName, targets))
  } catch (e: any) {
    console.warn('[highlighter-snap] Error:', e?.message || String(e))
    return Promise.resolve()
  }
}

function _snapHighlighterToText(editor: Editor, shapeId: string, projectName?: string, targets?: TargetInfo[]): Promise<void> | void {
  const shape = editor.getShape(shapeId as any)
  if (!shape) { log.warn('outline-hl', 'snap: no shape', { shapeId }); return }
  log.info('outline-hl', 'snap enter', { shapeId, color: (shape.props as any)?.color })

  const bounds = editor.getShapePageBounds(shapeId as any)
  if (!bounds) { log.warn('outline-hl', 'snap: no bounds'); return }

  // Find which svg-page shape this highlight overlaps
  const allShapes = editor.getCurrentPageShapes()
  const pageShape = allShapes.find(s => {
    if ((s.type as string) !== 'svg-page') return false
    const pageBounds = editor.getShapePageBounds(s.id)
    if (!pageBounds) return false
    return bounds.maxY > pageBounds.minY && bounds.minY < pageBounds.maxY
      && bounds.maxX > pageBounds.minX && bounds.minX < pageBounds.maxX
  })
  if (!pageShape) { log.warn('outline-hl', 'snap: no overlapping svg-page'); return }

  const pageBounds = editor.getShapePageBounds(pageShape.id)
  if (!pageBounds) { log.warn('outline-hl', 'snap: no pageBounds'); return }

  // There can be MORE than one element with this data-shape-id (e.g. the HUD's
  // copy store renders a duplicate). querySelector would grab the first, which
  // may be the one without injected SVG. Search all candidates for the one that
  // actually contains an <svg>.
  const pageCandidates = document.querySelectorAll(`[data-shape-id="${pageShape.id}"]:not(.tl-shape-background)`)
  let svgEl: SVGSVGElement | null = null
  for (const cand of pageCandidates) {
    const s = cand.querySelector(PAGE_SVG)
    if (s) { svgEl = s as SVGSVGElement; break }
  }
  if (!svgEl) {
    log.warn('outline-hl', 'snap: no svgEl in any candidate', {
      pageShapeId: pageShape.id,
      candidates: pageCandidates.length,
      anySvgOnPage: document.querySelectorAll('svg').length,
    })
    return
  }

  const viewBox = svgEl.viewBox?.baseVal
  if (!viewBox || viewBox.width === 0) { log.warn('outline-hl', 'snap: bad viewBox', { w: viewBox?.width }); return }

  const scaleX = viewBox.width / pageBounds.width
  const scaleY = viewBox.height / pageBounds.height

  // getShapePageBounds includes stroke width, inflating the bbox beyond the path center.
  // Shrink x-range slightly to avoid picking up text just outside the intended highlight.
  // Use a conservative fraction of stroke half-width — enough to cut edge overshoot
  // without collapsing the range for short highlights.
  const hlSize = (shape.props as any).size || 'm'
  const strokeHalfW: Record<string, number> = { s: 4, m: 6, l: 9, xl: 11 }
  const rawMinX = (bounds.minX - pageBounds.minX) * scaleX + viewBox.x
  const rawMaxX = (bounds.maxX - pageBounds.minX) * scaleX + viewBox.x
  const xShrink = (strokeHalfW[hlSize] ?? 6) * scaleX
  // Only shrink if range stays positive (don't collapse short highlights)
  const canShrink = (rawMaxX - rawMinX) > xShrink * 3
  const hlMinX = canShrink ? rawMinX + xShrink : rawMinX
  const hlMaxX = canShrink ? rawMaxX - xShrink : rawMaxX
  const hlMinY = (bounds.minY - pageBounds.minY) * scaleY + viewBox.y
  const hlMaxY = (bounds.maxY - pageBounds.minY) * scaleY + viewBox.y
  const hlCenterY = (hlMinY + hlMaxY) / 2
  const hlHeight = hlMaxY - hlMinY

  // Collect text fragments from the SVG, keeping references to DOM elements
  const fragments: TextFragment[] = []
  const textEls = svgHighlightRuns(svgEl)

  for (const textEl of textEls) {
    // Skip text inside <defs> — these are glyph templates, not rendered text
    if (textEl.closest('defs')) continue

    let fontSize = 10
    const cls = textEl.getAttribute('class') || ''
    const styleMatch = svgEl.querySelector(`style`)?.textContent?.match(
      new RegExp(`text\\.${cls}\\s*\\{[^}]*font-size:\\s*([\\d.]+)px`)
    )
    if (styleMatch) fontSize = parseFloat(styleMatch[1])

    const tspans = textEl.querySelectorAll('tspan')
    if (tspans.length === 0) {
      const x = parseFloat(textEl.getAttribute('x') || '0')
      const y = parseFloat(textEl.getAttribute('y') || '0')
      const text = textEl.textContent || ''
      if (text.trim()) {
        const width = (textEl as SVGTextElement).getComputedTextLength?.() || text.length * fontSize * 0.48
        fragments.push({ text, x, y, width, fontSize, el: textEl })
      }
    } else {
      // Track running y through siblings — SVG tspans inherit y from previous sibling,
      // not from parent <text>. dvisvgm wraps multi-line runs in one <text> element
      // where only the first tspan on each line sets y explicitly.
      let runningY = parseFloat(textEl.getAttribute('y') || '0')
      for (const tspan of tspans) {
        const x = runX(tspan, textEl)
        const explicitY = tspan.getAttribute('y')
        if (explicitY) runningY = parseFloat(explicitY)
        const text = tspan.textContent || ''
        if (text) {
          const width = (tspan as SVGTSpanElement).getComputedTextLength?.() || text.length * fontSize * 0.48
          fragments.push({ text, x, y: runningY, width, fontSize, el: tspan })
        }
      }
    }
  }

  // Match text baselines within the highlight's y-range.
  // Single-line: match by center-y with generous tolerance (Apple Pencil strokes tilt).
  // Multi-line: use the full y-range, shrunk by half a line to avoid bleeding.
  const transform = editor.getShapePageTransform(shape)
  const path = shape.type === 'highlight'
    ? getPointsFromDrawSegments(shape.props.segments, shape.props.scaleX, shape.props.scaleY)
      .map(point => transform.applyToPoint(point)) : []
  const ink = path.map(pt => ({
    x: (pt.x - pageBounds.minX) * scaleX + viewBox.x,
    y: (pt.y - pageBounds.minY) * scaleY + viewBox.y,
  }))
  const line = sustainedLine(ink, fragments.filter(f => f.x + f.width > hlMinX && f.x < hlMaxX &&
    f.y >= hlMinY - f.fontSize && f.y <= hlMaxY + f.fontSize))
  const left = ink.reduce((x, pt) => Math.min(x, pt.x), Infinity)
  const right = ink.reduce((x, pt) => Math.max(x, pt.x), -Infinity)
  const matchedFragments = line && right - left >= line.em
    ? fragments.flatMap(f => Math.abs(f.y - line.baseline) < line.em * 0.72 ? clipRun(f, left, right) : [])
    : fragments.filter(f => {
      if (f.x + f.width <= hlMinX || f.x >= hlMaxX) return false
      if (hlHeight < f.fontSize * 1.8) return Math.abs(f.y - hlCenterY) < f.fontSize
      const shrink = f.fontSize * 0.5
      return f.y > hlMinY + shrink && f.y < hlMaxY - shrink
    })

  if (matchedFragments.length === 0) {
    const sorted = [...fragments].sort((a, b) => Math.abs(a.y - hlCenterY) - Math.abs(b.y - hlCenterY))
    const near = sorted.slice(0, 3)
    const nearDesc = near.map(f => `y=${f.y.toFixed(1)} dist=${Math.abs(f.y-hlCenterY).toFixed(1)} "${f.text}"`).join(', ')
    console.warn(`[highlighter-snap] 0/${fragments.length} matched. centerY=${hlCenterY.toFixed(1)} hlH=${hlHeight.toFixed(1)} x=[${hlMinX.toFixed(0)},${hlMaxX.toFixed(0)}]. Nearest: ${nearDesc}`)
    log.warn('outline-hl', 'snap: 0 fragments matched', { totalFragments: fragments.length, color: (shape.props as any)?.color })
    return
  }

  // Group by baseline, merge text with word-space heuristic
  const yBuckets = new Map<number, TextFragment[]>()
  for (const f of matchedFragments) {
    const key = Math.round(f.y * 2) / 2
    if (!yBuckets.has(key)) yBuckets.set(key, [])
    yBuckets.get(key)!.push(f)
  }

  const lines: string[] = []
  const glowRects: GlowRect[] = []
  const sortedKeys = [...yBuckets.keys()].sort((a, b) => a - b)

  for (const yKey of sortedKeys) {
    const bucket = yBuckets.get(yKey)!
    bucket.sort((a, b) => a.x - b.x)

    const lineMinX = bucket[0].x
    const lastFrag = bucket[bucket.length - 1]
    const lineMaxX = lastFrag.x + lastFrag.width
    const fs = bucket[0].fontSize

    glowRects.push({
      x: lineMinX,
      y: yKey - fs * 0.85,
      w: lineMaxX - lineMinX,
      h: fs * 1.15,
    })

    let merged = ''
    for (let i = 0; i < bucket.length; i++) {
      const f = bucket[i]
      if (i > 0) {
        const prev = bucket[i - 1]
        const gap = f.x - (prev.x + prev.width)
        if (gap > f.fontSize * SPACE_THRESHOLD) merged += ' '
      }
      merged += f.text
    }
    lines.push(merged)
  }

  const matchedText = lines.join(' ')
  log.info('outline-hl', 'fragments matched', { matchedTextLen: matchedText.length, lines: lines.length })
  if (!matchedText.trim()) { log.warn('outline-hl', 'snap: empty matchedText'); return }

  const hlColor = (shape.props as any).color || 'yellow'

  // Flash-tint removed — the source context card tells the story now

  // Resolve source lines via lookup.json (same data agents see)
  // This is async but we fire-and-forget — meta gets updated when lookup resolves
  // Collect per-fragment positions (in SVG/PDF coords) for column estimation
  const fragmentPositions = matchedFragments.map(f => ({ text: f.text, x: f.x, y: f.y, w: f.width }))

  const resolveAndStore = async () => {
    const lookupPath = line ? path.map(p => ({
      x: p.x, y: pageBounds.minY + (line.baseline - line.em * 0.3 - viewBox.y) / scaleY,
    })) : path
    const sourceLines = projectName ? await findSourceLinesFromBounds(projectName, bounds, editor, matchedText, lookupPath, fragmentPositions, targets) : []

    log.info('outline-hl', 'resolveAndStore', {
      hlColor,
      sourceLines: sourceLines.length,
      highlighted: sourceLines.filter(l => l.highlighted).length,
      projectName,
    })

    // Derive canonical tagged source text + sourceAnchor from the resolved
    // highlighted sourceLines (never from a pointer-down cluster guess).
    const anchoredHl = anchoredSourceLines(sourceLines).filter(sl => sl.highlighted === true)
    const chosenHl = anchoredHl.length > 0 ? anchoredHl : anchoredSourceLines(sourceLines)
    const highlightedSourceText = chosenHl
      .map(sl => (sl.hlStart != null && sl.hlEnd != null && sl.hlEnd > sl.hlStart ? sl.content.slice(sl.hlStart, sl.hlEnd) : sl.content))
      .join('\n')
      .trim()
    const firstHl = chosenHl[0]
    const derivedAnchor = firstHl
      ? (() => {
          const loc = anchoredSourceLocation(firstHl.file, firstHl.line)
          return loc && loc.anchored
            ? { ...loc, file: normalizeSourceFile(loc.file), content: firstHl.content }
            : undefined
        })()
      : undefined
    const anchoredRects = mergeVisualLineRects(glowRects.map(r => ({
      x: pageBounds.minX + (r.x - viewBox.x) / scaleX,
      y: pageBounds.minY + (r.y - viewBox.y) / scaleY,
      w: r.w / scaleX,
      h: r.h / scaleY,
    })))

    const pageText = getSvgText(pageShape.id)
    const letters = pageText ? lettersUnder(pageText, lines, glowRects) : null

    const current = editor.getShape(shape.id)
    if (!current || current.type !== 'highlight' || shape.type !== 'highlight' ||
        shape.x !== current.x || shape.y !== current.y || shape.rotation !== current.rotation ||
        shape.props.scaleX !== current.props.scaleX || shape.props.scaleY !== current.props.scaleY) return

    // Attach metadata to the highlight shape
    editor.updateShape({
      id: shape.id,
      type: shape.type,
      meta: {
        ...current.meta,
        highlightText: matchedText,
        ...(highlightedSourceText ? { highlightedText: highlightedSourceText } : {}),
        highlightLines: lines,
        sourceLines,
        ...(derivedAnchor ? { sourceAnchor: derivedAnchor } : {}),
        ...(anchoredRects.length > 0 ? { anchoredRects } : {}),
        ...(letters ? { letters } : {}),
        pageShapeId: pageShape.id,
        glowRects,
        glowColor: hlColor,
        projectName,
        sourceDetached: false,
      },
    } as any)

    // Check if calibration succeeded — any highlighted entry with a real range?
    const hlEntries = sourceLines.filter(sl => sl.highlighted)
    const hasGoodMatch = hlEntries.some(sl => sl.hlStart != null && sl.hlEnd != null && sl.hlEnd > sl.hlStart)

    if (sourceLines.length > 0 && hasGoodMatch) {
      showSourceContextCard(sourceLines, hlColor, bounds, editor, false, shape.id, projectName)
    } else {
      // Calibration failed — capture screenshot and store on shape meta
      const screenshotDataUrl = captureHighlightRegion(bounds, editor, pageShape.id)
      const latest = editor.getShape(shape.id)
      if (screenshotDataUrl && latest) {
        editor.updateShape({
          id: shape.id,
          type: shape.type,
          meta: {
            ...latest.meta,
            highlightText: matchedText,
            sourceLines,
            screenshotDataUrl,
            unresolved: true,
          },
        } as any)
      }
      showUnresolvedCard(matchedText, hlColor, bounds, editor, pageShape.id, shape.id)
    }

    console.log(`[highlighter-snap] Matched ${lines.length} line(s), ${sourceLines.length} source line(s), calibrated=${hasGoodMatch}: "${matchedText.substring(0, 80)}..."`)
  }
  // Defer slightly so flash isn't wiped by re-render
  return new Promise<void>(done => setTimeout(() => {
    resolveAndStore().catch(e => console.warn('[highlighter-snap] Error:', e?.message || String(e))).finally(done)
  }, 50))
}

/** Resolve tint color. */
function resolveTintColor(colorName: string): string {
  return TINT_COLORS[colorName] || TINT_COLORS.yellow
}

/**
 * Show tint on text elements for a highlight shape (call on hover).
 * Returns a cleanup function to remove the tint.
 */
export function showGlow(editor: Editor, shapeId: string): (() => void) | null {
  const shape = editor.getShape(shapeId as any)
  if (!shape) return null

  const meta = shape.meta as any
  if (!meta?.glowRects || !meta?.pageShapeId) return null

  const pageEl = document.querySelector(`[data-shape-id="${meta.pageShapeId}"]:not(.tl-shape-background)`)
  if (!pageEl) return null

  const svgEl = pageEl.querySelector(PAGE_SVG)
  if (!svgEl) return null

  const tintColor = resolveTintColor(meta.glowColor)

  // Find text elements within the glow rect y-ranges
  const textEls = svgHighlightRuns(svgEl as SVGSVGElement)
  const tinted: { el: SVGElement; original: string }[] = []

  for (const rect of meta.glowRects as GlowRect[]) {
    const yMin = rect.y
    const yMax = rect.y + rect.h

    for (const textEl of textEls) {
      if (textEl.closest('defs')) continue
      const tspans = textEl.querySelectorAll('tspan')

      if (tspans.length === 0) {
        const ty = parseFloat(textEl.getAttribute('y') || '0')
        const tx = parseFloat(textEl.getAttribute('x') || '0')
        const tw = (textEl as SVGTextContentElement).getComputedTextLength?.() || 100
        if (ty >= yMin && ty <= yMax && tx + tw > rect.x && tx < rect.x + rect.w) {
          tinted.push({ el: textEl, original: textEl.style.fill || '' })
          textEl.style.fill = tintColor
          textEl.setAttribute('data-hl-tint', '1')
        }
      } else {
        let runY = parseFloat(textEl.getAttribute('y') || '0')
        for (const tspan of tspans) {
          const ey = tspan.getAttribute('y')
          if (ey) runY = parseFloat(ey)
          const tx = runX(tspan, textEl)
          const tw = (tspan as SVGTextContentElement).getComputedTextLength?.() || 100
          if (runY >= yMin && runY <= yMax && tx + tw > rect.x && tx < rect.x + rect.w) {
            const el = tspan as SVGElement
            tinted.push({ el, original: el.style.fill || '' })
            el.style.fill = tintColor
            el.setAttribute('data-hl-tint', '1')
          }
        }
      }
    }
  }

  return () => {
    for (const { el, original } of tinted) {
      el.style.fill = original
      if (!original) el.style.removeProperty('fill')
      el.removeAttribute('data-hl-tint')
    }
  }
}

function samplePathForSynctex(
  points: Array<{ x: number; y: number }>,
  fragments: Array<{ text: string; w: number }> = [],
): Array<{ x: number; y: number }> {
  if (points.length <= 1) return points

  let total = 0
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y)
  }
  if (total === 0) return [points[0]]

  const charWidths = fragments
    .map(f => f.text?.length ? f.w / f.text.length : 0)
    .filter(w => Number.isFinite(w) && w > 0)
    .sort((a, b) => a - b)
  const medianCharWidth = charWidths.length > 0
    ? charWidths[Math.floor(charWidths.length / 2)]
    : 5
  const step = Math.max(0.75, medianCharWidth / 2)
  const sampled: Array<{ x: number; y: number }> = [points[0]]

  let nextAt = step
  let walked = 0
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]
    const b = points[i]
    const len = Math.hypot(b.x - a.x, b.y - a.y)
    if (len === 0) continue

    while (walked + len >= nextAt) {
      const t = (nextAt - walked) / len
      sampled.push({
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
      })
      nextAt += step
    }
    walked += len
  }

  const last = points[points.length - 1]
  const prev = sampled[sampled.length - 1]
  if (!prev || Math.hypot(last.x - prev.x, last.y - prev.y) > 0.5) sampled.push(last)
  return sampled
}

/**
 * Find source text for a highlight by tracing its path through synctex records.
 * Decodes the highlight path, converts points to PDF coords, sends to server.
 */
export async function findSourceLinesFromBounds(
  projectName: string,
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
  editor: Editor,
  highlightText = '',
  path: Array<{ x: number; y: number }> = [],
  fragments?: Array<{ text: string; x: number; y: number; w: number }>,
  targets?: TargetInfo[]
): Promise<SourceLine[]> {
  const pages = editor.getCurrentPageShapes()
    .filter(s => (s.type as string) === 'svg-page')
    .sort((a, b) => (a as any).y - (b as any).y)
    .map(s => ({
      bounds: {
        x: (s as any).x,
        y: (s as any).y,
        width: (s.props as any).w,
        height: (s.props as any).h,
      },
      width: (s.props as any).w,
      height: (s.props as any).h,
      page: ((s.props as any).pageIndex ?? 0) + 1,
    }))

  // Decode the highlight path and convert to PDF coords
  const pathPoints: Array<{ x: number; y: number }> = []
  for (const pt of path) {
    const pdf = canvasToPdf(pt.x, pt.y, pages)
    if (pdf) pathPoints.push({ x: pdf.x, y: pdf.y })
  }

  // Fallback: if no path decoded, use center point
  if (pathPoints.length === 0) {
    const centerY = (bounds.minY + bounds.maxY) / 2
    const center = canvasToPdf((bounds.minX + bounds.maxX) / 2, centerY, pages)
    if (!center) return []
    pathPoints.push({ x: center.x, y: center.y })
  }

  // Determine page from first point
  const firstPdf = canvasToPdf(bounds.minX, bounds.minY, pages)
  if (!firstPdf) return []

  // Map global page (1-indexed) to the target it belongs to
  let targetName: string | undefined
  if (targets && targets.length > 1) {
    let offset = 0
    for (const t of targets) {
      if (firstPdf.page <= offset + t.pages) { targetName = t.name; break }
      offset += t.pages
    }
  }

  const sampled = samplePathForSynctex(pathPoints, fragments)

  const serverUrl = serverBase()
  try {
    const resp = await fetch(`${serverUrl}/api/projects/${projectName}/synctex-path`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        page: firstPdf.page,
        points: sampled,
        text: highlightText || undefined,
        fragments: fragments || undefined,
        target: targetName || undefined,
      }),
    })
    if (!resp.ok) return []
    const data = await resp.json()
    if (!data?.lines) return []

    return data.lines.map((l: any) => sourceLineMetaFromRankerLine({ ...l, file: l.file || data.file }, data.file))
  } catch (e) {
    console.warn('[highlighter-snap] synctex query failed:', e)
    return []
  }
}

export function restoreHighlightsFromShapes(_editor: Editor) {}

/**
 * Capture a cropped screenshot of the highlight region from the rendered SVG page.
 * Returns a data URL (image/png) or null if capture fails.
 */
function captureHighlightRegion(
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
  editor: Editor,
  pageShapeId: string,
): string | null {
  try {
    const pageEl = document.querySelector(`[data-shape-id="${pageShapeId}"]`) as HTMLElement | null
    const svgEl = pageEl?.querySelector(PAGE_SVG)
    if (!svgEl) return null
    const pageBounds = editor.getShapePageBounds(pageShapeId as any)
    if (!pageBounds) return null

    const fx = (bounds.minX - pageBounds.x) / pageBounds.w
    const fy = (bounds.minY - pageBounds.y) / pageBounds.h
    const fw = (bounds.maxX - bounds.minX) / pageBounds.w
    const fh = (bounds.maxY - bounds.minY) / pageBounds.h

    const pad = 0.03
    const cx = Math.max(0, fx - pad)
    const cy = Math.max(0, fy - pad * 3)
    const cw = Math.min(1 - cx, fw + pad * 2)
    const ch = Math.min(1 - cy, fh + pad * 6)

    const svgRect = svgEl.getBoundingClientRect()
    const canvas = document.createElement('canvas')
    const scale = 2
    canvas.width = Math.round(svgRect.width * cw * scale)
    canvas.height = Math.round(svgRect.height * ch * scale)

    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.scale(scale, scale)
    ctx.drawImage(
      svgEl as unknown as CanvasImageSource,
      svgRect.width * cx, svgRect.height * cy,
      svgRect.width * cw, svgRect.height * ch,
      0, 0,
      svgRect.width * cw, svgRect.height * ch,
    )
    return canvas.toDataURL('image/png')
  } catch (e) {
    console.warn('[highlighter-snap] screenshot capture failed:', e)
    return null
  }
}

/**
 * Show an "unresolved" card when synctex calibration fails.
 * Displays the SVG-extracted text and a cropped screenshot of the highlighted region.
 */
function showUnresolvedCard(
  highlightText: string,
  hlColor: string,
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
  editor: Editor,
  pageShapeId: string,
  _shapeId: string,
) {
  if (commentingOn(_shapeId) || document.querySelector('.highlight-voice-card')) return
  document.querySelectorAll('.hl-source-card').forEach(el => el.remove())
  const tintColor = TINT_COLORS[hlColor] || TINT_COLORS.yellow

  const card = document.createElement('div')
  card.className = 'hl-source-card'

  // Header: "unresolved"
  const header = document.createElement('div')
  header.className = 'hl-source-card-header'
  header.textContent = '⚠ unresolved'
  header.style.color = '#e8a030'
  card.appendChild(header)

  // Body: show the SVG-extracted text
  const body = document.createElement('div')
  body.className = 'hl-source-card-body'
  const hlSpan = document.createElement('span')
  hlSpan.className = 'hl-source-card-match'
  hlSpan.style.backgroundColor = tintColor + '40'
  hlSpan.textContent = highlightText.length > 200 ? highlightText.slice(0, 197) + '...' : highlightText
  body.appendChild(hlSpan)
  card.appendChild(body)

  // Screenshot: crop the region around the highlight from the page SVG
  try {
    const pageEl = document.querySelector(`[data-shape-id="${pageShapeId}"]`) as HTMLElement | null
    const svgEl = pageEl?.querySelector(PAGE_SVG)
    if (svgEl) {
      const pageBounds = editor.getShapePageBounds(pageShapeId as any)
      if (pageBounds) {
        // Convert highlight bounds to SVG viewport fraction
        const fx = (bounds.minX - pageBounds.x) / pageBounds.w
        const fy = (bounds.minY - pageBounds.y) / pageBounds.h
        const fw = (bounds.maxX - bounds.minX) / pageBounds.w
        const fh = (bounds.maxY - bounds.minY) / pageBounds.h

        // Pad the crop region
        const pad = 0.03
        const cx = Math.max(0, fx - pad)
        const cy = Math.max(0, fy - pad * 3)
        const cw = Math.min(1 - cx, fw + pad * 2)
        const ch = Math.min(1 - cy, fh + pad * 6)

        // Create a canvas and draw the cropped SVG region
        const svgRect = svgEl.getBoundingClientRect()
        const canvas = document.createElement('canvas')
        const scale = 2 // retina
        canvas.width = Math.round(svgRect.width * cw * scale)
        canvas.height = Math.round(svgRect.height * ch * scale)
        canvas.style.width = '100%'
        canvas.style.maxWidth = '340px'
        canvas.style.marginTop = '4px'
        canvas.style.borderRadius = '3px'

        const ctx = canvas.getContext('2d')
        if (ctx) {
          ctx.scale(scale, scale)
          ctx.drawImage(
            svgEl as unknown as CanvasImageSource,
            svgRect.width * cx, svgRect.height * cy,
            svgRect.width * cw, svgRect.height * ch,
            0, 0,
            svgRect.width * cw, svgRect.height * ch,
          )
          card.appendChild(canvas)
        }
      }
    }
  } catch (e) {
    console.warn('[highlighter-snap] screenshot fallback failed:', e)
  }

  // Auto-dismiss after 8s
  document.body.appendChild(card)
  setTimeout(() => { try { card.remove() } catch {} }, 8000)
}

/** Toggle highlight debug mode (legacy — source context card replaces the debug toast). */
export function toggleHighlightDebug(): boolean {
  const on = !(window as any).__hlDebug
  ;(window as any).__hlDebug = on
  return on
}

/**
 * The selection's exact source span -> GET /outline (which writes the token
 * model) -> an `outline` shape bound to that model, beside the highlight.
 * Columns come from the resolved lines when the resolver gave them; a line
 * without them contributes its whole content. On failure the card's header
 * says what the server answered.
 */
export async function extractToOutline(
  editor: Editor,
  projectName: string,
  file: string,
  lines: Array<{ line: number; content?: string; hlStart?: number; hlEnd?: number }>,
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
  status?: HTMLElement,
): Promise<TLShapeId | null> {
  const first = lines[0]
  const last = lines[lines.length - 1]
  const qs = new URLSearchParams({
    startLine: String(first.line),
    startCol: String(first.hlStart ?? 0),
    endLine: String(last.line),
    endCol: String(last.hlEnd ?? (last.content ?? '').length),
    file,
  })
  const url = `${serverBase()}/api/projects/${encodeURIComponent(projectName)}/outline?${qs}`
  let body: any = null
  try {
    const resp = await fetch(url)
    body = await resp.json().catch(() => null)
    if (!resp.ok || !body?.slug) {
      const why = body?.error || (resp.ok ? 'the passage has no token model (the outline could not partition it exactly)' : `HTTP ${resp.status}`)
      if (status) status.textContent = `Extract to outline failed: ${why}`
      log.warn('outline-hl', 'extract failed', { status: resp.status, why })
      return null
    }
  } catch (error: any) {
    if (status) status.textContent = `Extract to outline failed: ${String(error?.message || error)}`
    return null
  }
  const id = createShapeId()
  editor.createShape({
    id, type: 'outline' as any,
    x: bounds.maxX + 24, y: bounds.minY,
    props: { w: 460, h: 520, doc: projectName, slug: body.slug },
  } as any)
  return id
}

/**
 * Show a transient source context card in a fixed screen corner.
 * Displays the resolved tex source lines with the matched region highlighted.
 * Also used on hover (browse tool) — call showSourceContextCardForShape for that.
 */
function showSourceContextCard(
  sourceLines: SourceLine[],
  hlColor: string,
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
  editor: Editor,
  persistent = false,
  shapeId?: string,
  projectName = '',
  inline = false,
): HTMLElement | null {
  if (!inline && shapeId && ((!persistent && commentingOn(shapeId)) || document.querySelector('.highlight-voice-card'))) return null
  const displayLines = anchoredSourceLines(sourceLines)
  if (displayLines.length === 0) return null

  // Remove any existing card before showing a new one
  if (!inline) document.querySelectorAll('.hl-source-card').forEach(el => el.remove())

  const tintColor = TINT_COLORS[hlColor] || TINT_COLORS.yellow

  // Build the card
  const card = document.createElement('div')
  card.className = inline ? 'highlight-inline-source' : 'hl-source-card'

  // Header: file + line range
  const highlighted = displayLines.filter(sl => sl.highlighted === true)
  const first = highlighted.length > 0 ? highlighted[0] : displayLines[0]
  const last = highlighted.length > 0 ? highlighted[highlighted.length - 1] : displayLines[displayLines.length - 1]
  const file = first.file || ''
  const lineRange = first.line === last.line
    ? `L${first.line}`
    : `L${first.line}–${last.line}`
  const headerText = file ? `${file}:${lineRange}` : lineRange

  const header = document.createElement('div')
  header.className = 'hl-source-card-header'
  header.style.display = 'flex'
  header.style.justifyContent = 'space-between'
  header.style.alignItems = 'center'

  const headerLabel = document.createElement('span')
  const approximate = highlighted.some(sl => sl.approximate === true || sl.exact === false)
  headerLabel.textContent = approximate ? `${headerText} (best guess - not exact)` : headerText
  header.appendChild(headerLabel)

  // "Open in editor" button
  if (file && first.line && visibleSourceEditor(projectName)) {
    const editBtn = document.createElement('button')
    editBtn.textContent = '✎'
    editBtn.title = 'Open in editor'
    Object.assign(editBtn.style, {
      background: 'none', border: 'none', cursor: 'pointer',
      fontSize: '14px', opacity: '0.5', padding: '0 2px',
    })
    editBtn.addEventListener('pointerenter', () => { editBtn.style.opacity = '1' })
    editBtn.addEventListener('pointerleave', () => { editBtn.style.opacity = '0.5' })
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      const live = shapeId ? editor.getShape(shapeId as TLShapeId) : undefined
      if (shapeId && (!live || live.meta.sourceDetached || live.meta.unresolved)) {
        showSourceJumpNotice('This highlight no longer has a reliable match in the source.')
        return
      }
      const current = Array.isArray(live?.meta.sourceLines)
        ? anchoredSourceLines(live.meta.sourceLines as SourceLine[]).find(line => line.highlighted)
        : undefined
      const target = current ?? first
      const start = target.highlighted && !target.ambiguous && target.hlStart != null && target.hlEnd != null
        && target.hlStart >= 0 && target.hlEnd > target.hlStart && target.hlEnd <= target.content.length
        ? target.hlStart : undefined
      visibleSourceEditor(projectName)?.jump({
        file: target.file, line: target.line, highlightId: shapeId,
        column: start == null || live?.meta.htmlPageShapeId ? undefined : start + 1,
      })
    })
    header.appendChild(editBtn)
  }

  // "Extract to outline": the exact highlighted span, opened as an outline
  // whose tokens can be opened one at a time (a clause, one equality, or its
  // right-hand side) and edited with preview, apply and undo.
  if (file && first.line && projectName) {
    const outlineBtn = document.createElement('button')
    outlineBtn.textContent = 'Extract to outline'
    outlineBtn.title = 'Extract this passage to an outline you can open at a chosen depth'
    outlineBtn.className = 'hl-source-card-extract'
    Object.assign(outlineBtn.style, {
      background: 'none', border: '1px solid rgba(127,127,127,0.35)', borderRadius: '4px', cursor: 'pointer',
      fontSize: '11px', opacity: '0.7', padding: '0 5px', marginLeft: '6px',
    })
    outlineBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      void extractToOutline(editor, projectName, file, highlighted.length > 0 ? highlighted : displayLines, bounds, headerLabel)
    })
    header.appendChild(outlineBtn)
  }

  card.appendChild(header)

  // Render as continuous flowing text, not line-by-line
  // Join all highlighted lines into a passage, find the highlighted substring,
  // show it with context words on each side
  const body = document.createElement('div')
  body.className = 'hl-source-card-body'

  // Build full passage from ALL lines (highlighted + context)
  const passage = displayLines.map(l => l.content).join(' ')
  const hlLines = highlighted.length > 0 ? highlighted : displayLines

  // Check if any line has substring highlights (hlStart/hlEnd)
  const hasSubstring = hlLines.some(l => l.hlStart != null && l.hlEnd != null)

  if (hasSubstring) {
    // Collect per-line highlight ranges mapped to passage offsets
    const hlRanges: Array<{ start: number; end: number }> = []
    let offset = 0
    for (const l of displayLines) {
      if (l.hlStart != null && l.hlEnd != null && l.hlEnd > l.hlStart) {
        hlRanges.push({ start: offset + l.hlStart, end: offset + l.hlEnd })
      }
      offset += l.content.length + 1
    }

    if (hlRanges.length > 0) {
      // Render the full passage — no truncation. The server already scoped
      // context to the surrounding rendered lines; show all of it.
      const showStart = 0
      const showEnd = passage.length

      // Walk through the visible range, alternating between plain and highlighted
      let cursor = showStart
      for (const range of hlRanges) {
        // Plain text before this highlight
        if (cursor < range.start) {
          const s = document.createElement('span')
          s.textContent = passage.slice(cursor, range.start)
          s.style.opacity = '0.5'
          body.appendChild(s)
        }
        // Highlighted text
        const hlSpan = document.createElement('span')
        hlSpan.textContent = passage.slice(range.start, range.end)
        hlSpan.className = 'hl-source-card-match'
        hlSpan.style.backgroundColor = tintColor + '40'
        body.appendChild(hlSpan)
        cursor = range.end
      }

      // Trailing context after last highlight
      if (cursor < showEnd) {
        const s = document.createElement('span')
        s.textContent = passage.slice(cursor, showEnd)
        s.style.opacity = '0.5'
        body.appendChild(s)
      }

      if (showEnd < passage.length) {
        const ellipsis = document.createElement('span')
        ellipsis.textContent = '...'
        ellipsis.style.opacity = '0.3'
        body.appendChild(ellipsis)
      }
    } else {
      // Fallback: show the whole passage
      body.textContent = passage.length > 200 ? passage.slice(0, 197) + '...' : passage
    }
  } else {
    // No substring match — show the highlighted passage as-is
    body.textContent = passage.length > 200 ? passage.slice(0, 197) + '...' : passage
  }

  card.appendChild(body)

  if (shapeId && !inline) showHighlightComments(card, editor, shapeId)

  // Click card to insert chip into active chat input
  if (shapeId) {
    // Inside the folded source the passage is a scroll surface. Only the
    // file label starts a chip drag, never a swipe through the TeX.
    const grip = inline ? headerLabel : card
    grip.style.cursor = 'grab'
    if (inline) card.addEventListener('pointerdown', e => e.stopPropagation())
    card.setAttribute('data-shape-id', shapeId)
    const highlighted = sourceLines.filter(sl => sl.highlighted === true)
    const first = highlighted.length > 0 ? highlighted[0] : sourceLines[0]
    const displayText = (first?.content?.slice(0, 40) || 'highlight').replace(/[«»]/g, '')
    const token = `«highlight:${displayText}#${shapeId}»`

    let dragState: { pillId: string | null; startX: number; startY: number; started: boolean } | null = null

    grip.addEventListener('pointerdown', (e) => {
      if ((e.target as Element).closest('button')) return
      e.stopPropagation()
      e.preventDefault()
      // Use HUD editor for pill creation (chat shapes live in HUD coordinate system)
      const hudEditor = window.__tldraw_hud_editor__ as Editor | undefined
      const pillEditor = hudEditor || editor
      // Built against the editor that owns the gesture, so the frame's layer
      // comes from that editor's registry rather than from the viewport id
      // alone — the same single derivation the React panels now use.
      const frame = fleetInteractionFrame(pillEditor, hudEditor ? FLEET_HUD_VIEWPORT_ID as TLViewportId : undefined)
      dragState = { pillId: null, startX: e.clientX, startY: e.clientY, started: false }

      dragCoordinator.claim(
        // onMove
        (ev: PointerEvent) => {
          if (!dragState) return
          const dx = ev.clientX - dragState.startX
          const dy = ev.clientY - dragState.startY
          if (!dragState.started) {
            if (Math.abs(dx) < 5 && Math.abs(dy) < 5) return
            dragState.started = true
            const pagePos = fleetPointerEventPagePoint(pillEditor, frame, ev)
            const pillId = createShapeId()
            pillEditor.run(() => {
              pillEditor.createShape({
                id: pillId,
                type: 'fleet-pill' as any,
                x: pagePos.x,
                y: pagePos.y,
                props: transientFleetPillProps({ w: 80, h: 18, pillType: 'highlight', value: shapeId, displayName: displayText, color: '#e8a030' }),
              })
            }, { history: 'ignore' })
            dragState.pillId = pillId as unknown as string
            markFleetPillActive(String(pillId))
            pillEditor.cancel()
            if (inline) return
            // Animate card shrinking into pill, then remove
            Object.assign(card.style, {
              transition: 'transform 0.2s ease-in, opacity 0.2s ease-in',
              transform: 'scale(0.3)',
              opacity: '0',
            })
            setTimeout(() => card.remove(), 200)
            return
          }
          if (dragState.pillId) {
            const id = dragState.pillId as TLShapeId
            const pagePos = fleetPointerEventPagePoint(pillEditor, frame, ev)
            const update = { id, type: 'fleet-pill', x: pagePos.x - 40, y: pagePos.y - 9 } as unknown as Parameters<typeof pillEditor.updateShape>[0]
            pillEditor.run(() => {
              pillEditor.updateShape(update)
            }, { history: 'ignore' })
          }
        },
        // onUp
        (ev: PointerEvent) => {
          const drag = dragState
          if (!drag?.started || !drag.pillId) {
            chipContentStore.set(token, token)
            chatInsertBus.dispatchEvent(new CustomEvent('insert', { detail: { text: token } }))
          } else {
            const pillId = drag.pillId as TLShapeId
            markFleetPillInactive(String(pillId))
            const dropPoint = fleetPointerEventPagePoint(pillEditor, frame, ev)
            dropPillOnTarget(pillEditor, pillId, token, dropPoint, frame, token)
            pillEditor.run(() => {
              deleteFleetPill(pillEditor, pillId, 'drag-drop', { surface: 'highlighter' })
            }, { history: 'ignore' })
          }
          dragState = null
          dragCoordinator.release()
        },
        () => {
          const pillId = dragState?.pillId as TLShapeId | undefined
          dragState = null
          if (pillId) {
            // Delete (and so record) before clearing ACTIVE — see fleet-pill-forensics.
            pillEditor.run(() => {
              deleteFleetPill(pillEditor, pillId, 'drag-cancel', { surface: 'highlighter' })
            }, { history: 'ignore' })
            markFleetPillInactive(String(pillId))
          }
        },
      )
    })
  }

  if (inline) return card

  // Click to dismiss
  card.addEventListener('click', (e) => {
    e.stopPropagation()
    card.remove()
  })

  document.body.appendChild(card)

  if (!persistent) {
    // Auto-fade after 4 seconds, but cancel if hovered (so user can drag it)
    const fadeTimer = setTimeout(() => { card.style.opacity = '0' }, 4000)
    const removeTimer = setTimeout(() => { card.remove() }, 5000)
    card.addEventListener('pointerenter', () => {
      clearTimeout(fadeTimer)
      clearTimeout(removeTimer)
      card.style.opacity = '1'
    })
    // Dismiss when pointer leaves the card (after hover kept it alive)
    card.addEventListener('pointerleave', () => {
      setTimeout(() => { card.style.opacity = '0' }, 1000)
      setTimeout(() => { try { card.remove() } catch {} }, 1500)
    })
  }

  return card
}

/**
 * Show source context card for an existing highlight shape (e.g. on hover).
 * Returns a cleanup function to remove the card.
 */
export function showSourceContextCardForShape(editor: Editor, shapeId: string): (() => void) | null
export function showSourceContextCardForShape(editor: Editor, shapeId: string, inline: true): HTMLElement | null
export function showSourceContextCardForShape(editor: Editor, shapeId: string, inline = false) {
  const shape = editor.getShape(shapeId as any)
  if (!shape || (shape.type as string) !== 'highlight') return null
  if (!inline && document.querySelector('.highlight-voice-card')) return null

  const meta = shape.meta as any
  const sourceLines: SourceLine[] = meta?.sourceLines
  if (!sourceLines?.length || !anchoredSourceLines(sourceLines).length) {
    if (inline) return null
    if (!highlightComments(meta).length && !canDictateHighlight()) return null
    const card = document.createElement('div')
    card.className = 'hl-source-card'
    const label = document.createElement('div')
    label.className = 'hl-source-card-body'
    label.textContent = meta.highlightText || 'Unplaced highlight'
    card.append(label)
    showHighlightComments(card, editor, shape.id)
    document.body.append(card)
    return () => card.remove()
  }

  const bounds = editor.getShapePageBounds(shapeId as any)
  if (!bounds) return null

  const hlColor = meta?.glowColor || (shape.props as any).color || 'yellow'
  const projectName = typeof meta?.projectName === 'string' ? meta.projectName : ''
  const card = showSourceContextCard(sourceLines, hlColor, bounds, editor, true, shapeId, projectName, inline)
  if (inline) return card
  if (!card) return null

  return () => { card.remove() }
}
