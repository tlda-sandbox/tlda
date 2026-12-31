/**
 * Pure state model for stackable, detachable side-by-side canvas columns.
 *
 * Columns (`whole-version`, `edits`, `lean`) are organized into spatial lanes
 * beside the paper. By default, opening a column stacks it as the active tab in
 * the primary beside-paper lane (Lane 0) so laptop and tablet viewports stay
 * compact and right-margin panels stay still. Any column can be detached into a
 * side-by-side tiled lane (or dragged back onto another lane to re-stack).
 *
 * Multiple `whole-version` columns can stay open at once; `selectedVersionId`
 * tracks which one the History scrubber controls.
 */
import type { TLShapeId } from 'tldraw'
import type { ShadowVersion } from '../historyStore'
import type { SideColumnLaneSpec, SideColumnMode, SideColumnSpec } from './types'

export const PRIMARY_LANE_ID = 'lane-0'
export const LEAN_COLUMN_ID = 'lean'
export const SIDE_COLUMN_GAP = 48

export type ReturnPage = {
  project: string
  target: string
  page: number
  finish: (id: TLShapeId | null) => void
}

export interface ColumnStatus {
  y: number
  deckX: number | null
  loading: boolean
  /** Its layout is known and its first pages are on their way. */
  coming?: boolean
  error: string | null
}

export interface ColumnSlot {
  id: string
  mode: SideColumnMode
  laneId: string
  version?: ShadowVersion | null
  manualY?: number
  alignCounter?: number
  taggedOnly?: boolean
  returnPage?: ReturnPage
  status?: ColumnStatus
  /** Somebody else's version, shown because the cameras are linked. */
  mirrored?: boolean
}

export interface ColumnLane {
  id: string
  manualX?: number
  activeColumnId: string
}

export interface SideColumnsState {
  lanes: ColumnLane[]
  slots: ColumnSlot[]
  focusedColumnId: string | null
  selectedVersionId: string | null
  nextColumnSeq: number
  nextLaneSeq: number
}

export interface LeanContext {
  hasLean: boolean
  leanVisible: boolean
}

export interface LayoutGeometry {
  firstX: number
  width: number
  isDeck: boolean
  deckX: number
  deckYOffset: number
  columnXOffset: number
}

export function createInitialSideColumnsState(): SideColumnsState {
  return {
    lanes: [],
    slots: [],
    focusedColumnId: null,
    selectedVersionId: null,
    nextColumnSeq: 0,
    nextLaneSeq: 0,
  }
}

/** Drop empty lanes, normalize active tabs, and return to resting empty state when only implicit Lean remains. */
function normalize(state: SideColumnsState): SideColumnsState {
  const slotIds = new Set(state.slots.map(slot => slot.id))
  const byLane = new Map<string, ColumnSlot[]>()
  for (const slot of state.slots) {
    const list = byLane.get(slot.laneId) ?? []
    list.push(slot)
    byLane.set(slot.laneId, list)
  }
  let lanes = state.lanes
    .filter(lane => (byLane.get(lane.id)?.length ?? 0) > 0)
    .map(lane => {
      const members = byLane.get(lane.id)!
      const activeColumnId = members.some(m => m.id === lane.activeColumnId) ? lane.activeColumnId : members[0].id
      return activeColumnId === lane.activeColumnId ? lane : { ...lane, activeColumnId }
    })

  // Any slot whose lane vanished joins the first lane (or recreates Lane 0).
  const validLaneIds = new Set(lanes.map(lane => lane.id))
  let slots = state.slots
  const orphans = slots.filter(slot => !validLaneIds.has(slot.laneId))
  if (orphans.length > 0) {
    const fallbackLaneId = lanes[0]?.id ?? PRIMARY_LANE_ID
    if (!validLaneIds.has(fallbackLaneId)) {
      lanes = [{ id: fallbackLaneId, activeColumnId: orphans[0].id }, ...lanes]
    }
    slots = slots.map(slot => (validLaneIds.has(slot.laneId) ? slot : { ...slot, laneId: fallbackLaneId }))
  }

  // When only Lean remains in a single lane with no manual lane X override,
  // collapse back to the quiet resting state so untouched Lean papers keep zero header chrome.
  if (slots.length === 1 && slots[0].mode === 'lean' && lanes.length === 1 && lanes[0].manualX === undefined) {
    return {
      ...state,
      lanes: [],
      slots: [],
      focusedColumnId: null,
      selectedVersionId: null,
    }
  }

  const activeByLane = new Map(lanes.map(lane => [lane.id, lane.activeColumnId]))
  const focusedColumnId = state.focusedColumnId && slotIds.has(state.focusedColumnId)
    ? state.focusedColumnId
    : lanes[0]?.activeColumnId ?? null

  const versionSlots = slots.filter(slot => slot.mode === 'whole-version')
  const selectedVersionId = state.selectedVersionId && versionSlots.some(s => s.id === state.selectedVersionId)
    ? state.selectedVersionId
    : versionSlots.find(s => activeByLane.get(s.laneId) === s.id)?.id ?? versionSlots[0]?.id ?? null

  return { ...state, lanes, slots, focusedColumnId, selectedVersionId }
}

/** Ensure an already-visible Lean column joins Lane 0 as a stackable tab when another column opens. */
function materializeLeanIfNeeded(state: SideColumnsState, lean: LeanContext): SideColumnsState {
  if (!lean.hasLean || !lean.leanVisible) return state
  if (state.slots.some(slot => slot.mode === 'lean')) return state
  const laneId = state.lanes[0]?.id ?? PRIMARY_LANE_ID
  const leanSlot: ColumnSlot = { id: LEAN_COLUMN_ID, mode: 'lean', laneId }
  const lanes = state.lanes.length > 0
    ? state.lanes
    : [{ id: laneId, activeColumnId: LEAN_COLUMN_ID }]
  return { ...state, lanes, slots: [leanSlot, ...state.slots] }
}

/** Reconcile state when Lean becomes unavailable or explicitly hidden by the user. */
export function syncLeanPresence(state: SideColumnsState, lean: LeanContext): SideColumnsState {
  const hasLeanSlot = state.slots.some(slot => slot.mode === 'lean')
  if (hasLeanSlot && (!lean.hasLean || !lean.leanVisible)) {
    return normalize({
      ...state,
      slots: state.slots.filter(slot => slot.mode !== 'lean'),
    })
  }
  if (!hasLeanSlot && lean.hasLean && lean.leanVisible && state.slots.length > 0) {
    // Lean appeared (or was re-shown via its toggle pill) while other columns were open:
    // add it to Lane 0 without stealing focus from an already-open explicit column.
    return materializeLeanIfNeeded(state, lean)
  }
  return state
}

export function openVersionColumn(
  rawState: SideColumnsState,
  version: ShadowVersion | null,
  lean: LeanContext,
  options: {
    returnPage?: ReturnPage
    newColumn?: boolean
    mirrored?: boolean
    laneId?: string
    detach?: boolean
  } = {},
): { state: SideColumnsState; columnId?: string } {
  if (!version) {
    if (!rawState.selectedVersionId) return { state: rawState }
    return { state: closeColumnById(rawState, rawState.selectedVersionId) }
  }

  let state = materializeLeanIfNeeded(rawState, lean)

  if (!options.newColumn) {
    const activeByLane = new Map(state.lanes.map(lane => [lane.id, lane.activeColumnId]))
    const selected = state.selectedVersionId
      ? state.slots.find(slot => slot.id === state.selectedVersionId && slot.mode === 'whole-version')
      : undefined
    const target = (selected && activeByLane.get(selected.laneId) === selected.id ? selected : undefined)
      ?? state.slots.find(slot => slot.mode === 'whole-version' && slot.version?.hash === version.hash)
      ?? selected

    if (target) {
      const sameHash = target.version?.hash === version.hash
      const slots = state.slots.map(slot => slot.id === target.id
        ? { ...slot, version, returnPage: options.returnPage, status: sameHash ? slot.status : undefined }
        : slot)
      const lanes = state.lanes.map(lane => lane.id === target.laneId ? { ...lane, activeColumnId: target.id } : lane)
      return {
        state: normalize({ ...state, lanes, slots, focusedColumnId: target.id, selectedVersionId: target.id }),
        columnId: target.id,
      }
    }
  }

  const nextColumnSeq = state.nextColumnSeq + 1
  const id = String(nextColumnSeq)
  let nextLaneSeq = state.nextLaneSeq
  let lanes = state.lanes
  let laneId = options.laneId && lanes.some(l => l.id === options.laneId) ? options.laneId : lanes[0]?.id

  if (options.detach || !laneId) {
    laneId = lanes.length === 0 ? PRIMARY_LANE_ID : `lane-${++nextLaneSeq}`
    lanes = [...lanes, { id: laneId, activeColumnId: id }]
  } else {
    lanes = lanes.map(lane => lane.id === laneId ? { ...lane, activeColumnId: id } : lane)
  }

  const slot: ColumnSlot = { id, mode: 'whole-version', laneId, version, returnPage: options.returnPage, ...(options.mirrored ? { mirrored: true } : {}) }
  state = normalize({
    ...state,
    lanes,
    slots: [...state.slots, slot],
    focusedColumnId: id,
    selectedVersionId: id,
    nextColumnSeq,
    nextLaneSeq,
  })
  return { state, columnId: id }
}

export function openEditsColumnInState(
  rawState: SideColumnsState,
  lean: LeanContext,
  options: { laneId?: string; detach?: boolean } = {},
): { state: SideColumnsState; columnId: string } {
  const existing = rawState.slots.find(slot => slot.mode === 'edits')
  if (existing) {
    const targetLaneId = options.laneId && rawState.lanes.some(l => l.id === options.laneId) ? options.laneId : existing.laneId
    const slots = targetLaneId === existing.laneId
      ? rawState.slots
      : rawState.slots.map(slot => slot.id === existing.id ? { ...slot, laneId: targetLaneId } : slot)
    const lanes = rawState.lanes.map(lane => lane.id === targetLaneId ? { ...lane, activeColumnId: existing.id } : lane)
    return {
      state: normalize({ ...rawState, lanes, slots, focusedColumnId: existing.id }),
      columnId: existing.id,
    }
  }

  let state = materializeLeanIfNeeded(rawState, lean)
  const nextColumnSeq = state.nextColumnSeq + 1
  const id = String(nextColumnSeq)
  let nextLaneSeq = state.nextLaneSeq
  let lanes = state.lanes
  let laneId = options.laneId && lanes.some(l => l.id === options.laneId) ? options.laneId : lanes[0]?.id

  if (options.detach || !laneId) {
    laneId = lanes.length === 0 ? PRIMARY_LANE_ID : `lane-${++nextLaneSeq}`
    lanes = [...lanes, { id: laneId, activeColumnId: id }]
  } else {
    lanes = lanes.map(lane => lane.id === laneId ? { ...lane, activeColumnId: id } : lane)
  }

  const slot: ColumnSlot = { id, mode: 'edits', laneId }
  state = normalize({
    ...state,
    lanes,
    slots: [...state.slots, slot],
    focusedColumnId: id,
    nextColumnSeq,
    nextLaneSeq,
  })
  return { state, columnId: id }
}

export function openLeanColumnInState(
  rawState: SideColumnsState,
  options: { laneId?: string; detach?: boolean } = {},
): SideColumnsState {
  const existing = rawState.slots.find(slot => slot.mode === 'lean')
  if (existing) {
    const targetLaneId = options.laneId && rawState.lanes.some(l => l.id === options.laneId) ? options.laneId : existing.laneId
    const slots = targetLaneId === existing.laneId
      ? rawState.slots
      : rawState.slots.map(slot => slot.id === existing.id ? { ...slot, laneId: targetLaneId } : slot)
    const lanes = rawState.lanes.map(lane => lane.id === targetLaneId ? { ...lane, activeColumnId: existing.id } : lane)
    return normalize({ ...rawState, lanes, slots, focusedColumnId: existing.id })
  }
  if (rawState.slots.length === 0) return rawState
  let nextLaneSeq = rawState.nextLaneSeq
  let lanes = rawState.lanes
  let laneId = options.laneId && lanes.some(l => l.id === options.laneId) ? options.laneId : lanes[0]?.id
  if (options.detach || !laneId) {
    laneId = lanes.length === 0 ? PRIMARY_LANE_ID : `lane-${++nextLaneSeq}`
    lanes = [...lanes, { id: laneId, activeColumnId: LEAN_COLUMN_ID }]
  } else {
    lanes = lanes.map(lane => lane.id === laneId ? { ...lane, activeColumnId: LEAN_COLUMN_ID } : lane)
  }
  return normalize({
    ...rawState,
    lanes,
    slots: [{ id: LEAN_COLUMN_ID, mode: 'lean', laneId }, ...rawState.slots],
    focusedColumnId: LEAN_COLUMN_ID,
    nextLaneSeq,
  })
}

export function activateColumnById(state: SideColumnsState, columnId: string): SideColumnsState {
  const slot = state.slots.find(item => item.id === columnId)
  if (!slot) return state
  const lanes = state.lanes.map(lane => lane.id === slot.laneId ? { ...lane, activeColumnId: columnId } : lane)
  return normalize({
    ...state,
    lanes,
    focusedColumnId: columnId,
    selectedVersionId: slot.mode === 'whole-version' ? columnId : state.selectedVersionId,
  })
}

export function detachColumnById(
  state: SideColumnsState,
  columnId: string,
  options: { manualX?: number; insertBefore?: boolean } = {},
): SideColumnsState {
  const slot = state.slots.find(item => item.id === columnId)
  if (!slot) return state
  const sourceLaneIndex = state.lanes.findIndex(lane => lane.id === slot.laneId)
  if (sourceLaneIndex < 0) return state
  const siblings = state.slots.filter(item => item.laneId === slot.laneId)
  if (siblings.length < 2) {
    // Already alone in its lane: still apply manualX if dragged horizontally.
    if (options.manualX === undefined) return state
    return normalize({
      ...state,
      lanes: state.lanes.map(lane => lane.id === slot.laneId ? { ...lane, manualX: options.manualX } : lane),
      focusedColumnId: columnId,
      selectedVersionId: slot.mode === 'whole-version' ? columnId : state.selectedVersionId,
    })
  }
  const nextLaneSeq = state.nextLaneSeq + 1
  const newLaneId = `lane-${nextLaneSeq}`
  const remaining = siblings.filter(item => item.id !== columnId)
  const removedIdx = siblings.findIndex(item => item.id === columnId)
  const fallbackActive = remaining[Math.min(removedIdx, remaining.length - 1)]!.id
  const nextLanes = state.lanes.map(lane => lane.id === slot.laneId
    ? { ...lane, activeColumnId: lane.activeColumnId === columnId ? fallbackActive : lane.activeColumnId }
    : lane)
  const newLane: ColumnLane = { id: newLaneId, activeColumnId: columnId, ...(options.manualX !== undefined ? { manualX: options.manualX } : {}) }
  const insertAt = options.insertBefore ? sourceLaneIndex : sourceLaneIndex + 1
  nextLanes.splice(insertAt, 0, newLane)
  const slots = state.slots.map(item => item.id === columnId ? { ...item, laneId: newLaneId } : item)
  return normalize({
    ...state,
    lanes: nextLanes,
    slots,
    focusedColumnId: columnId,
    selectedVersionId: slot.mode === 'whole-version' ? columnId : state.selectedVersionId,
    nextLaneSeq,
  })
}

export function attachColumnToLane(state: SideColumnsState, columnId: string, targetLaneId: string): SideColumnsState {
  const slot = state.slots.find(item => item.id === columnId)
  if (!slot || slot.laneId === targetLaneId) return state
  if (!state.lanes.some(lane => lane.id === targetLaneId)) return state
  const slots = state.slots.map(item => item.id === columnId ? { ...item, laneId: targetLaneId } : item)
  const lanes = state.lanes.map(lane => lane.id === targetLaneId ? { ...lane, activeColumnId: columnId } : lane)
  return normalize({
    ...state,
    lanes,
    slots,
    focusedColumnId: columnId,
    selectedVersionId: slot.mode === 'whole-version' ? columnId : state.selectedVersionId,
  })
}

export function closeColumnById(state: SideColumnsState, columnId: string): SideColumnsState {
  const closing = state.slots.find(item => item.id === columnId)
  if (!closing) return state
  const siblings = state.slots.filter(item => item.laneId === closing.laneId)
  const remainingSiblings = siblings.filter(item => item.id !== columnId)
  const closingIndex = siblings.findIndex(item => item.id === columnId)
  const nextActive = remainingSiblings[Math.min(closingIndex, remainingSiblings.length - 1)]?.id
  const lanes = nextActive
    ? state.lanes.map(lane => lane.id === closing.laneId && lane.activeColumnId === columnId ? { ...lane, activeColumnId: nextActive } : lane)
    : state.lanes
  const slots = state.slots.filter(item => item.id !== columnId)
  return normalize({
    ...state,
    lanes,
    slots,
  })
}

export function updateSlotById(state: SideColumnsState, columnId: string, changes: Partial<ColumnSlot>): SideColumnsState {
  let changed = false
  const slots = state.slots.map(slot => {
    if (slot.id !== columnId) return slot
    changed = true
    return { ...slot, ...changes }
  })
  return changed ? { ...state, slots } : state
}

export function dragColumnInState(
  state: SideColumnsState,
  columnId: string,
  nextX: number,
  nextY: number,
  currentX: number,
  xOffsetForColumn: number,
): SideColumnsState {
  const slot = state.slots.find(item => item.id === columnId)
  if (!slot) return state
  const movedX = Math.abs(nextX - currentX) > 0.01
  const lanes = movedX
    ? state.lanes.map(lane => lane.id === slot.laneId ? { ...lane, manualX: nextX - xOffsetForColumn } : lane)
    : state.lanes
  const slots = state.slots.map(item => item.id === columnId ? { ...item, manualY: nextY } : item)
  return {
    ...state,
    lanes,
    slots,
    focusedColumnId: columnId,
    selectedVersionId: slot.mode === 'whole-version' ? columnId : state.selectedVersionId,
  }
}

/** Resolve concrete canvas geometry for every lane and column. */
export function resolveSideColumnLanes(
  state: SideColumnsState,
  lean: LeanContext,
  geometry: LayoutGeometry,
): {
  lanes: SideColumnLaneSpec[]
  columns: SideColumnSpec[]
  leanActiveOnCanvas: boolean
  leanLaneX: number | null
} {
  const effective = syncLeanPresence(state, lean)

  if (effective.lanes.length === 0) {
    return {
      lanes: [],
      columns: [],
      leanActiveOnCanvas: lean.hasLean && lean.leanVisible,
      leanLaneX: null,
    }
  }

  let nextX = geometry.firstX
  const lanes: SideColumnLaneSpec[] = []
  const columns: SideColumnSpec[] = []
  let leanActiveOnCanvas = false
  let leanLaneX: number | null = null

  effective.lanes.forEach((lane, index) => {
    const members = effective.slots.filter(slot => slot.laneId === lane.id)
    if (!members.length) return
    const activeSlot = members.find(slot => slot.id === lane.activeColumnId) ?? members[0]
    const belowDeck = geometry.isDeck && index === 0 && activeSlot.mode === 'whole-version'
    const hasSelectedVersion = effective.selectedVersionId !== null
      && activeSlot.id === effective.selectedVersionId
      && activeSlot.mode === 'whole-version'
    const xOffset = !belowDeck && hasSelectedVersion ? geometry.columnXOffset : 0
    const x = belowDeck
      ? (lane.manualX ?? activeSlot.status?.deckX ?? geometry.deckX)
      : (lane.manualX ?? nextX) + xOffset
    if (!belowDeck) nextX = x + geometry.width + SIDE_COLUMN_GAP

    const resolvedMembers: SideColumnSpec[] = members.map(slot => {
      const active = slot.id === activeSlot.id
      const yOffset = slot.manualY ?? (belowDeck && active ? geometry.deckYOffset : slot.status?.y ?? 0)
      if (slot.mode === 'lean' && active) {
        leanActiveOnCanvas = true
        // Preserve Lean's own localStorage horizontal offset when in a single default Lane 0;
        // pin explicitly whenever another tiled lane exists or Lane 0 was dragged horizontally.
        leanLaneX = effective.lanes.length > 1 || index > 0 || lane.manualX !== undefined ? x : null
      }
      const spec: SideColumnSpec = {
        id: slot.id,
        mode: slot.mode,
        laneId: lane.id,
        active,
        x,
        yOffset,
        width: geometry.width,
        version: slot.version,
      }
      columns.push(spec)
      return spec
    })

    lanes.push({
      id: lane.id,
      index,
      x,
      width: geometry.width,
      columns: resolvedMembers,
      activeColumnId: activeSlot.id,
      belowDeck,
    })
  })

  return { lanes, columns, leanActiveOnCanvas, leanLaneX }
}

export interface HistoryTrackDotInput {
  id: string
  fraction: number
  isSelected: boolean
}

export type HistoryTrackDotLayout<T extends HistoryTrackDotInput> = T & {
  /** Track fraction (0..1) shared by a collision cluster so pixel offsets guarantee exact clearance. */
  renderFraction: number
  /** Horizontal pixel offset along the rail (0 for the selected dot and uncollided dots). */
  dx: number
}

/** Selected dot is 14px (radius 7) and peer dots are 10px (radius 5); 14px center distance leaves a 2px clear gap. */
export const TRACK_DOT_SELECTED_CLEARANCE_PX = 14
/** Adjacent fanned peers (10px each) stay 2px apart at 12px center-to-center spacing. */
export const TRACK_DOT_PEER_STEP_PX = 12
const TRACK_DOT_COLLISION_FRACTION = 0.04

/**
 * Fan colliding History timeline dots horizontally along the rail so every dot
 * has an unobstructed click/tap target, keeping the selected dot at `dx = 0`
 * and staying inside the track ends (`fraction < 0.1` fans right, `> 0.9` fans left).
 */
export function layoutHistoryTrackDots<T extends HistoryTrackDotInput>(
  items: readonly T[],
): Array<HistoryTrackDotLayout<T>> {
  if (items.length === 0) return []
  const indexed = items.map((item, order) => ({ item, order }))
  indexed.sort((a, b) => a.item.fraction - b.item.fraction || a.order - b.order)

  const clusters: Array<Array<{ item: T; order: number }>> = []
  for (const entry of indexed) {
    const prevCluster = clusters[clusters.length - 1]
    if (prevCluster && entry.item.fraction - prevCluster[prevCluster.length - 1].item.fraction <= TRACK_DOT_COLLISION_FRACTION) {
      prevCluster.push(entry)
    } else {
      clusters.push([entry])
    }
  }

  const placed = new Map<number, HistoryTrackDotLayout<T>>()
  for (const cluster of clusters) {
    if (cluster.length === 1) {
      const { item, order } = cluster[0]
      placed.set(order, { ...item, renderFraction: item.fraction, dx: 0 })
      continue
    }

    const selectedEntry = cluster.find(e => e.item.isSelected)
    const anchor = selectedEntry ?? cluster[0]
    const anchorFraction = anchor.item.fraction
    placed.set(anchor.order, { ...anchor.item, renderFraction: anchorFraction, dx: 0 })

    const others = cluster.filter(e => e.order !== anchor.order)
    const firstStep = selectedEntry ? TRACK_DOT_SELECTED_CLEARANCE_PX : TRACK_DOT_PEER_STEP_PX
    const fanRightOnly = anchorFraction < 0.1
    const fanLeftOnly = anchorFraction > 0.9

    let rightCount = 0
    let leftCount = 0
    const nextRight = () => firstStep + rightCount++ * TRACK_DOT_PEER_STEP_PX
    const nextLeft = () => -(firstStep + leftCount++ * TRACK_DOT_PEER_STEP_PX)

    for (const entry of others) {
      let dx: number
      if (fanRightOnly) {
        dx = nextRight()
      } else if (fanLeftOnly) {
        dx = nextLeft()
      } else if (entry.item.fraction < anchorFraction) {
        dx = nextLeft()
      } else if (entry.item.fraction > anchorFraction) {
        dx = nextRight()
      } else {
        dx = rightCount <= leftCount ? nextRight() : nextLeft()
      }
      placed.set(entry.order, { ...entry.item, renderFraction: anchorFraction, dx })
    }
  }

  return items.map((_, order) => placed.get(order)!)
}
