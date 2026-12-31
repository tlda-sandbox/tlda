/** Whose microphone is on in the call, and who is speaking, by identity. */
export interface CallMic { muted: boolean, speaking: boolean }

let mics: ReadonlyMap<string, CallMic> = new Map()
const listeners = new Set<() => void>()

export const getCallMics = () => mics
export function subscribeCallMics(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function setCallMics(next: ReadonlyMap<string, CallMic>) {
  const same = next.size === mics.size && [...next].every(([identity, mic]) => {
    const was = mics.get(identity)
    return was?.muted === mic.muted && was.speaking === mic.speaking
  })
  if (same) return
  mics = next
  for (const listener of listeners) listener()
}
