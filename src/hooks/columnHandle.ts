import { react, type Editor, type IndexKey, type TLLineShape, type TLRecord, type TLShape, type TLShapeId, type TLShapePartial } from 'tldraw'

// THE HANDLE OF A SIDE-BY-SIDE COLUMN. A column beside the paper is there to be
// compared with it, and you can't compare two texts you can't bring level: a
// column without this handle is not usable. Every one has it, always, whatever
// it holds (an old version, usePageColumn.ts; the paper's Lean,
// besidePaperRestack.ts), and there is nothing here to turn off or tune, so
// they can't come to differ. See docs/side-by-side-columns.md.
//
// It is a tall line in the gutter beside the column. Dragging it moves the
// column up or down; a drag that is strongly horizontal moves it left or right
// instead. It is a fixed length and a paper can be longer, so its middle stays
// level with where the reader is looking.
//
// It is this tab's alone: each viewer places a column by their own offset, so
// it is neither synced nor selected, and nothing but its column removes it.
//
// A drag counts as the pointer's whole movement in the window since the press,
// at the canvas's zoom, given to the column once. The canvas scrolling under a
// held pointer is not the hand moving. It ends when the button really comes
// up: a rebuild can dispatch a canvas release while the pointer is still down,
// and the column that replaces this one takes the drag over where it was.

export const COLUMN_HANDLE_HEIGHT = 99999
/** From the column's edge to its handle. */
export const RAIL_GAP = 10
const AXIS_RATIO = 3  // a drag must be this much more horizontal than vertical to move sideways

/** The part of a drag the column follows: vertical by default, horizontal only when strongly so. */
export function axisLockedDrag(dx: number, dy: number) {
  return { dx: Math.abs(dx) > Math.abs(dy) * AXIS_RATIO ? dx : 0, dy }
}

/** Changes applied as remote stay in this tab: only a user's are sent. Nor are they the reader's to undo. */
export function inThisTab(editor: Editor, write: () => void) {
  editor.store.mergeRemoteChanges(() => editor.run(write, { history: 'ignore', ignoreShapeLock: true }))
}

const marksHere = new WeakMap<Editor, Set<TLShapeId>>()
const marksOf = (editor: Editor) => {
  let marks = marksHere.get(editor)
  if (!marks) marksHere.set(editor, marks = new Set())
  return marks
}

/** A comparison's marks, drawn in this tab only. */
export function drawInThisTab(editor: Editor, shapes: Parameters<Editor['createShapes']>[0]) {
  const marks = marksOf(editor)
  for (const { id } of shapes) if (id) marks.add(id)
  inThisTab(editor, () => { editor.createShapes(shapes) })
}

/**
 * Takes marks away. The server knows nothing of this tab's own and would put
 * them back if told they were deleted; marks an earlier version of the app left
 * in everybody's document go for everybody.
 */
export function eraseMarks(editor: Editor, ids: readonly TLShapeId[]) {
  const marks = marksOf(editor), there = ids.filter(id => editor.getShape(id))
  const own = there.filter(id => marks.has(id)), shared = there.filter(id => !marks.has(id))
  if (own.length) inThisTab(editor, () => { editor.deleteShapes(own) })
  if (shared.length) editor.run(() => { editor.deleteShapes(shared) }, { history: 'ignore' })
  for (const id of own) marks.delete(id)
}

/**
 * Whether a record is an old version's page, or a mark comparing with one:
 * shown in one tab only (`inThisTab`). A lecture recording keeps them, since
 * they are what the class saw.
 */
export const isOfOneTab = (record: { id: string; meta?: unknown }) =>
  /^shape:col-\d+-shadow-/.test(record.id) || !!(record.meta as { diffTrigger?: unknown } | undefined)?.diffTrigger

type Bounds = { x: number; y: number; w: number; h: number }
type Point = { x: number; y: number }

export interface ColumnHandleOptions {
  id: TLShapeId
  /** The handle's surface metadata at a position. */
  meta: (bounds: Bounds) => TLShape['meta']
  /** A drag, axis-locked: move the column, then put the handle beside it (`moveTo`). */
  onDrag: (dx: number, dy: number) => void
}

// The press moving a handle, per editor and handle. It outlives a handle
// instance, so a column rebuilt mid-drag takes the drag over where it was.
type Gesture = { pointerId: number; origin: Point; at: Point; given: { dx: number; dy: number }; released: boolean }
const gestures = new WeakMap<Editor, Map<TLShapeId, Gesture>>()
const gesturesOf = (editor: Editor) => {
  let map = gestures.get(editor)
  if (!map) gestures.set(editor, map = new Map())
  return map
}
export const isColumnHandleDragging = (editor: Editor, id: TLShapeId) => !!gestures.get(editor)?.has(id)

/** Where a handle's top is for its middle to be level with the view. */
export const columnHandleTop = (editor: Editor) => {
  const view = editor.getViewportPageBounds()
  return view.y + view.h / 2 - COLUMN_HANDLE_HEIGHT / 2
}

export class ColumnHandle {
  private x = 0
  private stops: Array<() => void> = []
  private destroyed = false
  private emitScheduled = false
  private editor: Editor
  private options: ColumnHandleOptions

  constructor(editor: Editor, options: ColumnHandleOptions) {
    this.editor = editor
    this.options = options
  }

  get id() { return this.options.id }

  private local(write: () => void) { inThisTab(this.editor, write) }

  private place() {
    if (this.destroyed) return
    const { editor, options: { id, meta } } = this, x = this.x, y = columnHandleTop(editor), there = editor.getShape(id)
    if (there && there.parentId === editor.getCurrentPageId() && Math.abs(there.x - x) <= 0.5 && Math.abs(there.y - y) <= COLUMN_HANDLE_HEIGHT / 4) return
    const shape: TLShapePartial<TLLineShape> = {
      id, type: 'line', x, y, isLocked: false, opacity: 0.3,
      props: {
        points: {
          a1: { id: 'a1', index: 'a1' as IndexKey, x: 0, y: 0 },
          a2: { id: 'a2', index: 'a2' as IndexKey, x: 0, y: COLUMN_HANDLE_HEIGHT },
        },
        color: 'grey', dash: 'solid', size: 's', spline: 'line', scale: 1,
      },
      meta: meta({ x, y, w: 1, h: COLUMN_HANDLE_HEIGHT }),
    }
    this.local(() => {
      if (!there) editor.createShape({ ...shape, parentId: editor.getCurrentPageId() })
      else {
        if (there.parentId !== editor.getCurrentPageId()) editor.reparentShapes([id], editor.getCurrentPageId())
        editor.updateShape(shape)
      }
    })
  }

  /** Put the handle beside its column, at `x`. */
  moveTo(x: number) {
    this.x = x
    this.place()
  }

  /** Give the column the part of the drag's movement it has not had yet. */
  private scheduleEmit() {
    if (this.emitScheduled) return
    this.emitScheduled = true
    setTimeout(() => {
      this.emitScheduled = false
      const map = gesturesOf(this.editor), gesture = map.get(this.id)
      if (this.destroyed || !gesture) return
      const zoom = this.editor.getZoomLevel()
      const whole = axisLockedDrag((gesture.at.x - gesture.origin.x) / zoom, (gesture.at.y - gesture.origin.y) / zoom)
      const dx = whole.dx - gesture.given.dx, dy = whole.dy - gesture.given.dy
      if (gesture.released) map.delete(this.id)
      // The column is told of the release even without further movement: a
      // handle can change sides then.
      if (!gesture.released && Math.abs(dy) < 0.5 && Math.abs(dx) < 0.5) return
      gesture.given = whole
      this.options.onDrag(dx, dy)
    }, 0)
  }

  /** Show the handle at `x` and start following drags. */
  create(x: number) {
    const { editor, id } = this, container = editor.getContainer(), doc = container.ownerDocument
    this.moveTo(x)
    // One left by the column's previous layout is taken over, with its drag.
    if (isColumnHandleDragging(editor, id)) this.scheduleEmit()

    const listen = (target: EventTarget, type: string, run: (event: PointerEvent) => void) => {
      target.addEventListener(type, run as EventListener, true)
      this.stops.push(() => target.removeEventListener(type, run as EventListener, true))
    }
    const gestureOf = (event: PointerEvent) => {
      const gesture = gesturesOf(editor).get(id)
      return gesture?.pointerId === event.pointerId && !gesture.released ? gesture : null
    }
    const release = (gesture: Gesture) => { gesture.released = true; this.scheduleEmit() }
    listen(container, 'pointerdown', event => {
      if (!event.isPrimary || event.button !== 0 || !editor.isInAny('select', 'hand') || editor.getIsReadonly()) return
      if (!(event.target instanceof Element) || event.target.closest('[data-shape-id]')?.getAttribute('data-shape-id') !== id) return
      event.preventDefault()
      event.stopPropagation()
      container.setPointerCapture(event.pointerId)
      const point = { x: event.clientX, y: event.clientY }
      gesturesOf(editor).set(id, { pointerId: event.pointerId, origin: point, at: point, given: { dx: 0, dy: 0 }, released: false })
    })
    listen(doc, 'pointermove', event => {
      const gesture = gestureOf(event)
      if (!gesture) return
      // Let go while the column was being rebuilt.
      if (!(event.buttons & 1)) { release(gesture); return }
      gesture.at = { x: event.clientX, y: event.clientY }
      this.scheduleEmit()
    })
    for (const type of ['pointerup', 'pointercancel']) listen(doc, type, event => {
      const gesture = gestureOf(event)
      if (!gesture || !event.isTrusted || (event.buttons & 1)) return
      if (type === 'pointerup') gesture.at = { x: event.clientX, y: event.clientY }
      release(gesture)
    })

    // It is a control, not a drawing: not in a selection, not deleted.
    this.stops.push(editor.sideEffects.registerBeforeChangeHandler('instance_page_state', (prev, next) =>
      prev.selectedShapeIds === next.selectedShapeIds || !next.selectedShapeIds.includes(id) ? next
        : { ...next, selectedShapeIds: next.selectedShapeIds.filter(other => other !== id) }))
    this.stops.push(editor.sideEffects.registerBeforeDeleteHandler('shape', shape => shape.id === id ? false : undefined))
    if (editor.getSelectedShapeIds().includes(id)) editor.deselect(id)
    this.stops.push(editor.store.listen(({ changes }) => {
      if ((Object.values(changes.removed) as TLRecord[]).some(record => record.id === id)) setTimeout(() => this.place(), 50)
    }))

    let scheduled = false
    this.stops.push(react('column handle follows the view', () => {
      editor.getViewportPageBounds()
      editor.getCurrentPageId()
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => { scheduled = false; this.place() })
    }))

    // A touch target as wide as the gutter: a press beside the thin line would
    // go to the page next to it.
    const style = doc.createElement('style'), rail = `[data-shape-id="${CSS.escape(id)}"]`
    style.textContent = `
      ${rail} { cursor: grab; transition: opacity 0.15s ease; z-index: calc(var(--tlda-z-fleet-shape) - 1) !important; }
      ${rail}:hover { opacity: 0.78 !important; }
      ${rail}::before { content: ""; position: absolute; inset: 0 -7px; pointer-events: auto; touch-action: none; cursor: pointer; }
    `
    doc.head.appendChild(style)
    this.stops.push(() => style.remove())
  }

  /** Stop following drags and leave the shape for a successor to take over. */
  detach() {
    this.destroyed = true
    this.stops.forEach(stop => stop())
    this.stops = []
  }

  destroy() {
    this.detach()
    if (this.editor.getShape(this.id)) this.local(() => this.editor.deleteShapes([this.id]))
  }
}
