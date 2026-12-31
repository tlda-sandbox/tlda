/**
 * The exact span a slot in the Edits column would replace, marked on the
 * paper: a bracket in the margin beside it, and for an edit that only adds
 * words, a stroke in the green of new words where they go. The words an edit
 * takes out light up while it is pointed at, and no others do. While a span is
 * marked, Show diff's highlights elsewhere on the page fade so that it is the
 * one that stands out.
 *
 * Everything here is this tab's alone. They are written as
 * remote changes, as the column handle is (src/hooks/columnHandle.ts), so sync
 * never sends them; Show diff's highlights are faded the same way and put back
 * to the opacity they had.
 */
import { b64Vecs, createShapeId, type Editor, type IndexKey, type TLShape, type TLShapeId } from 'tldraw'
import { PAGE_HEIGHT, TARGET_WIDTH } from '../layoutConstants'
import type { SvgPage } from '../loaders/types'
import type { PrintedBox } from './types'

/** Show diff's opacity while a slot is marked. */
export const SHOW_DIFF_DIMMED = 0.15
const SHOW_DIFF_TRIGGER = 'whole-doc:'
// The type of a line from its ascenders to its descenders, as fractions of its size.
const ASCENT = 0.78
const DESCENT = 0.26
const BRACKET_GAP = 9
const BRACKET_ARM = 5

export interface CanvasRect { page: number; x: number; y: number; w: number; h: number }
/** One document among the pages on the canvas, as printedTargets gives it. */
export interface CanvasTarget { texBase: string; first: number; count: number }

const isShowDiff = (shape: TLShape | undefined) =>
  String((shape?.meta as { diffTrigger?: unknown } | undefined)?.diffTrigger ?? '').startsWith(SHOW_DIFF_TRIGGER)
const isSlotMark = (shape: TLShape | undefined) => !!(shape?.meta as { editsSlotMark?: unknown } | undefined)?.editsSlotMark

/**
 * Where printed boxes are on the canvas: each the height of its type. `page`
 * in the result is the canvas page (1 is the first page on the canvas).
 */
export function boxesOnCanvas(editor: Editor, pages: readonly SvgPage[], targets: readonly CanvasTarget[], target: string, boxes: readonly PrintedBox[]): CanvasRect[] {
  const first = targets.find(t => t.texBase === target)?.first ?? (targets.length === 0 ? 1 : null)
  if (first === null) return []
  return boxes.flatMap(box => {
    const number = first + box.page - 1, page = pages[number - 1]
    if (!page) return []
    const shape = editor.getShape(page.shapeId)
    const props = shape?.props as { w?: number; h?: number } | undefined
    const left = shape?.x ?? page.bounds.x, top = shape?.y ?? page.bounds.y
    const width = props?.w ?? page.bounds.w ?? TARGET_WIDTH, height = props?.h ?? page.bounds.h ?? PAGE_HEIGHT
    const size = box.h * height
    return [{ page: number, x: left + box.x * width, y: top + box.y * height - ASCENT * size, w: Math.max(box.w * width, 4), h: (ASCENT + DESCENT) * size }]
  })
}

/** Changes applied as remote stay in this tab: only a user's are sent. */
function local(editor: Editor, write: () => void) {
  editor.store.mergeRemoteChanges(() => editor.run(write, { history: 'ignore', ignoreShapeLock: true }))
}

/** What is marked for one edit: its span, the words it takes out, and where it adds some when it takes out none. */
export interface SlotMarks { rects: readonly CanvasRect[]; cut?: readonly CanvasRect[]; spots?: readonly CanvasRect[] }

/** Whether a point is on the bracket beside a span, or near enough to mean it. */
export function nearBracket(rects: readonly CanvasRect[], { x, y }: { x: number; y: number }, zoom: number) {
  const pages = new Set(rects.map(rect => rect.page)), near = 8 / zoom
  return [...pages].some(page => {
    const part = rects.filter(rect => rect.page === page), left = Math.min(...part.map(rect => rect.x)) - BRACKET_GAP
    return x > left - near && x < left + BRACKET_ARM + near && y > Math.min(...part.map(rect => rect.y)) - near && y < Math.max(...part.map(rect => rect.y + rect.h)) + near
  })
}

/** The bracket and strokes of the edit in hand, and the words of the one pointed at. */
function markShapes(key: string, { rects, spots = [] }: SlotMarks, lit?: SlotMarks) {
  // Without knowing which words, all of the span.
  const words = !lit ? [] : lit.cut?.length ? lit.cut : lit.spots?.length ? [] : lit.rects
  const shapes: any[] = words.map((rect, i) => ({
    id: createShapeId(`edits-slot-words-${key}-${i}`),
    type: 'highlight' as const,
    x: rect.x,
    y: rect.y + rect.h / 2,
    opacity: 0.4,
    isLocked: true,
    props: {
      segments: [{ type: 'free' as const, path: b64Vecs.encodePoints([{ x: 0, y: 0, z: 0.5 }, { x: rect.w, y: 0, z: 0.5 }]) }],
      color: 'yellow' as const, size: 's' as const, isComplete: true, isPen: false, scale: 1, scaleX: 1, scaleY: 1,
    },
    meta: { editsSlotMark: key },
  }))
  const byPage = new Map<number, CanvasRect[]>()
  for (const rect of rects) byPage.set(rect.page, [...(byPage.get(rect.page) ?? []), rect])
  const point = (k: number, px: number, py: number) => ({ id: `a${k}`, index: `a${k}` as IndexKey, x: px, y: py })
  ;[...new Set([...spots, ...(lit?.spots ?? [])])].forEach((spot, i) => shapes.push({
    id: createShapeId(`edits-slot-spot-${key}-${i}`),
    type: 'line' as const,
    x: spot.x + 2, y: spot.y,
    opacity: 0.9,
    isLocked: true,
    props: { points: { a1: point(1, 0, 0), a2: point(2, 0, spot.h) }, color: 'green' as const, dash: 'solid' as const, size: 's' as const, spline: 'line' as const, scale: 1 },
    meta: { editsSlotMark: key },
  }))
  let n = 0
  for (const part of byPage.values()) {
    const x = Math.min(...part.map(rect => rect.x)) - BRACKET_GAP
    const top = Math.min(...part.map(rect => rect.y)), bottom = Math.max(...part.map(rect => rect.y + rect.h))
    shapes.push({
      id: createShapeId(`edits-slot-bracket-${key}-${n++}`),
      type: 'line' as const,
      x, y: top,
      opacity: 0.9,
      isLocked: true,
      props: {
        points: { a1: point(1, BRACKET_ARM, 0), a2: point(2, 0, 0), a3: point(3, 0, bottom - top), a4: point(4, BRACKET_ARM, bottom - top) },
        color: 'orange' as const, dash: 'solid' as const, size: 's' as const, spline: 'line' as const, scale: 1,
      },
      meta: { editsSlotMark: key },
    })
  }
  return shapes
}

/** The marked span of one Edits column on one editor. */
export class SlotHighlight {
  private editor: Editor
  private key: string
  private marks = new Set<TLShapeId>()
  /** Show diff highlights faded by this mark, with the opacity each had. */
  private faded = new Map<TLShapeId, number>()
  private stopFading: (() => void) | null = null

  /** `key` tells this column's marks from another's. */
  constructor(editor: Editor, key: string) {
    this.editor = editor
    this.key = key.replace(/[^A-Za-z0-9-]/g, '')
    // Marks a closed tab left behind, had sync ever carried one.
    const stale = editor.getCurrentPageShapes().filter(shape => isSlotMark(shape) && (shape.meta as { editsSlotMark?: unknown }).editsSlotMark === this.key).map(shape => shape.id)
    if (stale.length) local(editor, () => editor.deleteShapes(stale))
  }

  /** Mark `marks`, and light up the words of `lit`, fading Show diff while anything is marked. */
  show(marks: SlotMarks | undefined, wholeDocDiffVisible: boolean, lit?: SlotMarks) {
    const { editor } = this
    const shapes = markShapes(this.key, marks ?? { rects: [] }, lit)
    const ids = new Set<TLShapeId>(shapes.map(shape => shape.id))
    const gone = [...this.marks].filter(id => !ids.has(id) && editor.getShape(id))
    local(editor, () => {
      if (gone.length) editor.deleteShapes(gone)
      const fresh = shapes.filter(shape => !editor.getShape(shape.id))
      const moved = shapes.filter(shape => editor.getShape(shape.id))
      if (fresh.length) editor.createShapes(fresh)
      if (moved.length) editor.updateShapes(moved)
    })
    this.marks = ids
    if (wholeDocDiffVisible) this.fadeShowDiff()
    else this.restoreShowDiff()
  }

  private fade(shapes: readonly TLShape[]) {
    const fading = shapes.filter(shape => isShowDiff(shape) && !this.faded.has(shape.id))
    if (!fading.length) return
    for (const shape of fading) this.faded.set(shape.id, shape.opacity)
    local(this.editor, () => this.editor.updateShapes(fading.map(shape => ({ id: shape.id, type: shape.type, opacity: SHOW_DIFF_DIMMED }))))
  }

  private fadeShowDiff() {
    this.fade(this.editor.getCurrentPageShapes())
    if (this.stopFading) return
    // Show diff adds highlights as pages arrive: those fade too while the mark is on.
    const pending = new Set<TLShapeId>()
    let scheduled = false
    this.stopFading = this.editor.sideEffects.registerAfterCreateHandler('shape', shape => {
      if (!isShowDiff(shape)) return
      pending.add(shape.id)
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        const arrived = [...pending].flatMap(id => this.editor.getShape(id) ?? [])
        pending.clear()
        if (this.stopFading) this.fade(arrived)
      })
    })
  }

  private restoreShowDiff() {
    this.stopFading?.()
    this.stopFading = null
    const { editor } = this
    // Only a highlight still at this mark's fade goes back: anything that
    // changed it since has its own reason.
    const back = [...this.faded].flatMap(([id, opacity]) => {
      const shape = editor.getShape(id)
      return shape && Math.abs(shape.opacity - SHOW_DIFF_DIMMED) < 1e-6 ? [{ id, type: shape.type, opacity }] : []
    })
    this.faded.clear()
    if (back.length) local(editor, () => editor.updateShapes(back))
  }

  /** Take the mark off and put Show diff back as it was. */
  clear() {
    const { editor } = this
    const ids = [...this.marks].filter(id => editor.getShape(id))
    this.marks.clear()
    if (ids.length) local(editor, () => editor.deleteShapes(ids))
    this.restoreShowDiff()
  }
}
