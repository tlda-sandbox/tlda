import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Editor, TLShapeId, TLViewportId } from 'tldraw'
import { frameFromHudPresence } from '../wm/fleet-interaction-frame'
import { getHudEditor } from '../wm/editor-host-bridge'
import { FLEET_HUD_VIEWPORT_ID } from '../wm/fleet-hud-layer'
import { LocalAudioTrack, Room, RoomEvent, Track, TrackEvent } from 'livekit-client'
import { getLiveSession, subscribeLiveSession, setLiveRuntime, leaveLiveSession } from './liveSession'
import { setCallMicState, subscribeVoiceInput } from '../voice.mjs'
import type {
  AudioCaptureOptions,
  LocalTrackPublication,
  Participant,
  RemoteAudioTrack,
  RemoteVideoTrack,
  RemoteTrack,
  RemoteTrackPublication,
  RemoteParticipant,
  TrackPublication,
} from 'livekit-client'
import { log } from '../logger'
import { getDeviceId, getHumanId, getHumanName } from '../fleet/fleet-data.mjs'
import { isMyFleetShape, placeFleetShapeAtScreenPoint } from '../shapes/fleet-utils'
import { getLiveVideoTiles, removeLiveVideoTile, setLiveVideoTile } from './liveVideoRegistry'
import {
  acquireMicStreamWithPolicy,
  buildLiveKitAudioCaptureOptions,
  clearMicAudioConsumer,
  getMicAudioPolicyIntentRevision,
  getPlaybackSuppressionBlock,
  inspectTrackEchoCancellation,
  playbackSuppressionObservation,
  preferredSuppressPlayback,
  readStoredVoiceInputDeviceId,
  reportMicAudioConsumer,
  subscribeMicAudioPolicy,
  watchPlaybackSuppressionTrackHealth,
  type TrackHealthMonitor,
} from '../micAudioPolicy'
import {
  classifyLiveKitAudioTrack,
  getLiveCollaboratorAudioState,
  removeLiveCollaboratorParticipant,
  removeLiveCollaboratorTrack,
  setLiveCollaboratorActiveSpeakers,
  setLiveCollaboratorRoom,
  setLiveCollaboratorTrackMuted,
  syncLiveCollaboratorTracks,
  upsertLiveCollaboratorTrack,
  type LiveCollaboratorTrack,
} from './liveCollaboratorAudio'
import './LiveRoomAudio.css'

type Status = 'idle' | 'connecting' | 'connected' | 'error'
type SpatialStatus = 'off' | 'enabled' | 'unsupported' | 'error'

interface LiveRoomAudioProps {
  projectName: string
  editor: Editor
}

interface TokenResponse {
  url: string
  room: string
  token: string
}

interface SpatialPosition {
  x: number
  y: number
  z: number
  pan: number
  angle: number
}

interface RemoteAudioTrackInfo {
  key: string
  identity: string
  name?: string
  sid?: string
  source?: string
  subscribedAtMs: number
  participantMetadata?: string
  publicationMetadata?: string
  track: RemoteAudioTrack
  element: HTMLMediaElement
}

interface SpatialTrackState {
  key: string
  identity: string
  sid?: string
  source?: string
  mode: 'panner' | 'stereo'
  position: SpatialPosition
  cleanup: () => void
}

interface LiveKitMediaStreamTrackHolder {
  mediaStreamTrack?: MediaStreamTrack
}

interface FleetVideoShapeRecord {
  id: string
  type: 'fleet-video'
  props: { title?: string; tileKeys?: string }
  isLocked?: boolean
}

function isFleetVideoShapeRecord(shape: unknown): shape is FleetVideoShapeRecord {
  return (
    !!shape &&
    typeof shape === 'object' &&
    (shape as { type?: unknown }).type === 'fleet-video' &&
    typeof (shape as { id?: unknown }).id === 'string'
  )
}

function asShapeId(id: string): TLShapeId {
  return id as TLShapeId
}

function sessionId(projectName: string) {
  return `doc-${projectName}-live`
}

function participantIdentity() {
  return [getHumanId() || 'anon', getDeviceId() || 'device']
    .join('--')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .slice(0, 120)
}

function participantName() {
  return getHumanName() || getHumanId() || 'viewer'
}

async function requestToken(projectName: string): Promise<TokenResponse> {
  const resp = await fetch('/api/livekit/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      doc: projectName,
      session: sessionId(projectName),
      identity: participantIdentity(),
      name: participantName(),
    }),
  })
  const body = await resp.json().catch(() => ({}))
  if (!resp.ok) throw new Error(body.error || `LiveKit token failed (${resp.status})`)
  return body
}

function isRemoteAudio(track: RemoteTrack): track is RemoteAudioTrack {
  return track.kind === Track.Kind.Audio
}

function isRemoteVideo(track: RemoteTrack): track is RemoteVideoTrack {
  return track.kind === Track.Kind.Video
}

function hashString(value: string) {
  let hash = 2166136261
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function numericMetadata(value: string | undefined, keys: string[]): number | undefined {
  if (!value) return undefined
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>
    for (const key of keys) {
      const raw = parsed[key]
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw
      if (typeof raw === 'string') {
        const num = Number(raw)
        if (Number.isFinite(num)) return num
      }
    }
  } catch {
    return undefined
  }
}

function spatialPositionForTrack(info: RemoteAudioTrackInfo, slot: number): SpatialPosition {
  const angleFromMetadata =
    numericMetadata(info.publicationMetadata, ['angle', 'spatialAngle', 'direction']) ??
    numericMetadata(info.participantMetadata, ['angle', 'spatialAngle', 'direction'])
  const xFromMetadata =
    numericMetadata(info.publicationMetadata, ['x', 'spatialX']) ??
    numericMetadata(info.participantMetadata, ['x', 'spatialX'])
  const zFromMetadata =
    numericMetadata(info.publicationMetadata, ['z', 'spatialZ']) ??
    numericMetadata(info.participantMetadata, ['z', 'spatialZ'])

  if (xFromMetadata != null || zFromMetadata != null) {
    const x = xFromMetadata ?? 0
    const z = zFromMetadata ?? -1
    const angle = Math.atan2(z, x)
    return {
      x,
      y: 0,
      z,
      pan: Math.max(-1, Math.min(1, x / Math.max(1, Math.hypot(x, z)))),
      angle,
    }
  }

  const seed = `${info.identity}:${info.sid || info.source || info.key}`
  const base = angleFromMetadata != null ? angleFromMetadata * Math.PI / 180 : ((hashString(seed) + slot * 7919) % 360) * Math.PI / 180
  return {
    x: Number(Math.cos(base).toFixed(3)),
    y: 0,
    z: Number(Math.sin(base).toFixed(3)),
    pan: Number(Math.max(-1, Math.min(1, Math.cos(base))).toFixed(3)),
    angle: Number(base.toFixed(3)),
  }
}

export function LiveRoomAudio({ projectName, editor }: LiveRoomAudioProps) {
  const [status, setStatus] = useState<Status>('idle')
  const [micOn, setMicOn] = useState(false)
  const [cameraOn, setCameraOn] = useState(false)
  const [participantCount, setParticipantCount] = useState(0)
  const [videoKeys, setVideoKeys] = useState<string[]>([])
  const [spatialEnabled, setSpatialEnabled] = useState(false)
  const [spatialStatus, setSpatialStatus] = useState<SpatialStatus>('off')
  const [error, setError] = useState<string | null>(null)
  const roomRef = useRef<Room | null>(null)
  const audioElsRef = useRef(new Map<string, HTMLMediaElement>())
  const audioTracksRef = useRef(new Map<string, RemoteAudioTrackInfo>())
  const spatialAudioContextRef = useRef<AudioContext | null>(null)
  const spatialNodesRef = useRef(new Map<string, SpatialTrackState>())
  const disconnectSeqRef = useRef(0)
  const micOpSeqRef = useRef(0)
  const localAudioTrackRef = useRef<LocalAudioTrack | null>(null)
  const localSuppressionMonitorRef = useRef<TrackHealthMonitor | null>(null)
  const localAppliedSuppressRef = useRef(false)
  const localAppliedDeviceIdRef = useRef('')
  const localTrackRestartCleanupRef = useRef<(() => void) | null>(null)
  const videoShapeIdRef = useRef<string | null>(null)
  const autoVideoShapeRef = useRef(false)
  const localVideoKeyRef = useRef<string | null>(null)

  const session = useSyncExternalStore(subscribeLiveSession, getLiveSession)

  const refreshParticipants = useCallback(() => {
    const room = roomRef.current
    setParticipantCount(room ? room.remoteParticipants.size + 1 : 0)
  }, [])

  const cleanupSpatialTrack = useCallback((key: string, restoreElement = true) => {
    const spatial = spatialNodesRef.current.get(key)
    if (spatial) {
      spatial.cleanup()
      spatialNodesRef.current.delete(key)
    }
    if (restoreElement) {
      const info = audioTracksRef.current.get(key)
      if (info) info.element.muted = false
    }
  }, [])

  const cleanupAllSpatialTracks = useCallback((restoreElements = true) => {
    for (const key of Array.from(spatialNodesRef.current.keys())) {
      cleanupSpatialTrack(key, restoreElements)
    }
    if (restoreElements) {
      for (const info of audioTracksRef.current.values()) info.element.muted = false
    }
  }, [cleanupSpatialTrack])

  const applySpatialTrack = useCallback(async (info: RemoteAudioTrackInfo) => {
    cleanupSpatialTrack(info.key, false)
    info.element.muted = false

    if (!spatialEnabled) return false

    const AudioContextCtor = (window as any).AudioContext || (window as any).webkitAudioContext
    const mediaStreamTrack = (info.track as any).mediaStreamTrack as MediaStreamTrack | undefined
    if (!AudioContextCtor || !mediaStreamTrack) {
      setSpatialStatus('unsupported')
      return false
    }

    try {
      const context = spatialAudioContextRef.current ?? new AudioContextCtor()
      spatialAudioContextRef.current = context
      if (context.state === 'suspended') await context.resume()

      const slot = Array.from(audioTracksRef.current.keys()).indexOf(info.key)
      const position = spatialPositionForTrack(info, Math.max(0, slot))
      const stream = new MediaStream([mediaStreamTrack])
      const source = context.createMediaStreamSource(stream)
      let mode: SpatialTrackState['mode'] = 'stereo'
      let cleanup: () => void

      if (typeof context.createPanner === 'function') {
        const panner = context.createPanner()
        panner.panningModel = 'HRTF'
        panner.distanceModel = 'inverse'
        panner.refDistance = 1
        panner.maxDistance = 10000
        panner.rolloffFactor = 1
        if ('positionX' in panner) {
          panner.positionX.value = position.x
          panner.positionY.value = position.y
          panner.positionZ.value = position.z
        } else {
          panner.setPosition(position.x, position.y, position.z)
        }
        source.connect(panner)
        panner.connect(context.destination)
        mode = 'panner'
        cleanup = () => {
          source.disconnect()
          panner.disconnect()
        }
      } else if (typeof context.createStereoPanner === 'function') {
        const panner = context.createStereoPanner()
        panner.pan.value = position.pan
        source.connect(panner)
        panner.connect(context.destination)
        cleanup = () => {
          source.disconnect()
          panner.disconnect()
        }
      } else {
        setSpatialStatus('unsupported')
        return false
      }

      info.element.muted = true
      spatialNodesRef.current.set(info.key, {
        key: info.key,
        identity: info.identity,
        sid: info.sid,
        source: info.source,
        mode,
        position,
        cleanup,
      })
      setSpatialStatus('enabled')
      return true
    } catch (e) {
      info.element.muted = false
      setSpatialStatus('error')
      return false
    }
  }, [cleanupSpatialTrack, spatialEnabled])

  const applySpatialToAllTracks = useCallback(async () => {
    let applied = false
    for (const info of audioTracksRef.current.values()) {
      applied = await applySpatialTrack(info) || applied
    }
    if (spatialEnabled && audioTracksRef.current.size === 0) setSpatialStatus('enabled')
    return applied
  }, [applySpatialTrack, spatialEnabled])

  const collaboratorTrackFromRemote = useCallback((
    key: string,
    track: RemoteAudioTrack,
    publication: RemoteTrackPublication,
    participant: RemoteParticipant,
    subscribedAtMs = Date.now(),
  ): LiveCollaboratorTrack | null => {
    const mediaStreamTrack = (track as unknown as LiveKitMediaStreamTrackHolder | undefined)?.mediaStreamTrack
    if (!mediaStreamTrack) return null
    const classification = classifyLiveKitAudioTrack({
      identity: participant.identity,
      name: participant.name,
      source: String(publication.source || ''),
      trackSid: publication.trackSid || track.sid,
      trackName: publication.trackName,
      participantMetadata: (participant as { metadata?: string }).metadata,
      publicationMetadata: (publication as { metadata?: string }).metadata,
      participantAttributes: (participant as { attributes?: Record<string, string> }).attributes,
      isLocal: false,
    })
    if (!classification.eligible) return null
    return {
      key,
      participantId: classification.participantId,
      participantName: classification.participantName,
      trackSid: publication.trackSid || track.sid || key,
      source: String(publication.source || ''),
      muted: Boolean(publication.isMuted || track.isMuted),
      speaking: Boolean((participant as { isSpeaking?: boolean }).isSpeaking),
      subscribedAtMs,
      mediaStreamTrack,
    }
  }, [])

  const syncCollaboratorTracksFromRoom = useCallback((room: Room) => {
    const next: LiveCollaboratorTrack[] = []
    for (const participant of room.remoteParticipants.values()) {
      for (const publication of participant.audioTrackPublications.values()) {
        const track = publication.audioTrack
        if (!track || !isRemoteAudio(track as RemoteTrack)) continue
        const key = `${participant.identity}:${publication.trackSid || track.sid || track.kind}`
        const existing = audioTracksRef.current.get(key)
        const candidate = collaboratorTrackFromRemote(
          key,
          track as RemoteAudioTrack,
          publication as RemoteTrackPublication,
          participant,
          existing?.subscribedAtMs ?? Date.now(),
        )
        if (candidate) next.push(candidate)
      }
    }
    syncLiveCollaboratorTracks(next)
  }, [collaboratorTrackFromRemote])

  const cleanupLocalMicWatchers = useCallback(() => {
    localSuppressionMonitorRef.current?.stop()
    localSuppressionMonitorRef.current = null
    localTrackRestartCleanupRef.current?.()
    localTrackRestartCleanupRef.current = null
  }, [])

  const applyLocalMicPolicy = useCallback(async (
    room: Room,
    wantMic: boolean,
    {
      forceReplace = false,
      suppressPlaybackOverride,
    }: {
      forceReplace?: boolean
      suppressPlaybackOverride?: boolean
    } = {},
  ) => {
    const opSeq = ++micOpSeqRef.current
    const wantSuppress = suppressPlaybackOverride ?? preferredSuppressPlayback()
    const wantedDeviceId = readStoredVoiceInputDeviceId()

    // Keep Room.options.audioCaptureDefaults in sync so any LiveKit-initiated
    // capture or reconnect uses the exact playback-suppression constraint.
    const nextCaptureDefaults = buildLiveKitAudioCaptureOptions({
      deviceId: wantedDeviceId,
      suppressPlayback: wantSuppress,
    })
    room.options.audioCaptureDefaults = nextCaptureDefaults as unknown as AudioCaptureOptions

    if (!wantMic) {
      cleanupLocalMicWatchers()
      const pub = room.localParticipant.getTrackPublication(Track.Source.Microphone)
      if (pub) {
        await room.localParticipant.setMicrophoneEnabled(false)
      }
      if (opSeq !== micOpSeqRef.current || roomRef.current !== room) return false
      localAppliedSuppressRef.current = false
      clearMicAudioConsumer('livekit')
      return false
    }

    const existingPub = room.localParticipant.getTrackPublication(Track.Source.Microphone)
    const existingLocalTrack = (existingPub?.audioTrack as LocalAudioTrack | undefined) ?? localAudioTrackRef.current

    const attachLocalTrackWatchers = (localTrack: LocalAudioTrack, appliedAll: boolean) => {
      cleanupLocalMicWatchers()
      const onRestarted = () => {
        if (roomRef.current !== room) return
        const currentTrack = localTrack.mediaStreamTrack
        const inspection = inspectTrackEchoCancellation(currentTrack)
        const desiredSuppress = preferredSuppressPlayback()
        const blocked = getPlaybackSuppressionBlock()
        if (desiredSuppress && !blocked.reason && !inspection.appliedAll) {
          log.info('livekit', 'reapplying playback suppression after track restart', { projectName })
          void applyLocalMicPolicy(room, true, { forceReplace: true })
          return
        }
        localAppliedSuppressRef.current = inspection.appliedAll
        reportMicAudioConsumer('livekit', {
          requested: desiredSuppress,
          applied: inspection.appliedAll ? 'all' : 'standard',
          status: desiredSuppress
            ? (inspection.appliedAll ? 'active' : (blocked.reason ?? 'failed'))
            : 'standard',
          reportedEchoCancellation: inspection.reportedEchoCancellation,
          capabilities: inspection.capabilities,
          deviceId: inspection.deviceId,
          label: inspection.label,
          detail: desiredSuppress && !inspection.appliedAll ? blocked.detail : null,
        })
      }
      localTrack.on(TrackEvent.Restarted, onRestarted)
      localTrackRestartCleanupRef.current = () => {
        localTrack.off(TrackEvent.Restarted, onRestarted)
      }

      if (appliedAll && localTrack.mediaStreamTrack) {
        localSuppressionMonitorRef.current = watchPlaybackSuppressionTrackHealth(
          localTrack.mediaStreamTrack,
          (reason) => {
            if (roomRef.current !== room) return
            log.warn('livekit', 'playback suppression track degraded; falling back to standard', { projectName, reason })
            void applyLocalMicPolicy(room, true, { forceReplace: true, suppressPlaybackOverride: false })
          },
          { probeWithAnalyser: true },
        )
      }
    }

    if (existingLocalTrack && existingPub && !forceReplace) {
      const currentRaw = existingLocalTrack.mediaStreamTrack
      const inspection = inspectTrackEchoCancellation(currentRaw)
      const deviceMatches = !wantedDeviceId || inspection.deviceId === wantedDeviceId
      const blocked = getPlaybackSuppressionBlock()
      const modeMatches = wantSuppress
        ? (inspection.appliedAll || Boolean(blocked.reason))
        : !inspection.appliedAll
      if (inspection.live && deviceMatches && modeMatches) {
        if (existingPub.isMuted) await existingPub.unmute()
        if (opSeq !== micOpSeqRef.current || roomRef.current !== room) return true
        localAudioTrackRef.current = existingLocalTrack
        localAppliedSuppressRef.current = inspection.appliedAll
        localAppliedDeviceIdRef.current = wantedDeviceId
        reportMicAudioConsumer('livekit', {
          requested: wantSuppress,
          applied: inspection.appliedAll ? 'all' : 'standard',
          status: wantSuppress
            ? (inspection.appliedAll ? 'active' : (blocked.reason ?? 'failed'))
            : 'standard',
          reportedEchoCancellation: inspection.reportedEchoCancellation,
          capabilities: inspection.capabilities,
          deviceId: inspection.deviceId,
          label: inspection.label,
          detail: wantSuppress && !inspection.appliedAll ? blocked.detail : null,
        })
        attachLocalTrackWatchers(existingLocalTrack, inspection.appliedAll)
        return true
      }
    }

    // Acquire and verify the replacement track BEFORE touching any live published
    // track, so a failure preserves the existing call stream intact.
    const acquired = await acquireMicStreamWithPolicy({
      consumer: 'livekit',
      deviceId: wantedDeviceId,
      suppressPlayback: wantSuppress,
      base: {
        autoGainControl: true,
        noiseSuppression: true,
        voiceIsolation: true,
      },
      includeDefaultDeviceId: true,
      allowDeviceFallback: true,
    })

    if (opSeq !== micOpSeqRef.current || roomRef.current !== room || !acquired.track) {
      acquired.stream.getTracks().forEach(t => { try { t.stop() } catch { /* superseded track cleanup */ } })
      return false
    }

    room.options.audioCaptureDefaults = buildLiveKitAudioCaptureOptions({
      deviceId: acquired.resolvedDeviceId,
      suppressPlayback: acquired.appliedSuppressPlayback,
    }) as unknown as AudioCaptureOptions

    let publishedTrack: LocalAudioTrack
    if (existingLocalTrack && existingPub && room.localParticipant.getTrackPublication(Track.Source.Microphone) === existingPub) {
      await existingLocalTrack.replaceTrack(acquired.track, { userProvidedTrack: false })
      // Preserve full constraints (including string echoCancellation & deviceId)
      // on the LocalAudioTrack so LiveKit internal restarts never drop them.
      ;(existingLocalTrack as unknown as { _constraints?: MediaTrackConstraints })._constraints =
        acquired.appliedConstraints as unknown as MediaTrackConstraints
      if (existingPub.isMuted) await existingPub.unmute()
      publishedTrack = existingLocalTrack
    } else {
      const localTrack = new LocalAudioTrack(
        acquired.track,
        acquired.appliedConstraints as unknown as MediaTrackConstraints,
        false,
      )
      await room.localParticipant.publishTrack(localTrack, { source: Track.Source.Microphone })
      publishedTrack = localTrack
    }

    if (opSeq !== micOpSeqRef.current || roomRef.current !== room) return false
    localAudioTrackRef.current = publishedTrack
    localAppliedSuppressRef.current = acquired.appliedSuppressPlayback
    localAppliedDeviceIdRef.current = acquired.resolvedDeviceId
    attachLocalTrackWatchers(publishedTrack, acquired.appliedSuppressPlayback)
    log.info('livekit', 'local mic policy applied', {
      projectName,
      requestedSuppressPlayback: acquired.requestedSuppressPlayback,
      appliedSuppressPlayback: acquired.appliedSuppressPlayback,
      status: acquired.status,
      echoCancellation: acquired.inspection.reportedEchoCancellation ?? null,
    })
    return true
  }, [cleanupLocalMicWatchers, projectName])

  const detachTrack = useCallback((track: RemoteTrack, key?: string) => {
    if (isRemoteAudio(track)) {
      const els = track.detach()
      for (const el of els) el.remove()
    }
    if (isRemoteVideo(track)) {
      const els = track.detach()
      for (const el of els) el.remove()
    }
    if (key) {
      cleanupSpatialTrack(key)
      removeLiveCollaboratorTrack(key)
      audioTracksRef.current.delete(key)
      audioElsRef.current.delete(key)
      removeLiveVideoTile(key)
      setVideoKeys(prev => prev.filter(tileKey => tileKey !== key))
    }
  }, [cleanupSpatialTrack])

  const removeVideoKey = useCallback((key: string) => {
    removeLiveVideoTile(key)
    setVideoKeys(prev => prev.filter(tileKey => tileKey !== key))
  }, [])

  const videoKeyForPublication = useCallback((publication: TrackPublication, participant: Participant) => {
    return `${participant.identity}:${publication.trackSid || publication.track?.sid || publication.source || Track.Kind.Video}`
  }, [])

  const removePublicationVideo = useCallback((publication: TrackPublication, participant: Participant) => {
    if (publication.kind !== Track.Kind.Video) return
    removeVideoKey(videoKeyForPublication(publication, participant))
  }, [removeVideoKey, videoKeyForPublication])

  const setLocalVideoTile = useCallback((publication?: LocalTrackPublication) => {
    const room = roomRef.current
    if (!room) return false
    const pub = publication ?? Array.from(room.localParticipant.videoTrackPublications.values())
      .find(candidate => candidate.source === Track.Source.Camera)
    const track = pub?.videoTrack
    const mediaStreamTrack = (track as unknown as LiveKitMediaStreamTrackHolder | undefined)?.mediaStreamTrack
    if (!pub || !track || !mediaStreamTrack || pub.isMuted) return false

    const nextKey = videoKeyForPublication(pub, room.localParticipant)
    const prevKey = localVideoKeyRef.current
    if (prevKey && prevKey !== nextKey) removeVideoKey(prevKey)
    localVideoKeyRef.current = nextKey

    setLiveVideoTile({
      key: nextKey,
      identity: room.localParticipant.identity,
      name: 'You',
      trackSid: pub.trackSid || track.sid,
      local: true,
      stream: new MediaStream([mediaStreamTrack]),
    })
    setVideoKeys(prev => [nextKey, ...prev.filter(tileKey => tileKey !== nextKey)])
    return true
  }, [removeVideoKey, videoKeyForPublication])

  const removeLocalVideoTile = useCallback(() => {
    const key = localVideoKeyRef.current
    if (!key) return
    localVideoKeyRef.current = null
    removeVideoKey(key)
  }, [removeVideoKey])

  const attachTrack = useCallback((track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) => {
    const key = `${participant.identity}:${publication.trackSid || track.sid || track.kind}`
    detachTrack(track, key)

    if (isRemoteAudio(track)) {
      const el = track.attach()
      el.autoplay = true
      el.dataset.livekitParticipant = participant.identity
      el.dataset.livekitTrack = publication.trackSid || track.sid || ''
      el.style.display = 'none'
      document.body.appendChild(el)
      audioElsRef.current.set(key, el)
      const trackInfo: RemoteAudioTrackInfo = {
        key,
        identity: participant.identity,
        name: participant.name,
        sid: publication.trackSid || track.sid,
        source: String(publication.source || ''),
        subscribedAtMs: Date.now(),
        participantMetadata: (participant as any).metadata,
        publicationMetadata: (publication as any).metadata,
        track,
        element: el,
      }
      audioTracksRef.current.set(key, trackInfo)
      const collaboratorTrack = collaboratorTrackFromRemote(key, track, publication, participant, trackInfo.subscribedAtMs)
      if (collaboratorTrack) {
        upsertLiveCollaboratorTrack(collaboratorTrack)
      }
      void applySpatialTrack(trackInfo)
    } else if (isRemoteVideo(track)) {
      const mediaStreamTrack = (track as any).mediaStreamTrack as MediaStreamTrack | undefined
      if (!mediaStreamTrack) return
      setLiveVideoTile({
        key,
        identity: participant.identity,
        name: participant.name,
        trackSid: publication.trackSid || track.sid,
        stream: new MediaStream([mediaStreamTrack]),
      })
      setVideoKeys(prev => [...prev.filter(tileKey => tileKey !== key), key])
    } else {
      return
    }
  }, [applySpatialTrack, collaboratorTrackFromRemote, detachTrack])

  const disconnect = useCallback(async (nextStatus: Status = 'idle') => {
    const seq = ++disconnectSeqRef.current
    micOpSeqRef.current++
    const room = roomRef.current
    roomRef.current = null
    cleanupLocalMicWatchers()
    localAudioTrackRef.current = null
    localAppliedSuppressRef.current = false
    localAppliedDeviceIdRef.current = ''
    clearMicAudioConsumer('livekit')
    setLiveCollaboratorRoom(false, null)
    cleanupAllSpatialTracks(false)
    audioTracksRef.current.clear()
    for (const el of audioElsRef.current.values()) el.remove()
    audioElsRef.current.clear()
    void spatialAudioContextRef.current?.close().catch(() => {})
    spatialAudioContextRef.current = null
    for (const tile of getLiveVideoTiles()) removeLiveVideoTile(tile.key)
    localVideoKeyRef.current = null
    setVideoKeys([])
    if (autoVideoShapeRef.current && videoShapeIdRef.current && editor.getShape(asShapeId(videoShapeIdRef.current))) {
      const id = videoShapeIdRef.current
      editor.run(() => {
        const shape = editor.getShape(asShapeId(id))
        if (shape?.isLocked) editor.updateShape({ id: shape.id, type: shape.type, isLocked: false })
        if (editor.getShape(asShapeId(id))) editor.deleteShape(asShapeId(id))
      }, { history: 'ignore' })
    }
    videoShapeIdRef.current = null
    autoVideoShapeRef.current = false
    setSpatialEnabled(false)
    setSpatialStatus('off')
    setMicOn(false)
    setCameraOn(false)
    setParticipantCount(0)
    if (room) await room.disconnect()
    // Clear join intent so a server-initiated drop doesn't immediately
    // re-trigger connect() via the intent effect.
    leaveLiveSession()
    if (seq === disconnectSeqRef.current) setStatus(nextStatus)
  }, [cleanupAllSpatialTracks, cleanupLocalMicWatchers, editor])

  const deleteVideoShape = useCallback((id: string) => {
    const shape = editor.getShape(asShapeId(id))
    if (!shape) return
    editor.run(() => {
      const current = editor.getShape(asShapeId(id))
      if (current?.isLocked) editor.updateShape({ id: current.id, type: current.type, isLocked: false })
      if (editor.getShape(asShapeId(id))) editor.deleteShape(asShapeId(id))
    }, { history: 'ignore' })
  }, [editor])

  const connect = useCallback(async () => {
    if (roomRef.current || status === 'connecting') return
    setStatus('connecting')
    setError(null)

    try {
      const info = await requestToken(projectName)
      const room = new Room({
        adaptiveStream: false,
        dynacast: true,
        audioCaptureDefaults: buildLiveKitAudioCaptureOptions({
          deviceId: readStoredVoiceInputDeviceId(),
          suppressPlayback: preferredSuppressPlayback(),
        }) as unknown as AudioCaptureOptions,
      })
      roomRef.current = room

      room
        .on(RoomEvent.Connected, () => {
          setStatus('connected')
          setLiveCollaboratorRoom(true, info.room)
          syncCollaboratorTracksFromRoom(room)
          refreshParticipants()
          log.info('livekit', 'connected', { projectName, room: info.room })
        })
        .on(RoomEvent.Reconnected, () => {
          setLiveCollaboratorRoom(true, info.room)
          syncCollaboratorTracksFromRoom(room)
          refreshParticipants()
          if (!getLiveSession().muteIntent) {
            void applyLocalMicPolicy(room, true, { forceReplace: false }).catch((e) => {
              log.warn('livekit', 'reapply mic policy after reconnect failed', { error: String(e) })
            })
          }
        })
        .on(RoomEvent.Disconnected, () => {
          if (roomRef.current === room) void disconnect()
        })
        .on(RoomEvent.ParticipantConnected, () => {
          refreshParticipants()
        })
        .on(RoomEvent.ParticipantDisconnected, (participant: RemoteParticipant) => {
          removeLiveCollaboratorParticipant(participant.identity)
          for (const key of Array.from(audioTracksRef.current.keys())) {
            if (!key.startsWith(`${participant.identity}:`)) continue
            cleanupSpatialTrack(key)
            audioTracksRef.current.delete(key)
            audioElsRef.current.get(key)?.remove()
            audioElsRef.current.delete(key)
          }
          setVideoKeys(prev => {
            const next = prev.filter(key => {
              if (!key.startsWith(`${participant.identity}:`)) return true
              removeLiveVideoTile(key)
              return false
            })
            return next
          })
          refreshParticipants()
        })
        .on(RoomEvent.TrackSubscribed, (track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) => {
          attachTrack(track, publication, participant)
        })
        .on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) => {
          const key = `${participant.identity}:${publication.trackSid || track.sid || track.kind}`
          detachTrack(track, key)
        })
        .on(RoomEvent.TrackMuted, (publication: TrackPublication, participant: Participant) => {
          if (publication.kind === Track.Kind.Audio && participant !== room.localParticipant) {
            setLiveCollaboratorTrackMuted(participant.identity, publication.trackSid, true)
          }
          removePublicationVideo(publication, participant)
          if (participant === room.localParticipant && publication.source === Track.Source.Camera) {
            removeLocalVideoTile()
            setCameraOn(false)
          }
        })
        .on(RoomEvent.TrackUnmuted, (publication: TrackPublication, participant: Participant) => {
          if (publication.kind === Track.Kind.Audio && participant !== room.localParticipant) {
            setLiveCollaboratorTrackMuted(participant.identity, publication.trackSid, false)
            return
          }
          if (publication.kind !== Track.Kind.Video) return
          if (participant === room.localParticipant) {
            if (publication.source === Track.Source.Camera) setCameraOn(setLocalVideoTile(publication as LocalTrackPublication))
            return
          }
          const track = publication.videoTrack
          if (track && isRemoteVideo(track as RemoteTrack)) {
            attachTrack(track as RemoteTrack, publication as RemoteTrackPublication, participant as RemoteParticipant)
          }
        })
        .on(RoomEvent.LocalTrackPublished, (publication: LocalTrackPublication) => {
          if (publication.kind === Track.Kind.Audio && publication.source === Track.Source.Microphone) {
            const audioTrack = publication.audioTrack as LocalAudioTrack | undefined
            if (audioTrack) localAudioTrackRef.current = audioTrack
            return
          }
          if (publication.kind !== Track.Kind.Video || publication.source !== Track.Source.Camera) return
          setCameraOn(setLocalVideoTile(publication))
        })
        .on(RoomEvent.LocalTrackUnpublished, (publication: LocalTrackPublication) => {
          if (publication.kind === Track.Kind.Audio && publication.source === Track.Source.Microphone) {
            if (localAudioTrackRef.current === publication.audioTrack) {
              localAudioTrackRef.current = null
            }
            cleanupLocalMicWatchers()
            clearMicAudioConsumer('livekit')
            return
          }
          if (publication.kind !== Track.Kind.Video || publication.source !== Track.Source.Camera) return
          removeLocalVideoTile()
          setCameraOn(false)
        })
        .on(RoomEvent.ActiveSpeakersChanged, (speakers: Participant[]) => {
          setLiveCollaboratorActiveSpeakers(
            speakers.filter(speaker => speaker !== room.localParticipant).map(speaker => speaker.identity),
          )
          refreshParticipants()
        })

      await room.connect(info.url, info.token, { autoSubscribe: true })
      try {
        await room.startAudio()
      } catch (e) {
        // Browser autoplay unlock is best-effort; attached remote media can still play after user gesture.
        log.debug('livekit', 'startAudio best-effort failed', { error: String(e) })
      }
    } catch (e) {
      // Recover into visible TOC error state and tear down any partially connected room.
      log.warn('livekit', 'connect failed', { error: String(e) })
      setError(e instanceof Error ? e.message : String(e))
      await disconnect('error')
    }
  }, [
    applyLocalMicPolicy,
    attachTrack,
    cleanupLocalMicWatchers,
    cleanupSpatialTrack,
    detachTrack,
    disconnect,
    projectName,
    refreshParticipants,
    removeLocalVideoTile,
    removePublicationVideo,
    setLocalVideoTile,
    status,
    syncCollaboratorTracksFromRoom,
  ])

  // --- Entry point: react to the "Join voice/video" intent from the store ---
  // The document is the room; joining is driven by the TOC option (next to
  // "Link cameras"), never by always-on corner chrome.
  useEffect(() => {
    // A failed join leaves status at 'error', and the TOC's error face offers a
    // retry tap — which sets a fresh intent against that same 'error'. Connecting
    // from 'idle' alone strands it: the tap lands, no attempt starts, and the
    // next tap toggles mute against a room that was never joined.
    if (session.intent && (status === 'idle' || status === 'error') && !roomRef.current) {
      void connect()
    } else if (!session.intent && roomRef.current) {
      void disconnect()
    }
  }, [session.intent, status, connect, disconnect])

  // Mic mute intent → room mic state. Joining unmutes by default, so this also
  // enables the mic once the room reaches 'connected'.
  useEffect(() => {
    if (status !== 'connected') return
    const room = roomRef.current
    if (!room) return
    const wantMic = !session.muteIntent
    if (wantMic === micOn) return
    let cancelled = false
    applyLocalMicPolicy(room, wantMic)
      .then((live) => { if (!cancelled) setMicOn(live) })
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)) })
    return () => { cancelled = true }
  }, [applyLocalMicPolicy, session.muteIntent, status, micOn])

  // Reapply playback suppression or saved mic choice while in a LiveKit call,
  // preserving the active stream if replacement fails.
  useEffect(() => {
    if (status !== 'connected' || !micOn) return
    const room = roomRef.current
    if (!room) return
    let handledRevision = getMicAudioPolicyIntentRevision()
    const unsubPolicy = subscribeMicAudioPolicy(() => {
      const nextRevision = getMicAudioPolicyIntentRevision()
      if (nextRevision === handledRevision) return
      handledRevision = nextRevision
      if (roomRef.current !== room || getLiveSession().muteIntent) return
      void applyLocalMicPolicy(room, true, { forceReplace: true }).catch((e) => {
        log.warn('livekit', 'mic playback suppression switch failed', { error: String(e) })
      })
    })
    const onInputOrDeviceChange = () => {
      if (roomRef.current !== room || getLiveSession().muteIntent) return
      const nextDevice = readStoredVoiceInputDeviceId()
      const track = localAudioTrackRef.current?.mediaStreamTrack
      const inspection = inspectTrackEchoCancellation(track)
      const deviceChanged = nextDevice !== localAppliedDeviceIdRef.current
      const lostSuppression = preferredSuppressPlayback() && !getPlaybackSuppressionBlock().reason && !inspection.appliedAll
      if (deviceChanged || lostSuppression) {
        void applyLocalMicPolicy(room, true, { forceReplace: true }).catch((e) => {
          log.warn('livekit', 'mic reapply after device change failed', { error: String(e) })
        })
      }
    }
    const unsubVoiceInput = subscribeVoiceInput(onInputOrDeviceChange)
    navigator.mediaDevices?.addEventListener?.('devicechange', onInputOrDeviceChange)
    return () => {
      unsubPolicy()
      unsubVoiceInput()
      navigator.mediaDevices?.removeEventListener?.('devicechange', onInputOrDeviceChange)
    }
  }, [applyLocalMicPolicy, micOn, status])

  // Camera intent mirrors the mic control: the TOC owns the intent, this
  // controller owns the LiveKit local publication and self-view tile.
  useEffect(() => {
    if (status !== 'connected') return
    const room = roomRef.current
    if (!room) return
    const wantCamera = session.cameraIntent
    if (wantCamera === cameraOn) return
    let cancelled = false
    room.localParticipant.setCameraEnabled(wantCamera)
      .then((publication) => {
        if (cancelled) return
        if (wantCamera) {
          setCameraOn(setLocalVideoTile(publication))
        } else {
          removeLocalVideoTile()
          setCameraOn(false)
        }
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      })
    return () => { cancelled = true }
  }, [session.cameraIntent, status, cameraOn, removeLocalVideoTile, setLocalVideoTile])

  // Spatial audio intent → engaged state. The existing spatialEnabled effect
  // (below) applies/cleans the per-track panner graph.
  useEffect(() => {
    setSpatialEnabled(session.spatialIntent)
    if (!session.spatialIntent) setSpatialStatus('off')
  }, [session.spatialIntent])

  // Publish runtime back to the store (drives the TOC label) and fold mic
  // status into the dictation speech HUD — never a standalone floating chip.
  useEffect(() => {
    setLiveRuntime({ status, micOn, cameraOn, participantCount, spatialEnabled, error })
    if (status === 'connected') {
      setCallMicState({ inCall: true, micOn, participantCount })
    } else {
      setCallMicState(null)
    }
  }, [status, micOn, cameraOn, participantCount, spatialEnabled, error])

  useEffect(() => {
    return () => { void disconnect() }
  }, [disconnect])

  useEffect(() => {
    if (spatialEnabled) {
      void applySpatialToAllTracks()
    } else {
      cleanupAllSpatialTracks(true)
    }
  }, [applySpatialToAllTracks, cleanupAllSpatialTracks, spatialEnabled])

  useEffect(() => {
    ;(window as any).__tldaLiveSession = {
      room: () => roomRef.current,
      videos: () => getLiveVideoTiles().map(({ stream: _stream, ...tile }) => tile),
      camera: () => ({
        intent: session.cameraIntent,
        on: cameraOn,
        localKey: localVideoKeyRef.current,
      }),
      spatial: () => ({
        enabled: spatialEnabled,
        status: spatialStatus,
        trackCount: audioTracksRef.current.size,
        appliedCount: spatialNodesRef.current.size,
        tracks: Array.from(audioTracksRef.current.values()).map(info => ({
          key: info.key,
          identity: info.identity,
          name: info.name,
          sid: info.sid,
          source: info.source,
          muted: info.element.muted,
          applied: spatialNodesRef.current.has(info.key),
          spatial: spatialNodesRef.current.get(info.key)
            ? {
                mode: spatialNodesRef.current.get(info.key)?.mode,
                position: spatialNodesRef.current.get(info.key)?.position,
              }
            : null,
        })),
      }),
      multitrack: () => ({
        activeAudioCount: audioTracksRef.current.size,
        activeElementCount: audioElsRef.current.size,
        tracks: Array.from(audioTracksRef.current.values()).map(info => ({
          key: info.key,
          identity: info.identity,
          name: info.name,
          sid: info.sid,
          source: info.source,
          subscribedAtMs: info.subscribedAtMs,
          element: {
            participant: info.element.dataset.livekitParticipant,
            track: info.element.dataset.livekitTrack,
            connected: info.element.isConnected,
            readyState: info.element.readyState,
            paused: info.element.paused,
          },
        })),
      }),
      micPolicy: () => ({
        summary: playbackSuppressionObservation(),
        localTrackSettings: localAudioTrackRef.current?.mediaStreamTrack?.getSettings?.() ?? null,
        localTrackConstraints: localAudioTrackRef.current?.mediaStreamTrack?.getConstraints?.() ?? null,
      }),
      collaborators: () => {
        const collab = getLiveCollaboratorAudioState()
        return {
          inRoom: collab.inRoom,
          roomName: collab.roomName,
          includeCollaborators: collab.includeCollaborators,
          participants: collab.participants,
        }
      },
    }
  }, [cameraOn, session.cameraIntent, spatialEnabled, spatialStatus])

  useEffect(() => {
    const existingId = videoShapeIdRef.current
    if (videoKeys.length === 0) {
      if (autoVideoShapeRef.current && existingId && editor.getShape(asShapeId(existingId))) {
        deleteVideoShape(existingId)
      }
      videoShapeIdRef.current = null
      autoVideoShapeRef.current = false
      return
    }

    const tileKeys = JSON.stringify(videoKeys)
    if (existingId && editor.getShape(asShapeId(existingId))) {
      editor.run(() => {
        editor.updateShape({
          id: asShapeId(existingId),
          type: 'fleet-video' as any,
          props: { tileKeys },
        })
      }, { history: 'ignore' })
      return
    }

    const fleetVideoShapes = (editor.getCurrentPageShapes() as readonly unknown[])
      .filter(isFleetVideoShapeRecord)
    const ownedVideoShapes = fleetVideoShapes
      .filter(shape => isMyFleetShape(shape))
    const reusable = ownedVideoShapes[0]
    if (reusable && editor.getShape(asShapeId(reusable.id))) {
      editor.run(() => {
        const shape = editor.getShape(asShapeId(reusable.id))
        if (shape?.isLocked) editor.updateShape({ id: shape.id, type: shape.type, isLocked: false })
        editor.updateShape({
          id: asShapeId(reusable.id),
          type: 'fleet-video' as any,
          props: { tileKeys },
        })
        for (const duplicate of ownedVideoShapes.slice(1)) {
          const current = editor.getShape(duplicate.id as Parameters<Editor['getShape']>[0])
          if (!current) continue
          if (current.isLocked) editor.updateShape({ id: current.id, type: current.type, isLocked: false })
          editor.deleteShape(current)
        }
      }, { history: 'ignore' })
      videoShapeIdRef.current = reusable.id
      autoVideoShapeRef.current = false
      return
    }

    let cancelled = false
    const w = 260
    const h = 172
    void placeFleetShapeAtScreenPoint(editor, 'fleet-video', 24 + w / 2, 72 + h / 2, w, h, {
      tileKeys,
    }, {
      select: false,
      // A fixed corner placement, not a gesture: 24,72 are screen coordinates
      // this code chose, so there is no projecting viewport to inherit.
      frame: frameFromHudPresence(editor, FLEET_HUD_VIEWPORT_ID as TLViewportId, !!getHudEditor()),
    }).then((id) => {
      if (!id || cancelled) return
      videoShapeIdRef.current = id
      autoVideoShapeRef.current = true
    })
    return () => { cancelled = true }
  }, [deleteVideoShape, editor, videoKeys])

  // Headless controller: the entry point is the "Join voice/video" TOC option,
  // mic status lives in the speech HUD, and optional video tiles are TLDraw
  // shapes. A plain doc open shows no extra chrome.
  return null
}
