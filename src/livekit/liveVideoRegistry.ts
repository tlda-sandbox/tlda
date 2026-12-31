export interface LiveVideoTile {
  key: string
  identity: string
  name?: string
  trackSid?: string
  local?: boolean
  stream: MediaStream
}

const tiles = new Map<string, LiveVideoTile>()
const listeners = new Set<() => void>()
let snapshot: LiveVideoTile[] = []

function emit() {
  snapshot = [...tiles.values()]
  for (const listener of listeners) listener()
}

/** The same picture keeps the stream it is playing from: a picture that is taken
 *  off and put back can stay black until the camera sends a whole frame again. */
export function setLiveVideoTile(tile: LiveVideoTile) {
  const was = tiles.get(tile.key), [track] = tile.stream.getVideoTracks()
  tiles.set(tile.key, was?.stream.getVideoTracks()[0] === track ? { ...tile, stream: was.stream } : tile)
  emit()
}

export function removeLiveVideoTile(key: string) {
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
