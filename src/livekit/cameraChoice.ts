/**
 * Which camera this device's owner chose for calls, which one is in use, and
 * whether they see themselves. No choice means the browser's own.
 */
const CHOICE_KEY = 'tlda:device-pref:camera'
const HIDDEN_KEY = 'tlda:device-pref:hide-own-picture'

export interface Camera { id: string, label: string }
export interface CameraState {
  /** What was chosen here, or null for the browser's choice. */
  chosen: Camera | null
  /** What the call is really sending, while the camera is on. */
  using: Camera | null
  /** Why that isn't what was chosen. */
  problem: string | null
  /** Their own picture is out of their way. The others still see them. */
  hidden: boolean
}

function saved(): Camera | null {
  try {
    const { id, label } = JSON.parse(localStorage.getItem(CHOICE_KEY) || 'null') ?? {}
    return typeof id === 'string' && id ? { id, label: typeof label === 'string' ? label : '' } : null
  } catch {
    return null
  }
}

function savedHidden() {
  try { return localStorage.getItem(HIDDEN_KEY) === '1' } catch { return false }
}

let state: CameraState = { chosen: saved(), using: null, problem: null, hidden: savedHidden() }
const listeners = new Set<() => void>()
function set(patch: Partial<CameraState>) {
  state = { ...state, ...patch }
  for (const listener of listeners) listener()
}
export const getCameraState = () => state
export function subscribeCamera(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function chooseCamera(chosen: Camera | null) {
  try {
    if (chosen) localStorage.setItem(CHOICE_KEY, JSON.stringify(chosen))
    else localStorage.removeItem(CHOICE_KEY)
  } catch { /* it lasts as long as the page */ }
  set({ chosen, problem: null })
}

export function showOwnPicture(shown: boolean) {
  try { localStorage.setItem(HIDDEN_KEY, shown ? '0' : '1') } catch { /* it lasts as long as the page */ }
  set({ hidden: !shown })
}

export const reportCamera = (patch: Pick<Partial<CameraState>, 'using' | 'problem'>) => set(patch)

export async function listCameras(): Promise<Camera[]> {
  const devices = await navigator.mediaDevices.enumerateDevices()
  return devices.filter(device => device.kind === 'videoinput' && device.deviceId).map(({ deviceId, label }) => ({ id: deviceId, label }))
}

/**
 * The chosen camera among those here. Safari can give a camera a new id each
 * time, so one with the same name is the same camera.
 */
export function findCamera(chosen: Camera | null, cameras: readonly Camera[]): Camera | null {
  if (!chosen) return null
  return cameras.find(camera => camera.id === chosen.id)
    ?? (chosen.label ? cameras.find(camera => camera.label === chosen.label) : undefined)
    ?? null
}
