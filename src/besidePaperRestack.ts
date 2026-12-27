import { createShapeId, react, type Editor, type TLShape, type TLShapeId } from 'tldraw'
import type { SvgPage } from './loaders/types'
import { BESIDE_PAPER_ROLE, besidePaperX, paperPageTop, stackBesidePaper } from './loaders/besidePaper'
import { ColumnHandle, COLUMN_HANDLE_HEIGHT, isColumnHandleDragging } from './hooks/columnHandle'
import { createPageColumnHandleSurfaceRequest, pageColumnHandleShapeMeta } from './wm/page-column-surface'
import { requestManagedSurface, type ManagedSurfaceOwner } from './wm/managed-surfaces'
import { isPaperLeanVisible, registerPaperLeanEditor, subscribePaperLeanVisibility } from './paperLeanVisibility'

// The paper's Lean sections, kept beside their pages. They grow to their
// content once they render; when one does, the sections below it move down so
// none overlaps the next, and each still starts level with its page where
// there is room. The set moves as one by the same handle as the history
// column (columnHandle.ts): up or down, or sideways on a strongly horizontal
// drag. Where it was put is remembered for the project, on this device.
//
// Each viewer places the column by their own offset, so its placement (the
// sections' places and the handle's) stays in this tab and is not synced: a
// placement synced from another viewer would put this column at theirs. A
// position that arrives from elsewhere is put back by this viewer's re-stack.

type Offset = { dx: number; dy: number }
const RAIL_GAP = 10
type RailSide = 'left' | 'right'
const offsetKey = (project: string) => `tlda-paper-lean-offset:${project}`

function readOffset(project: string): Offset {
  try {
    const value = JSON.parse(localStorage.getItem(offsetKey(project)) || 'null')
    if (Number.isFinite(value?.dx) && Number.isFinite(value?.dy)) return { dx: value.dx, dy: value.dy }
  } catch { /* none remembered */ }
  return { dx: 0, dy: 0 }
}

function writeOffset(project: string, offset: Offset) {
  try { localStorage.setItem(offsetKey(project), JSON.stringify(offset)) } catch { /* this visit only */ }
}

function isCompareColumnShape(shape: TLShape | undefined): boolean {
  return (shape?.meta as { managedKind?: string } | undefined)?.managedKind === 'page-column'
}

export function compareColumnRightEdge(editor: Editor): number | null {
  let maxRight: number | null = null
  for (const shape of editor.getCurrentPageShapes()) {
    if (!isCompareColumnShape(shape)) continue
    const w = (shape.props as { w?: number } | undefined)?.w ?? 0
    const right = shape.x + w
    if (Number.isFinite(right)) maxRight = maxRight === null ? right : Math.max(maxRight, right)
  }
  return maxRight
}

const watched = new WeakMap<Editor, { project: string; readingOffset: Offset; railSide: () => RailSide; stop: (successor?: boolean) => void }>()

export function getPaperLeanRailSide(editor: Editor): RailSide {
  return watched.get(editor)?.railSide() ?? 'left'
}

export const paperLeanHandleId = (project: string) => createShapeId(`paper-lean-handle-${project}`)

export function watchBesidePaper(
  editor: Editor, parts: SvgPage[], paper: SvgPage[], project: string,
  onOwner: (ready: (owner: ManagedSurfaceOwner) => void) => void | (() => void),
) {
  // A rebuild re-watches the column: the previous watch leaves its handle for
  // this one to take over, so a drag in progress is not cut off, and the
  // column stays where this reader's citations last brought it.
  const previous = watched.get(editor)
  const sections = parts.filter(part => part.tldaRole === BESIDE_PAPER_ROLE)
  const hasColumn = sections.length > 0 && paper.length > 0
  previous?.stop(hasColumn)
  if (!hasColumn) return
  const ids = sections.map(part => part.shapeId as TLShapeId)
  const tops = sections.map(part => paperPageTop(paper, part.paperPage))
  const start = paper[0].bounds.y
  const offset = readOffset(project)
  const readingOffset = previous?.project === project ? { ...previous.readingOffset } : { dx: 0, dy: 0 }
  const minimumX = () => besidePaperX(paper, { compareColumnRight: compareColumnRightEdge(editor) })
  const currentX = () => minimumX() + offset.dx + readingOffset.dx
  const currentY = () => start + offset.dy + readingOffset.dy

  let handle: ColumnHandle | null = null
  let disposed = false
  const handleId = paperLeanHandleId(project)
  const paperMidX = (Math.min(...paper.map(page => page.bounds.minX)) + Math.max(...paper.map(page => page.bounds.maxX))) / 2
  let columnWidth = Math.max(...sections.map(section => section.bounds.w))
  const sideAt = (x: number): RailSide => x + columnWidth / 2 < paperMidX ? 'right' : 'left'
  let railSide = previous?.project === project && isColumnHandleDragging(editor, handleId) ? previous.railSide() : sideAt(currentX())
  const railX = (x: number) => railSide === 'right' ? x + columnWidth + RAIL_GAP : x - RAIL_GAP

  // Local-only visibility & drag-rail hover styling: never mutates shared Yjs shapes.
  const styleEl = typeof window !== 'undefined' && window.document?.head
    ? (() => {
        const el = window.document.createElement('style')
        el.dataset.paperLeanVisibility = project
        window.document.head.appendChild(el)
        return el
      })()
    : null

  const applyLocalVisibility = () => {
    if (!styleEl || disposed) return
    if (!isPaperLeanVisible(project)) {
      const selectors = [...ids, handleId].map(id => `[data-shape-id="${CSS.escape(id)}"]:not(.annotation-viewer *)`).join(',\n')
      styleEl.textContent = `${selectors} {\n  visibility: hidden !important;\n  opacity: 0 !important;\n  pointer-events: none !important;\n}\n`
      return
    }
    // Give the line a touch target within the gutter. Otherwise the browser
    // redirects a press on the rail into the nearby iframe and cancels the drag.
    const rail = `[data-shape-id="${CSS.escape(handleId)}"]`
    styleEl.textContent = `
      ${rail} { cursor: grab; transition: opacity 0.15s ease; z-index: calc(var(--tlda-z-fleet-shape) - 1) !important; }
      ${rail}:hover { opacity: 0.78 !important; }
      ${rail}::before {
        content: "";
        position: absolute;
        inset: 0 -7px;
        pointer-events: auto;
        touch-action: none;
        cursor: pointer;
      }
    `
  }
  const unsubVisibility = subscribePaperLeanVisibility(applyLocalVisibility)
  applyLocalVisibility()

  // The bar is a fixed length, and a paper can run longer than it: a bar
  // centred on the paper's top ends partway down, and past that end there is
  // nothing to drag. So its middle stays level with where this viewer is
  // looking, and it is moved only once the view has gone a quarter of its
  // length away. It is this tab's alone (local), so following the view moves
  // nothing for anyone else.
  const handleMiddle = () => {
    const view = editor.getViewportPageBounds()
    return view.y + view.h / 2
  }
  const syncHandle = (x: number) => {
    const shape = editor.getShape(handleId)
    const targetX = railX(x)
    const targetY = handleMiddle() - COLUMN_HANDLE_HEIGHT / 2
    if (!shape || (Math.abs(shape.x - targetX) <= 0.5 && Math.abs(shape.y - targetY) <= COLUMN_HANDLE_HEIGHT / 4)) return
    // Never under a drag in progress: the drag is the pointer's, not the bar's place.
    if (editor.isIn('select.translating') && editor.getSelectedShapeIds().includes(handleId)) return
    // Until this viewer's identity is known there is no handle to follow
    // drags, but the bar the canvas already holds (where another viewer last
    // put it) is still put beside this viewer's column, in this tab only.
    if (handle) handle.moveTo(targetX, targetY)
    else editor.store.mergeRemoteChanges(() => editor.run(() => editor.updateShape({ id: shape.id, type: shape.type, x: targetX, y: targetY }), { history: 'ignore', ignoreShapeLock: true }))
  }

  const restack = () => {
    if (disposed) return
    const shapes = ids.map(id => editor.getShape(id))
    if (shapes.some(shape => !shape)) return
    const dy = offset.dy + readingOffset.dy
    const ys = stackBesidePaper(tops.map(top => top === null ? null : top + dy), shapes.map(shape => (shape!.props as { h: number }).h), currentY())
    const x = currentX()
    if (!isColumnHandleDragging(editor, handleId)) {
      columnWidth = Math.max(...shapes.map(shape => (shape!.props as { w: number }).w))
      railSide = sideAt(x)
    }
    const moves = shapes.flatMap((shape, i) => shape!.y === ys[i] && shape!.x === x ? [] : [{ id: shape!.id, type: shape!.type, x, y: ys[i] }])
    // Sync only sends user changes: applied as remote, these stay in this tab.
    editor.store.mergeRemoteChanges(() => {
      if (moves.length) editor.run(() => editor.updateShapes(moves), { history: 'ignore', ignoreShapeLock: true })
      syncHandle(x)
    })
  }

  const unregisterEditor = registerPaperLeanEditor(editor, project, sections, {
    minimumX,
    paperPage: (target, page) => paper.find((p, index) => (p.targetName || paper[0]?.targetName) === target && (p.pageInTarget ?? index + 1) === page),
    moveBy(dx, dy) {
      if (disposed || editor.getIsReadonly() || ids.some(id => !editor.getShape(id))) return false
      if (dx || dy) {
        readingOffset.dx += dx
        readingOffset.dy += dy
        restack()
      }
      return true
    },
  })

  let scheduled = false
  const scheduleRestack = () => {
    if (scheduled || disposed) return
    scheduled = true
    queueMicrotask(() => { scheduled = false; restack() })
  }

  const stops = [
    editor.store.sideEffects.registerAfterChangeHandler('shape', (before, after, source) => {
      const moved = before.x !== after.x || before.y !== after.y
      if (ids.includes(after.id)) {
        const prior = before.props as { w?: number; h?: number }
        const next = after.props as { w?: number; h?: number }
        if (prior.w !== next.w || prior.h !== next.h || (moved && source === 'remote')) scheduleRestack()
        return
      }
      // Another viewer's placement of the handle (this tab's own come back here
      // as remote too, and re-stack to where they already are).
      if (after.id === handleId) {
        if (moved && source === 'remote') scheduleRestack()
        return
      }
      if (isCompareColumnShape(after) && (before.x !== after.x || (before.props as { w?: number }).w !== (after.props as { w?: number }).w)) {
        scheduleRestack()
      }
    }),
    editor.store.sideEffects.registerAfterCreateHandler('shape', shape => {
      if (isCompareColumnShape(shape)) scheduleRestack()
    }),
    editor.store.sideEffects.registerAfterDeleteHandler('shape', shape => {
      if (isCompareColumnShape(shape)) scheduleRestack()
    }),
  ]

  const unsubIdentity = onOwner(owner => {
    if (disposed || handle) return
    const source = `paper-lean:${project}`
    handle = new ColumnHandle(editor, {
      id: handleId,
      opacity: 0.3,
      local: true,
      finishOnNativeRelease: true,
      meta: bounds => pageColumnHandleShapeMeta(requestManagedSurface(window, createPageColumnHandleSurfaceRequest({ columnKey: `paper-lean-${project}`, bounds, owner, source }))),
      onDrag: (dx, dy) => {
        offset.dx += dx
        offset.dy += dy
        writeOffset(project, offset)
        restack()
      },
    })
    handle.create(railX(currentX()), handleMiddle())
  })
  // Keep the bar level with the view as the reader moves down the paper.
  let followScheduled = false
  const stopFollow = react('paper-lean handle follows the view', () => {
    editor.getViewportPageBounds()
    if (followScheduled) return
    followScheduled = true
    queueMicrotask(() => {
      followScheduled = false
      if (disposed) return
      editor.store.mergeRemoteChanges(() => syncHandle(currentX()))
    })
  })

  // Disposing an editor ends its listeners without deleting a handle from the shared document.
  const detach = () => stop(true)
  const stop = (successor = false) => {
    if (disposed) return
    disposed = true
    editor.disposables.delete(detach)
    watched.delete(editor)
    unsubIdentity?.()
    stopFollow()
    stops.forEach(s => s())
    unsubVisibility()
    unregisterEditor()
    styleEl?.remove()
    if (successor) handle?.detach()
    else handle?.destroy()
  }
  watched.set(editor, { project, readingOffset, railSide: () => railSide, stop })
  editor.disposables.add(detach)
  restack()
  return stop
}
