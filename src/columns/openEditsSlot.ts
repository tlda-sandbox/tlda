/**
 * Lightweight browser event bus to open a specific Edits passage slot when
 * navigating from a chat `compare()` card or URL `?edits=<slotId>`.
 * Kept separate from `EditsColumnHost.tsx` so headless hook imports never pull in CSS.
 */
export const OPEN_EDITS_SLOT_EVENT = 'tlda:open-edits-slot'

let pending: { projectName: string; slotId: string } | null = null

/** Ask an open (or mounting) Edits column for `projectName` to expand `slotId`. */
export function requestOpenEditsSlot(projectName: string, slotId: string) {
  pending = { projectName, slotId }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OPEN_EDITS_SLOT_EVENT, { detail: { projectName, slotId } }))
  }
}

export function peekPendingEditsSlot(projectName: string): string | null {
  return pending?.projectName === projectName ? pending.slotId : null
}

export function clearPendingEditsSlot(projectName: string, slotId: string) {
  if (pending?.projectName === projectName && pending.slotId === slotId) pending = null
}
