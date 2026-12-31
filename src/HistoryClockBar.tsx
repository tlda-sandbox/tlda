import { useEffect, useState, useSyncExternalStore } from 'react'
import {
  getHistoryClock,
  getShowsCorrections,
  hasCorrections,
  historyConfig,
  seekHistoryClock,
  setHistoryClockPlaying,
  setShowsCorrections,
  subscribeHistoryClock,
} from './historyClock'
// The version bar's look; this is the same kind of control.
import './overlays/ShadowHistoryOverlay.css'
import './HistoryClockBar.css'

const timeOfDay = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' })
const day = new Intl.DateTimeFormat(undefined, { month: 'long', day: 'numeric' })

type Tour = typeof import('./historyTour')

function TourCard({ tour }: { tour: Tour }) {
  const { riding, cards, card } = useSyncExternalStore(tour.subscribeTour, tour.getTourState)
  if (!riding || !cards || !card) return null
  return <div className="history-tour-card" role="status">{card}</div>
}

function TourButtons({ tour }: { tour: Tour }) {
  const { riding, cards } = useSyncExternalStore(tour.subscribeTour, tour.getTourState)
  return (
    <span className="history-tour-buttons">
      {riding
        ? <button type="button" className="shadow-scrubber-action" aria-pressed={cards} onClick={() => tour.setTourCards(!cards)}>{cards ? 'Hide cards' : 'Show cards'}</button>
        : <>
            <button type="button" className="shadow-scrubber-action" onClick={() => tour.rideTour('here')}>Join tour here</button>
            <button type="button" className="shadow-scrubber-action" onClick={() => tour.rideTour('left')}>Back to where I left</button>
          </>}
    </span>
  )
}

function WordingButton() {
  const corrected = useSyncExternalStore(subscribeHistoryClock, getShowsCorrections)
  return (
    <button
      type="button"
      className="shadow-scrubber-action history-wording"
      aria-pressed={corrected}
      title={corrected
        ? 'Dictated messages are shown with their mistakes corrected. Click for what the dictation heard.'
        : 'Dictated messages are shown as the dictation heard them. Click for the corrected text.'}
      onClick={() => setShowsCorrections(!corrected)}
    >{corrected ? 'Text: corrected' : 'Text: as dictated'}</button>
  )
}

/** The clock of a history copy, with its scrubber. Draws nothing anywhere else. */
export function HistoryClockBar() {
  const clock = useSyncExternalStore(subscribeHistoryClock, getHistoryClock)
  const [tour, setTour] = useState<Tour | null>(null)
  useEffect(() => {
    if (!historyConfig?.tour?.length) return
    let stop: (() => void) | undefined
    let gone = false
    void import('./historyTour').then(module => {
      if (gone) return
      setTour(module)
      stop = module.startTour()
    })
    return () => { gone = true; stop?.() }
  }, [])
  if (!clock) return null
  const now = new Date(clock.time)
  const place = clock.total ? clock.position / clock.total : 0
  return (
    <div className="history-clock-dock">
      {tour && <TourCard tour={tour} />}
      <div className="shadow-scrubber-bar history-clock" role="group" aria-label="History clock">
        <button
          type="button"
          className="shadow-scrubber-step"
          aria-label={clock.playing ? 'Pause' : 'Play'}
          title={clock.playing ? 'Pause' : 'Play'}
          onClick={() => setHistoryClockPlaying(!clock.playing)}
        >
          <svg width="12" height="12" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
            {clock.playing
              ? <path d="M3 2h3v10H3zM8 2h3v10H8z" />
              : <path d="M3 1.5 12 7 3 12.5z" />}
          </svg>
        </button>
        <div className="shadow-track history-clock-track">
          <div className="shadow-track-rail" />
          <div className="shadow-track-dot selected" style={{ left: `${place * 100}%` }} />
          {/* The control itself, over the drawing: dragging, arrow keys and screen readers. */}
          <input
            type="range"
            className="history-clock-scrubber"
            aria-label="Time"
            aria-valuetext={timeOfDay.format(now)}
            min={0}
            max={clock.total}
            step={100}
            value={clock.position}
            onChange={event => seekHistoryClock(Number(event.currentTarget.value))}
          />
        </div>
        <span className="history-clock-time">
          <span className="history-clock-day">{day.format(now)}</span> {timeOfDay.format(now)}
        </span>
        {hasCorrections && <WordingButton />}
        {tour?.tourHasStops && <TourButtons tour={tour} />}
      </div>
    </div>
  )
}
