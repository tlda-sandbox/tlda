import { useSyncExternalStore } from 'react'
import {
  getHistoryClock,
  seekHistoryClock,
  setHistoryClockPlaying,
  subscribeHistoryClock,
} from './historyClock'
import './HistoryClockBar.css'

const timeOfDay = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' })
const day = new Intl.DateTimeFormat(undefined, { month: 'long', day: 'numeric' })

/** The clock of a history copy, with its scrubber. Draws nothing anywhere else. */
export function HistoryClockBar() {
  const clock = useSyncExternalStore(subscribeHistoryClock, getHistoryClock)
  if (!clock) return null
  const now = new Date(clock.time)
  return (
    <div className="history-clock" role="group" aria-label="History clock">
      <button
        type="button"
        className="history-clock-play"
        aria-label={clock.playing ? 'Pause' : 'Play'}
        onClick={() => setHistoryClockPlaying(!clock.playing)}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
          {clock.playing
            ? <path d="M3 2h3v10H3zM8 2h3v10H8z" />
            : <path d="M3 1.5 12 7 3 12.5z" />}
        </svg>
      </button>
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
      <span className="history-clock-time">
        <span className="history-clock-day">{day.format(now)}</span> {timeOfDay.format(now)}
      </span>
    </div>
  )
}
