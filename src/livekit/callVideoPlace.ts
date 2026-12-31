/**
 * Where this tab's Video panel is during a call, so the next project opens one
 * at the same place, and whether its owner closed it. Each project keeps its own
 * panels, so nothing else carries it over.
 */
const KEY = 'tlda:call-video-panel'

export type VideoPlace = { x: number, y: number, w: number, h: number }
type Saved = { place: VideoPlace | null, closed: boolean }

function read(): Saved {
  try {
    const { place, closed } = JSON.parse(sessionStorage.getItem(KEY) || 'null') ?? {}
    const whole = place && ['x', 'y', 'w', 'h'].every(key => Number.isFinite(place[key]))
    return { place: whole ? place : null, closed: closed === true }
  } catch {
    return { place: null, closed: false }
  }
}

let state = read()
const listeners = new Set<() => void>()
export const getVideoPlace = () => state
export function subscribeVideoPlace(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function setVideoPlace(patch: Partial<Saved>) {
  state = { ...state, ...patch }
  try { sessionStorage.setItem(KEY, JSON.stringify(state)) } catch { /* it lasts as long as the page */ }
  for (const listener of listeners) listener()
}
