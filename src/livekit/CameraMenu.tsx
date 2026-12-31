import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { getCallMics, subscribeCallMics } from './callMics'
import { chooseCamera, findCamera, getCameraState, listCameras, showOwnPicture, subscribeCamera, type Camera } from './cameraChoice'
import { getLiveVideoTiles, subscribeLiveVideoTiles } from './liveVideoRegistry'

/** Which camera, and whether you see yourself. Over the whole page, below `by` or above it where there is no room. */
export function CameraMenu({ by, close }: { by: RefObject<HTMLElement | null>, close: () => void }) {
  const menu = useRef<HTMLDivElement>(null)
  const { chosen, using, hidden } = useSyncExternalStore(subscribeCamera, getCameraState)
  const tiles = useSyncExternalStore(subscribeLiveVideoTiles, getLiveVideoTiles)
  const people = useSyncExternalStore(subscribeCallMics, getCallMics)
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
  const canHide = tiles.some(tile => tile.local) && people.size > 1
  useLayoutEffect(() => {
    const from = by.current?.getBoundingClientRect(), box = menu.current
    if (!from || !box) return
    const { width, height } = box.getBoundingClientRect(), below = from.bottom + 6
    box.style.left = `${Math.max(6, Math.min(window.innerWidth - 6 - width, from.left))}px`
    box.style.top = `${Math.max(6, below + height < window.innerHeight - 6 ? below : from.top - 6 - height)}px`
  }, [by, cameras])
  return createPortal(
    <div ref={menu} className="call-menu" role="menu" aria-label="Camera">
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
    </div>,
    document.body,
  )
}
