import { useEffect, useState, useSyncExternalStore } from 'react'
import {
  getHistoryClock,
  getShowsCorrections,
  hasCorrections,
  historyConfig,
  opensReplay,
  seekHistoryClock,
  setHistoryClockPlaying,
  setShowsCorrections,
  subscribeHistoryClock,
} from './historyClock'
import { HistoryBeside } from './HistoryBeside'
import { HistoryTourCard } from './HistoryTourCard'
// The version bar's look; this is the same kind of control.
import './overlays/ShadowHistoryOverlay.css'
import './HistoryClockBar.css'

const timeOfDay = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' })
const day = new Intl.DateTimeFormat(undefined, { month: 'long', day: 'numeric' })

type Tour = typeof import('./historyTour')

// What the guide may move. Not the reader's own camera link, which shares a
// viewport with other people; only its look is the same.
const LINKS = {
  camera: { name: 'Camera', on: 'The guide moves the paper. Click to keep it where you put it.', off: 'The paper stays where you put it. Click to go back to the guide\'s place in it.' },
  layout: { name: 'Layout', on: 'The guide arranges the panels. Click to keep them as you have them.', off: 'The panels stay as you have them. Click to go back to the guide\'s layout.' },
} as const

function TourButtons({ tour }: { tour: Tour }) {
  const state = useSyncExternalStore(tour.subscribeTour, tour.getTourState)
  return (
    <span className="history-tour-buttons">
      <button type="button" className="shadow-scrubber-action history-cards" aria-pressed={state.cards} onClick={() => tour.setTourCards(!state.cards)}>{state.cards ? 'Hide cards' : 'Show cards'}</button>
      {(['camera', 'layout'] as const).map(link => {
        const { name, on, off } = LINKS[link]
        return (
          <button
            key={link}
            type="button"
            className={`shadow-scrubber-action history-link${state[link] ? ' active' : ''}`}
            aria-pressed={state[link]}
            aria-label={`${name} linked to the guide`}
            title={state[link] ? on : off}
            onClick={() => tour.setTourLink(link, !state[link])}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {link === 'camera'
                ? <path d="M12 14a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM20 14a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM4.2 13.1 3 9.5M19.8 13.1 21 9.5" />
                : <path d="M4 4h7v16H4zM15 4h5v7h-5zM15 15h5v5h-5z" />}
              {!state[link] && <path d="M3 21 21 3" />}
            </svg>
            {name}
          </button>
        )
      })}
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

const replays = !!historyConfig && opensReplay(historyConfig.papers ?? [], window.location.search)

/**
 * The clock of a history copy, with its scrubber. Draws nothing anywhere else,
 * nor in a tab that a link opened on another paper: the cards are not about it.
 */
export function HistoryClockBar() {
  const clock = useSyncExternalStore(subscribeHistoryClock, getHistoryClock)
  const [tour, setTour] = useState<Tour | null>(null)
  useEffect(() => {
    if (!replays || !historyConfig?.tour?.length) return
    let stop: (() => void) | undefined
    let gone = false
    void import('./historyTour').then(module => {
      if (gone) return
      setTour(module)
      stop = module.startTour()
    })
    return () => { gone = true; stop?.() }
  }, [])
  if (!clock || !replays) return null
  const now = new Date(clock.time)
  const place = clock.total ? clock.position / clock.total : 0
  return (
    <>
    {tour && <HistoryBeside tour={tour} />}
    {tour && <HistoryTourCard tour={tour} />}
    <div className="history-clock-dock">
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
    </>
  )
}
