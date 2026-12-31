/** Who is in the call, by identity, whose microphone is on, and who is speaking. */
export interface CallMic { name: string, local: boolean, muted: boolean, speaking: boolean }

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
    return was?.name === mic.name && was.muted === mic.muted && was.speaking === mic.speaking
  })
  if (same) return
  mics = next
  for (const listener of listeners) listener()
}
