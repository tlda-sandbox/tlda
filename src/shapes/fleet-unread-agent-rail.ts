import { getFleetAgentDirectoryRows, type FleetAgentDirectoryFormatOptions, type FleetAgentDirectoryRowModel } from './FleetAgentDirectoryModel.ts'

export type UnreadRailMode = 'folded' | 'compact' | 'enlarged'
export type UnreadRailRestingMode = 'folded' | 'compact'
export type UnreadRailVisibilityMode = 'single' | 'all' | 'off'
export type UnreadRailState = {
  mode: UnreadRailMode
  restingMode: UnreadRailRestingMode
}

export function normalizeUnreadRailVisibilityMode(value: unknown): UnreadRailVisibilityMode {
  if (value === 'single' || value === 'all' || value === 'off') return value
  return 'single'
}

export function isOnlyOwnedChat(
  ownedFleetShapes: Array<{ id: string; type: string }>,
  chatShapeId: string,
): boolean {
  const ownedChats = ownedFleetShapes.filter((shape) => shape.type === 'fleet-chat')
  return ownedChats.length === 1 && ownedChats[0]?.id === chatShapeId
}

export function shouldShowUnreadRail({
  mode,
  ownedFleetShapes,
  chatShapeId,
}: {
  mode: UnreadRailVisibilityMode
  ownedFleetShapes: Array<{ id: string; type: string }>
  chatShapeId: string
}): boolean {
  if (mode === 'off') return false
  if (mode === 'all') {
    return ownedFleetShapes.some((shape) => shape.type === 'fleet-chat' && shape.id === chatShapeId)
  }
  return isOnlyOwnedChat(ownedFleetShapes, chatShapeId)
}

// Cross-panel registry of unread sender IDs currently displayed in any mounted
// chat panel on this page, so every panel's unread rail excludes senders already
// open on screen and agrees on the exact same unread count.
const displayedUnreadByChat = new Map<string, ReadonlySet<string>>()
const displayedUnreadListeners = new Set<() => void>()
let displayedUnreadSnapshot: ReadonlySet<string> = new Set()

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const id of a) {
    if (!b.has(id)) return false
  }
  return true
}

function recomputeDisplayedUnreadSnapshot(): boolean {
  const union = new Set<string>()
  for (const ids of displayedUnreadByChat.values()) {
    for (const id of ids) union.add(id)
  }
  if (setsEqual(union, displayedUnreadSnapshot)) return false
  displayedUnreadSnapshot = union
  return true
}

function notifyDisplayedUnreadListeners() {
  for (const listener of displayedUnreadListeners) listener()
}

export function setChatDisplayedUnreadSenders(chatId: string, senderIds: ReadonlySet<string>) {
  const prev = displayedUnreadByChat.get(chatId)
  if (prev && setsEqual(prev, senderIds)) return
  if (senderIds.size === 0) {
    if (!displayedUnreadByChat.delete(chatId)) return
  } else {
    displayedUnreadByChat.set(chatId, new Set(senderIds))
  }
  if (recomputeDisplayedUnreadSnapshot()) notifyDisplayedUnreadListeners()
}

export function clearChatDisplayedUnreadSenders(chatId: string) {
  if (!displayedUnreadByChat.delete(chatId)) return
  if (recomputeDisplayedUnreadSnapshot()) notifyDisplayedUnreadListeners()
}

export function subscribeDisplayedUnreadSenders(listener: () => void): () => void {
  displayedUnreadListeners.add(listener)
  return () => { displayedUnreadListeners.delete(listener) }
}

export function getSharedDisplayedUnreadSenders(): ReadonlySet<string> {
  return displayedUnreadSnapshot
}

export const INITIAL_UNREAD_RAIL_STATE: UnreadRailState = {
  mode: 'folded',
  restingMode: 'folded',
}

export const UNREAD_RAIL_MODES: readonly UnreadRailMode[] = ['folded', 'compact', 'enlarged']

/** Shows the list at one of its three sizes. Enlarged remembers the size it came from. */
export function sizeUnreadRail(state: UnreadRailState, mode: UnreadRailMode): UnreadRailState {
  if (mode !== 'enlarged') return { mode, restingMode: mode }
  return { mode, restingMode: state.mode === 'enlarged' ? state.restingMode : state.mode }
}

/** The size after this one, so presses in one spot go through all three and back. */
export function nextUnreadRailMode(mode: UnreadRailMode): UnreadRailMode {
  return UNREAD_RAIL_MODES[(UNREAD_RAIL_MODES.indexOf(mode) + 1) % UNREAD_RAIL_MODES.length]
}

export function finishUnreadRailDrag(state: UnreadRailState): UnreadRailState {
  if (state.mode !== 'enlarged') return state
  return { mode: state.restingMode, restingMode: state.restingMode }
}

export function resetUnreadRailIfEmpty(state: UnreadRailState, rowCount: number): UnreadRailState {
  if (rowCount > 0) return state
  return INITIAL_UNREAD_RAIL_STATE
}

/** The four fields `lastActiveMs` reads. Agents are `any` throughout
 *  `FleetAgentDirectoryModel`; this types what this function touches. */
type FleetAgentActivityFields = {
  _ts?: number
  last_active?: string | number
  last_seen?: string | number
  registered_at?: string | number
}

function lastActiveMs(agent: FleetAgentActivityFields | null | undefined): number {
  if (typeof agent?._ts === 'number') return agent._ts
  const raw = agent?.last_active || agent?.last_seen || agent?.registered_at
  const parsed = raw ? new Date(raw).getTime() : 0
  return Number.isFinite(parsed) ? parsed : 0
}

export function getUnreadAgentRailRows(
  agents: unknown[],
  unreadCounts: Record<string, number>,
  displayedUnreadSenderIds: ReadonlySet<string> = new Set(),
  options: FleetAgentDirectoryFormatOptions = {},
): FleetAgentDirectoryRowModel[] {
  return getFleetAgentDirectoryRows(agents, options)
    .filter((row) => (unreadCounts[row.id] || 0) > 0)
    .filter((row) => !displayedUnreadSenderIds.has(row.id))
    .sort((a, b) => lastActiveMs(b.agent) - lastActiveMs(a.agent))
}
