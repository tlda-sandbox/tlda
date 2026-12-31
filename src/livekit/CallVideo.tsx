import { useSyncExternalStore } from 'react'
import { LiveVideoTiles } from '../shapes/FleetVideoShape'
import { getLiveVideoTiles, subscribeLiveVideoTiles } from './liveVideoRegistry'
import './CallButton.css'

/** The call's video on the index. In a project it is a panel on the canvas. */
export function CallVideo() {
  const tiles = useSyncExternalStore(subscribeLiveVideoTiles, getLiveVideoTiles)
  if (!tiles.length) return null
  return <div className="call-video fleet-shape fleet-video-shape"><LiveVideoTiles tiles={tiles} /></div>
}
