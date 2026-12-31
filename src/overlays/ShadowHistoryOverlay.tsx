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

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { HistoryMap, historyMapHeight } from './HistoryMap'
import { stretched, type Stretch } from './stretch'
import { layoutHistoryTrackDots } from '../columns/sideColumnsModel'
import { reportUiError } from '../lib/reportUiError'
import type { PanePage } from '../historyPageProof'
import type { DiffNote } from '../printedDiff'
import type { ShadowVersion } from '../historyStore'
import { namedVersions, placeAmong, stepFrom, tagsOf, type VersionHistory } from '../historyVersions'
import { VersionLabel } from './VersionLabel'
import { VersionOpening } from './VersionOpening'
import type { ChangelogCommit } from './SpaceTimeDots'
import { SETTLE_MS } from '../tapShowsControls'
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

/** How near a name the handle comes to rest on it. */
const CATCH = 4
/** A mouse on its way across the slider doesn't open what is over it. */
const PAUSE_MS = 200
/** Long enough for a mouse to cross from the slider to a name. */
const CROSSING_MS = 250
/** How long it stays for a finger, which has to come off the slider to press something. */
const STAYS_MS = 5000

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
  wholeDocumentDiffNotes?: readonly DiffNote[]
  /** Bring a page the notes name into view. */
  onGoToPage?: (page: PanePage) => void
  onClose: () => void
  onRealign?: () => void
  /** The pages each version changed, as they are now; null until they arrive. */
  changelog: { commits: ChangelogCommit[]; totalPages: number } | null
  /** The page of the paper being read, or null when none is. */
  pageOnScreen: () => number | null
}

export function ShadowHistoryOverlay({
  versionColumns, selectedColumnId, onSelectColumn,
  history, historyError, tagsError, stops,
  activeVersion: shownVersion, loading: loadingShown, layoutError: errorShown, onPick: show, onClose, onRealign, changelog, pageOnScreen,
  onToggleWholeDocumentDiff, wholeDocumentDiffVisible, wholeDocumentDiffLoading, wholeDocumentDiffError, wholeDocumentDiffPending, wholeDocumentDiffNotes, onGoToPage,
  wholeDocumentDiffProgress,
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
    else if (direction === 'newer') show(null)
  }, [history, activeVersion, stops, onPick, show])

  // Closing the notes closes these ones: a comparison that finds others says so.
  const [closedNotes, setClosedNotes] = useState<string | null>(null)
  const notesKey = JSON.stringify([activeVersion?.hash, wholeDocumentDiffNotes])

  const isCurrent = activeVersion === null
  const isAtOldest = place.at < (place.exact ? 1 : 0)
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
    const name = activeVersion.calledAs ?? tags[0]?.name
    const at = tags.find(tag => tag.name === name)?.at ?? activeVersion.timestamp, time = formatTime(at)
    labelText = (
      <>
        {/* With a name after it, the day is enough. */}
        <span className="shadow-time">{name && !/ago$|now$/.test(time) ? new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : time}</span>
        {name && <span className="shadow-tag" title={tags.map(({ name }) => name).join(', ') || name}>{name}</span>}
      </>
    )
  }

  /** The page first: a version that opens is put level with what is on the screen. */
  const goToChange = useCallback((version: ShadowVersion, page: number) => {
    onGoToPage?.({ pane: 'current', page })
    if (version.hash === activeVersion?.hash) onRealign?.()
    else pickFromMap.current(version)
  }, [onGoToPage, onRealign, activeVersion?.hash])
  const pickFromMap = useRef((_version: ShadowVersion) => {})

  // Multi-dot timeline track geometry & pointer scrubbing.
  const trackRef = useRef<HTMLDivElement>(null)
  const draggingPointerRef = useRef<number | null>(null)
  const maxStop = Math.max(stops.length - 1, 0)

  // What the slider passes shows while it is pointed at: under a mouse, or a
  // finger that is on it or just was. From then on the versions are spread
  // around the handle, and wherever it is let go of, it stays, and they spread
  // around it there. The names nearest that place are written out, and stay as
  // they are while the pointer goes up to one.
  const containerRef = useRef<HTMLDivElement>(null)
  const [pointing, setPointing] = useState<{ near: number; track: { left: number; width: number; within: number } } | null>(null)
  const leaving = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(leaving.current), [])
  const opening = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(opening.current), [])
  // When a finger last came off the slider: that doesn't press what it is over.
  const lifted = useRef(-Infinity), refused = useRef(false)
  const [spread, setSpread] = useState<Stretch & { width: number } | null>(null)
  const evenly = useCallback((at: number) => (history && maxStop > 0 ? Math.max(0, Math.min(maxStop, at)) / maxStop : 1), [history, maxStop])
  const { across: spreadAcross, version: spreadVersion } = useMemo(
    () => spread ? stretched(spread, maxStop, spread.width) : { across: evenly, version: (across: number) => across * maxStop },
    [spread, maxStop, evenly],
  )
  const across = useCallback((at: number) => spreadAcross(Math.max(0, Math.min(maxStop, at))), [spreadAcross, maxStop])
  const pointAt = useCallback((clientX: number) => {
    clearTimeout(leaving.current)
    clearTimeout(opening.current)
    const box = containerRef.current?.getBoundingClientRect(), track = trackRef.current?.getBoundingClientRect()
    if (!box || !track) return
    // It can have been stepped along since it was last let go of.
    if (history && !pointing) setSpread({ at: Math.max(0, Math.min(maxStop, place.at)), where: across(place.at), width: track.width })
    setPointing({ near: clientX - box.left, track: { left: track.left - box.left, width: track.width, within: box.width } })
  }, [history, maxStop, place.at, across, pointing])
  /** A press or a drag is over, on a version whose handle stays where it is. */
  const spreadAround = useCallback((version: ShadowVersion) => {
    if (!history) return
    const at = Math.max(0, Math.min(maxStop, placeAmong(stops, version, history).at))
    setSpread({ at, where: across(at), width: trackRef.current?.getBoundingClientRect().width ?? 0 })
  }, [history, stops, maxStop, across])
  const stopPointing = useCallback((pointerType: string) => {
    clearTimeout(leaving.current)
    clearTimeout(opening.current)
    if (draggingPointerRef.current === null) leaving.current = setTimeout(() => setPointing(null), pointerType === 'mouse' ? CROSSING_MS : STAYS_MS)
  }, [])
  /** A mouse is over the slider: what is over it opens after a moment, and then follows. */
  const hover = (clientX: number) => {
    clearTimeout(opening.current)
    if (pointing) pointAt(clientX)
    else opening.current = setTimeout(() => drag.current.pointAt(clientX), PAUSE_MS)
  }
  const names = useMemo(() => (history ? namedVersions(history) : []), [history])

  const pickAtClientX = useCallback((clientX: number) => {
    const track = trackRef.current
    if (!track || !stops.length) return
    const rect = track.getBoundingClientRect()
    if (rect.width <= 0) return
    const fraction = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    // The handle catches lightly on a name. The version beside it is still there for whoever goes a little further.
    const aimed = names.reduce<{ version: ShadowVersion; away: number } | null>((best, { version, at }) => {
      const away = Math.abs(across(at) - fraction) * rect.width
      return away <= CATCH && (!best || away < best.away) ? { version, away } : best
    }, null)
    const stop = aimed?.version ?? stops[Math.max(0, Math.min(maxStop, Math.round(spreadVersion(fraction))))]
    if (stop) onPick(stop)
    return stop
  }, [stops, maxStop, onPick, names, across, spreadVersion])
  // A drag goes on through many renders, on the slider as it is then.
  const drag = useRef({ pickAtClientX, spreadAround, pointAt })
  drag.current = { pickAtClientX, spreadAround, pointAt }

  pickFromMap.current = version => { spreadAround(version); onPick(version) }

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
    // Taking hold of a handle picks nothing yet.
    let movedPastSlop = !selectId
    let picked: ShadowVersion | undefined
    draggingPointerRef.current = pointerId
    const captureEl = trackRef.current ?? event.currentTarget
    try { captureEl.setPointerCapture(pointerId) } catch { /* synthetic or ended pointer */ }
    pointAt(event.clientX)
    // The versions spread around what was pressed, so the drag from there goes through them one by one.
    if (movedPastSlop) picked = pickAtClientX(event.clientX)
    if (picked) spreadAround(picked)
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId || draggingPointerRef.current !== pointerId) return
      if (!movedPastSlop) {
        if (Math.abs(ev.clientX - startX) < 4) return
        movedPastSlop = true
      }
      drag.current.pointAt(ev.clientX)
      picked = drag.current.pickAtClientX(ev.clientX) ?? picked
    }
    const onEnd = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      draggingPointerRef.current = null
      if (picked) drag.current.spreadAround(picked)
      // A mouse can still be over it.
      if (ev.pointerType !== 'mouse' || !trackRef.current?.contains(document.elementFromPoint(ev.clientX, ev.clientY))) stopPointing(ev.pointerType)
      if (ev.pointerType !== 'mouse') lifted.current = performance.now()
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

  // Compute dot positions for every open Version column, fanning colliding dots
  // horizontally along the rail so every dot keeps an unobstructed click/tap target.
  const markers = useMemo(() => {
    const raw = versionColumns.map(col => {
      const isSelected = col.id === selectedColumnId
      const version = isSelected ? (activeVersion ?? col.version) : col.version
      const loc = history ? placeAmong(stops, version, history) : { at: maxStop, exact: true }
      const fraction = across(loc.at)
      const colTags = tagsOf(history, version.hash)
      const name = version.calledAs ?? colTags[0]?.name ?? formatTime(version.timestamp)
      return {
        id: col.id,
        isSelected,
        exact: isSelected ? place.exact : loc.exact,
        fraction,
        version,
        label: `${name}, ${version.hash.slice(0, 7)}`,
      }
    })
    return layoutHistoryTrackDots(raw)
  }, [versionColumns, selectedColumnId, activeVersion, history, stops, maxStop, place.exact, across])

  const selectedMarker = markers.find(m => m.isSelected) ?? {
    id: selectedColumnId,
    isSelected: true,
    exact: place.exact,
    fraction: across(place.at),
    renderFraction: across(place.at),
    version: activeVersion,
    label: activeVersion ? `${activeVersion.calledAs ?? tags[0]?.name ?? formatTime(activeVersion.timestamp)}, ${activeVersion.hash.slice(0, 7)}` : 'Current',
    dx: 0,
  }
  const peerMarkers = markers.filter(m => !m.isSelected)
  useEffect(() => {
    if (layoutError) {
      reportUiError({
        surface: 'history',
        action: 'layout',
        error: layoutError,
        context: { version: activeVersion?.hash?.slice(0, 7) ?? null },
      })
    }
  }, [layoutError, activeVersion?.hash])

  useEffect(() => {
    if (wholeDocumentDiffError) {
      reportUiError({
        surface: 'history',
        action: 'whole-doc-diff',
        error: wholeDocumentDiffError,
        context: { version: activeVersion?.hash?.slice(0, 7) ?? null },
      })
    }
  }, [wholeDocumentDiffError, activeVersion?.hash])

  const dotLeft = (fraction: number, dx: number) =>
    dx === 0 ? `${fraction * 100}%` : `calc(${fraction * 100}% ${dx > 0 ? '+' : '-'} ${Math.abs(dx)}px)`

  return (
    <div ref={containerRef} className="shadow-scrubber-container active">
      {pointing && history && (
        <div onPointerEnter={() => clearTimeout(leaving.current)} onPointerLeave={event => stopPointing(event.pointerType)}
          onPointerDownCapture={event => { if (event.pointerType !== 'mouse' && performance.now() - lifted.current < SETTLE_MS) refused.current = true; else refused.current = false }}
          onPointerUpCapture={event => { if (refused.current) event.stopPropagation() }}
          onClickCapture={event => { if (refused.current) event.stopPropagation() }}>
          <HistoryMap names={names} builds={stops} track={pointing.track} near={pointing.near} active={activeVersion?.hash ?? null} across={across} onPick={pickFromMap.current} changelog={changelog} pageOnScreen={pageOnScreen} onGoToChange={goToChange} />
        </div>
      )}

      <div className="shadow-scrubber-says" style={pointing && history ? { bottom: `calc(100% + ${historyMapHeight(!!changelog) + 10}px)` } : undefined}>
        <VersionOpening />
        {(layoutError || wholeDocumentDiffError || historyError) && (
          <div role="alert" className="shadow-history-error">{layoutError || wholeDocumentDiffError || historyError}</div>
        )}
        {loading && activeVersion && !layoutError && !wholeDocumentDiffError && (
          <div role="status">Getting {activeVersion.calledAs ?? tags[0]?.name ?? activeVersion.hash.slice(0, 7)} ready…</div>
        )}
        {wholeDocumentDiffPending && !wholeDocumentDiffError && (
          <div role="status">
            Scroll to page {wholeDocumentDiffPending.page} in the {wholeDocumentDiffPending.pane === 'current' ? 'current' : 'old'} column to see a change.
          </div>
        )}
        {!wholeDocumentDiffError && !!wholeDocumentDiffNotes?.length && closedNotes !== notesKey && (
          <div role="status" className="shadow-diff-notes">
            <button type="button" className="shadow-scrubber-close" onClick={() => setClosedNotes(notesKey)} title="Close" aria-label="Close these notes">×</button>
            {wholeDocumentDiffNotes.some(note => note.pages) && <b>Not shown by the highlights</b>}
            {wholeDocumentDiffNotes.map(({ says, pane, pages }) => (
              <p key={`${pane}:${says}`}>
                {says}{pane && pages && <>: {pane === 'historical' ? 'old ' : ''}{pages.length > 1 ? 'pages' : 'page'}{' '}
                  {pages.map((page, i) => (
                    <Fragment key={page}><span><button type="button" onClick={() => onGoToPage?.({ pane, page })} title={`Go to ${pane === 'historical' ? 'old ' : ''}page ${page}`}>{page}</button>{i < pages.length - 1 && ','}</span> </Fragment>
                  ))}</>}
              </p>
            ))}
          </div>
        )}
      </div>

      <div className="shadow-scrubber-bar">
        <button
          type="button"
          className="shadow-scrubber-step"
          disabled={isAtOldest}
          onClick={() => stops[0] && onPick(stops[0])}
          title="Oldest build"
        >⏮</button>

        <button
          type="button"
          className="shadow-scrubber-step"
          disabled={isAtOldest}
          onClick={() => onStep('older')}
          title="Older (one build)"
        >‹</button>

        <div
          ref={trackRef}
          className={`shadow-track${!stops.length ? ' disabled' : ''}`}
          onPointerDown={event => beginTrackScrub(event)}
          onPointerEnter={event => { if (event.pointerType === 'mouse') hover(event.clientX) }}
          onPointerMove={event => { if (event.pointerType === 'mouse' && draggingPointerRef.current === null) hover(event.clientX) }}
          onPointerLeave={event => { if (event.pointerType === 'mouse') stopPointing(event.pointerType) }}
        >
          <div className="shadow-track-rail" />
          {peerMarkers.map(marker => (
            <button
              key={marker.id}
              type="button"
              className="shadow-track-dot peer"
              data-version-column-dot={marker.id}
              data-selected="false"
              style={{ left: dotLeft(marker.renderFraction, marker.dx) }}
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
            style={{ left: dotLeft(selectedMarker.renderFraction, selectedMarker.dx) }}
            onPointerDown={event => beginTrackScrub(event, selectedMarker.id)}
            onKeyDown={onTrackKeyDown}
          />
        </div>

        <button
          type="button"
          className="shadow-scrubber-step"
          disabled={isCurrent}
          onClick={() => onStep('newer')}
          title="Newer (one build)"
        >›</button>

        <VersionLabel
          history={history}
          tagsError={tagsError}
          onPick={onPick}
        >{labelText}</VersionLabel>

        {onToggleWholeDocumentDiff && (
          <button
            type="button"
            className={`shadow-scrubber-action${comparing ? ' active' : ''}`}
            onClick={() => { setClosedNotes(null); onToggleWholeDocumentDiff() }}
            aria-pressed={wholeDocumentDiffError ? undefined : comparing}
            title={wholeDocumentDiffError ? 'Dismiss comparison error' : comparing ? 'Stop comparing changes' : 'Highlight changes between the current and historical document'}
          >
            {wholeDocumentDiffError ? 'Dismiss error' : wholeDocumentDiffLoading ? `Cancel ${wholeDocumentDiffProgress || ''}` : comparing ? 'Hide diff' : 'Show diff'}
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
