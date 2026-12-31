/**
 * A tab that is reloaded keeps the columns it had open, and Show diff if it was
 * on. They are this tab's, so they are kept in sessionStorage: a tab opened
 * anew has what its address names. What somebody linked to the reader had open
 * is not kept, as it is not the reader's.
 */
import type { SideColumnsState } from './sideColumnsModel'

interface Kept { state: SideColumnsState; diff: boolean }

const key = (project: string) => `tlda-columns:${project}`
const reloaded = () => (performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'reload'

let done = false
const now = new Map<string, Partial<Kept>>()

/** What this tab had open when it was reloaded, until it is told what is open now. */
export function keptColumns(project: string): Kept | null {
  if (done || typeof window === 'undefined' || !reloaded()) return null
  try {
    const kept = JSON.parse(window.sessionStorage.getItem(key(project)) ?? 'null') as Kept | null
    return Array.isArray(kept?.state?.slots) && Array.isArray(kept.state.lanes) ? kept : null
  } catch { return null }
}

export function keepColumns(project: string, open: Partial<Kept>) {
  done = true
  const all = { ...now.get(project), ...open }
  now.set(project, all)
  if (!all.state) return
  // How a column is getting on, and where a press on it leads back to, end with the page.
  const slots = all.state.slots.map(({ status: _status, returnPage: _returnPage, ...slot }) => slot)
  try { window.sessionStorage.setItem(key(project), JSON.stringify({ diff: !!all.diff, state: { ...all.state, slots } })) } catch { /* private mode */ }
}
