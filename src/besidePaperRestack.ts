import { createShapeId, type Editor, type TLShape, type TLShapeId } from 'tldraw'
import type { SvgPage } from './loaders/types'
import { htmlIframeElements, onHtmlIframeLoaded } from './htmlIframeRegistry'
import { BESIDE_PAPER_ROLE, besidePaperX, paperPageTop, stackBesidePaper } from './loaders/besidePaper'
import { ColumnHandle, columnHandleTop, isColumnHandleDragging, RAIL_GAP } from './hooks/columnHandle'
import { isHiddenPageColumnShape } from './hooks/usePageColumn'
import { createPageColumnHandleSurfaceRequest, pageColumnHandleShapeMeta } from './wm/page-column-surface'
import { requestManagedSurface, type ManagedSurfaceOwner } from './wm/managed-surfaces'
import { jumpToPaperLeanEntry } from './paperLeanJump'
import { getPaperLeanLaneX, isPaperLeanShownOnCanvas, registerPaperLeanEditor, subscribePaperLeanVisibility } from './paperLeanVisibility'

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

export function isCompareColumnShape(shape: TLShape): boolean {
  if (isHiddenPageColumnShape(shape.id)) return false
  const kind = shape.meta?.managedKind
  return kind === 'page-column' || kind === 'edits-column' || typeof shape.meta?.sideColumnWidth === 'number'
}

export function compareColumnRightEdge(editor: Editor): number | null {
  let maxRight: number | null = null
  for (const shape of editor.getCurrentPageShapes()) {
    if (!isCompareColumnShape(shape)) continue
    // The handle reserves the column's width while its lazy pages are absent.
    const w = typeof shape.meta.sideColumnWidth === 'number'
      ? RAIL_GAP + shape.meta.sideColumnWidth
      : (shape.props as { w?: number } | undefined)?.w ?? 0
    const right = shape.x + w
    if (Number.isFinite(right)) maxRight = maxRight === null ? right : Math.max(maxRight, right)
  }
  return maxRight
}

const watched = new WeakMap<Editor, { project: string; readingOffset: Offset; railSide: () => RailSide; stop: (successor?: boolean) => void }>()

export function getPaperLeanRailSide(editor: Editor): RailSide {
  return watched.get(editor)?.railSide() ?? 'left'
}

/** How far down the page its element is, read from the page's own frame. */
const anchorTopInFrame = (editor: Editor) => (page: SvgPage, anchor: string) => {
  const frame = htmlIframeElements.get(page.shapeId)
  const shape = editor.getShape(page.shapeId as TLShapeId)
  const element = frame?.contentDocument?.getElementById(anchor)
  if (!frame || !shape || !element || !element.getClientRects().length) return null
  // The frame is laid out at the shape's width, whatever the zoom.
  const { scrollY, innerWidth } = frame.contentWindow!
  return (element.getBoundingClientRect().top + scrollY) * ((shape.props as { w: number }).w / innerWidth)
}

/** Says when something in these pages may have moved: their frame was loaded, also again after a build, or their text has another height.
 * `toLean` is asked first when a claim's own "(Lean)" is pressed, and says whether it went there. */
function watchAnchors(pages: SvgPage[], moved: () => void, toLean: (page: SvgPage, claim: Element) => boolean): () => void {
  const sizes = new ResizeObserver(moved)
  const seen = new Map<string, Window>()
  const pressed = (event: MouseEvent) => {
    const link = (event.target as Element | null)?.closest?.('a[href^="#"]')
    if (!link || event.button || event.metaKey || event.ctrlKey || !/^\(?Lean\)?$/.test(link.textContent?.trim() ?? '')) return
    const page = pages.find(({ shapeId }) => seen.get(shapeId) === event.currentTarget)
    const claim = link.closest('[id]:not(a)')
    if (!page || !claim || !toLean(page, claim)) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  const look = (frame?: HTMLIFrameElement) => {
    const page = frame && pages.find(({ shapeId }) => htmlIframeElements.get(shapeId) === frame)
    if (!page || !frame.contentDocument?.body) return
    const view = frame.contentWindow!
    seen.set(page.shapeId, view)
    // Before the page's own, which goes to the box at the end of it.
    view.addEventListener('click', pressed, true)
    sizes.observe(frame.contentDocument.body)
    moved()
  }
  for (const page of pages) look(htmlIframeElements.get(page.shapeId))
  const stop = onHtmlIframeLoaded((shapeId, frame) => { if (pages.some(page => page.shapeId === shapeId)) look(frame) })
  return () => { stop(); sizes.disconnect(); for (const view of seen.values()) view.removeEventListener('click', pressed, true) }
}

export const paperLeanHandleId = (project: string) => createShapeId(`paper-lean-handle-${project}`)

/** Another page is open now: this tab stops following the column, which stays on its own page for whoever reads that. */
export function leaveBesidePaper(editor: Editor) {
  watched.get(editor)?.stop(true)
}

export function watchBesidePaper(
  editor: Editor, parts: SvgPage[], paper: SvgPage[], project: string,
  onOwner: (ready: (owner: ManagedSurfaceOwner) => void) => void | (() => void),
  // Each chapter of a project has a handle of its own, on its own page of the canvas.
  handleKey = project,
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
  const pageTops = sections.map(part => paperPageTop(paper, part.paperPage))
  // Level with a claim in the page, wherever that is now: an opened box moves it.
  const anchored = sections.some(part => part.paperPage?.anchor)
  const sectionTops = () => anchored ? sections.map(part => paperPageTop(paper, part.paperPage, anchorTopInFrame(editor))) : pageTops
  const start = paper[0].bounds.y
  const offset = readOffset(project)
  const readingOffset = previous?.project === project ? { ...previous.readingOffset } : { dx: 0, dy: 0 }
  const minimumX = () => {
    const laneX = getPaperLeanLaneX(project)
    if (laneX !== null && Number.isFinite(laneX)) return laneX
    return besidePaperX(paper, { compareColumnRight: compareColumnRightEdge(editor) })
  }
  const currentX = () => minimumX() + offset.dx + readingOffset.dx
  const currentY = () => start + offset.dy + readingOffset.dy

  let handle: ColumnHandle | null = null
  let disposed = false
  const handleId = paperLeanHandleId(handleKey)
  const paperMidX = (Math.min(...paper.map(page => page.bounds.minX)) + Math.max(...paper.map(page => page.bounds.maxX))) / 2
  let columnWidth = Math.max(...sections.map(section => section.bounds.w))
  const sideAt = (x: number): RailSide => x + columnWidth / 2 < paperMidX ? 'right' : 'left'
  let railSide = previous?.project === project && isColumnHandleDragging(editor, handleId) ? previous.railSide() : sideAt(currentX())
  const railX = (x: number) => railSide === 'right' ? x + columnWidth + RAIL_GAP : x - RAIL_GAP

  // Local-only visibility: never mutates shared Yjs shapes.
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
    const selectors = [...ids, handleId].map(id => `[data-shape-id="${CSS.escape(id)}"]:not(.annotation-viewer *)`).join(',\n')
    styleEl.textContent = isPaperLeanShownOnCanvas(project) ? '' : `${selectors} {\n  visibility: hidden !important;\n  opacity: 0 !important;\n  pointer-events: none !important;\n}\n`
  }
  applyLocalVisibility()

  const syncHandle = (x: number) => {
    if (handle) { handle.moveTo(railX(x)); return }
    // Until this viewer's identity is known there is no handle to follow
    // drags, but the bar the canvas already holds (where another viewer last
    // put it) is still put beside this viewer's column, in this tab only.
    const shape = editor.getShape(handleId)
    if (shape && Math.abs(shape.x - railX(x)) > 0.5) editor.run(() => editor.updateShape({ id: shape.id, type: shape.type, x: railX(x), y: columnHandleTop(editor) }), { history: 'ignore', ignoreShapeLock: true })
  }

  const restack = () => {
    if (disposed) return
    const shapes = ids.map(id => editor.getShape(id))
    if (shapes.some(shape => !shape)) return
    const dy = offset.dy + readingOffset.dy
    const ys = stackBesidePaper(sectionTops().map(top => top === null ? null : top + dy), shapes.map(shape => (shape!.props as { h: number }).h), currentY())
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
  const unsubVisibility = subscribePaperLeanVisibility(() => {
    applyLocalVisibility()
    scheduleRestack()
  })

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
      meta: bounds => pageColumnHandleShapeMeta(requestManagedSurface(window, createPageColumnHandleSurfaceRequest({ columnKey: `paper-lean-${handleKey}`, bounds, owner, source }))),
      onDrag: (dx, dy) => {
        offset.dx += dx
        offset.dy += dy
        writeOffset(project, offset)
        restack()
      },
    })
    handle.create(railX(currentX()))
  })
  // Disposing an editor ends its listeners without deleting a handle from the shared document.
  const detach = () => stop(true)
  const stop = (successor = false) => {
    if (disposed) return
    disposed = true
    editor.disposables.delete(detach)
    watched.delete(editor)
    unsubIdentity?.()
    stops.forEach(s => s())
    unsubVisibility()
    unregisterEditor()
    styleEl?.remove()
    if (successor) handle?.detach()
    else handle?.destroy()
  }
  watched.set(editor, { project, readingOffset, railSide: () => railSide, stop })
  editor.disposables.add(detach)
  if (anchored) stops.push(watchAnchors(paper.filter(page => sections.some(part => part.paperPage?.file === page.file)), scheduleRestack, (page, claim) => {
    const label = claim.id, target = sections.find(part => part.paperPage?.anchor === label)?.paperPage?.target
    if (!target || !isPaperLeanShownOnCanvas(project)) return false
    void jumpToPaperLeanEntry(editor, { target, label, paperShapeId: page.shapeId as TLShapeId, paperOffsetY: anchorTopInFrame(editor)(page, label) ?? 0 })
    return true
  }))
  restack()
  return stop
}
