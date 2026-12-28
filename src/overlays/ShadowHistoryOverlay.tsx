/**
 * ShadowHistoryOverlay — floating scrubber for navigating shadow repo history.
 *
 * Shows as a slim bar at the bottom of the canvas. The slider has ONE STEP FOR
 * EACH VERSION, oldest at the left, so two hundred builds made in one afternoon
 * take up as much of it as two hundred made over a year. It is a short slider:
 * dragging gets near a version in a long history, and the step buttons or the
 * arrow keys go one at a time from there. With tagged versions only, its steps
 * are those.
 *
 * When changelog data is provided, a 2D space-time scatter panel appears
 * above the scrubber: X = version (the slider's own steps), Y = page position.
 * Each dot marks which document pages changed at each build.
 *
 * Pointer events are handled by BrowseIdle.markEventAsHandled, which prevents
 * TLDraw from calling setPointerCapture on the canvas and stealing the drag.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PanePage } from '../historyPageProof'
import type { ShadowVersion } from '../historyStore'
import type { SideColumnMode, SideColumnSpec } from '../columns/types'
import { placeAmong, stepFrom, tagsOf, type VersionHistory } from '../historyVersions'
import { VersionLabel } from './VersionLabel'
import { SpaceTimeDots, type ChangelogCommit } from './SpaceTimeDots'
import { timeShort } from '../../shared/time-short.mjs'
import './ShadowHistoryOverlay.css'

function formatTime(ts: number): string {
  const now = Date.now()
  const diffMs = now - ts
  const diffMin = Math.floor(diffMs / 60_000)
  if (diffMin < 1) return 'just now'
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 7) return `${diffDay}d ago`
  return timeShort(ts)
}

const modes: Record<SideColumnMode, string> = { 'whole-version': 'Whole version', edits: 'Edits', lean: 'Lean' }

interface Props {
  columns: SideColumnSpec[]
  focusedId: string
  hasLean: boolean
  onFocusColumn: (id: string) => void
  onCloseColumn: (id: string) => void
  onAddColumn: () => void
  onSwitchMode: (mode: SideColumnMode) => void
  /** Every build and the checkout's Git tags; null until the builds arrive. */
  history: VersionHistory | null
  historyError?: string | null
  /** Why the checkout's own tags are missing. */
  tagsError?: string | null
  /** The versions the slider stops at, oldest first. */
  stops: ShadowVersion[]
  taggedOnly: boolean
  onTaggedOnly: (taggedOnly: boolean) => void
  /** Currently displayed version. null = current (no shadow column). */
  activeVersion: ShadowVersion | null
  loading: boolean
  /** Historical-layout failure for the active version; shown in the label. */
  layoutError?: string | null
  /** Show a version, or null for the document as it is now. */
  onPick: (version: ShadowVersion | null) => void
  /* What to do with the version you have scrubbed to. The
     compare affordances sit on the same control as the version scrubber, rather
     than behind a button in the table of contents that would replicate it.
     Undefined while there
     is no version selected, which is when neither action means anything. */
  onToggleWholeDocumentDiff?: () => void
  wholeDocumentDiffVisible?: boolean
  wholeDocumentDiffLoading?: boolean
  wholeDocumentDiffError?: string | null
  wholeDocumentDiffProgress?: string
  wholeDocumentDiffPending?: PanePage | null
  wholeDocumentDiffNotes?: readonly string[]
  onToggleEditBridge?: () => void
  bridgeVisible?: boolean
  bridgeLoading?: boolean
  bridgeError?: string | null
  bridgeBuildCount?: number
  onClose: () => void
  onRealign?: () => void
  /** Changelog data for space-time dots overlay */
  changelog?: { commits: ChangelogCommit[]; totalPages: number }
  /* The project's accepted source revisions, newest first, or null while they
     have not arrived. The slider's own axis spans builds, which begin when the
     project was linked; a paper carried in after months of work has earlier
     revisions the slider cannot reach, and this is how they are chosen.
     Compared the same way a build is: the column renders that revision beside
     the current document. */
  sourceRevisions?: ShadowVersion[] | null
  sourceRevisionsError?: string | null
  onSelectSourceRevision?: (version: ShadowVersion) => void
}

export function ShadowHistoryOverlay({
  columns, focusedId, hasLean, onFocusColumn, onCloseColumn, onAddColumn, onSwitchMode,
  history, historyError, tagsError, stops, taggedOnly, onTaggedOnly,
  activeVersion: shownVersion, loading: loadingShown, layoutError: errorShown, onPick: show, onClose, onRealign, changelog,
  onToggleWholeDocumentDiff, wholeDocumentDiffVisible, wholeDocumentDiffLoading, wholeDocumentDiffError, wholeDocumentDiffPending, wholeDocumentDiffNotes,
  wholeDocumentDiffProgress,
  onToggleEditBridge, bridgeVisible, bridgeLoading, bridgeError, bridgeBuildCount,
  sourceRevisions, sourceRevisionsError, onSelectSourceRevision,
}: Props) {
  // The bar moves at once, on its own. The document hears of a version when the
  // slider or the step buttons settle, so passing a hundred builds doesn't
  // update everything a hundred times.
  const [passing, setPassing] = useState<ShadowVersion | null>(null)
  const mode = columns.find(c => c.id === focusedId)!.mode
  const settling = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => { clearTimeout(settling.current); setPassing(null) }, [shownVersion, mode])
  useEffect(() => () => clearTimeout(settling.current), [])
  const onPick = useCallback((version: ShadowVersion) => {
    clearTimeout(settling.current)
    setPassing(version)
    settling.current = setTimeout(() => { setPassing(null); show(version) }, 200)
  }, [show])
  const activeVersion = passing ?? shownVersion
  const loading = loadingShown && !passing
  const layoutError = passing ? null : errorShown
  const place = useMemo(() => history && activeVersion ? placeAmong(stops, activeVersion, history) : { at: -1, exact: false }, [history, stops, activeVersion])
  const onStep = (direction: 'older' | 'newer') => {
    if (!history || !activeVersion) return
    const next = stepFrom(stops, activeVersion, history, direction)
    if (next) onPick(next)
    // Newer than the newest build is the document as it is now.
    else if (direction === 'newer' && !taggedOnly) show(null)
  }

  const isCurrent = activeVersion === null
  const isAtOldest = place.at < (place.exact ? 1 : 0)
  // Past the newest build is the document as it is now. Past the newest tag
  // are builds without one, which aren't being gone through.
  const isAtNewest = taggedOnly && place.at >= stops.length - 1
  const what = taggedOnly ? 'tagged version' : 'build'
  const tags = tagsOf(history, activeVersion?.hash)

  const whole = mode === 'whole-version'
  const comparing = wholeDocumentDiffVisible && !wholeDocumentDiffError

  let labelText: React.ReactNode
  if (layoutError) {
    labelText = <span title={layoutError}>Shadow unavailable</span>
  } else if (loading && !activeVersion) {
    labelText = <span className="shadow-scrubber-loading">Loading…</span>
  } else if (isCurrent) {
    labelText = <span className="shadow-current-badge">Current</span>
  } else if (activeVersion) {
    const time = formatTime(activeVersion.timestamp)
    const shortHash = activeVersion.hash.slice(0, 7)
    labelText = (
      <>
        {tags.length ? <span className="shadow-tag" title={tags.map(({ name }) => name).join(', ')}>{tags[0].name}</span> : <span className="shadow-time">{time}</span>}
        <span style={{ opacity: 0.45, marginLeft: 4, fontFamily: 'monospace', fontSize: 10 }}>{shortHash}</span>
      </>
    )
  }

  const handleDotClick = useCallback((commit: ChangelogCommit) => {
    onPick({ hash: commit.hash, timestamp: commit.timestamp })
  }, [onPick])
  // A dot stands over its version's step.
  const dotPosition = useCallback((commit: ChangelogCommit) => {
    const at = stops.findIndex(stop => stop.hash === commit.hash)
    return at < 0 ? null : at / Math.max(stops.length - 1, 1)
  }, [stops])

  // The selected revision is identified by hash, so the control keeps showing
  // which one is compared after the version label has moved on.
  const activeSourceRevision = sourceRevisions?.some(r => r.hash === activeVersion?.hash)
    ? activeVersion?.hash ?? ''
    : ''
  const handleSourceRevision = useCallback((event: React.ChangeEvent<HTMLSelectElement>) => {
    const chosen = sourceRevisions?.find(r => r.hash === event.target.value)
    if (chosen && onSelectSourceRevision) onSelectSourceRevision(chosen)
  }, [sourceRevisions, onSelectSourceRevision])

  return (
    <div className="shadow-scrubber-container active">
      {whole && <>
      {/* Space-time dots panel — above the scrubber bar */}
      {changelog && (
        <SpaceTimeDots changelog={changelog} position={dotPosition} onSelect={handleDotClick} />
      )}

      {(layoutError || wholeDocumentDiffError || historyError) && (
        <div role="alert" className="shadow-history-error">{layoutError || wholeDocumentDiffError || historyError}</div>
      )}
      {loading && activeVersion && !layoutError && !wholeDocumentDiffError && (
        <div role="status" className="shadow-history-error">
          Loading version {activeVersion.hash.slice(0, 7)}…
        </div>
      )}
      {wholeDocumentDiffPending && !wholeDocumentDiffError && (
        <div role="status" className="shadow-history-error">
          Scroll to page {wholeDocumentDiffPending.page} in the {wholeDocumentDiffPending.pane === 'current' ? 'current' : 'old'} column to see a change.
        </div>
      )}
      {wholeDocumentDiffNotes && wholeDocumentDiffNotes.length > 0 && !wholeDocumentDiffError && (wholeDocumentDiffNotes.length === 1
        ? <div role="status" className="shadow-history-error">{wholeDocumentDiffNotes[0]}</div>
        : (
          <details className="shadow-history-error">
            <summary>{wholeDocumentDiffNotes.length} things the highlights don’t show</summary>
            <ul>{wholeDocumentDiffNotes.map(note => <li key={note}>{note}</li>)}</ul>
          </details>
        ))}
      </>}
      <div className="shadow-scrubber-bar">
        {columns.length > 1 && (
          <div className="shadow-column-tabs" role="group" aria-label="Open columns">
            {columns.map((column, i) => {
              const label = column.mode === 'whole-version' ? column.version?.hash.slice(0, 7) : modes[column.mode]
              const title = `Column ${i + 1} · ${label}`
              return (
                <span key={column.id} className="shadow-column-tab" data-focused={column.id === focusedId}>
                  <button type="button" className="shadow-scrubber-action" aria-pressed={column.id === focusedId}
                    title={title} onClick={() => onFocusColumn(column.id)}>{i + 1} · {label}</button>
                  <button type="button" className="shadow-scrubber-close" aria-label={`Close ${title}`}
                    onClick={() => onCloseColumn(column.id)}>×</button>
                </span>
              )
            })}
          </div>
        )}
        <div className="shadow-column-modes" role="group" aria-label="Column mode">
          {(Object.keys(modes) as SideColumnMode[]).map(value => (value !== 'lean' || hasLean) && (
            <button key={value} type="button" aria-pressed={mode === value}
              className={`shadow-scrubber-action${mode === value ? ' active' : ''}`}
              onClick={() => onSwitchMode(value)}>{modes[value]}</button>
          ))}
          <button type="button" className="shadow-scrubber-step" onClick={onAddColumn}
            title={whole ? 'Add Edits column' : 'Add Whole version column'} aria-label="Add column">+</button>
          {columns.length === 1 && (
            <button className="shadow-scrubber-close" onClick={onClose} title={whole ? 'Close history' : 'Close column'}>×</button>
          )}
        </div>
        {whole && <>
        {/* An overnight run is as many steps as the agent made builds, so the
            far end of the history needs one click rather than N. The slider
            reaches it too; a button says so. */}
        <button
          className="shadow-scrubber-step"
          disabled={isAtOldest}
          onClick={() => stops[0] && onPick(stops[0])}
          title={`Oldest ${what}`}
        >⏮</button>

        <button
          className="shadow-scrubber-step"
          disabled={isAtOldest}
          onClick={() => onStep('older')}
          title={`Older (one ${what})`}
        >‹</button>

        <input
          type="range"
          className={`shadow-scrubber-range${place.exact ? '' : ' between'}`}
          min={0}
          // At the right until the builds arrive: history opens on the newest.
          max={history ? Math.max(stops.length - 1, 0) : 1}
          value={history ? Math.max(place.at, 0) : 1}
          disabled={!stops.length}
          onChange={event => { const stop = stops[Number(event.target.value)]; if (stop) onPick(stop) }}
          title={`Drag to go through the ${what}s: newest at the right. Arrow keys go one at a time.`}
          aria-valuetext={activeVersion ? `${tags[0]?.name ?? formatTime(activeVersion.timestamp)}, ${activeVersion.hash.slice(0, 7)}` : undefined}
        />

        <button
          className="shadow-scrubber-step"
          disabled={isCurrent || isAtNewest}
          onClick={() => onStep('newer')}
          title={`Newer (one ${what})`}
        >›</button>

        <VersionLabel
          history={history}
          tagsError={tagsError}
          taggedOnly={taggedOnly}
          onPick={onPick}
          onTaggedOnly={onTaggedOnly}
        >{labelText}</VersionLabel>

        {/* The compare affordances are on the same
            control as the scrubber for versions. Choosing a source
            revision is one of them, so it sits here rather than in a panel of
            its own. */}
        {onSelectSourceRevision && (sourceRevisions?.length || sourceRevisionsError) && (
          <select
            className="shadow-scrubber-source-revision"
            value={activeSourceRevision}
            disabled={!sourceRevisions?.length}
            onChange={handleSourceRevision}
            title={sourceRevisionsError
              || 'Compare against a revision of the source, including revisions older than the first build'}
          >
            <option value="">
              {sourceRevisionsError ? 'Source revisions unavailable' : 'Source revision…'}
            </option>
            {(sourceRevisions ?? []).map(revision => (
              <option key={revision.hash} value={revision.hash}>
                {`${timeShort(revision.timestamp)} · ${revision.hash.slice(0, 7)}${revision.message ? ` · ${revision.message.slice(0, 60)}` : ''}`}
              </option>
            ))}
          </select>
        )}

        {onToggleWholeDocumentDiff && (
          <button
            className={`shadow-scrubber-action${comparing ? ' active' : ''}`}
            onClick={onToggleWholeDocumentDiff}
            aria-pressed={wholeDocumentDiffError ? undefined : comparing}
            title={wholeDocumentDiffError ? 'Dismiss comparison error' : comparing ? 'Stop comparing changes' : 'Highlight changes between the current and historical document'}
          >
            {wholeDocumentDiffError ? 'Dismiss error' : wholeDocumentDiffLoading ? `Cancel ${wholeDocumentDiffProgress || ''}` : comparing ? 'Hide diff' : 'Show diff'}
          </button>
        )}

        {onToggleEditBridge && (
          <button
            className={`shadow-scrubber-action${bridgeVisible ? ' active' : ''}`}
            onClick={onToggleEditBridge}
            disabled={bridgeLoading}
            title={bridgeError || 'Expand the builds between these two versions into the gap'}
          >
            {bridgeLoading
              ? 'Expanding…'
              : bridgeError
                ? 'Bridge failed'
                : bridgeVisible
                  ? `Hide edit bridge${bridgeBuildCount ? ` (${bridgeBuildCount})` : ''}`
                  : 'Show edit bridge'}
          </button>
        )}

        {onRealign && !isCurrent && (
          <button
            className="shadow-scrubber-realign"
            onClick={onRealign}
            title="Re-align columns to viewport center"
          >⊙</button>
        )}

        </>}
      </div>

    </div>
  )
}
