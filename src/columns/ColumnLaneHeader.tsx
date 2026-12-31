/**
 * ColumnLaneHeader — quiet canvas-anchored tab strip over each open side-column lane.
 *
 * Anchored horizontally to each lane's screen X and pinned near the top of the
 * viewport so vertical scrolling through a long paper never moves it (0px
 * vertical shift). When a single Lean column rests in Lane 0, no lanes are
 * passed and nothing renders — keeping untouched papers visually unchanged.
 *
 * Interactions:
 * - Click an inactive tab to switch to it in place (0ms, zero camera pan).
 * - Click a Version tab (when 2+ Version columns exist) to target the History slider.
 * - Drag a tab horizontally (>56px) out of a stacked lane to detach it side by side,
 *   or drop onto another lane's header to re-stack it there.
 * - Click the quiet split/stack button (`◫` / `⇥`) for one-tap tablet/desktop tiling.
 * - Click `+` to add a new Version column, Edits, or Lean without mutating existing tabs.
 */
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { useValue, type Editor } from 'tldraw'
import { tagsOf, type VersionHistory } from '../historyVersions'
import { getVisiblePaperLeanSections } from '../paperLeanVisibility'
import { EditsMarksSwitch } from './EditsMarks'
import type { EditsNavigationHandle, SideColumnLaneSpec, SideColumnMode, SideColumnSpec } from './types'
import './ColumnLaneHeader.css'

const DETACH_DRAG_PX = 56
const CLICK_SLOP_PX = 6

export interface ColumnLaneHeaderProps {
  editor: Editor
  lanes: SideColumnLaneSpec[]
  history: VersionHistory | null
  selectedVersionColumnId: string | null
  versionColumnCount: number
  hasLean: boolean
  leanVisible: boolean
  editsOpen: boolean
  editsNav?: EditsNavigationHandle | null
  onActivateColumn: (columnId: string) => void
  onSelectVersionColumn: (columnId: string) => void
  onCloseColumn: (columnId: string) => void
  onDetachColumn: (columnId: string, options?: { insertBefore?: boolean }) => void
  onAttachColumn: (columnId: string, targetLaneId: string) => void
  onAddColumn: (mode: SideColumnMode, laneId: string) => void
}

function columnLabel(column: SideColumnSpec, history: VersionHistory | null): { text: string; title: string; mono?: boolean } {
  if (column.mode === 'edits') return { text: 'Edits', title: 'Passage edits beside the paper' }
  if (column.mode === 'lean') return { text: 'Lean', title: 'Paper ⇄ Lean column' }
  const hash7 = column.version?.hash?.slice(0, 7) ?? 'version'
  const tags = tagsOf(history, column.version?.hash)
  // By the name it was asked for, which can be a tag Git gives no note to.
  const names = [...new Set([...(column.version?.calledAs ? [column.version.calledAs] : []), ...tags.map(tag => tag.name)])]
  if (names.length) {
    return {
      text: `${names[0]} · ${hash7}`,
      title: `Version ${names.join(', ')} (${hash7})`,
    }
  }
  return { text: hash7, title: `Version ${hash7}`, mono: true }
}

interface DragState {
  columnId: string
  sourceLaneId: string
  sourceLaneSize: number
  label: string
  pointerId: number
  startX: number
  startY: number
  currentX: number
  currentY: number
  dragging: boolean
  hoverLaneId: string | null
  detachSide: 'left' | 'right' | null
}

export function ColumnLaneHeader({
  editor,
  lanes,
  history,
  selectedVersionColumnId,
  versionColumnCount,
  hasLean,
  leanVisible,
  editsOpen,
  editsNav,
  onActivateColumn,
  onSelectVersionColumn,
  onCloseColumn,
  onDetachColumn,
  onAttachColumn,
  onAddColumn,
}: ColumnLaneHeaderProps) {
  const [menuLaneId, setMenuLaneId] = useState<string | null>(null)
  const [drag, setDrag] = useState<DragState | null>(null)
  const dragRef = useRef<DragState | null>(null)
  dragRef.current = drag
  const suppressClickRef = useRef(false)
  const menuRef = useRef<HTMLDivElement | null>(null)

  // Track horizontal camera pan/zoom only (intentionally omitting cam.y so
  // vertical scrolling never re-renders or shifts the lane headers).
  const horizontal = useValue('column-lane-header-horizontal', () => {
    const cam = editor.getCamera()
    const screen = editor.getViewportScreenBounds()
    const leanSections = getVisiblePaperLeanSections(editor)
    const leanBounds = leanSections.length ? editor.getShapePageBounds(leanSections[0].shapeId) : null
    return {
      camX: Math.round(cam.x * 100) / 100,
      zoom: Math.round(cam.z * 1000) / 1000,
      screenX: Math.round(screen.x),
      screenW: Math.round(screen.w),
      leanMinX: leanBounds ? Math.round(leanBounds.minX) : null,
    }
  }, [editor])

  // Close the `+` popover on outside pointer press or Escape.
  useEffect(() => {
    if (!menuLaneId) return
    const onDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (target && menuRef.current?.contains(target)) return
      if (target?.closest('[data-lane-add-trigger]')) return
      setMenuLaneId(null)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuLaneId(null)
    }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [menuLaneId])

  // Clear popover if its lane vanished.
  useEffect(() => {
    if (menuLaneId && !lanes.some(lane => lane.id === menuLaneId)) setMenuLaneId(null)
  }, [lanes, menuLaneId])

  if (!lanes.length) return null

  const pageToScreenX = (pageX: number) => horizontal.screenX + (pageX + horizontal.camX) * horizontal.zoom
  const vw = horizontal.screenW || (typeof window !== 'undefined' ? window.innerWidth : 1200)
  const narrow = vw < 640
  const leftMargin = narrow ? 76 : 88
  const rightMargin = 56

  const findHoveredLane = (clientX: number, clientY: number, sourceLaneId: string): string | null => {
    const els = typeof document !== 'undefined' ? document.elementsFromPoint(clientX, clientY) : []
    for (const el of els) {
      const header = el.closest<HTMLElement>('[data-lane-header-id]')
      const id = header?.dataset.laneHeaderId
      if (id && id !== sourceLaneId) return id
    }
    return null
  }

  const startTabDrag = (
    event: ReactPointerEvent<HTMLButtonElement>,
    column: SideColumnSpec,
    lane: SideColumnLaneSpec,
    label: string,
  ) => {
    if (event.button !== 0 || !event.isPrimary) return
    event.stopPropagation()
    const target = event.currentTarget
    const pointerId = event.pointerId
    const initial: DragState = {
      columnId: column.id,
      sourceLaneId: lane.id,
      sourceLaneSize: lane.columns.length,
      label,
      pointerId,
      startX: event.clientX,
      startY: event.clientY,
      currentX: event.clientX,
      currentY: event.clientY,
      dragging: false,
      hoverLaneId: null,
      detachSide: null,
    }
    dragRef.current = initial

    const onMove = (ev: PointerEvent) => {
      const cur = dragRef.current
      if (!cur || ev.pointerId !== pointerId) return
      const dx = ev.clientX - cur.startX
      const dy = ev.clientY - cur.startY
      const dist = Math.hypot(dx, dy)
      const activeDrag = cur.dragging || (dist > CLICK_SLOP_PX && (cur.sourceLaneSize > 1 || lanes.length > 1))
      if (!activeDrag) return
      if (!cur.dragging) {
        try { target.setPointerCapture(pointerId) } catch { /* already released */ }
        setMenuLaneId(null)
      }
      const hoverLaneId = findHoveredLane(ev.clientX, ev.clientY, cur.sourceLaneId)
      const detachSide: 'left' | 'right' | null = !hoverLaneId && cur.sourceLaneSize > 1 && Math.abs(dx) >= DETACH_DRAG_PX
        ? (dx < 0 ? 'left' : 'right')
        : null
      const next: DragState = {
        ...cur,
        currentX: ev.clientX,
        currentY: ev.clientY,
        dragging: true,
        hoverLaneId,
        detachSide,
      }
      dragRef.current = next
      setDrag(next)
    }

    const finish = (ev: PointerEvent, commit: boolean) => {
      const cur = dragRef.current
      if (!cur || ev.pointerId !== pointerId) return
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
      try { target.releasePointerCapture(pointerId) } catch { /* already released */ }
      dragRef.current = null
      setDrag(null)
      if (!cur.dragging) return
      suppressClickRef.current = true
      setTimeout(() => { suppressClickRef.current = false }, 0)
      if (!commit) return
      if (cur.hoverLaneId) {
        onAttachColumn(cur.columnId, cur.hoverLaneId)
      } else if (cur.detachSide) {
        onDetachColumn(cur.columnId, { insertBefore: cur.detachSide === 'left' })
      }
    }

    const onUp = (ev: PointerEvent) => finish(ev, true)
    const onCancel = (ev: PointerEvent) => finish(ev, false)
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
  }

  return (
    <>
      {lanes.map(lane => {
        const activeCol = lane.columns.find(col => col.id === lane.activeColumnId) ?? lane.columns[0]
        const lanePageX = activeCol?.mode === 'lean' && horizontal.leanMinX !== null ? horizontal.leanMinX : lane.x
        const rawLeft = pageToScreenX(lanePageX)
        const laneWidthPx = lane.width * horizontal.zoom
        const rawRight = rawLeft + laneWidthPx
        // Hide the lane header when the entire lane is panned off screen.
        if (rawRight < 24 || rawLeft > vw - 24) return null

        const showEditsNav = activeCol?.mode === 'edits' && Boolean(editsNav && editsNav.count > 0)
        const minWidth = (narrow ? (showEditsNav ? 168 : 132) : (showEditsNav ? 200 : 168)) + (activeCol?.mode === 'edits' ? (narrow ? 72 : 190) : 0)
        const left = Math.max(leftMargin, Math.min(vw - rightMargin - minWidth, rawLeft))
        const maxWidth = Math.max(minWidth, Math.min(Math.max(laneWidthPx, 240), vw - left - rightMargin))
        const stacked = lane.columns.length > 1
        const canMerge = !stacked && lanes.length > 1
        const mergeTarget = canMerge ? (lanes[lane.index - 1] ?? lanes[lane.index + 1]) : null
        const dropTarget = drag?.dragging && drag.hoverLaneId === lane.id

        return (
          <div
            key={lane.id}
            className={`column-lane-header${dropTarget ? ' column-lane-header--drop' : ''}`}
            data-lane-header-id={lane.id}
            style={{ left, maxWidth }}
            role="tablist"
            aria-label={lanes.length > 1 ? `Side column lane ${lane.index + 1}` : 'Side columns'}
            onPointerDown={event => event.stopPropagation()}
            onWheel={event => event.stopPropagation()}
          >
            <div className="column-lane-header__tabs">
              {lane.columns.map(column => {
                const { text, title, mono } = columnLabel(column, history)
                const isSelectedVersion = column.mode === 'whole-version'
                  && versionColumnCount > 1
                  && column.id === selectedVersionColumnId
                const isBeingDragged = drag?.dragging && drag.columnId === column.id
                return (
                  <span
                    key={column.id}
                    className={`column-lane-tab${column.active ? ' active' : ''}${isBeingDragged ? ' dragging' : ''}`}
                    data-column-id={column.id}
                    data-column-mode={column.mode}
                    data-active={column.active ? 'true' : 'false'}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={column.active}
                      className={`column-lane-tab__btn${mono ? ' mono' : ''}`}
                      title={stacked ? `${title} — click to switch, drag sideways to open side by side` : title}
                      onPointerDown={event => startTabDrag(event, column, lane, text)}
                      onClick={() => {
                        if (suppressClickRef.current) return
                        if (column.mode === 'whole-version') onSelectVersionColumn(column.id)
                        else onActivateColumn(column.id)
                      }}
                    >
                      {isSelectedVersion && <span className="column-lane-tab__version-dot" aria-hidden="true" />}
                      <span className="column-lane-tab__label">{text}</span>
                    </button>
                    <button
                      type="button"
                      className="column-lane-tab__close"
                      aria-label={`Close ${text}`}
                      title={`Close ${text}`}
                      onPointerDown={event => event.stopPropagation()}
                      onClick={event => {
                        event.stopPropagation()
                        onCloseColumn(column.id)
                      }}
                    >×</button>
                  </span>
                )
              })}
            </div>

            {showEditsNav && editsNav && (() => {
              const pendingOnly = Boolean(editsNav.pendingCount && editsNav.totalCount && editsNav.pendingCount < editsNav.totalCount)
              const scopeText = pendingOnly
                ? `pending edit ${editsNav.currentIndex ?? 1} of ${editsNav.count} (${editsNav.totalCount} total)`
                : `edit ${editsNav.currentIndex ?? 1} of ${editsNav.count}`
              return (
                <div className="column-lane-nav" role="group" aria-label={pendingOnly ? 'Jump between pending edits' : 'Jump between edits'}>
                  <button
                    type="button"
                    className="column-lane-action"
                    aria-label={pendingOnly ? 'Previous pending edit' : 'Previous edit'}
                    title={pendingOnly ? 'Previous pending edit' : 'Previous edit passage'}
                    onPointerDown={event => event.stopPropagation()}
                    onClick={() => editsNav.step(-1)}
                  >‹</button>
                  <button
                    type="button"
                    className="column-lane-nav__count"
                    aria-label={`Jump to ${scopeText}`}
                    title={pendingOnly ? `${editsNav.count} pending edits (${editsNav.totalCount} total) — click to center` : 'Center on edit passage'}
                    onPointerDown={event => event.stopPropagation()}
                    onClick={() => editsNav.step(0)}
                  >{editsNav.currentIndex ?? 1}/{editsNav.count}</button>
                  <button
                    type="button"
                    className="column-lane-action"
                    aria-label={pendingOnly ? 'Next pending edit' : 'Next edit'}
                    title={pendingOnly ? 'Next pending edit' : 'Next edit passage'}
                    onPointerDown={event => event.stopPropagation()}
                    onClick={() => editsNav.step(1)}
                  >›</button>
                </div>
              )
            })()}

            {activeCol?.mode === 'edits' && <EditsMarksSwitch narrow={narrow} />}

            <div className="column-lane-header__actions">
              {stacked && activeCol && (
                <button
                  type="button"
                  className="column-lane-action"
                  aria-label="Detach column side by side"
                  title="Open this tab side by side in its own lane"
                  onPointerDown={event => event.stopPropagation()}
                  onClick={() => onDetachColumn(activeCol.id)}
                >◫</button>
              )}
              {canMerge && activeCol && mergeTarget && (
                <button
                  type="button"
                  className="column-lane-action"
                  aria-label="Stack column into adjacent lane"
                  title="Stack into adjacent lane"
                  onPointerDown={event => event.stopPropagation()}
                  onClick={() => onAttachColumn(activeCol.id, mergeTarget.id)}
                >⇥</button>
              )}
              <button
                type="button"
                className={`column-lane-action${menuLaneId === lane.id ? ' open' : ''}`}
                data-lane-add-trigger={lane.id}
                aria-label="Add column"
                aria-expanded={menuLaneId === lane.id}
                title="Add column to this lane"
                onPointerDown={event => event.stopPropagation()}
                onClick={() => setMenuLaneId(current => (current === lane.id ? null : lane.id))}
              >+</button>
            </div>

            {menuLaneId === lane.id && (
              <div
                ref={menuRef}
                className="column-lane-menu"
                role="menu"
                aria-label="Add column"
                onPointerDown={event => event.stopPropagation()}
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setMenuLaneId(null); onAddColumn('whole-version', lane.id) }}
                >Old version</button>
                {!editsOpen && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setMenuLaneId(null); onAddColumn('edits', lane.id) }}
                  >Edits</button>
                )}
                {hasLean && !leanVisible && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setMenuLaneId(null); onAddColumn('lean', lane.id) }}
                  >Lean</button>
                )}
              </div>
            )}
          </div>
        )
      })}

      {drag?.dragging && (
        <>
          <div
            className="column-lane-drag-ghost"
            style={{ left: drag.currentX + 10, top: drag.currentY - 12 }}
          >
            {drag.label}
            {drag.hoverLaneId ? ' · stack' : drag.detachSide ? ' · side by side' : ''}
          </div>
          {drag.detachSide && (
            <div
              className="column-lane-drop-guide"
              style={{ left: Math.max(12, Math.min(vw - 12, drag.currentX)) }}
            />
          )}
        </>
      )}
    </>
  )
}
