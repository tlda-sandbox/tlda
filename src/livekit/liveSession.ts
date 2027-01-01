/**
 * Live voice/video session store.
 *
 * The call is between people, not inside a project: one call for the whole
 * tlda, which stays up while each person moves between projects and the index.
 * This module connects the controls that join and leave with the headless
 * `LiveRoomAudio` controller, mounted above every page, that owns the room.
 *
 * - The UI sets *intents* (join/leave, mute, camera).
 * - The controller publishes *runtime* (status, micOn). Who is in the call comes
 *   from the server, for pages in it and out of it alike (`callConnection.ts`).
 *
 * Some moves load a new page, and so does a reload. The call this tab is in is
 * kept in sessionStorage, and the next page rejoins it.
 */

import { DATABASE_HTTP } from '../activeConfig'
import { setVideoPlace } from './callVideoPlace.ts'

export type LiveStatus = 'idle' | 'connecting' | 'connected' | 'error'

export interface LiveSessionState {
  /** null while unprobed, false when Voice is unavailable. */
  configured: boolean | null
  configProbeFailed: boolean
  /** User wants to be in the call: Voice or Video is on. */
  intent: boolean
  /** Voice is on in the contents. Muted on the Video panel, it still is. */
  voiceIntent: boolean
  /** User wants their mic silent: muted, or Voice is off. */
  muteIntent: boolean
  /** User wants their camera enabled. */
  cameraIntent: boolean
  status: LiveStatus
  /** Mic actually live in the room (controller-reported). */
  micOn: boolean
  micBlocked: boolean
  /** Camera actually live in the room (controller-reported). */
  cameraOn: boolean
  error: string | null
}

// --- The call this tab is in, across page loads ---

const CALL_KEY = 'tlda:call'
/**
 * How long after it was last connected a tab may rejoin by itself. A reload or a
 * network drop is over well within it. A tab the browser restores the next day,
 * or a laptop opened hours later, must not turn a microphone on unasked.
 */
export const REJOIN_WITHIN_MS = 2 * 60_000

type SavedCall = { voice: boolean, muted: boolean, camera: boolean, connectedAt: number }

function savedCall(): SavedCall | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(CALL_KEY) || 'null')
    return Number.isFinite(saved?.connectedAt) ? saved : null
  } catch {
    return null
  }
}

/** Whether this tab was connected so recently that it may rejoin unasked. */
export function mayRejoinCall(): boolean {
  const saved = savedCall()
  return !!saved && Date.now() - saved.connectedAt < REJOIN_WITHIN_MS
}

/** The controller calls this while connected, and as the page goes away. */
export function rememberCall() {
  try {
    sessionStorage.setItem(CALL_KEY, JSON.stringify({ voice: state.voiceIntent, muted: state.muteIntent, camera: state.cameraIntent, connectedAt: Date.now() }))
  } catch { /* without storage a reload leaves the call, as it always did */ }
}

function forgetCall() {
  try { sessionStorage.removeItem(CALL_KEY) } catch { /* nothing was stored */ }
}

const rejoining = mayRejoinCall() ? savedCall() : null
if (!rejoining) setVideoPlace({ closed: false })

let state: LiveSessionState = {
  configured: null,
  configProbeFailed: false,
  intent: !!rejoining,
  voiceIntent: !!rejoining?.voice,
  muteIntent: !!rejoining?.muted,
  cameraIntent: !!rejoining?.camera,
  status: rejoining ? 'connecting' : 'idle',
  micOn: false,
  micBlocked: false,
  cameraOn: false,
  error: null,
}

const listeners = new Set<() => void>()

function emit() { for (const fn of listeners) fn() }

function set(patch: Partial<LiveSessionState>) {
  let changed = false
  for (const k of Object.keys(patch) as (keyof LiveSessionState)[]) {
    if (state[k] !== patch[k]) { changed = true; break }
  }
  if (!changed) return
  state = { ...state, ...patch }
  emit()
}

export function getLiveSession(): LiveSessionState { return state }

export function subscribeLiveSession(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

// --- User intents (UI → store) ---

export function joinLiveSession() {
  if (state.configured === false) return
  set({ intent: true, voiceIntent: true, muteIntent: false, error: null })
}

export function leaveLiveSession() {
  forgetCall()
  setVideoPlace({ closed: false })
  set({ intent: false, voiceIntent: false, muteIntent: false, cameraIntent: false })
}

/** Voice in the contents. With Voice and Video both off, you have left. */
export function toggleVoice() {
  if (state.configProbeFailed) {
    void probeLiveSessionConfig().then(configured => { if (configured) joinLiveSession() })
  } else if (!state.intent) joinLiveSession()
  else if (!state.voiceIntent) set({ voiceIntent: true, muteIntent: false })
  else if (state.cameraIntent) set({ voiceIntent: false, muteIntent: true })
  else leaveLiveSession()
}

/** Mute on the Video panel, which stays in the call. */
export function toggleMute() {
  set(state.muteIntent ? { voiceIntent: true, muteIntent: false } : { muteIntent: true })
}

/** Video in the contents. Joining with it turns Voice on too. */
export function toggleCamera() {
  if (state.cameraIntent) {
    if (state.voiceIntent) set({ cameraIntent: false })
    else leaveLiveSession()
    return
  }
  // This is also how to get back a video panel that was closed.
  setVideoPlace({ closed: false })
  if (!state.intent) joinLiveSession()
  if (state.intent) set({ cameraIntent: true })
}

// --- Runtime (controller → store) ---

export function setLiveRuntime(
  patch: Partial<Pick<LiveSessionState, 'status' | 'micOn' | 'micBlocked' | 'cameraOn' | 'error'>>,
) {
  set(patch)
}

export function setLiveConfigured(configured: boolean) {
  set({ configured, configProbeFailed: false })
}

// --- Config probe: does the server actually have LiveKit creds? ---

let configProbe: Promise<boolean> | null = null

export function probeLiveSessionConfig(): Promise<boolean> {
  if (state.configured !== null && !state.configProbeFailed) return Promise.resolve(state.configured)
  configProbe ??= fetch(`${DATABASE_HTTP}/api/livekit/config`).then(async resp => {
    if (!resp.ok) throw new Error('Voice configuration request failed')
    const body = await resp.json()
    if (typeof body.configured !== 'boolean') throw new Error('Voice configuration response was incomplete')
    setLiveConfigured(body.configured)
    return body.configured
  }).catch(() => {
    set({ configured: false, configProbeFailed: true })
    return false
  }).finally(() => { configProbe = null })
  return configProbe
}

/**
 * What the session should read while the room controller's code is not yet
 * loaded. The controller publishes runtime once it runs; before that, a wanted
 * call is connecting, a call left mid-download is idle again, and a failed
 * download is an error with the intent cleared, so joining again retries it.
 */
export function liveRoomLoadingRuntime(
  session: Pick<LiveSessionState, 'intent' | 'status'>,
  loadError: string | null,
): { leave: boolean, runtime: Partial<Pick<LiveSessionState, 'status' | 'error'>> | null } {
  if (loadError) {
    return session.intent
      ? { leave: true, runtime: { status: 'error', error: `voice module failed to load: ${loadError}` } }
      : { leave: false, runtime: null }
  }
  if (session.intent && (session.status === 'idle' || session.status === 'error')) {
    return { leave: false, runtime: { status: 'connecting', error: null } }
  }
  if (!session.intent && session.status === 'connecting') return { leave: false, runtime: { status: 'idle' } }
  return { leave: false, runtime: null }
}
