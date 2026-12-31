import type { Editor } from 'tldraw'
import type { ShadowVersion } from '../historyStore'
import type { SvgDocument } from '../svgDocumentLoader'

export type SideColumnMode = 'whole-version' | 'edits' | 'lean'

export interface SideColumnSpec {
  id: string
  mode: SideColumnMode
  laneId: string
  /** Whether this column is currently visible on top in its lane. */
  active: boolean
  x: number
  yOffset: number
  width: number
  version?: ShadowVersion | null
}

export interface SideColumnLaneSpec {
  id: string
  index: number
  x: number
  width: number
  columns: SideColumnSpec[]
  activeColumnId: string
  /** True when the lane uses a deck's below-deck horizontal comparison layout. */
  belowDeck?: boolean
}

export interface EditsNavigationHandle {
  count: number
  /** 1-based index of the currently open/focused edit slot, or null when none is focused yet. */
  currentIndex: number | null
  /** Number of unresolved proposal slots when stepping pending-first, else 0. */
  pendingCount?: number
  /** Total visible slots in the Edits column. */
  totalCount?: number
  step: (delta: -1 | 0 | 1) => void
}

export interface EditsColumnHostProps {
  editor: Editor
  projectName: string
  document: SvgDocument
  column: SideColumnSpec
  openVersionRefs: string[]
  wholeDocDiffVisible: boolean
  onColumnDragPosition: (x: number, y: number) => void
  onFocus?: () => void
  onNavigationChange?: (nav: EditsNavigationHandle | null) => void
}

// The Edits column's own types, beyond the column contract above.

/** One voter's place for an option, read off the votes recorded by `rank_options`. */
export interface OptionRanking {
  voter_id: string
  voter_name: string
  /** 1 is first. */
  rank: number
  note?: string | null
}

/** One voter's whole ranking of a slot's options, best first. */
export interface SlotRanking {
  voter_id: string
  voter_name: string
  ranking: string[]
  note?: string | null
  updated_at: string
}

/**
 * One version of a passage: what the paper says now (`is_live`), an earlier
 * version, what was there before a `Use this`, or a writer's proposal.
 */
export interface PassageOption {
  option_id: string
  kind: 'live' | 'version' | 'proposal' | 'applied' | 'previous'
  /** `In paper now`, `<git-tag> · <shortHash>`, or the writer's name: never a summary of the text. */
  label: string
  author?: string | null
  author_name?: string | null
  /** The writer's own reason, when they gave one. */
  why?: string | null
  /** Exact source for the slot's span. */
  source: string
  /** The source as a person reads it (`readable` in shared/compare-text.mjs). */
  readable: string
  is_live: boolean
  created_at?: string | null
  superseded_by?: string | null
  rankings: OptionRanking[]
  /** Set when this replaces more of the paper than its slot's `anchor_source`: an old version can reach further than the edits do. */
  passage?: string
}

/** One place in the paper with more than one version, its options in ranked order. */
export interface PassageSlot {
  slot_id: string
  file: string
  line: number
  /** The document the file is printed in, when the server knows it. */
  target?: string | null
  /** The slot's span exactly as the accepted source has it now: the `passage` `Use this` replaces. */
  anchor_source: string
  /** The live option's `readable`: what is looked for on the page. */
  readable: string
  context_before_readable: string
  context_after_readable: string
  stale: boolean
  /** Who ranked the first option first; empty when nobody has. */
  top_attribution: string
  ordered_option_ids: string[]
  /** Already in `ordered_option_ids` order. */
  options: PassageOption[]
  rankings: SlotRanking[]
  /** Server-derived pending/settled status (present on current server; optional for legacy mocks). */
  pending_count?: number
  live_is_applied?: boolean
  live_option_ids?: string[]
  active_option_ids?: string[]
  superseded_option_ids?: string[]
  /** Edits the reader looked at and left: the paper stays as it is there. */
  left_option_ids?: string[]
  has_previous?: boolean
  last_action?: 'applied' | 'reverted' | null
}

export interface PassageSlotSummary {
  slot_id: string
  file: string
  line: number | null
  stale: boolean
  pending_count: number
  live_is_applied: boolean
  live_option_ids: string[]
  active_option_ids: string[]
  superseded_option_ids: string[]
  left_option_ids?: string[]
  has_previous: boolean
  last_action: 'applied' | 'reverted' | null
}

export interface PassageOptionsSummaryResponse {
  project: string
  revision: string | null
  pending_slots: number
  pending_options: number
  slots: PassageSlotSummary[]
}

export interface PassageOptionsResponse {
  project: string
  revision: string | null
  slots: PassageSlot[]
}

/** `{ type: 'passage-options-changed', name, slot_id, file, action }` on the project event stream. */
export interface PassageOptionsChangedEvent {
  type: 'passage-options-changed'
  name: string
  slot_id?: string
  file?: string
  action?: string
}

/** A box on a printed page, as fractions of it: `y` is the baseline and `h` the size of the type. */
export interface PrintedBox { page: number; x: number; y: number; w: number; h: number }

/**
 * Where a slot's span is printed. Pages are numbered within `target`. With
 * `approximate`, its words weren't found (a formula, say): the place is its
 * source line's and there are no boxes. `cut` is what the place's first edit
 * takes out, and `spots` where it adds words when it takes out none.
 */
export type SlotPlacement =
  | { target: string; page: number; anchorY: number; boxes: PrintedBox[]; cut?: PrintedBox[]; spots?: PrintedBox[]; approximate?: string; error?: undefined }
  | { error: string }
