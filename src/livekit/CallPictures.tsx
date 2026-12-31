import { useLayoutEffect, useRef, useSyncExternalStore, type SyntheticEvent } from 'react'
import { CameraIcon, MicrophoneIcon, MoreIcon, MutedMark } from './CallIcons'
import { CameraMenu } from './CameraMenu'
import { getCallMics, subscribeCallMics } from './callMics'
import { getCameraState, showOwnPicture, subscribeCamera } from './cameraChoice'
import { getLiveSession, subscribeLiveSession, toggleMute } from './liveSession'
import { getLiveVideoTiles, isWaiting, letWait, makeVideo, resume, subscribeLiveVideoTiles, type LiveVideoTile, type ShownVideoTile } from './liveVideoRegistry'
import { useMenu } from './useMenu'
import './CallPictures.css'

// The canvas under a panel would take these for its own, and a finger's press
// would never reach the button.
const keep = (event: SyntheticEvent) => event.stopPropagation()
const ownPresses = { onPointerDown: keep, onPointerUp: keep, onTouchStart: keep, onTouchEnd: keep }

/** What a Video panel shows: everybody in the call, with their picture if their camera is on. */
export function CallPictures() {
  const tiles = useSyncExternalStore(subscribeLiveVideoTiles, getLiveVideoTiles)
  const { hidden, problem } = useSyncExternalStore(subscribeCamera, getCameraState)
  const { muteIntent: muted } = useSyncExternalStore(subscribeLiveSession, getLiveSession)
  const people = useSyncExternalStore(subscribeCallMics, getCallMics)
  const { root, open, close, toggle } = useMenu<'you'>()
  if (!people.size) return <div className="call-pictures-none">waiting for video</div>

  const everybody = [...people].map(([identity, person]) => ({ identity, ...person, tile: tiles.find(tile => tile.identity === identity) }))
  const away = hidden && everybody.length > 1 && everybody.some(person => person.local && person.tile)
  // Four fit. Whoever has a camera on comes before whoever hasn't.
  const shown = everybody.filter(person => !(away && person.local))
    .sort((a, b) => Number(b.local) - Number(a.local) || Number(!!b.tile) - Number(!!a.tile)).slice(0, 4)
  const mute = (
    <button type="button" aria-label={muted ? 'Unmute' : 'Mute'} title={muted ? 'Unmute' : 'Mute'} onClick={toggleMute}><MicrophoneIcon off={muted} /></button>
  )
  return (
    <div className="call-pictures">
      <div className="call-pictures-grid" data-count={shown.length}>
        {shown.map(person => (
          <div key={person.identity} className={`call-picture${person.speaking ? ' is-speaking' : ''}`}>
            {person.tile && <Picture key={person.tile.key} tile={person.tile} />}
            {!person.local && <span className="call-picture-name">{person.name}{person.muted && <MutedMark />}</span>}
            {person.local && muted && <span className="call-picture-name call-picture-muted"><MutedMark /></span>}
            {person.local && (
              <div ref={root} className="call-picture-name call-picture-you" {...ownPresses}>
                {mute}
                <button type="button" aria-haspopup="menu" aria-expanded={open === 'you'} onClick={() => toggle('you')}>You <MoreIcon /></button>
                {open && <CameraMenu by={root} close={close} />}
              </div>
            )}
          </div>
        ))}
      </div>
      {away && muted && <span className="call-picture-name call-picture-muted call-picture-muted--alone"><MutedMark /></span>}
      {away && (
        <div className="call-picture-name call-picture-you call-picture-you--alone" {...ownPresses}>
          {mute}
          <button type="button" title="They still see you. Show my picture" aria-label="Your camera is on. Show my picture" onClick={() => showOwnPicture(true)}><CameraIcon /></button>
        </div>
      )}
      {problem && <p className="call-pictures-problem" role="status">{problem}</p>}
    </div>
  )
}

// You see yourself as in a mirror; what is sent isn't turned. A camera that faces
// away from you isn't a mirror either.
function isMirror(tile: LiveVideoTile) {
  return !!tile.local && tile.stream.getVideoTracks()[0]?.getSettings().facingMode !== 'environment'
}

function Picture({ tile }: { tile: ShownVideoTile }) {
  const host = useRef<HTMLDivElement>(null)
  const { stream, element } = tile, mirror = isMirror(tile)
  useLayoutEffect(() => {
    let video: HTMLVideoElement | null = null
    const show = () => {
      // A second Video panel needs one of its own.
      video = isWaiting(element) ? element : makeVideo(stream)
      video.classList.toggle('is-mirror', mirror)
      host.current!.append(video)
      resume(video)
    }
    // Moved before its first frame, a picture can stay black in WebKit.
    if (element.videoWidth) show()
    else element.addEventListener('resize', show, { once: true })
    return () => {
      element.removeEventListener('resize', show)
      if (video === element && element.srcObject) letWait(element)
      else video?.remove()
    }
  }, [stream, element, mirror])
  return <div ref={host} className="call-picture-video" />
}
