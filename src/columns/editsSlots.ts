/** What the Edits column decides from a slot's data alone: which options show, how a place reads closed, where rows go. */
import type { PassageOption, PassageOptionsSummaryResponse, PassageSlot, PassageSlotSummary } from './types'

/** The live option, the active others in their ranked order, and any superseded drafts whose text isn't already active. */
export function splitOptions(slot: PassageSlot) {
  const live = slot.options.find(option => option.is_live) ?? null
  const others = slot.options.filter(option => option !== live && !option.superseded_by)
  const activeSources = new Set([live, ...others].filter((option): option is PassageOption => Boolean(option)).map(option => option.source))
  const superseded = slot.options.filter(option => Boolean(option.superseded_by) && !activeSources.has(option.source))
  return { live, others, superseded }
}

/**
 * What an open place shows and what it folds. The edits are what the reader
 * came for: ranked if anybody ranked them, otherwise newest first. Old versions
 * and what an edit replaced are a line, there for whoever wants them.
 */
export function editsAndOlder(slot: PassageSlot) {
  const { live, others, superseded } = splitOptions(slot)
  const isEdit = (option: PassageOption) => option.kind === 'proposal' || option.kind === 'applied'
  const isLeft = (option: PassageOption) => slot.left_option_ids?.includes(option.option_id) ?? false
  return {
    live, edits: others.filter(option => isEdit(option) && !isLeft(option)), left: others.filter(option => isEdit(option) && isLeft(option)),
    older: others.filter(option => !isEdit(option)), superseded,
  }
}

/** A place where every edit was left and none is in the paper: nothing to do there, so it is folded with the others like it. */
export function isLeftSlot(slot: PassageSlot) {
  const { edits, left } = editsAndOlder(slot)
  return !slot.stale && !edits.length && left.length > 0 && !slot.live_is_applied
}

/** The text an applied edit replaced, newest first: what Put back puts back. */
export function replacedBy(slot: PassageSlot): PassageOption | null {
  return splitOptions(slot).others.filter(option => option.kind === 'previous').sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))[0] ?? null
}

/**
 * The slots with their old versions, which take longer to read, added from
 * `full`. Nothing else of a slot changes: it is already on the screen.
 */
export function withVersions(slots: readonly PassageSlot[], full: readonly PassageSlot[]): PassageSlot[] {
  const byId = new Map(full.map(slot => [slot.slot_id, slot]))
  return slots.map(slot => {
    const more = byId.get(slot.slot_id)
    const held = new Set(slot.options.map(option => option.option_id))
    const versions = more?.options.filter(option => option.kind === 'version' && !held.has(option.option_id)) ?? []
    if (!more || !versions.length) return slot
    return { ...slot, options: [...slot.options, ...versions.map(option => more.anchor_source === slot.anchor_source || option.passage ? option : { ...option, passage: more.anchor_source })] }
  })
}

/** A place with nothing left to choose, an edit already in the paper, reads as one line with the way back. */
export function isSimple(slot: PassageSlot) {
  const { edits, superseded } = editsAndOlder(slot)
  return edits.length === 0 && superseded.length === 0 && !!replacedBy(slot)
}

/** True when this slot has at least one undecided writer proposal waiting on the reader. */
export function isPendingSlot(slot: PassageSlot): boolean {
  if (slot.stale) return false
  if (typeof slot.pending_count === 'number') return slot.pending_count > 0
  return splitOptions(slot).others.some(option => option.kind === 'proposal' && !slot.left_option_ids?.includes(option.option_id))
}

/** True when this slot has a settled applied edit in the paper and no newer pending proposals. */
export function isAppliedSlot(slot: PassageSlot): boolean {
  if (slot.stale || isPendingSlot(slot)) return false
  if (typeof slot.live_is_applied === 'boolean') return slot.live_is_applied
  const { others } = splitOptions(slot)
  return others.some(option => option.kind === 'previous') && others.every(option => option.kind !== 'proposal')
}

/**
 * Pick the subset of ordered slots that `‹ 1/N ›` steps through: undecided
 * proposals first when any exist, falling back to all slots once every proposal
 * has been decided (so Revert / historical diffs stay one click away).
 */
export function selectEditsNavSlots<T extends { slot: PassageSlot }>(rows: readonly T[]): {
  navRows: T[]
  pendingCount: number
  totalCount: number
} {
  const pendingRows = rows.filter(row => isPendingSlot(row.slot))
  return {
    navRows: pendingRows.length > 0 ? pendingRows : [...rows],
    pendingCount: pendingRows.length,
    totalCount: rows.length,
  }
}

/** Derive a lightweight summary directly from full slots fetched by `EditsColumnHost`. */
export function buildSummaryFromSlots(
  project: string,
  revision: string | null,
  slots: readonly PassageSlot[],
): PassageOptionsSummaryResponse {
  const summarized: PassageSlotSummary[] = slots.map(slot => {
    const { others } = splitOptions(slot)
    const fallbackPending = slot.stale ? 0 : others.filter(o => o.kind === 'proposal').length
    const pending_count = typeof slot.pending_count === 'number' ? slot.pending_count : fallbackPending
    const has_previous = typeof slot.has_previous === 'boolean'
      ? slot.has_previous
      : others.some(o => o.kind === 'previous')
    const live_is_applied = typeof slot.live_is_applied === 'boolean'
      ? slot.live_is_applied
      : (!slot.stale && has_previous && pending_count === 0)
    return {
      slot_id: slot.slot_id,
      file: slot.file,
      line: slot.line ?? null,
      stale: slot.stale,
      pending_count,
      live_is_applied,
      live_option_ids: Array.isArray(slot.live_option_ids) ? slot.live_option_ids : [],
      active_option_ids: Array.isArray(slot.active_option_ids)
        ? slot.active_option_ids
        : others.map(o => o.option_id),
      superseded_option_ids: Array.isArray(slot.superseded_option_ids)
        ? slot.superseded_option_ids
        : slot.options.filter(o => Boolean(o.superseded_by)).map(o => o.option_id),
      left_option_ids: slot.left_option_ids ?? [],
      has_previous,
      last_action: slot.last_action ?? (live_is_applied ? 'applied' : null),
    }
  })
  const pending_slots = summarized.filter(s => !s.stale && s.pending_count > 0).length
  const pending_options = summarized.reduce((acc, s) => acc + (s.stale ? 0 : s.pending_count), 0)
  return { project, revision, pending_slots, pending_options, slots: summarized }
}

/** `#1 by ada, ben · #2 by cal`, read off the votes recorded; empty when there are none. */
export function rankedBy(option: PassageOption) {
  const byRank = new Map<number, string[]>()
  for (const vote of option.rankings) byRank.set(vote.rank, [...(byRank.get(vote.rank) ?? []), vote.voter_name])
  return [...byRank].sort(([a], [b]) => a - b).map(([rank, votes]) => `#${rank} by ${votes.join(', ')}`).join(' · ')
}

/** Each voter's note on an option, one to a line. */
export const rankNotes = (option: PassageOption) => option.rankings.filter(vote => vote.note).map(vote => `${vote.voter_name}: ${vote.note}`).join('\n')

/** How many things differ between what an open place shows and what has since arrived for it: 0 when nothing does. */
export function updatesBetween(shown: PassageSlot, latest: PassageSlot | undefined) {
  if (!latest) return 1
  // Old versions come later than the rest, to their own folded line.
  const own = (slot: PassageSlot) => slot.options.filter(option => option.kind !== 'version')
  if (JSON.stringify({ ...shown, options: own(shown), ordered_option_ids: null }) === JSON.stringify({ ...latest, options: own(latest), ordered_option_ids: null })) return 0
  const was = new Set(own(shown).map(option => option.option_id)), now = new Set(own(latest).map(option => option.option_id))
  const added = [...now].filter(id => !was.has(id)).length, removed = [...was].filter(id => !now.has(id)).length
  return Math.max(1, added + removed)
}

/**
 * Rows level with where their passages are printed, each moved down only as
 * far as it takes not to meet the row above. A row with no place on the page
 * (`anchor` undefined) follows the one before it in the server's order.
 * Returns the rows in order, each with its top.
 */
export function stackRows<T extends { id: string; anchor?: number }>(rows: readonly T[], heights: Readonly<Record<string, number>>, gap: number, start: number) {
  let last = -Infinity
  const placed = rows.map((row, i) => {
    const anchor = row.anchor ?? last
    if (row.anchor !== undefined) last = row.anchor
    return { row, i, anchor }
  }).sort((a, b) => (a.anchor - b.anchor) || a.i - b.i)
  let below = -Infinity
  return placed.map(({ row, anchor }) => {
    const wanted = Math.max(anchor, below)
    const top = Number.isFinite(wanted) ? wanted : start
    below = top + (heights[row.id] ?? 24) + gap
    return { ...row, top }
  })
}

/**
 * Pick the next Edits slot index in vertical document order.
 *
 * When a slot is already focused, step cyclically by `delta` (`-1`, `0`, or `+1`).
 * When no slot is focused yet, step relative to `viewportMidY` so `›` jumps to
 * the first edit below the reader's gaze and `‹` jumps to the last edit above it
 * (wrapping cleanly at the document ends). A single slot always resolves to 0.
 */
export function nextEditsSlotIndex(
  tops: readonly number[],
  currentIndex: number | null,
  delta: -1 | 0 | 1,
  viewportMidY: number,
): number | null {
  const count = tops.length
  if (count === 0) return null
  if (count === 1) return 0
  if (currentIndex !== null && currentIndex >= 0 && currentIndex < count) {
    return (currentIndex + delta + count) % count
  }
  if (delta > 0) {
    const below = tops.findIndex(y => y > viewportMidY + 1)
    return below >= 0 ? below : 0
  }
  if (delta < 0) {
    for (let i = count - 1; i >= 0; i--) {
      if (tops[i] < viewportMidY - 1) return i
    }
    return count - 1
  }
  let best = 0
  let bestDist = Math.abs(tops[0] - viewportMidY)
  for (let i = 1; i < count; i++) {
    const dist = Math.abs(tops[i] - viewportMidY)
    if (dist < bestDist) {
      bestDist = dist
      best = i
    }
  }
  return best
}

export type AppliedRenderState = 'building' | 'rendered' | 'superseded'

/**
 * Decide whether a `POST /passage` write is still building, durably rendered
 * in the paper, or was superseded by another revision before landing.
 *
 * Keeps `"Saved, building…"` strictly distinct from `"✓ Applied · in paper now"`:
 * a write settles as rendered only when the rendered document revision matches
 * the submitted revision (or a later revision that still carries the applied
 * text) and `/passage-options` confirms the text is live.
 */
export function evaluateAppliedRenderReceipt(params: {
  submittedRevision: string | null
  renderedRevision: string | null
  renderedRevisionAtApply: string | null
  /** The version the edit was put on, which can come on screen after it was sent. */
  madeOnRevision?: string | null
  optionsRevision: string | null
  appliedSource: string
  liveSource: string
  slotStale: boolean
}): AppliedRenderState {
  const target = params.appliedSource.trim()
  const live = params.liveSource.trim()
  const textMatches = Boolean(target) && live === target

  // `status: 'unchanged'` (server returned no new revision): settle once live text matches.
  if (!params.submittedRevision) {
    return !params.slotStale && textMatches ? 'rendered' : 'building'
  }

  // Exact submitted revision is now stamped on the rendered document sentinel.
  if (params.renderedRevision === params.submittedRevision) {
    if (!params.slotStale && textMatches) return 'rendered'
    if (params.optionsRevision === params.renderedRevision && Boolean(live) && !textMatches) return 'superseded'
    return 'building'
  }

  // Fallback when a document surface carries no sentinel revision yet: settle
  // only once `/passage-options` itself reports the exact submitted revision.
  if (!params.renderedRevision && !params.renderedRevisionAtApply) {
    if (params.optionsRevision === params.submittedRevision && !params.slotStale && textMatches) return 'rendered'
    return 'building'
  }

  // A different revision rendered after we applied (either a successor build
  // that includes our edit, or a competing edit that superseded ours).
  if (params.renderedRevision && params.renderedRevision !== params.renderedRevisionAtApply && params.renderedRevision !== params.madeOnRevision) {
    if (params.optionsRevision !== params.renderedRevision) return 'building'
    if (!params.slotStale && textMatches) return 'rendered'
    return 'superseded'
  }

  return 'building'
}

export function draftGuardMessage(
  file: string,
  guard: { status: string; conflicted: boolean; dirty: boolean; pendingBuild: boolean },
): string {
  const name = file || 'this file'
  if (guard.conflicted) {
    return `Resolve the conflict in your open ${name} editor first — nothing was overwritten.`
  }
  if (guard.status === 'syncing') {
    return `Your open ${name} editor is still saving — wait for it to finish, then click again. Nothing was overwritten.`
  }
  if (guard.pendingBuild) {
    return `Your open ${name} editor has an unbuilt edit — wait for its build to succeed or revert it first. Nothing was overwritten.`
  }
  return `Save or resolve your unsaved draft in ${name} first — nothing was overwritten.`
}
