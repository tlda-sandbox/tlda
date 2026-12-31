import { useEffect, useState, useSyncExternalStore, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { LiveVideoTiles } from '../shapes/FleetVideoShape'
import { getLiveVideoTiles, subscribeLiveVideoTiles } from './liveVideoRegistry'
import './CallButton.css'

const PLACE_KEY = 'tlda:call-video-place'
type Place = { x: number, y: number }

function savedPlace(): Place {
  try {
    const { x, y } = JSON.parse(sessionStorage.getItem(PLACE_KEY) || 'null') ?? {}
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y }
  } catch { /* start in the corner */ }
  return { x: 24, y: 72 }
}

/**
 * The call's video, over every page, so it goes on playing in the same place as
 * its owner moves about. Drag it anywhere; it stays there for this tab.
 */
export function CallVideo() {
  const tiles = useSyncExternalStore(subscribeLiveVideoTiles, getLiveVideoTiles)
  const [place, setPlace] = useState(savedPlace)
  const [from, setFrom] = useState<{ pointer: Place, place: Place } | null>(null)
  useEffect(() => { try { sessionStorage.setItem(PLACE_KEY, JSON.stringify(place)) } catch { /* it starts in the corner next time */ } }, [place])
  if (!tiles.length) return null

  const start = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId)
    const { left, top } = event.currentTarget.getBoundingClientRect()
    setFrom({ pointer: { x: event.clientX, y: event.clientY }, place: { x: left, y: top } })
  }
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (from) setPlace({ x: Math.max(0, from.place.x + event.clientX - from.pointer.x), y: Math.max(0, from.place.y + event.clientY - from.pointer.y) })
  }
  const stop = () => setFrom(null)
  return (
    <div className="call-video fleet-shape fleet-video-shape" role="group" aria-label="Call video"
      style={{ '--x': `${place.x}px`, '--y': `${place.y}px` } as CSSProperties}
      onPointerDown={start} onPointerMove={move} onPointerUp={stop} onPointerCancel={stop}>
      <LiveVideoTiles tiles={tiles} />
    </div>
  )
}
