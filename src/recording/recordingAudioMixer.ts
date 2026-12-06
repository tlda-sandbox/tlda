/**
 * recordingAudioMixer.ts — recording-only audio mixer and participant
 * attribution timeline for local microphone + explicit LiveKit collaborator
 * tracks.
 *
 * Invariants:
 *  - Output goes ONLY to a MediaStreamAudioDestinationNode feeding
 *    MediaRecorder — never to AudioContext.destination (no speaker echo) and
 *    never back into the published LiveKit local microphone.
 *  - Never modifies remote LiveKit MediaStreamTracks or call playback elements.
 *  - Routes each source at most once (deduplicated by track key & track id).
 *  - Supports live local-mic swaps (preserving recording state when playback
 *    suppression toggles or falls back) and live collaborator joins,
 *    departures, mute/unmute, speaking spans, and reconnects.
 */

import {
  getLiveCollaboratorAudioState,
  subscribeLiveCollaboratorAudio,
  type LiveCollaboratorAudioState,
  type LiveCollaboratorTrack,
} from '../livekit/liveCollaboratorAudio'

export type CollaboratorAudioAction =
  | 'included'
  | 'excluded'
  | 'joined'
  | 'left'
  | 'muted'
  | 'unmuted'
  | 'speaking-start'
  | 'speaking-end'

export interface CollaboratorAudioEvent {
  t: number
  kind: 'collaborator-audio'
  action: CollaboratorAudioAction
  participantId: string
  participantName: string
  trackSid: string
}

export interface RecordedCollaboratorSummary {
  participantId: string
  participantName: string
  trackSids: string[]
  firstIncludedMs: number
  lastActiveMs: number
}

interface ConnectedCollaboratorNode {
  key: string
  trackId: string
  participantId: string
  participantName: string
  trackSid: string
  muted: boolean
  speaking: boolean
  source: MediaStreamAudioSourceNode | null
  gain: GainNode | null
}

export interface RecordingAudioMixer {
  /** Stream to pass to MediaRecorder (mixed destination when WebAudio is available, else localStream). */
  readonly outputStream: MediaStream
  /** True when routed through WebAudio MediaStreamAudioDestinationNode. */
  readonly usesWebAudio: boolean
  /** Swap the local microphone stream in place without interrupting MediaRecorder. */
  replaceLocalStream(nextLocalStream: MediaStream): boolean
  /** Current summary of every collaborator included during this recording. */
  collaborators(): RecordedCollaboratorSummary[]
  /** Whether any collaborator was actively included at any point during this recording. */
  hadCollaborators(): boolean
  /** Tear down the private mixer graph without stopping remote LiveKit tracks. */
  close(): void
}

function canUseWebAudioMixer(): boolean {
  if (typeof AudioContext !== 'function' && typeof (globalThis as { webkitAudioContext?: unknown }).webkitAudioContext !== 'function') {
    return false
  }
  return typeof MediaStream === 'function'
}

export function createRecordingAudioMixer({
  localStream,
  nowMs,
  onEvent,
  getState = getLiveCollaboratorAudioState,
  subscribe = subscribeLiveCollaboratorAudio,
}: {
  localStream: MediaStream
  nowMs: () => number
  onEvent: (event: CollaboratorAudioEvent) => void
  getState?: () => LiveCollaboratorAudioState
  subscribe?: (listener: () => void) => () => void
}): RecordingAudioMixer {
  let ctx: AudioContext | null = null
  let destination: MediaStreamAudioDestinationNode | null = null
  let localSource: MediaStreamAudioSourceNode | null = null
  let usesWebAudio = false

  if (canUseWebAudioMixer()) {
    try {
      const Ctor = (globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
        || (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (Ctor) {
        const candidate = new Ctor()
        if (typeof candidate.createMediaStreamDestination === 'function' && typeof candidate.createMediaStreamSource === 'function') {
          ctx = candidate
          destination = candidate.createMediaStreamDestination()
          localSource = candidate.createMediaStreamSource(localStream)
          localSource.connect(destination)
          usesWebAudio = true
          if (candidate.state === 'suspended') {
            void candidate.resume?.().catch(() => {})
          }
        } else {
          void candidate.close?.().catch(() => {})
        }
      }
    } catch {
      ctx = null
      destination = null
      localSource = null
      usesWebAudio = false
    }
  }

  const connected = new Map<string, ConnectedCollaboratorNode>()
  const connectedTrackIds = new Set<string>()
  const summaries = new Map<string, RecordedCollaboratorSummary>()
  let closed = false
  let prevInclude = false

  const emitEvent = (
    action: CollaboratorAudioAction,
    info: { participantId: string; participantName: string; trackSid: string },
  ) => {
    const t = Math.max(0, Math.round(nowMs()))
    onEvent({
      t,
      kind: 'collaborator-audio',
      action,
      participantId: info.participantId,
      participantName: info.participantName,
      trackSid: info.trackSid,
    })
  }

  const touchSummary = (track: LiveCollaboratorTrack) => {
    const t = Math.max(0, Math.round(nowMs()))
    const existing = summaries.get(track.participantId)
    if (existing) {
      existing.participantName = track.participantName
      existing.lastActiveMs = t
      if (track.trackSid && !existing.trackSids.includes(track.trackSid)) {
        existing.trackSids.push(track.trackSid)
      }
      return
    }
    summaries.set(track.participantId, {
      participantId: track.participantId,
      participantName: track.participantName,
      trackSids: track.trackSid ? [track.trackSid] : [],
      firstIncludedMs: t,
      lastActiveMs: t,
    })
  }

  const disconnectNode = (node: ConnectedCollaboratorNode) => {
    try { node.source?.disconnect() } catch { /* AudioNode may already be disconnected */ }
    try { node.gain?.disconnect() } catch { /* AudioNode may already be disconnected */ }
    connectedTrackIds.delete(node.trackId)
    connected.delete(node.key)
  }

  const connectTrack = (track: LiveCollaboratorTrack, action: 'included' | 'joined') => {
    const trackId = track.mediaStreamTrack?.id || track.key
    // Route each source once — never attach the same MediaStreamTrack twice.
    if (connectedTrackIds.has(trackId)) return

    let source: MediaStreamAudioSourceNode | null = null
    let gain: GainNode | null = null
    if (ctx && destination && track.mediaStreamTrack) {
      try {
        source = ctx.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]))
        gain = typeof ctx.createGain === 'function' ? ctx.createGain() : null
        if (gain) {
          gain.gain.value = track.muted ? 0 : 1
          source.connect(gain)
          gain.connect(destination)
        } else {
          source.connect(destination)
        }
      } catch {
        source = null
        gain = null
      }
    }

    connectedTrackIds.add(trackId)
    connected.set(track.key, {
      key: track.key,
      trackId,
      participantId: track.participantId,
      participantName: track.participantName,
      trackSid: track.trackSid,
      muted: track.muted,
      speaking: track.speaking,
      source,
      gain,
    })
    touchSummary(track)
    emitEvent(action, track)
    if (track.speaking && !track.muted) {
      emitEvent('speaking-start', track)
    }
  }

  const reconcile = () => {
    if (closed) return
    const state = getState()
    const shouldInclude = state.inRoom && state.includeCollaborators

    if (!shouldInclude) {
      for (const node of Array.from(connected.values())) {
        if (node.speaking) emitEvent('speaking-end', node)
        emitEvent(prevInclude && !state.includeCollaborators ? 'excluded' : 'left', node)
        disconnectNode(node)
      }
      prevInclude = shouldInclude
      return
    }

    const activeByKey = new Map<string, LiveCollaboratorTrack>()
    for (const track of state.tracks) {
      if (track.mediaStreamTrack?.readyState === 'ended') continue
      activeByKey.set(track.key, track)
    }

    // 1. Remove departed tracks (or tracks replaced with a new MediaStreamTrack id on reconnect).
    for (const node of Array.from(connected.values())) {
      const next = activeByKey.get(node.key)
      const nextTrackId = next?.mediaStreamTrack?.id || next?.key
      if (!next || nextTrackId !== node.trackId) {
        if (node.speaking) emitEvent('speaking-end', node)
        emitEvent('left', node)
        disconnectNode(node)
      }
    }

    // 2. Add newly included/joined tracks and update mute/speaking states.
    for (const track of activeByKey.values()) {
      const existing = connected.get(track.key)
      if (!existing) {
        connectTrack(track, prevInclude ? 'joined' : 'included')
        continue
      }
      touchSummary(track)
      if (existing.muted !== track.muted) {
        existing.muted = track.muted
        if (existing.gain) existing.gain.gain.value = track.muted ? 0 : 1
        emitEvent(track.muted ? 'muted' : 'unmuted', track)
      }
      const nextSpeaking = track.speaking && !track.muted
      if (existing.speaking !== nextSpeaking) {
        existing.speaking = nextSpeaking
        emitEvent(nextSpeaking ? 'speaking-start' : 'speaking-end', track)
      }
    }

    prevInclude = shouldInclude
  }

  reconcile()
  const unsubscribe = subscribe(reconcile)

  return {
    get outputStream() {
      return destination?.stream ?? localStream
    },
    get usesWebAudio() {
      return usesWebAudio
    },
    replaceLocalStream(nextLocalStream: MediaStream): boolean {
      if (closed || !ctx || !destination) return false
      try {
        const nextSource = ctx.createMediaStreamSource(nextLocalStream)
        nextSource.connect(destination)
        try { localSource?.disconnect() } catch { /* previous local AudioNode already disconnected */ }
        localSource = nextSource
        return true
      } catch {
        return false
      }
    },
    collaborators(): RecordedCollaboratorSummary[] {
      return Array.from(summaries.values()).map(entry => ({
        ...entry,
        trackSids: [...entry.trackSids],
      }))
    },
    hadCollaborators(): boolean {
      return summaries.size > 0
    },
    close(): void {
      if (closed) return
      closed = true
      unsubscribe()
      for (const node of Array.from(connected.values())) {
        disconnectNode(node)
      }
      try { localSource?.disconnect() } catch { /* local AudioNode already disconnected during close */ }
      localSource = null
      if (ctx) {
        void ctx.close?.().catch(() => {})
        ctx = null
      }
      destination = null
    },
  }
}
