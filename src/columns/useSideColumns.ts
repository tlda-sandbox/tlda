/**
 * useSideColumns — first-class side-column lane manager for History, Edits, and Lean.
 *
 * Owns lane/tab state, Lean local visibility coordination (`stackedHidden` and
 * detached `laneX`), `__tlda_compare_refs__`, and URL/chat entry points.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ShadowVersion } from '../historyStore'
import {
  hasActivePaperLean,
  isPaperLeanVisible,
  registerPaperLeanActivator,
  setPaperLeanLaneX,
  setPaperLeanStackedHidden,
  setPaperLeanVisible,
  subscribePaperLeanVisibility,
} from '../paperLeanVisibility'
import { requestOpenEditsSlot } from './openEditsSlot'
import { editsSlot } from './returnedNote'
import { reportUiError } from '../lib/reportUiError'
import { keptColumns } from './keptColumns'
import {
  activateColumnById,
  attachColumnToLane,
  closeColumnById,
  createInitialSideColumnsState,
  detachColumnById,
  dragColumnInState,
  LEAN_COLUMN_ID,
  openEditsColumnInState,
  openLeanColumnInState,
  openVersionColumn,
  resolveSideColumnLanes,
  syncLeanPresence,
  updateSlotById,
  type ColumnSlot,
  type LayoutGeometry,
  type ReturnPage,
  type SideColumnsState,
} from './sideColumnsModel'
import type { SideColumnMode } from './types'

export interface UseSideColumnsOptions {
  projectName: string
  geometry: LayoutGeometry
  defaultVersion: ShadowVersion | null
}

export function useSideColumns({ projectName, geometry, defaultVersion }: UseSideColumnsOptions) {
  const [rawState, setRawState] = useState(() => keptColumns(projectName)?.state ?? createInitialSideColumnsState())
  const hasLean = useSyncExternalStore(subscribePaperLeanVisibility, () => hasActivePaperLean(projectName))
  const leanVisible = useSyncExternalStore(subscribePaperLeanVisibility, () => isPaperLeanVisible(projectName))
  const lean = useMemo(() => ({ hasLean, leanVisible }), [hasLean, leanVisible])
  const leanRef = useRef(lean)
  leanRef.current = lean

  const state = useMemo(() => syncLeanPresence(rawState, lean), [rawState, lean])
  const stateRef = useRef<SideColumnsState>(state)
  stateRef.current = state
  useEffect(() => {
    if (state !== rawState) setRawState(state)
  }, [state, rawState])

  const commit = useCallback((run: (current: SideColumnsState) => SideColumnsState) => {
    const synced = syncLeanPresence(stateRef.current, leanRef.current)
    const next = run(synced)
    stateRef.current = next
    setRawState(next)
    return next
  }, [])

  const resolved = useMemo(
    () => resolveSideColumnLanes(state, lean, geometry),
    [state, lean, geometry],
  )
  const resolvedRef = useRef(resolved)
  resolvedRef.current = resolved
  const geometryRef = useRef(geometry)
  geometryRef.current = geometry
  const defaultVersionRef = useRef(defaultVersion)
  defaultVersionRef.current = defaultVersion

  // Coordinate Lean's local canvas visibility and detached lane X without touching Yjs.
  useLayoutEffect(() => {
    if (!hasLean) return
    const stackedHidden = leanVisible && !resolved.leanActiveOnCanvas
    setPaperLeanStackedHidden(projectName, stackedHidden)
    setPaperLeanLaneX(projectName, resolved.leanLaneX)
  }, [projectName, hasLean, leanVisible, resolved.leanActiveOnCanvas, resolved.leanLaneX])

  useEffect(() => () => {
    setPaperLeanStackedHidden(projectName, false)
    setPaperLeanLaneX(projectName, null)
  }, [projectName])

  // Clicking a Lean link in the paper (or the Lean toggle pill while Lean is stacked behind)
  // activates the Lean tab cleanly back to the front of its lane.
  useEffect(() => {
    if (!hasLean) return
    return registerPaperLeanActivator(projectName, () => {
      commit(current => openLeanColumnInState(current))
    })
  }, [projectName, hasLean, commit])

  const slotsNow = useCallback(() => stateRef.current.slots, [])

  const openVersion = useCallback((
    version: ShadowVersion | null,
    options?: { returnPage?: ReturnPage; newColumn?: boolean; mirrored?: boolean; laneId?: string; detach?: boolean },
  ): string | undefined => {
    let createdId: string | undefined
    commit(current => {
      const next = openVersionColumn(current, version, leanRef.current, options)
      createdId = next.columnId
      return next.state
    })
    return createdId
  }, [commit])

  const openEdits = useCallback((slotId?: string | null, options?: { laneId?: string; detach?: boolean }): string => {
    let columnId = ''
    commit(current => {
      const next = openEditsColumnInState(current, leanRef.current, options)
      columnId = next.columnId
      return next.state
    })
    if (slotId?.startsWith('returned:')) {
      void editsSlot(projectName, slotId).then(slot => { if (slot) requestOpenEditsSlot(projectName, slot) })
        .catch(error => reportUiError({ surface: 'edits', action: 'open-returned-note', error, context: { project: projectName } }))
    } else if (slotId && slotId !== '1') requestOpenEditsSlot(projectName, slotId)
    return columnId
  }, [projectName, commit])

  const toggleEdits = useCallback(() => {
    commit(current => {
      const existing = current.slots.find(slot => slot.mode === 'edits')
      if (!existing) return openEditsColumnInState(current, leanRef.current).state
      const lane = current.lanes.find(l => l.id === existing.laneId)
      if (lane && lane.activeColumnId !== existing.id) {
        return activateColumnById(current, existing.id)
      }
      return closeColumnById(current, existing.id)
    })
  }, [commit])

  const addColumn = useCallback((
    mode: SideColumnMode,
    options?: { laneId?: string; detach?: boolean; version?: ShadowVersion | null },
  ): string | undefined => {
    if (mode === 'lean') {
      if (!leanRef.current.hasLean) return undefined
      setPaperLeanVisible(projectName, true)
      commit(current => openLeanColumnInState(current, options))
      return LEAN_COLUMN_ID
    }
    if (mode === 'edits') {
      return openEdits(null, options)
    }
    let createdId: string | undefined
    commit(current => {
      const existingVersion = current.slots.find(s => s.id === current.selectedVersionId && s.mode === 'whole-version')?.version
        ?? current.slots.find(s => s.mode === 'whole-version' && s.version)?.version
        ?? defaultVersionRef.current
      const chosen = options?.version ?? existingVersion
      if (!chosen) return current
      const next = openVersionColumn(current, chosen, leanRef.current, { ...options, newColumn: true })
      createdId = next.columnId
      return next.state
    })
    return createdId
  }, [projectName, openEdits, commit])

  const activateColumn = useCallback((columnId: string) => {
    commit(current => activateColumnById(current, columnId))
  }, [commit])

  const selectVersionColumn = useCallback((columnId: string) => {
    commit(current => activateColumnById(current, columnId))
  }, [commit])

  const detachColumn = useCallback((columnId: string, options?: { manualX?: number; insertBefore?: boolean }) => {
    commit(current => detachColumnById(current, columnId, options))
  }, [commit])

  const attachColumn = useCallback((columnId: string, targetLaneId: string) => {
    commit(current => attachColumnToLane(current, columnId, targetLaneId))
  }, [commit])

  const closeColumn = useCallback((columnId: string) => {
    const isLean = columnId === LEAN_COLUMN_ID || stateRef.current.slots.some(slot => slot.id === columnId && slot.mode === 'lean')
    if (isLean) setPaperLeanVisible(projectName, false)
    commit(current => closeColumnById(current, columnId))
  }, [projectName, commit])

  const updateSlot = useCallback((columnId: string, changes: Partial<ColumnSlot>) => {
    commit(current => updateSlotById(current, columnId, changes))
  }, [commit])

  const dragColumn = useCallback((columnId: string, nextX: number, nextY: number) => {
    const current = resolvedRef.current.columns.find(col => col.id === columnId)
    if (!current) return
    const lane = resolvedRef.current.lanes.find(item => item.id === current.laneId)
    const g = geometryRef.current
    const xOffset = !lane?.belowDeck && stateRef.current.selectedVersionId === columnId && current.mode === 'whole-version'
      ? g.columnXOffset
      : 0
    commit(prev => dragColumnInState(prev, columnId, nextX, nextY, current.x, xOffset))
  }, [commit])

  // Open version refs reported to chat context and Edits.
  const versionColumns = useMemo(
    () => resolved.columns.filter(col => col.mode === 'whole-version' && col.version),
    [resolved.columns],
  )
  const refKey = versionColumns.map(col => col.version!.hash.slice(0, 7)).join(',')
  const openVersionRefs = useMemo(() => (refKey ? refKey.split(',') : []), [refKey])
  useLayoutEffect(() => {
    const host = window as Window & { __tlda_compare_refs__?: string[]; __tlda_compare_ref__?: string | null }
    host.__tlda_compare_refs__ = openVersionRefs
    host.__tlda_compare_ref__ = openVersionRefs[0] ?? null
    return () => {
      host.__tlda_compare_refs__ = []
      host.__tlda_compare_ref__ = null
    }
  }, [openVersionRefs])

  const selectedVersionColumn = useMemo(
    () => versionColumns.find(col => col.id === state.selectedVersionId) ?? versionColumns[0] ?? null,
    [versionColumns, state.selectedVersionId],
  )
  const selectedVersionSlot = useMemo(
    () => (selectedVersionColumn ? state.slots.find(slot => slot.id === selectedVersionColumn.id) ?? null : null),
    [state.slots, selectedVersionColumn],
  )
  const anyVersionVisible = useMemo(
    () => versionColumns.some(col => col.active),
    [versionColumns],
  )
  const activeVersionColumn = useMemo(
    () => (selectedVersionColumn?.active ? selectedVersionColumn : versionColumns.find(col => col.active) ?? null),
    [selectedVersionColumn, versionColumns],
  )
  const activeVersionSlot = useMemo(
    () => (activeVersionColumn ? state.slots.find(slot => slot.id === activeVersionColumn.id) ?? null : null),
    [state.slots, activeVersionColumn],
  )

  const editsColumn = useMemo(
    () => resolved.columns.find(col => col.mode === 'edits') ?? null,
    [resolved.columns],
  )

  return {
    state,
    /** What is open now, before this renders again. */
    slotsNow,
    lanes: resolved.lanes,
    columns: resolved.columns,
    slots: state.slots,
    focusedId: state.focusedColumnId,
    hasLean,
    leanVisible,
    leanActiveOnCanvas: resolved.leanActiveOnCanvas,
    editsOpen: !!editsColumn,
    editsActive: !!editsColumn?.active,
    versionColumns,
    selectedVersionColumn,
    selectedVersionSlot,
    activeVersionColumn,
    activeVersionSlot,
    anyVersionVisible,
    openVersionRefs,
    openVersion,
    openEdits,
    toggleEdits,
    addColumn,
    activateColumn,
    selectVersionColumn,
    detachColumn,
    attachColumn,
    closeColumn,
    updateSlot,
    dragColumn,
  }
}
