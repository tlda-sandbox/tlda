/**
 * What the history slider passes, over it while somebody points at it: a dot
 * for each page a version changed, the Git tags, and the days. All of a version
 * is over its place on the slider, and a dot is as far down as its page is in
 * the paper. A press on a name goes to its version, and on a dot to its version
 * and its page.
 */
import { useMemo, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { stopEventPropagation, useValue } from 'tldraw'
import type { ShadowVersion } from '../historyStore'
import { timeShort } from '../../shared/time-short.mjs'
import { placeDays, placeNames } from './historyNames'
import type { ChangelogCommit } from './SpaceTimeDots'
import './HistoryMap.css'

const ROWS = 3
/** The dots' own height, and how near one the pointer has to be. */
const DEEP = 130, REACH = 8, FINGERTIP = 24
/** How tall all of it is, for what goes above it. */
export const historyMapHeight = (withDots: boolean) => (withDots ? DEEP + 5 : 0) + ROWS * 17 + 35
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

export function HistoryMap({ names, builds, track, near, active, across, onPick, changelog, pageOnScreen, onGoToChange }: {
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
  changelog: { commits: ChangelogCommit[]; totalPages: number } | null
  /** The page of the paper being read, asked while this shows. */
  pageOnScreen: () => number | null
  onGoToChange: (version: ShadowVersion, page: number) => void
}) {
  const x = useMemo(() => (at: number) => track.left + across(at) * track.width, [across, track.left, track.width])
  const places = useMemo(() => names.map(({ name, version, at }) => ({ name, hash: version.hash, x: x(at) })), [names, x])
  const written = useMemo(() => placeNames(places, { width: track.within, near, rows: ROWS, measure }), [places, track.within, near])
  const days = useMemo(() => placeDays(builds, x, { apart: 46, label: dayLabel }), [builds, x])
  const versions = useMemo(() => new Map(names.map(({ version }) => [version.hash, version])), [names])
  return (
    <div className="history-map" onPointerDown={stopEventPropagation}>
      {changelog && <Dots changelog={changelog} builds={builds} x={x} within={track.within} track={track} pageOnScreen={pageOnScreen} onGo={onGoToChange} />}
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

function Dots({ changelog, builds, x, within, track, pageOnScreen, onGo }: {
  changelog: { commits: ChangelogCommit[]; totalPages: number }
  builds: readonly ShadowVersion[]
  x: (at: number) => number
  within: number
  track: { left: number; width: number }
  pageOnScreen: () => number | null
  onGo: (version: ShadowVersion, page: number) => void
}) {
  const [aimed, setAimed] = useState<number | null>(null)
  const page = useValue('page on screen', pageOnScreen, [pageOnScreen]), tall = DEEP / changelog.totalPages
  const path = (some: Array<{ x: number; y: number }>) => some.map(({ x, y }) => `M${x.toFixed(1)} ${y.toFixed(1)}h0`).join('')
  const changes = useMemo(() => {
    const at = new Map(builds.map(({ hash }, i) => [hash, i]))
    return changelog.commits.flatMap(({ hash, changedPages }) => {
      const i = at.get(hash)
      return i === undefined ? [] : changedPages.map(page => ({ at: i, page }))
    })
  }, [changelog, builds])
  const dots = useMemo(() => changes.map(({ at, page }) => ({ x: x(at), y: ((page - 0.5) / changelog.totalPages) * DEEP })), [changes, x, changelog.totalPages])
  const nearest = (event: ReactPointerEvent) => {
    const box = event.currentTarget.getBoundingClientRect(), px = event.clientX - box.left, py = event.clientY - box.top
    let found: number | null = null, away = event.pointerType === 'mouse' ? REACH : FINGERTIP
    dots.forEach((dot, i) => { const far = Math.hypot(dot.x - px, dot.y - py); if (far < away) { away = far; found = i } })
    return found
  }
  const dot = aimed === null ? null : dots[aimed], change = aimed === null ? null : changes[aimed]
  const go = (event: ReactPointerEvent) => { const i = nearest(event); if (i !== null) onGo(builds[changes[i].at], changes[i].page) }
  return (
    <div className="history-map__dots" style={{ height: DEEP, cursor: dot ? 'pointer' : undefined }}
      onPointerDown={event => setAimed(nearest(event))} onPointerMove={event => setAimed(nearest(event))} onPointerLeave={event => { if (event.pointerType === 'mouse') setAimed(null) }} onPointerUp={go}>
      <svg width={within} height={DEEP}>
        {page && <rect x={track.left} width={track.width} y={(page - 0.5) * tall - Math.max(tall, 6) / 2} height={Math.max(tall, 6)} />}
        <path d={path(dots.filter((_, i) => changes[i].page !== page))} />
        <path className="history-map__here" d={path(dots.filter((_, i) => changes[i].page === page))} />
        {dot && <circle cx={dot.x} cy={dot.y} r={3.5} />}
      </svg>
      {dot && change && (
        <span style={{ top: dot.y, ...(dot.x > within / 2 ? { right: within - dot.x + 8 } : { left: dot.x + 8 }) }}><b>p.{change.page}</b> {timeShort(builds[change.at].timestamp)}</span>
      )}
    </div>
  )
}
