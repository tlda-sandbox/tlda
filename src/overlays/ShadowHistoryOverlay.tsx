/**
 * ShadowHistoryOverlay — floating scrubber for navigating shadow repo history.
 *
 * Purely History: mounts only when a Version column is visible on the canvas,
 * never manages Edits or Lean. The slider has ONE STEP FOR EACH VERSION, oldest
 * at the left, so two hundred builds made in one afternoon take up as much of
 * it as two hundred made over a year.
 *
 * When multiple Version columns are open, each has a dot on the timeline track:
 * the selected column is the solid indigo draggable thumb, and every other open
 * Version column is a clickable/draggable ring dot at its build position.
 *
 * Pointer events are handled by BrowseIdle.markEventAsHandled, which prevents
 * TLDraw from calling setPointerCapture on the canvas and stealing the drag.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import type { PanePage } from '../historyPageProof'
import type { ShadowVersion } from '../historyStore'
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

export interface HistoryColumnMarker {
  id: string
  version: ShadowVersion
  active: boolean
}

interface Props {
  /** Open Version columns represented as dots on the timeline track. */
  versionColumns: HistoryColumnMarker[]
  /** Which Version column the scrubber controls right now. */
  selectedColumnId: string
  onSelectColumn: (id: string) => void
  /** Every build and the checkout's Git tags; null until the builds arrive. */
  history: VersionHistory | null
  historyError?: string | null
  /** Why the checkout's own tags are missing. */
  tagsError?: string | null
  /** The versions the slider stops at, oldest first. */
  stops: ShadowVersion[]
  taggedOnly: boolean
  onTaggedOnly: (taggedOnly: boolean) => void
  /** Currently displayed version of the selected column. null = current. */
  activeVersion: ShadowVersion | null
  loading: boolean
  /** Historical-layout failure for the active version; shown in the label. */
  layoutError?: string | null
  /** Show a version in the selected column, or null to close it. */
  onPick: (version: ShadowVersion | null) => void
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
  sourceRevisions?: ShadowVersion[] | null
  sourceRevisionsError?: string | null
  onSelectSourceRevision?: (version: ShadowVersion) => void
}

export function ShadowHistoryOverlay({
  versionColumns, selectedColumnId, onSelectColumn,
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
  const settling = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => { clearTimeout(settling.current); setPassing(null) }, [shownVersion, selectedColumnId])
  useEffect(() => () => clearTimeout(settling.current), [])
  const onPick = useCallback((version: ShadowVersion) => {
    clearTimeout(settling.current)
    setPassing(version)
    settling.current = setTimeout(() => { setPassing(null); show(version) }, 200)
  }, [show])
  const activeVersion = passing ?? shownVersion
  const loading = loadingShown && !passing
  const layoutError = passing ? null : errorShown
  const place = useMemo(
    () => (history && activeVersion ? placeAmong(stops, activeVersion, history) : { at: -1, exact: false }),
    [history, stops, activeVersion],
  )
  const onStep = useCallback((direction: 'older' | 'newer') => {
    if (!history || !activeVersion) return
    const next = stepFrom(stops, activeVersion, history, direction)
    if (next) onPick(next)
    // Newer than the newest build is the document as it is now.
    else if (direction === 'newer' && !taggedOnly) show(null)
  }, [history, activeVersion, stops, onPick, taggedOnly, show])

  const isCurrent = activeVersion === null
  const isAtOldest = place.at < (place.exact ? 1 : 0)
  const isAtNewest = taggedOnly && place.at >= stops.length - 1
  const what = taggedOnly ? 'tagged version' : 'build'
  const tags = tagsOf(history, activeVersion?.hash)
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
        {tags.length
          ? <span className="shadow-tag" title={tags.map(({ name }) => name).join(', ')}>{tags[0].name}</span>
          : <span className="shadow-time">{time}</span>}
        <span style={{ opacity: 0.45, marginLeft: 4, fontFamily: 'monospace', fontSize: 10 }}>{shortHash}</span>
      </>
    )
  }

  const handleDotClick = useCallback((commit: ChangelogCommit) => {
    onPick({ hash: commit.hash, timestamp: commit.timestamp })
  }, [onPick])
  const dotPosition = useCallback((commit: ChangelogCommit) => {
    const at = stops.findIndex(stop => stop.hash === commit.hash)
    return at < 0 ? null : at / Math.max(stops.length - 1, 1)
  }, [stops])

  const activeSourceRevision = sourceRevisions?.some(r => r.hash === activeVersion?.hash)
    ? activeVersion?.hash ?? ''
    : ''
  const handleSourceRevision = useCallback((event: React.ChangeEvent<HTMLSelectElement>) => {
    const chosen = sourceRevisions?.find(r => r.hash === event.target.value)
    if (chosen && onSelectSourceRevision) onSelectSourceRevision(chosen)
  }, [sourceRevisions, onSelectSourceRevision])

  // Multi-dot timeline track geometry & pointer scrubbing.
  const trackRef = useRef<HTMLDivElement>(null)
  const draggingPointerRef = useRef<number | null>(null)
  const maxStop = Math.max(stops.length - 1, 0)
  const stopFraction = (at: number) => (history ? (maxStop > 0 ? Math.max(0, Math.min(maxStop, at)) / maxStop : 1) : 1)

  const pickAtClientX = useCallback((clientX: number) => {
    const track = trackRef.current
    if (!track || !stops.length) return
    const rect = track.getBoundingClientRect()
    if (rect.width <= 0) return
    const fraction = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    const idx = Math.round(fraction * (stops.length - 1))
    const stop = stops[idx]
    if (stop) onPick(stop)
  }, [stops, onPick])

  const beginTrackScrub = (event: ReactPointerEvent<HTMLElement>, selectId?: string) => {
    if (event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    event.stopPropagation()
    const switchingPeer = Boolean(selectId && selectId !== selectedColumnId)
    if (switchingPeer && selectId) {
      onSelectColumn(selectId)
    }
    if (!stops.length) return
    const pointerId = event.pointerId
    const startX = event.clientX
    let movedPastSlop = !switchingPeer
    draggingPointerRef.current = pointerId
    const captureEl = trackRef.current ?? event.currentTarget
    try { captureEl.setPointerCapture(pointerId) } catch { /* synthetic or ended pointer */ }
    if (movedPastSlop) {
      pickAtClientX(event.clientX)
    }
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId || draggingPointerRef.current !== pointerId) return
      if (!movedPastSlop) {
        if (Math.abs(ev.clientX - startX) < 4) return
        movedPastSlop = true
      }
      pickAtClientX(ev.clientX)
    }
    const onEnd = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      draggingPointerRef.current = null
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onEnd, true)
      window.removeEventListener('pointercancel', onEnd, true)
      try {
        if (captureEl.hasPointerCapture?.(pointerId)) captureEl.releasePointerCapture(pointerId)
      } catch { /* pointer capture already released */ }
    }
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onEnd, true)
    window.addEventListener('pointercancel', onEnd, true)
  }

  const onTrackKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!stops.length) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      event.preventDefault()
      event.stopPropagation()
      onStep('older')
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      onStep('newer')
    } else if (event.key === 'Home' && stops[0]) {
      event.preventDefault()
      event.stopPropagation()
      onPick(stops[0])
    } else if (event.key === 'End' && stops.length) {
      event.preventDefault()
      event.stopPropagation()
      onPick(stops[stops.length - 1])
    }
  }

  // Compute dot positions for every open Version column, offsetting peers slightly
  // vertically if two columns sit at the same build stop.
  const markers = useMemo(() => {
    const raw = versionColumns.map(col => {
      const isSelected = col.id === selectedColumnId
      const version = isSelected ? (activeVersion ?? col.version) : col.version
      const loc = history ? placeAmong(stops, version, history) : { at: maxStop, exact: true }
      const fraction = stopFraction(loc.at)
      const colTags = tagsOf(history, version.hash)
      const name = colTags[0]?.name ?? formatTime(version.timestamp)
      return {
        id: col.id,
        isSelected,
        exact: isSelected ? place.exact : loc.exact,
        fraction,
        version,
        label: `${name}, ${version.hash.slice(0, 7)}`,
      }
    })
    const seen = new Map<number, number>()
    return raw.map(item => {
      const bucket = Math.round(item.fraction * 40)
      const count = seen.get(bucket) ?? 0
      seen.set(bucket, count + 1)
      const dy = item.isSelected ? 0 : (count % 2 === 1 ? -4 : 4)
      return { ...item, dy }
    })
  }, [versionColumns, selectedColumnId, activeVersion, history, stops, maxStop, place.exact])

  const selectedMarker = markers.find(m => m.isSelected) ?? {
    id: selectedColumnId,
    isSelected: true,
    exact: place.exact,
    fraction: stopFraction(place.at),
    version: activeVersion,
    label: activeVersion ? `${tags[0]?.name ?? formatTime(activeVersion.timestamp)}, ${activeVersion.hash.slice(0, 7)}` : 'Current',
    dy: 0,
  }
  const peerMarkers = markers.filter(m => !m.isSelected)

  return (
    <div className="shadow-scrubber-container active">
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

      <div className="shadow-scrubber-bar">
        <button
          type="button"
          className="shadow-scrubber-step"
          disabled={isAtOldest}
          onClick={() => stops[0] && onPick(stops[0])}
          title={`Oldest ${what}`}
        >⏮</button>

        <button
          type="button"
          className="shadow-scrubber-step"
          disabled={isAtOldest}
          onClick={() => onStep('older')}
          title={`Older (one ${what})`}
        >‹</button>

        <div
          ref={trackRef}
          className={`shadow-track${!stops.length ? ' disabled' : ''}`}
          title={`Drag to go through the ${what}s: newest at the right. Arrow keys go one at a time.`}
          onPointerDown={event => beginTrackScrub(event)}
        >
          <div className="shadow-track-rail" />
          {peerMarkers.map(marker => (
            <button
              key={marker.id}
              type="button"
              className="shadow-track-dot peer"
              data-version-column-dot={marker.id}
              data-selected="false"
              style={{ left: `${marker.fraction * 100}%`, marginTop: marker.dy }}
              aria-label={`Control version column ${marker.label}`}
              title={`${marker.label} — click or drag to control this column`}
              onPointerDown={event => beginTrackScrub(event, marker.id)}
              onClick={event => { event.stopPropagation(); onSelectColumn(marker.id) }}
            />
          ))}
          <button
            type="button"
            role="slider"
            className={`shadow-track-dot selected${selectedMarker.exact ? '' : ' between'}`}
            data-version-column-dot={selectedMarker.id}
            data-selected="true"
            disabled={!stops.length}
            aria-label="Version history"
            aria-valuemin={0}
            aria-valuemax={maxStop}
            aria-valuenow={history ? Math.max(place.at, 0) : maxStop}
            aria-valuetext={selectedMarker.label}
            style={{ left: `${selectedMarker.fraction * 100}%` }}
            onPointerDown={event => beginTrackScrub(event, selectedMarker.id)}
            onKeyDown={onTrackKeyDown}
          />
        </div>

        <button
          type="button"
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
            type="button"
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
            type="button"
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
            type="button"
            className="shadow-scrubber-realign"
            onClick={onRealign}
            title="Re-align columns to viewport center"
          >⊙</button>
        )}

        <button
          type="button"
          className="shadow-scrubber-close"
          onClick={onClose}
          title="Close history"
          aria-label="Close history"
        >×</button>
      </div>
    </div>
  )
}
