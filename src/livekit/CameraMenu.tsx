import { useEffect, useState, useSyncExternalStore } from 'react'
import { chooseCamera, findCamera, getCameraState, listCameras, showOwnPicture, subscribeCamera, type Camera } from './cameraChoice'
import { getLiveVideoTiles, subscribeLiveVideoTiles } from './liveVideoRegistry'

/** Which camera, and whether you see yourself. The same menu by your picture and by the camera button. */
export function CameraMenu({ close }: { close: () => void }) {
  const { chosen, using, hidden } = useSyncExternalStore(subscribeCamera, getCameraState)
  const tiles = useSyncExternalStore(subscribeLiveVideoTiles, getLiveVideoTiles)
  const [cameras, setCameras] = useState<Camera[] | null>(null)
  useEffect(() => {
    let live = true
    const refresh = () => { listCameras().then(found => { if (live) setCameras(found) }, () => { if (live) setCameras([]) }) }
    refresh()
    navigator.mediaDevices?.addEventListener?.('devicechange', refresh)
    return () => { live = false; navigator.mediaDevices?.removeEventListener?.('devicechange', refresh) }
  }, [using])

  const current = using?.id || findCamera(chosen, cameras ?? [])?.id
  // Alone, your own picture is the only one, and always shows.
  const canHide = tiles.some(tile => tile.local) && tiles.some(tile => !tile.local)
  return (
    <div className="call-menu" role="menu" aria-label="Camera">
      {canHide && (
        <button type="button" role="menuitem" onClick={() => { showOwnPicture(hidden); close() }}>{hidden ? 'Show my picture' : 'Hide my picture'}</button>
      )}
      {canHide && <hr />}
      <h2>Camera</h2>
      {cameras?.map((camera, i) => (
        <button type="button" role="menuitemradio" aria-checked={camera.id === current} key={camera.id} onClick={() => { chooseCamera(camera); close() }}>
          {camera.label || `Camera ${i + 1}`}
        </button>
      ))}
      {cameras && !cameras.length && <p>Turn the camera on once, and yours are listed here.</p>}
    </div>
  )
}
