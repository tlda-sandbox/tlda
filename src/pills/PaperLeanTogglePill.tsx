import { useSyncExternalStore } from 'react'
import {
  getPaperLeanReturn,
  hasActivePaperLean,
  isPaperLeanShownOnCanvas,
  returnPaperLeanBack,
  subscribePaperLeanVisibility,
  togglePaperLeanVisible,
} from '../paperLeanVisibility'
import './PaperLeanTogglePill.css'

export interface SideColumnPillControls {
  canShowEdits?: boolean
  editsActive?: boolean
  editsOpen?: boolean
  /** Number of slots with unresolved proposals waiting on the reader. */
  editsPendingCount?: number
  onToggleEdits?: () => void
  canShowHistory?: boolean
  historyActive?: boolean
  historyOpen?: boolean
  onToggleHistory?: () => void
}

/**
 * Quiet corner toggle strip for side-by-side columns (`Paper ⇄ Lean`, `Edits`,
 * `History`), plus the one-click Lean return pill after following an in-column
 * "Uses" jump. Uses the same resting-faint dot grammar as the other corner
 * controls; when `columns` is omitted (published paper reader), renders only
 * the Lean toggle on documents that have Lean.
 */
export function PaperLeanTogglePill({
  projectName,
  columns,
}: {
  projectName: string
  columns?: SideColumnPillControls
}) {
  const hasColumn = useSyncExternalStore(
    subscribePaperLeanVisibility,
    () => hasActivePaperLean(projectName),
  )
  const visible = useSyncExternalStore(
    subscribePaperLeanVisibility,
    () => isPaperLeanShownOnCanvas(projectName),
  )
  const returnTarget = useSyncExternalStore(
    subscribePaperLeanVisibility,
    () => getPaperLeanReturn(projectName),
  )
  const showEdits = Boolean(columns?.canShowEdits && columns.onToggleEdits)
  const showHistory = Boolean(columns?.canShowHistory && columns.onToggleHistory)
  if (!hasColumn && !showEdits && !showHistory) return null
  return (
    <span className="paper-lean-pill-group">
      {hasColumn && (
        <button
          type="button"
          className={`paper-lean-toggle${visible ? '' : ' hidden'}`}
          aria-pressed={visible}
          data-testid="paper-lean-toggle"
          title={visible ? 'Hide Paper ⇄ Lean column (local to your view)' : 'Show Paper ⇄ Lean column'}
          onPointerDown={e => e.stopPropagation()}
          onClick={() => togglePaperLeanVisible(projectName)}
        >
          <span className="paper-lean-toggle-dot" aria-hidden="true" />
          <span>Paper ⇄ Lean</span>
        </button>
      )}
      {hasColumn && visible && returnTarget && (
        <button
          type="button"
          className="paper-lean-toggle paper-lean-return"
          data-testid="paper-lean-return"
          title={`Return to ${returnTarget.label}`}
          onPointerDown={e => e.stopPropagation()}
          onClick={() => returnPaperLeanBack(projectName)}
        >
          ← {returnTarget.label}
        </button>
      )}
      {showEdits && (() => {
        const pending = Math.max(0, Math.floor(columns!.editsPendingCount ?? 0))
        const pendingText = pending > 0 ? `${pending} pending edit ${pending === 1 ? 'proposal' : 'proposals'} — ` : ''
        const baseTitle = columns!.editsActive
          ? 'Close Edits column'
          : columns!.editsOpen
            ? 'Show Edits column'
            : 'Open Edits column beside the paper'
        return (
          <button
            type="button"
            className={`column-toggle-btn${columns!.editsActive ? '' : ' hidden'}${pending > 0 ? ' has-pending' : ''}`}
            aria-pressed={!!columns!.editsActive}
            data-testid="column-edits-toggle"
            data-pending-count={pending > 0 ? String(pending) : undefined}
            title={`${pendingText}${baseTitle}`}
            onPointerDown={e => e.stopPropagation()}
            onClick={columns!.onToggleEdits}
          >
            <span className="paper-lean-toggle-dot" aria-hidden="true" />
            <span>{pending > 0 ? `Edits · ${pending}` : 'Edits'}</span>
          </button>
        )
      })()}
      {showHistory && (
        <button
          type="button"
          className={`column-toggle-btn${columns!.historyActive ? '' : ' hidden'}`}
          aria-pressed={!!columns!.historyActive}
          data-testid="column-history-toggle"
          title={columns!.historyActive ? 'Close History version column' : columns!.historyOpen ? 'Show History version column' : 'Compare an earlier version beside the paper'}
          onPointerDown={e => e.stopPropagation()}
          onClick={columns!.onToggleHistory}
        >
          <span className="paper-lean-toggle-dot" aria-hidden="true" />
          <span>History</span>
        </button>
      )}
    </span>
  )
}
