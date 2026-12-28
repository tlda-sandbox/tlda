/** What the Edits column decides from a slot's data alone: which options show, how a place reads closed, where rows go. */
import type { PassageOption, PassageSlot } from './types'

/** The live option, the active others in their ranked order, and any superseded drafts whose text isn't already active. */
export function splitOptions(slot: PassageSlot) {
  const live = slot.options.find(option => option.is_live) ?? null
  const others = slot.options.filter(option => option !== live && !option.superseded_by)
  const activeSources = new Set([live, ...others].filter((option): option is PassageOption => Boolean(option)).map(option => option.source))
  const superseded = slot.options.filter(option => Boolean(option.superseded_by) && !activeSources.has(option.source))
  return { live, others, superseded }
}

/** A place with one other version and no competing proposal or earlier drafts reads as one line. */
export function isSimple(slot: PassageSlot) {
  const { others, superseded } = splitOptions(slot)
  return others.length === 1 && others[0].kind !== 'proposal' && superseded.length === 0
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
  if (JSON.stringify(shown) === JSON.stringify(latest)) return 0
  const was = new Set(shown.options.map(option => option.option_id)), now = new Set(latest.options.map(option => option.option_id))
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
