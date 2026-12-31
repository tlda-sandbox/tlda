/**
 * Pipeline-neutral placement for the Edits column on HTML / Quarto / Markdown
 * documents (`html-page` shapes).
 *
 * TeX documents locate passages via `POST /history/passage-boxes` (SyncTeX +
 * built page SVGs). Quarto and Markdown HTML projects have no TeX targets or
 * page SVGs — calling `/history/passage-boxes` returns HTTP 409. Instead, we
 * resolve each slot directly against the rendered `html-page` iframe's
 * `data-source-line` / `line-N` anchors (reusing `src/htmlSourceAnchors.ts`),
 * extracting line/row rects so the focus highlight and margin bracket match
 * TeX's visual grammar cleanly.
 */
import { plainType } from '../../shared/compare-text.mjs'
import type { Editor } from 'tldraw'
import { htmlIframeElements } from '../htmlIframeRegistry'
import {
  htmlDocumentHasSourceFile,
  htmlMarkedElementNear,
  htmlReadyAnchorContext,
  htmlRenderedElementForSourceLine,
  htmlSourceLineCanvasPosition,
  htmlSourceLineElement,
  nearestMarkedLine,
} from '../htmlSourceAnchors'
import type { SvgDocument } from '../svgDocumentLoader'
import { htmlShapeForSourceFile } from '../sourceCursorTracking'
import type { CanvasRect } from './editsHighlight'
import type { PassageSlot } from './types'

export type HtmlPageLikeShape = {
  id: string
  type?: string
  x?: number
  y?: number
  props?: { w?: number; h?: number; source?: string; url?: string }
  meta?: Record<string, unknown>
}

export interface HtmlSlotLocation {
  rects: CanvasRect[]
  anchor: number
}

/** True when a document renders via HTML/Quarto/Markdown pages instead of TeX SVGs. */
export function isHtmlEditsDocument(document: Pick<SvgDocument, 'format' | 'view'> | null | undefined): boolean {
  if (!document) return false
  if (document.view?.kind === 'html-pages') return true
  if (document.view?.kind === 'svg-pages') return false
  return document.format === 'html' || document.format === 'markdown' || document.format === 'qmd'
}

/** Primary rendered `html-page` shapes on the current canvas page (excluding scratch columns and deck writing). */
export function primaryHtmlPageShapes(editor: Pick<Editor, 'getCurrentPageShapes'>): HtmlPageLikeShape[] {
  return (editor.getCurrentPageShapes() as unknown as HtmlPageLikeShape[]).filter(shape => (
    shape?.type === 'html-page'
    && !shape.meta?.temporaryMarkdownColumn
    && !shape.meta?.spatialWorldDocument
    && shape.meta?.managedKind !== 'deck-writing'
  ))
}

/** Signature of current `html-page` geometry/urls so `EditsColumnHost` refreshes when iframes lay out or reload. */
export function htmlPageLayoutSignature(editor: Pick<Editor, 'getCurrentPageShapes'>): string {
  return primaryHtmlPageShapes(editor)
    .map(shape => `${shape.id}:${Math.round(shape.y ?? 0)}:${Math.round(shape.props?.h ?? 0)}:${shape.props?.url ?? ''}`)
    .join('|')
}

function findHtmlShapeForFile(shapes: readonly HtmlPageLikeShape[], file: string): HtmlPageLikeShape | null {
  const direct = htmlShapeForSourceFile(shapes, file)
  if (direct) return direct
  const byInclude = shapes.find(shape => {
    const doc = htmlIframeElements.get(shape.id)?.contentDocument
    return Boolean(doc && htmlDocumentHasSourceFile(doc, file))
  })
  if (byInclude) return byInclude
  return shapes.length === 1 ? shapes[0] : null
}

/** Extract line-level rects from a rendered prose block or row-level rects from a table. */
function rectsFromElement(
  el: HTMLElement,
  doc: Document,
  pageX: number,
  pageY: number,
  sx: number,
  sy: number,
): CanvasRect[] {
  const toCanvas = (r: { left: number; top: number; width: number; height: number }): CanvasRect => ({
    page: 1,
    x: pageX + r.left * sx,
    y: pageY + r.top * sy,
    w: Math.max(r.width * sx, 4),
    h: Math.max(r.height * sy, 8),
  })

  // For tables (including Quarto Markdown tables stamped by a808c0c61), highlight
  // each visible row so multi-row tables don't collapse to one middle stripe.
  const rows = el.tagName === 'TABLE'
    ? Array.from(el.querySelectorAll<HTMLElement>('tr'))
    : el.querySelectorAll<HTMLElement>('table tr').length > 0 && el.tagName !== 'P'
      ? Array.from(el.querySelectorAll<HTMLElement>('tr'))
      : []
  if (rows.length > 0) {
    const rowRects = rows
      .map(row => row.getBoundingClientRect())
      .filter(r => r.width > 0 && r.height > 0)
      .map(toCanvas)
    if (rowRects.length > 0) return rowRects
  }

  // For prose blocks, merge client rects per visual line so highlights match TeX's
  // line-by-line bands cleanly across Chromium and WebKit.
  try {
    const range = doc.createRange()
    range.selectNodeContents(el)
    const raw = Array.from(range.getClientRects()).filter(r => r.width > 1 && r.height > 1)
    if (raw.length > 0) {
      const merged: Array<{ left: number; right: number; top: number; bottom: number }> = []
      for (const r of raw) {
        const midY = r.top + r.height / 2
        const existing = merged.find(m => Math.abs((m.top + m.bottom) / 2 - midY) <= Math.max(4, r.height * 0.45))
        if (existing) {
          existing.left = Math.min(existing.left, r.left)
          existing.right = Math.max(existing.right, r.right)
          existing.top = Math.min(existing.top, r.top)
          existing.bottom = Math.max(existing.bottom, r.bottom)
        } else {
          merged.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom })
        }
      }
      if (merged.length > 0) {
        return merged.map(m => toCanvas({ left: m.left, top: m.top, width: m.right - m.left, height: m.bottom - m.top }))
      }
    }
  } catch {
    // Fall back to the element's bounding box when Range measurement is unavailable.
  }

  const box = el.getBoundingClientRect()
  if (!(box.width > 0) || !(box.height > 0)) return []
  return [toCanvas(box)]
}

/**
 * Locate one Edits slot on a rendered `html-page` canvas shape.
 * Returns `null` if the iframe is not yet ready or the line has no rendered block.
 */
export function locateHtmlSlotOnCanvas(
  editor: Pick<Editor, 'getCurrentPageShapes' | 'getShapePageBounds'>,
  slot: Pick<PassageSlot, 'file' | 'line' | 'readable'>,
): HtmlSlotLocation | null {
  const shapes = primaryHtmlPageShapes(editor)
  if (!shapes.length) return null
  const shape = findHtmlShapeForFile(shapes, slot.file)
  if (!shape) return null

  const line = Math.max(1, Math.floor(Number(slot.line) || 1))
  const context = htmlReadyAnchorContext(shape)
  if (context) {
    const marked = htmlSourceLineElement(context.doc, context.file, slot.file, line)
      || htmlMarkedElementNear(context.doc, context.file, slot.file, line, 20)
    if (marked && marked.getClientRects().length > 0) {
      const sx = context.pageW / (context.iframeW || context.pageW || 1)
      const sy = context.pageH / (context.iframeH || context.pageH || 1)
      const rects = rectsFromElement(marked, context.doc, context.pageX, context.pageY, sx, sy)
      if (rects.length > 0) {
        return { rects, anchor: rects[0].y }
      }
    }
  }

  const box = htmlRenderedElementForSourceLine(shape, slot.file, line)
  if (box) {
    return {
      rects: [{ page: 1, x: box.x, y: box.y, w: box.w, h: box.h }],
      anchor: box.y,
    }
  }

  const bounds = editor.getShapePageBounds(shape.id as never)
  const contentHint = plainType(slot.readable || '').replace(/\s+/g, ' ').trim().slice(0, 120) || undefined
  const byWords = htmlSourceLineCanvasPosition(shape, bounds, line, slot.file, contentHint)
  if (byWords && 'canvasY' in byWords) {
    return { rects: [], anchor: byWords.canvasY }
  }

  const nearby = nearestMarkedLine(shape, bounds, line, slot.file)
  if (nearby) {
    return { rects: [], anchor: nearby.canvasY }
  }

  return null
}

/** Locate all slots on an HTML/Quarto/Markdown canvas without calling `/history/passage-boxes`. */
export function locateHtmlSlotsOnCanvas(
  editor: Pick<Editor, 'getCurrentPageShapes' | 'getShapePageBounds'>,
  slots: readonly Pick<PassageSlot, 'slot_id' | 'file' | 'line' | 'readable'>[],
): Map<string, HtmlSlotLocation> {
  const result = new Map<string, HtmlSlotLocation>()
  for (const slot of slots) {
    const placed = locateHtmlSlotOnCanvas(editor, slot)
    if (placed) result.set(slot.slot_id, placed)
  }
  return result
}
