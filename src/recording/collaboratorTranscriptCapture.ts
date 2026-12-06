/**
 * collaboratorTranscriptCapture.ts — per-participant 16 kHz PCM capture for
 * explicitly included LiveKit collaborators during recording transcription.
 *
 * Reuses the existing `deepgram-capture` AudioWorklet (`public/deepgram-capture-worklet.js`)
 * on a private AudioContext (never connected to AudioContext.destination) and
 * streams tagged `participant_audio` frames on the same `performance.now()`
 * capture clock as the local microphone, so local and collaborator words land
 * on one unified recording timeline.
 *
 * Invariants:
 *  - Zero dependency on `livekit-client` (reads `liveCollaboratorAudio` store).
 *  - Never modifies or stops LiveKit's remote MediaStreamTracks or call playback.
 *  - Never feeds collaborator audio into local chat dictation.
 *  - Gracefully no-ops if WebAudio / AudioWorklet is unavailable.
 */

import {
  getLiveCollaboratorAudioState,
  subscribeLiveCollaboratorAudio,
  type LiveCollaboratorAudioState,
  type LiveCollaboratorTrack,
} from '../livekit/liveCollaboratorAudio'

export type ParticipantBridgeMessage =
  | {
      type: 'participant_audio'
      participantId: string
      participantName: string
      endMs: number
      audio: string
    }
  | {
      type: 'participant_finalize'
      participantId?: string
    }
  | {
      type: 'participant_stop'
      participantId?: string
    }

interface ParticipantTrackTap {
  key: string
  trackId: string
  participantId: string
  participantName: string
  source: MediaStreamAudioSourceNode
  worklet: AudioWorkletNode
}

export interface CollaboratorTranscriptCapture {
  /** Reconcile active taps with current room/selection/bridge state. */
  reconcile(): void
  /** Request finalization for all open collaborator streams on wrap/stop. */
  flush(): boolean
  /** Tear down all taps and release the private AudioContext without stopping remote tracks. */
  stop(): void
  /** Active participant IDs currently tapped (for diagnostics/tests). */
  activeParticipantIds(): string[]
}

function encodeBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

function defaultWorkletUrl(): string {
  const base = (import.meta as ImportMeta & { env?: { BASE_URL?: string } }).env?.BASE_URL ?? '/'
  return `${base}deepgram-capture-worklet.js`
}

export function createCollaboratorTranscriptCapture({
  send,
  isActive,
  onUnavailable,
  getState = getLiveCollaboratorAudioState,
  subscribe = subscribeLiveCollaboratorAudio,
  now = () => performance.now(),
  workletUrl = defaultWorkletUrl(),
}: {
  send: (msg: ParticipantBridgeMessage) => boolean
  isActive: () => boolean
  onUnavailable?: (reason: string) => void
  getState?: () => LiveCollaboratorAudioState
  subscribe?: (listener: () => void) => () => void
  now?: () => number
  workletUrl?: string
}): CollaboratorTranscriptCapture {
  let closed = false
  let ctx: AudioContext | null = null
  let workletReady: Promise<boolean> | null = null
  let workletLoaded = false
  let unavailable = false
  const taps = new Map<string, ParticipantTrackTap>()
  const openedParticipants = new Set<string>()

  const hasOtherTapForParticipant = (participantId: string, excludingKey: string) => {
    for (const tap of taps.values()) {
      if (tap.key !== excludingKey && tap.participantId === participantId) return true
    }
    return false
  }

  const detachTap = (tap: ParticipantTrackTap, notifyStop: boolean) => {
    taps.delete(tap.key)
    try { tap.worklet.port.onmessage = null } catch { /* worklet port cleanup during tap detach */ }
    try { tap.worklet.disconnect() } catch { /* worklet node already disconnected */ }
    try { tap.source.disconnect() } catch { /* source node already disconnected */ }
    if (notifyStop && !hasOtherTapForParticipant(tap.participantId, tap.key) && openedParticipants.delete(tap.participantId)) {
      send({ type: 'participant_stop', participantId: tap.participantId })
    }
  }

  const detachAllTaps = (notifyStop: boolean) => {
    for (const tap of Array.from(taps.values())) {
      detachTap(tap, false)
    }
    if (notifyStop && openedParticipants.size > 0) {
      openedParticipants.clear()
      send({ type: 'participant_stop' })
    } else if (!notifyStop) {
      openedParticipants.clear()
    }
  }

  const ensureWorklet = (): Promise<boolean> => {
    if (workletLoaded && ctx && ctx.state !== 'closed') return Promise.resolve(true)
    if (unavailable || closed) return Promise.resolve(false)
    if (workletReady) return workletReady
    if (typeof AudioContext !== 'function' || typeof AudioWorkletNode !== 'function' || typeof MediaStream !== 'function') {
      unavailable = true
      return Promise.resolve(false)
    }
    workletReady = (async () => {
      try {
        const nextCtx = new AudioContext()
        if (!nextCtx.audioWorklet?.addModule || typeof nextCtx.createMediaStreamSource !== 'function') {
          unavailable = true
          void nextCtx.close?.().catch(() => {})
          return false
        }
        ctx = nextCtx
        if (nextCtx.state === 'suspended') {
          await nextCtx.resume()
        }
        await nextCtx.audioWorklet.addModule(workletUrl)
        if (closed || ctx !== nextCtx) {
          void nextCtx.close?.().catch(() => {})
          return false
        }
        workletLoaded = true
        return true
      } catch (err) {
        unavailable = true
        onUnavailable?.(err instanceof Error ? err.message : String(err))
        if (ctx) {
          const failed = ctx
          ctx = null
          void failed.close?.().catch(() => {})
        }
        return false
      } finally {
        workletReady = null
      }
    })()
    return workletReady
  }

  const attachTap = (track: LiveCollaboratorTrack) => {
    if (closed || !ctx || !workletLoaded || !track.mediaStreamTrack) return
    const trackId = track.mediaStreamTrack.id || track.key
    for (const existing of taps.values()) {
      if (existing.trackId === trackId) return
    }
    try {
      const source = ctx.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]))
      const worklet = new AudioWorkletNode(ctx, 'deepgram-capture')
      worklet.port.postMessage({ type: 'capture-clock' })
      const tap: ParticipantTrackTap = {
        key: track.key,
        trackId,
        participantId: track.participantId,
        participantName: track.participantName,
        source,
        worklet,
      }
      worklet.port.onmessage = (event: MessageEvent) => {
        if (closed || taps.get(tap.key) !== tap || !isActive()) return
        const pcm: ArrayBuffer | undefined = event.data?.pcm ?? (event.data instanceof ArrayBuffer ? event.data : undefined)
        if (!pcm || pcm.byteLength === 0) return
        const endTime = event.data?.endTime
        const capturedAt = Number.isFinite(endTime) && ctx
          ? now() - Math.max(0, ctx.currentTime - endTime) * 1000
          : now()
        const sent = send({
          type: 'participant_audio',
          participantId: tap.participantId,
          participantName: tap.participantName,
          endMs: capturedAt,
          audio: encodeBase64(pcm),
        })
        if (sent) openedParticipants.add(tap.participantId)
      }
      source.connect(worklet)
      taps.set(tap.key, tap)
    } catch (err) {
      onUnavailable?.(err instanceof Error ? err.message : String(err))
    }
  }

  const reconcileNow = () => {
    if (closed) return
    const state = getState()
    const shouldRun = isActive() && state.inRoom && state.includeCollaborators

    if (!shouldRun) {
      detachAllTaps(true)
      return
    }

    const desired = new Map<string, LiveCollaboratorTrack>()
    for (const track of state.tracks) {
      if (track.muted || !track.mediaStreamTrack || track.mediaStreamTrack.readyState === 'ended') continue
      desired.set(track.key, track)
    }

    for (const tap of Array.from(taps.values())) {
      const next = desired.get(tap.key)
      const nextTrackId = next?.mediaStreamTrack?.id || next?.key
      if (!next || nextTrackId !== tap.trackId) {
        detachTap(tap, true)
      } else {
        tap.participantName = next.participantName
      }
    }

    if (desired.size === 0) return
    if (!workletLoaded) {
      void ensureWorklet().then((ok) => {
        if (ok && !closed) reconcileNow()
      })
      return
    }
    for (const track of desired.values()) {
      if (!taps.has(track.key)) attachTap(track)
    }
  }

  const unsubscribe = subscribe(reconcileNow)
  reconcileNow()

  return {
    reconcile: reconcileNow,
    flush(): boolean {
      if (closed || openedParticipants.size === 0) return false
      return send({ type: 'participant_finalize' })
    },
    stop(): void {
      if (closed) return
      closed = true
      unsubscribe()
      detachAllTaps(true)
      workletLoaded = false
      if (ctx) {
        const closing = ctx
        ctx = null
        void closing.close?.().catch(() => {})
      }
    },
    activeParticipantIds(): string[] {
      return Array.from(new Set(Array.from(taps.values()).map(tap => tap.participantId)))
    },
  }
}
