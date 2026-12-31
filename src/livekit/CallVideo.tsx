import { useEffect, useState, useSyncExternalStore, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { LiveVideoTiles } from '../shapes/FleetVideoShape'
import { CameraIcon, MoreIcon } from './CallIcons'
import { CameraMenu } from './CameraMenu'
import { getCameraState, showOwnPicture, subscribeCamera } from './cameraChoice'
import { getLiveVideoTiles, subscribeLiveVideoTiles } from './liveVideoRegistry'
import { useMenu } from './useMenu'
import './CallButton.css'

const PLACE_KEY = 'tlda:call-video-place'
type Place = { x: number, y: number }

function savedPlace(): Place | null {
  try {
    const { x, y } = JSON.parse(sessionStorage.getItem(PLACE_KEY) || 'null') ?? {}
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null
  } catch {
    return null
  }
}

/**
 * The call's video, over every page, so it goes on playing in the same place as
 * its owner moves about. It starts under the call button. Drag it anywhere, and
 * it stays there for this tab.
 */
export function CallVideo() {
  const tiles = useSyncExternalStore(subscribeLiveVideoTiles, getLiveVideoTiles)
  const { hidden, problem } = useSyncExternalStore(subscribeCamera, getCameraState)
  const [place, setPlace] = useState(savedPlace)
  const [from, setFrom] = useState<{ pointer: Place, place: Place } | null>(null)
  const { root, open, close, toggle } = useMenu<'you'>()
  useEffect(() => { try { if (place) sessionStorage.setItem(PLACE_KEY, JSON.stringify(place)) } catch { /* it starts in the corner next time */ } }, [place])
  if (!tiles.length) return null

  const others = tiles.filter(tile => !tile.local)
  const away = hidden && others.length > 0 && others.length < tiles.length
  const start = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest('button, .call-menu')) return
    event.currentTarget.setPointerCapture(event.pointerId)
    const { left, top } = event.currentTarget.getBoundingClientRect()
    setFrom({ pointer: { x: event.clientX, y: event.clientY }, place: { x: left, y: top } })
  }
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (from) setPlace({ x: Math.max(0, from.place.x + event.clientX - from.pointer.x), y: Math.max(0, from.place.y + event.clientY - from.pointer.y) })
  }
  const stop = () => setFrom(null)
  return (
    <div ref={root} className={`call-video${place && place.y > window.innerHeight / 2 ? ' call-video--low' : ''}`} role="group" aria-label="Call video"
      style={place ? { '--x': `${place.x}px`, '--y': `${place.y}px` } as CSSProperties : undefined}
      onPointerDown={start} onPointerMove={move} onPointerUp={stop} onPointerCancel={stop}>
      <div className="fleet-video-shape">
        <LiveVideoTiles tiles={away ? others : tiles} own={
          <button type="button" className="fleet-video-shape__label" aria-haspopup="menu" aria-expanded={open === 'you'} onClick={() => toggle('you')}>You <MoreIcon /></button>
        } />
        {away && (
          <button type="button" className="call-video-still-on" title="They still see you. Show my picture" aria-label="Your camera is on. Show my picture" onClick={() => showOwnPicture(true)}><CameraIcon /></button>
        )}
      </div>
      {problem && <p className="call-video-problem" role="status">{problem}</p>}
      {open && !away && <CameraMenu close={close} />}
    </div>
  )
}
