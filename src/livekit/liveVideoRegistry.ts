export interface LiveVideoTile {
  key: string
  identity: string
  name?: string
  trackSid?: string
  local?: boolean
  stream: MediaStream
}
/** `element` plays the picture from the moment it arrives, in a panel or not. */
export type ShownVideoTile = LiveVideoTile & { element: HTMLVideoElement }

export function makeVideo(stream: MediaStream) {
  const element = document.createElement('video')
  element.muted = element.autoplay = element.playsInline = true
  element.srcObject = stream
  return element
}

// Where pictures play while no panel shows them. Outside the page they may not start.
let waiting: HTMLElement | null = null
export const isWaiting = (element: HTMLVideoElement) => element.parentElement === waiting
export function letWait(element: HTMLVideoElement) {
  if (!waiting) {
    waiting = document.createElement('div')
    waiting.className = 'call-pictures-waiting'
    waiting.inert = true
    document.body.append(waiting)
  }
  waiting.append(element)
  resume(element)
}
/** Moved, a picture stops. Asked twice as it starts, it can stay black in WebKit. */
export function resume(element: HTMLVideoElement) {
  if (element.paused) void element.play().catch(() => {})
}

function drop(element: HTMLVideoElement) {
  element.srcObject = null
  if (isWaiting(element)) element.remove()
}

// WebKit's video can fail to start, and stay black while the frames come in. Put
// on again it starts, given time: a slow start is not to be interrupted.
function untilItShows(element: HTMLVideoElement, stream: MediaStream, wait = 1000) {
  setTimeout(() => {
    if (element.videoWidth || element.srcObject !== stream) return
    element.srcObject = null
    element.srcObject = stream
    resume(element)
    untilItShows(element, stream, Math.min(wait * 1.5, 8000))
  }, wait)
}

const tiles = new Map<string, ShownVideoTile>()
const listeners = new Set<() => void>()
let snapshot: ShownVideoTile[] = []

function emit() {
  snapshot = [...tiles.values()]
  for (const listener of listeners) listener()
}

/** One element for as long as the picture lasts, so it plays on from one panel to the next. */
export function setLiveVideoTile(tile: LiveVideoTile) {
  const was = tiles.get(tile.key), [track] = tile.stream.getVideoTracks()
  if (was?.stream.getVideoTracks()[0] === track) {
    tiles.set(tile.key, { ...tile, stream: was.stream, element: was.element })
  } else {
    const element = makeVideo(tile.stream)
    if (was) drop(was.element)
    letWait(element)
    untilItShows(element, tile.stream)
    tiles.set(tile.key, { ...tile, element })
  }
  emit()
}

export function removeLiveVideoTile(key: string) {
  const was = tiles.get(key)
  if (was) drop(was.element)
  tiles.delete(key)
  emit()
}

export function getLiveVideoTiles() {
  return snapshot
}

export function subscribeLiveVideoTiles(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
