import type { Editor, IndexKey, TLEventInfo, TLLineShape, TLParentId, TLRecord, TLShape, TLShapeId, TLShapePartial } from 'tldraw'

// The handle a column beside the paper is moved by: a faint, very tall line
// near the column's left edge. Dragging it moves the column up or down; a
// drag that is strongly horizontal moves it left or right instead. The
// history column (usePageColumn) and the paper's Lean (besidePaperRestack)
// use this one handle. A line shape hides its selection bounds, so clicking
// it shows no box; deleted by accident (eraser, a sweep), it comes back.
//
// Several writers place the handle: the select tool's translate, which puts
// it where the pointer has taken it; the column, which puts it back level
// with where the column now is (axis-locked, re-stacked, rebuilt); other
// viewers and agents, whose writes arrive through sync. Only the first is
// this viewer moving the column, so only a translate of the handle in
// progress counts, and it counts as the pointer's whole movement since the
// press, given to the column once: a repeated write, the translate's write
// on release and every placement by anyone else add nothing. The movement is
// the pointer's in the window, at the canvas's zoom: the canvas scrolling
// under a held pointer (at the window's edge, or moved by a reload) is not the
// hand moving, and neither is a point read in another viewport's frame. A
// release followed at once by movement with the button still held was not the
// hand letting go (a rebuild landing mid-drag delivered one): the drag goes
// on. Only at once: a let-go drag expires REOPEN_MS after its release, or at
// a second release or any press, and nothing after that reopens it. The handle is read on its page; it is not taken into a frame or
// other container it is dragged over.

export const COLUMN_HANDLE_HEIGHT = 99999
// A page's id, as tldraw's PageRecordType.isId reads it; kept local so this module loads without tldraw.
const isPageId = (id: TLParentId) => id.startsWith('page:')
// How long after a release movement with the button held still counts as the same drag.
const REOPEN_MS = 500
const AXIS_RATIO = 3  // a drag must be this much more horizontal than vertical to move sideways

/** The part of a drag the column follows: vertical by default, horizontal only when strongly so. */
export function axisLockedDrag(dx: number, dy: number) {
  return { dx: Math.abs(dx) > Math.abs(dy) * AXIS_RATIO ? dx : 0, dy }
}

type Bounds = { x: number; y: number; w: number; h: number }

export interface ColumnHandleOptions {
  id: TLShapeId
  /** The handle's surface metadata at a position. */
  meta: (bounds: Bounds) => TLShape['meta']
  /** A drag, axis-locked, after the handle has moved to (x, y). Runs outside the store listener. */
  onDrag: (dx: number, dy: number, at: { x: number; y: number }) => void
  /** Drag the rail directly, outside the selection, until native release or cancellation. */
  finishOnNativeRelease?: boolean
  /** Resting opacity of the vertical rail (defaults to 0.05). */
  opacity?: number
  /** Line weight of the vertical rail (defaults to 's'). */
  size?: 's' | 'm' | 'l' | 'xl'
  /**
   * The handle's placements are this viewer's alone: the column's own moves
   * of it are kept out of sync, as each viewer places it by their own offset.
   */
  local?: boolean
}

type Point = { x: number; y: number }
// Window (client) points: where the press began, where the pointer is, and
// where it was let go.
type Gesture = { pointerId: number; origin: Point; at: Point; end: Point | null; releasedAt: number; given: { dx: number; dy: number }; closed: boolean }
type Press = { pointerId: number; point: Point }

// The press moving a handle, per editor and handle. It outlives a handle
// instance, so a column rebuilt mid-drag takes the drag over where it was.
const gestures = new WeakMap<Editor, Map<TLShapeId, Gesture>>()
const gesturesOf = (editor: Editor) => {
  let map = gestures.get(editor)
  if (!map) gestures.set(editor, map = new Map())
  return map
}
export function isColumnHandleDragging(editor: Editor, id: TLShapeId) {
  const gesture = gestures.get(editor)?.get(id)
  return !!gesture && !gesture.closed
}

// The latest press, per editor.
const presses = new WeakMap<Editor, Press>()

export class ColumnHandle {
  /** Where the handle was last seen on its page: where it comes back if deleted. */
  private pos: Point | null = null
  private stops: (() => void)[] = []
  private destroyed = false
  private emitScheduled = false

  private editor: Editor
  private options: ColumnHandleOptions

  constructor(editor: Editor, options: ColumnHandleOptions) {
    this.editor = editor
    this.options = options
  }

  get id() { return this.options.id }

  private shape(x: number, y: number): TLShapePartial<TLLineShape> {
    return {
      id: this.options.id,
      type: 'line',
      x, y, isLocked: false, opacity: this.options.opacity ?? 0.05,
      props: {
        points: {
          a1: { id: 'a1', index: 'a1' as IndexKey, x: 0, y: 0 },
          a2: { id: 'a2', index: 'a2' as IndexKey, x: 0, y: COLUMN_HANDLE_HEIGHT },
        },
        color: 'grey', dash: 'solid', size: this.options.size ?? 's', spline: 'line', scale: 1,
      },
      meta: this.options.meta({ x, y, w: 1, h: COLUMN_HANDLE_HEIGHT }),
    }
  }

  /** Where a version of the handle's record is on its page. */
  private pagePoint(rec: TLShape): Point {
    if (isPageId(rec.parentId)) return { x: rec.x, y: rec.y }
    return this.editor.getShapePageTransform(rec.parentId as TLShapeId).applyToPoint({ x: rec.x, y: rec.y })
  }

  /** The handle back on its page where it is, if a container took it. */
  private toPage() {
    const handle = this.editor.getShape(this.options.id)
    if (!handle || isPageId(handle.parentId)) return
    this.editor.reparentShapes([handle.id], this.editor.getAncestorPageId(handle) ?? this.editor.getCurrentPageId())
  }

  /** Is this viewer's pointer translating the handle right now? */
  private translating() {
    return this.editor.isIn('select.translating') && this.editor.getSelectedShapeIds().includes(this.options.id)
  }

  /** The press translating the handle, from where it was pressed. */
  private openGesture(): Gesture {
    const map = gesturesOf(this.editor)
    let gesture = map.get(this.options.id)
    if (!gesture) {
      const press = presses.get(this.editor)
      const origin = press?.point ?? { x: 0, y: 0 }
      map.set(this.options.id, gesture = { pointerId: press?.pointerId ?? 1, origin: { ...origin }, at: { ...origin }, end: null, releasedAt: 0, given: { dx: 0, dy: 0 }, closed: false })
    }
    return gesture
  }

  private release(point?: Point) {
    const map = gesturesOf(this.editor)
    const gesture = map.get(this.options.id)
    if (!gesture || gesture.end) return
    gesture.end = point ?? gesture.at
    gesture.releasedAt = performance.now()
    setTimeout(() => { if (map.get(this.options.id) === gesture && gesture.end) map.delete(this.options.id) }, REOPEN_MS)
    this.scheduleEmit()
  }

  /**
   * Give the column the part of the gesture's movement it has not had yet.
   * Runs outside the store listener: store writes cannot happen inside one.
   */
  private scheduleEmit() {
    if (this.emitScheduled) return
    this.emitScheduled = true
    setTimeout(() => {
      this.emitScheduled = false
      const gesture = gesturesOf(this.editor).get(this.options.id)
      if (this.destroyed || !gesture) return
      const point = gesture.end ?? gesture.at
      const zoom = this.editor.getZoomLevel()
      const whole = axisLockedDrag((point.x - gesture.origin.x) / zoom, (point.y - gesture.origin.y) / zoom)
      const dx = whole.dx - gesture.given.dx
      const dy = whole.dy - gesture.given.dy
      const closing = !!gesture.end
      if (closing) {
        gesture.closed = true
        this.toPage()
      }
      // On release the column is told even of no further movement, so it puts
      // the handle back level with itself wherever the translate left it.
      if (!closing && Math.abs(dy) < 0.5 && Math.abs(dx) < 0.5) return
      gesture.given = whole
      const handle = this.editor.getShape(this.options.id)
      const at = handle ? this.pagePoint(handle) : this.editor.inputs.getCurrentPagePoint()
      this.writeMeta(at.x, at.y)
      this.options.onDrag(dx, dy, at)
    }, 0)
  }

  /** Place the handle with its middle at `middleY`, and start following drags. */
  create(x: number, middleY: number) {
    const y = middleY - COLUMN_HANDLE_HEIGHT / 2
    // One left by the column's previous layout is taken over, not replaced:
    // replacing it ended a drag in progress whenever the column was rebuilt.
    const existing = this.editor.getShape(this.options.id)
    if (existing && this.options.finishOnNativeRelease && isColumnHandleDragging(this.editor, this.options.id)) {
      this.pos = this.pagePoint(existing)
      this.scheduleEmit()
    } else {
      if (existing) {
        this.toPage()
        this.place(() => this.editor.updateShape(this.shape(x, y)))
      } else this.editor.createShape(this.shape(x, y))
      this.pos = { x, y }
    }
    // A container the handle is dragged over (a frame, a drop target) does
    // not take it in: in a container its x and y are the container's, and
    // the column read them as a drag the size of the container's position.
    this.stops.push(this.editor.sideEffects.registerBeforeChangeHandler('shape', (prev, next, source) =>
      next.id === this.options.id && source === 'user' && isPageId(prev.parentId) && next.parentId !== prev.parentId ? prev : next))
    // Each press begins its own gesture; letting go ends it where the pointer was let go.
    const onEvent = (info: TLEventInfo) => {
      if (info.type !== 'pointer') return
      const map = gesturesOf(this.editor)
      if (info.name === 'pointer_down') {
        map.delete(this.options.id)
        presses.set(this.editor, { pointerId: info.pointerId, point: { x: info.point.x, y: info.point.y } })
      }
      if (info.name === 'pointer_move') {
        const gesture = this.translating() ? this.openGesture() : map.get(this.options.id)
        if (gesture && !gesture.end) gesture.at = { x: info.point.x, y: info.point.y }
      }
      if (info.name === 'pointer_up' && !this.options.finishOnNativeRelease) {
        this.release({ x: info.point.x, y: info.point.y })
      }
    }
    this.editor.on('event', onEvent)
    this.stops.push(() => this.editor.off('event', onEvent))
    // The window's own pointer moves: with the button still held after a
    // release, the drag was not let go and goes on from where it is.
    const doc = this.editor.getContainer().ownerDocument
    const onMove = (e: PointerEvent) => {
      const gesture = gesturesOf(this.editor).get(this.options.id)
      if (!gesture || e.pointerId !== gesture.pointerId || !(e.buttons & 1)) return
      if (gesture.end) {
        if (this.options.finishOnNativeRelease) return
        if (performance.now() - gesture.releasedAt > REOPEN_MS) {
          gesturesOf(this.editor).delete(this.options.id)
          return
        }
        gesture.end = null
        gesture.closed = false
      }
      gesture.at = { x: e.clientX, y: e.clientY }
      this.scheduleEmit()
    }
    // A new press, or a second release, ends a let-go drag for good. (The
    // first release reaches this listener before the canvas records it.)
    const onEnd = () => {
      const map = gesturesOf(this.editor)
      if (map.get(this.options.id)?.end) map.delete(this.options.id)
    }
    // A rebuild can dispatch a canvas release while the pointer is still down.
    // Use the real pointer for rails that move to their other edge on release.
    const onNativeRelease = (e: PointerEvent) => {
      if (!e.isTrusted || (e.buttons & 1) || gesturesOf(this.editor).get(this.options.id)?.pointerId !== e.pointerId) return
      this.release(e.type === 'pointerup' ? { x: e.clientX, y: e.clientY } : undefined)
    }
    if (this.options.finishOnNativeRelease) {
      // The Lean rail is a control. Letting Select translate it includes it in
      // marquee selections and Select All, and makes Delete edit the column.
      const container = this.editor.getContainer()
      const id = this.options.id
      const grab = (e: PointerEvent) => {
        if (!e.isPrimary || e.button !== 0 || !this.editor.isIn('select') || this.editor.getIsReadonly()) return
        if (!(e.target instanceof Element) || e.target.closest('[data-shape-id]')?.getAttribute('data-shape-id') !== id) return
        e.preventDefault()
        e.stopPropagation()
        container.setPointerCapture(e.pointerId)
        gesturesOf(this.editor).delete(id)
        presses.set(this.editor, { pointerId: e.pointerId, point: { x: e.clientX, y: e.clientY } })
        this.openGesture()
      }
      container.addEventListener('pointerdown', grab, true)
      this.stops.push(() => container.removeEventListener('pointerdown', grab, true))
      this.stops.push(this.editor.sideEffects.registerBeforeChangeHandler('instance_page_state', (prev, next) => {
        if (prev.selectedShapeIds === next.selectedShapeIds || !next.selectedShapeIds.includes(id)) return next
        return { ...next, selectedShapeIds: next.selectedShapeIds.filter(other => other !== id) }
      }))
      this.stops.push(this.editor.sideEffects.registerBeforeDeleteHandler('shape', shape => {
        if (shape.id === id) return false
      }))
      if (this.editor.getSelectedShapeIds().includes(id)) this.editor.deselect(id)
      doc.addEventListener('pointerup', onNativeRelease, true)
      doc.addEventListener('pointercancel', onNativeRelease, true)
      this.stops.push(() => doc.removeEventListener('pointerup', onNativeRelease, true))
      this.stops.push(() => doc.removeEventListener('pointercancel', onNativeRelease, true))
    } else {
      doc.addEventListener('pointerup', onEnd, true)
      this.stops.push(() => doc.removeEventListener('pointerup', onEnd, true))
    }
    doc.addEventListener('pointermove', onMove, true)
    doc.addEventListener('pointerdown', onEnd, true)
    this.stops.push(() => doc.removeEventListener('pointermove', onMove, true))
    this.stops.push(() => doc.removeEventListener('pointerdown', onEnd, true))
    this.stops.push(this.editor.store.listen(({ changes, source }) => {
      if (this.destroyed) return
      for (const r of Object.values(changes.removed) as TLRecord[]) {
        if (r.typeName !== 'shape' || r.id !== this.options.id) continue
        const at = this.pos || { x: r.x, y: r.y }
        setTimeout(() => { if (!this.destroyed) this.editor.createShape(this.shape(at.x, at.y)) }, 50)
      }
      for (const [, rec] of Object.values(changes.updated) as [TLRecord, TLRecord][]) {
        if (rec.typeName !== 'shape' || rec.id !== this.options.id) continue
        this.pos = this.pagePoint(rec)
        // The handle is one shape every viewer of the column shares, and each
        // viewer places it by its own offset; agents place it too. A move
        // synced from elsewhere is someone else's placement, and taking one
        // as a drag sent the column after it. The column's own placements
        // are not this viewer's pointer either.
        if (source !== 'user' || !this.translating()) continue
        if (this.openGesture().closed) continue
        this.scheduleEmit()
      }
    }))
  }

  /** One of the column's own placements of the handle: kept in this tab when the handle is local. */
  private place(write: () => void) {
    if (this.options.local) this.editor.store.mergeRemoteChanges(write)
    else write()
  }

  private writeMeta(x: number, y: number) {
    const handle = this.editor.getShape(this.options.id)
    if (!handle) return
    this.place(() => this.editor.updateShape({ id: handle.id, type: handle.type, meta: { ...handle.meta, ...this.options.meta({ x, y, w: 1, h: COLUMN_HANDLE_HEIGHT }) } }))
  }

  /** Move the handle, on its page, without it counting as a drag. */
  moveTo(x: number, y: number) {
    const handle = this.editor.getShape(this.options.id)
    if (!handle) return
    this.pos = { x, y }
    if (!isPageId(handle.parentId)) this.toPage()
    this.place(() => this.editor.updateShape({ id: handle.id, type: handle.type, x, y, meta: { ...handle.meta, ...this.options.meta({ x, y, w: 1, h: COLUMN_HANDLE_HEIGHT }) } }))
  }

  moveBy(dx: number, dy: number) {
    const handle = this.editor.getShape(this.options.id)
    if (!handle) return
    const at = this.pagePoint(handle)
    this.moveTo(at.x + dx, at.y + dy)
  }

  /** Stop following drags and leave the shape for a successor to take over. */
  detach() {
    this.destroyed = true
    this.stops.forEach(stop => stop())
    this.stops = []
  }

  destroy() {
    this.destroyed = true
    this.stops.forEach(stop => stop())
    this.stops = []
    const handle = this.editor.getShape(this.options.id)
    if (handle) {
      if (handle.isLocked) this.editor.updateShape({ id: handle.id, type: handle.type, isLocked: false })
      this.editor.deleteShapes([handle.id])
    }
  }
}
