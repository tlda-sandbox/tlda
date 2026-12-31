/**
 * What the history slider passes, over it while somebody points at it: the
 * Git tags, each over the version it is of, and the days. A press on a name
 * goes to its version.
 */
import { useMemo } from 'react'
import { stopEventPropagation } from 'tldraw'
import type { ShadowVersion } from '../historyStore'
import { placeDays, placeNames } from './historyNames'
import './HistoryMap.css'

const ROWS = 3
const FONT = '11px system-ui, sans-serif'
let pen: CanvasRenderingContext2D | null | undefined
const widths = new Map<string, number>()
function measure(text: string) {
  const known = widths.get(text)
  if (known !== undefined) return known
  pen ??= document.createElement('canvas').getContext('2d')
  if (pen) pen.font = FONT
  const width = Math.ceil((pen?.measureText(text).width ?? text.length * 6.2) * 1.04) + 2
  widths.set(text, width)
  return width
}

const dayLabel = (timestamp: number) => new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

export interface NamedVersion { name: string; version: ShadowVersion; /** Its place among the builds. One that is no build is between two. */ at: number }

export function HistoryMap({ names, builds, track, near, active, across, onPick }: {
  names: readonly NamedVersion[]
  builds: readonly ShadowVersion[]
  /** The slider, from the left of this map. */
  track: { left: number; width: number; within: number }
  /** Where the pointer is, from the left of this map. */
  near: number
  /** The version the handle is on. */
  active: string | null
  /** A place among the builds, as a fraction of the slider. */
  across: (at: number) => number
  onPick: (version: ShadowVersion) => void
}) {
  const x = useMemo(() => (at: number) => track.left + across(at) * track.width, [across, track.left, track.width])
  const places = useMemo(() => names.map(({ name, version, at }) => ({ name, hash: version.hash, x: x(at) })), [names, x])
  const written = useMemo(() => placeNames(places, { width: track.within, near, rows: ROWS, measure }), [places, track.within, near])
  const days = useMemo(() => placeDays(builds, x, { apart: 46, label: dayLabel }), [builds, x])
  const versions = useMemo(() => new Map(names.map(({ version }) => [version.hash, version])), [names])
  return (
    <div className="history-map" onPointerDown={stopEventPropagation}>
      <div className="history-map__names" style={{ height: ROWS * 17 }}>
        {written.map(({ name, hash, left, width, row }) => (
          <button key={name} type="button" className={`history-map__name${hash === active ? ' history-map__name--active' : ''}`}
            style={{ left, width, bottom: row * 17 }} onClick={() => onPick(versions.get(hash)!)}>{name}</button>
        ))}
      </div>
      <div className="history-map__marks">
        {places.map(({ name, hash, x }) => <i key={name} className={hash === active ? 'history-map__mark--active' : undefined} style={{ left: x }} />)}
      </div>
      <div className="history-map__days">
        {days.map(({ x, label }) => <span key={x} style={{ left: x }}>{label}</span>)}
      </div>
    </div>
  )
}
