import type { LiveSessionState } from '../livekit/liveSession'

/**
 * The TOC voice control's label and hover-title, from one derivation.
 *
 * These used to read different sources — the label from intent
 * (`intent`/`voiceIntent`), the title from runtime (`micOn`) — so the control
 * could claim "Voice on" while offering "Unmute your voice" with no room at
 * all. Both readings now come from here, so they cannot disagree again.
 *
 * A failed join renders as an error state rather than a quiet "Voice off":
 * the controller promises to "recover into visible TOC error state" and the
 * tap retries, since a disconnect always leaves the intent behind.
 */
export interface VoiceControlStrings {
  label: string
  title: string
  active: boolean
  failed: boolean
}

export function voiceControlStrings(
  s: Pick<LiveSessionState, 'intent' | 'voiceIntent' | 'cameraIntent' | 'status' | 'error' | 'micBlocked' | 'configProbeFailed'>,
  alone = false,
): VoiceControlStrings {
  if (s.configProbeFailed) {
    return { label: 'Voice unavailable', title: 'Voice unavailable. Tap to check again', active: false, failed: true }
  }
  if (s.status === 'error') {
    return {
      label: "Couldn't join",
      title: s.error ? `Couldn't join. ${s.error}. Tap to retry` : "Couldn't join. Tap to retry",
      active: false,
      failed: true,
    }
  }
  // Joined but not yet in the room (the controller still loading, or joining):
  // saying "Voice on" would claim a connection that does not exist yet.
  if (s.intent && s.status === 'connecting') {
    return { label: 'Connecting…', title: 'Joining the live voice room', active: false, failed: false }
  }
  const on = s.intent && s.voiceIntent
  const turnOff = s.cameraIntent ? 'Turn your voice off' : 'Leave the live voice room'
  if (on && s.status === 'connected' && s.micBlocked) {
    return { label: 'Mic blocked', title: `Mic blocked. ${s.error ? `${s.error}. ` : ''}${turnOff}`, active: false, failed: true }
  }
  return {
    label: on ? (alone ? 'Voice on · just you' : 'Voice on') : 'Voice off',
    title: !s.intent ? 'Join the live voice room' : !on ? 'Turn your voice on' : turnOff,
    active: on,
    failed: false,
  }
}
