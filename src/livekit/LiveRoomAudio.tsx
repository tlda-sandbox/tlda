import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { DisconnectReason, LocalAudioTrack, Room, RoomEvent, Track, TrackEvent } from 'livekit-client'
import { getLiveSession, subscribeLiveSession, setLiveRuntime, leaveLiveSession, mayRejoinCall, rememberCall } from './liveSession'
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
import { callIdentity, callName } from './callIdentity'
import { useFleetIdentity } from '../fleet-data-adapter'
import { enterCall, exitCall } from './callConnection'
import { getCallMics, setCallMics, subscribeCallMics } from './callMics'
import { captureForTranscript, stopTranscriptCapture } from './callCapture'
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
import { findCamera, getCameraState, listCameras, reportCamera, subscribeCamera } from './cameraChoice'
import './LiveRoomAudio.css'

type Status = 'idle' | 'connecting' | 'connected' | 'error'

interface TokenResponse {
  url: string
  room: string
  token: string
}

interface RemoteAudioTrackInfo {
  key: string
  identity: string
  name?: string
  sid?: string
  source?: string
  subscribedAtMs: number
  track: RemoteAudioTrack
  element: HTMLMediaElement
}

interface LiveKitMediaStreamTrackHolder {
  mediaStreamTrack?: MediaStreamTrack
}

// Nothing in the call depends on being quick to notice, so a dropped call is
// tried again gently, for as long as `mayRejoinCall` allows.
const REJOIN_EVERY_MS = 2000
const REMEMBER_EVERY_MS = 5000

async function requestToken(): Promise<TokenResponse> {
  const resp = await fetch('/api/livekit/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      identity: callIdentity(),
      name: callName(),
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

export function LiveRoomAudio() {
  // A page that is rejoining starts out connecting, so the controls never say
  // the person has left.
  const [status, setStatus] = useState<Status>(() => getLiveSession().status === 'connecting' ? 'connecting' : 'idle')
  const { id: humanId } = useFleetIdentity()
  const [micOn, setMicOn] = useState(false)
  const [cameraOn, setCameraOn] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const roomRef = useRef<Room | null>(null)
  const audioElsRef = useRef(new Map<string, HTMLMediaElement>())
  const audioTracksRef = useRef(new Map<string, RemoteAudioTrackInfo>())
  const disconnectSeqRef = useRef(0)
  const micOpSeqRef = useRef(0)
  const localAudioTrackRef = useRef<LocalAudioTrack | null>(null)
  const localSuppressionMonitorRef = useRef<TrackHealthMonitor | null>(null)
  const localAppliedSuppressRef = useRef(false)
  const localAppliedDeviceIdRef = useRef('')
  const localTrackRestartCleanupRef = useRef<(() => void) | null>(null)
  const joiningRef = useRef(false)
  const rejoinTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const localVideoKeyRef = useRef<string | null>(null)

  const session = useSyncExternalStore(subscribeLiveSession, getLiveSession)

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
      stopTranscriptCapture()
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
      captureForTranscript(localTrack.mediaStreamTrack)
      const onRestarted = () => {
        if (roomRef.current !== room) return
        const currentTrack = localTrack.mediaStreamTrack
        captureForTranscript(currentTrack)
        const inspection = inspectTrackEchoCancellation(currentTrack)
        const desiredSuppress = preferredSuppressPlayback()
        const blocked = getPlaybackSuppressionBlock()
        if (desiredSuppress && !blocked.reason && !inspection.appliedAll) {
          log.info('livekit', 'reapplying playback suppression after track restart')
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
            log.warn('livekit', 'playback suppression track degraded; falling back to standard', { reason })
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
      requestedSuppressPlayback: acquired.requestedSuppressPlayback,
      appliedSuppressPlayback: acquired.appliedSuppressPlayback,
      status: acquired.status,
      echoCancellation: acquired.inspection.reportedEchoCancellation ?? null,
    })
    return true
  }, [cleanupLocalMicWatchers])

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
      removeLiveCollaboratorTrack(key)
      audioTracksRef.current.delete(key)
      // LiveKit may have let go of the element already, so it isn't among those above.
      audioElsRef.current.get(key)?.remove()
      audioElsRef.current.delete(key)
      removeLiveVideoTile(key)
    }
  }, [])

  const videoKeyForPublication = useCallback((publication: TrackPublication, participant: Participant) => {
    return `${participant.identity}:${publication.trackSid || publication.track?.sid || publication.source || Track.Kind.Video}`
  }, [])

  const removePublicationVideo = useCallback((publication: TrackPublication, participant: Participant) => {
    if (publication.kind !== Track.Kind.Video) return
    removeLiveVideoTile(videoKeyForPublication(publication, participant))
  }, [videoKeyForPublication])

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
    if (prevKey && prevKey !== nextKey) removeLiveVideoTile(prevKey)
    localVideoKeyRef.current = nextKey

    setLiveVideoTile({
      key: nextKey,
      identity: room.localParticipant.identity,
      name: 'You',
      trackSid: pub.trackSid || track.sid,
      local: true,
      stream: new MediaStream([mediaStreamTrack]),
    })
    return true
  }, [videoKeyForPublication])

  const removeLocalVideoTile = useCallback(() => {
    const key = localVideoKeyRef.current
    if (!key) return
    localVideoKeyRef.current = null
    removeLiveVideoTile(key)
  }, [])

  const attachTrack = useCallback((track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) => {
    const key = `${participant.identity}:${publication.trackSid || track.sid || track.kind}`
    // A picture already showing stays as it is.
    if (!isRemoteVideo(track)) detachTrack(track, key)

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
        track,
        element: el,
      }
      audioTracksRef.current.set(key, trackInfo)
      const collaboratorTrack = collaboratorTrackFromRemote(key, track, publication, participant, trackInfo.subscribedAtMs)
      if (collaboratorTrack) {
        upsertLiveCollaboratorTrack(collaboratorTrack)
      }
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
    } else {
      return
    }
  }, [collaboratorTrackFromRemote, detachTrack])

  const disconnect = useCallback(async (nextStatus: Status = 'idle', { stayInCall = false } = {}) => {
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
    setCallMics(new Map())
    audioTracksRef.current.clear()
    for (const el of audioElsRef.current.values()) el.remove()
    audioElsRef.current.clear()
    for (const tile of getLiveVideoTiles()) removeLiveVideoTile(tile.key)
    localVideoKeyRef.current = null
    setMicOn(false)
    setCameraOn(false)
    if (!stayInCall) {
      stopTranscriptCapture()
      exitCall()
      if (rejoinTimerRef.current) clearTimeout(rejoinTimerRef.current)
      rejoinTimerRef.current = null
      leaveLiveSession()
    }
    if (room) await room.disconnect()
    if (seq === disconnectSeqRef.current) setStatus(nextStatus)
  }, [cleanupLocalMicWatchers])

  // The call ended without this person leaving it: the network went, or joining
  // again after a page load failed. Stay in it and try again shortly.
  const connectRef = useRef<() => Promise<void>>(async () => {})
  const rejoinSoon = useCallback(async (reason: string) => {
    if (!getLiveSession().intent) return
    if (!mayRejoinCall()) {
      setError(reason)
      await disconnect('error')
      return
    }
    // Wait before the first try too: a page that is going away also ends up
    // here, and must not take the call back from the page that follows it.
    const timer = setTimeout(() => { rejoinTimerRef.current = null; void connectRef.current() }, REJOIN_EVERY_MS)
    if (rejoinTimerRef.current) clearTimeout(rejoinTimerRef.current)
    rejoinTimerRef.current = timer
    await disconnect('connecting', { stayInCall: true })
  }, [disconnect])

  const connect = useCallback(async () => {
    if (roomRef.current || joiningRef.current) return
    joiningRef.current = true
    setStatus('connecting')
    setError(null)

    try {
      const info = await requestToken()
      if (!getLiveSession().intent) { setStatus('idle'); return }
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
          rememberCall()
          enterCall(callIdentity(), callName(), getLiveSession().muteIntent)
          setLiveCollaboratorRoom(true, info.room)
          syncCollaboratorTracksFromRoom(room)
          log.info('livekit', 'connected', { room: info.room })
        })
        .on(RoomEvent.Reconnected, () => {
          setLiveCollaboratorRoom(true, info.room)
          syncCollaboratorTracksFromRoom(room)
          if (!getLiveSession().muteIntent) {
            void applyLocalMicPolicy(room, true, { forceReplace: false }).catch((e) => {
              log.warn('livekit', 'reapply mic policy after reconnect failed', { error: String(e) })
            })
          }
        })
        .on(RoomEvent.Disconnected, (reason?: DisconnectReason) => {
          if (roomRef.current !== room) return
          // Joining from another tab takes the call there, and somebody the
          // server removed stays removed. Anything else was not asked for.
          const ended = reason === DisconnectReason.DUPLICATE_IDENTITY
            || reason === DisconnectReason.PARTICIPANT_REMOVED
            || reason === DisconnectReason.ROOM_DELETED
          log.info('livekit', 'disconnected', { reason: reason === undefined ? null : DisconnectReason[reason], ended })
          if (ended) void disconnect()
          else void rejoinSoon('The call was dropped and could not be rejoined')
        })
        .on(RoomEvent.ParticipantDisconnected, (participant: RemoteParticipant) => {
          removeLiveCollaboratorParticipant(participant.identity)
          for (const key of Array.from(audioTracksRef.current.keys())) {
            if (!key.startsWith(`${participant.identity}:`)) continue
            audioTracksRef.current.delete(key)
            audioElsRef.current.get(key)?.remove()
            audioElsRef.current.delete(key)
          }
          for (const tile of getLiveVideoTiles()) {
            if (tile.identity === participant.identity) removeLiveVideoTile(tile.key)
          }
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
        })

      const showMics = () => {
        if (roomRef.current !== room) return
        setCallMics(new Map([room.localParticipant, ...room.remoteParticipants.values()].map(participant => {
          const mic = participant.getTrackPublication(Track.Source.Microphone)
          const muted = !mic || mic.isMuted
          return [participant.identity, { name: participant.name || participant.identity, local: participant.isLocal, muted, speaking: !muted && participant.isSpeaking }]
        })))
      }
      for (const event of [
        RoomEvent.Connected, RoomEvent.Reconnected, RoomEvent.ParticipantConnected, RoomEvent.ParticipantDisconnected,
        RoomEvent.TrackPublished, RoomEvent.TrackUnpublished, RoomEvent.LocalTrackPublished, RoomEvent.LocalTrackUnpublished,
        RoomEvent.TrackMuted, RoomEvent.TrackUnmuted, RoomEvent.ActiveSpeakersChanged,
      ] as const) room.on(event, showMics)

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
      if (!getLiveSession().intent) await disconnect()
      else await rejoinSoon(e instanceof Error ? e.message : String(e))
    } finally {
      joiningRef.current = false
    }
  }, [
    applyLocalMicPolicy,
    attachTrack,
    cleanupLocalMicWatchers,
    detachTrack,
    disconnect,
    rejoinSoon,
    removeLocalVideoTile,
    removePublicationVideo,
    setLocalVideoTile,
    syncCollaboratorTracksFromRoom,
  ])

  useEffect(() => { connectRef.current = connect }, [connect])

  // --- React to the intent from the store ---
  // The name others see comes from the fleet identity, which a fresh page knows
  // a moment after it loads.
  useEffect(() => {
    if (session.intent) {
      if (humanId && !roomRef.current && !rejoinTimerRef.current) void connect()
    } else if (roomRef.current || (status === 'connecting' && !joiningRef.current)) {
      void disconnect()
    }
  }, [session.intent, status, humanId, connect, disconnect])

  // Keep the note that lets the next page rejoin, for as long as we are in.
  useEffect(() => {
    if (status !== 'connected') return
    rememberCall()
    const timer = setInterval(rememberCall, REMEMBER_EVERY_MS)
    window.addEventListener('pagehide', rememberCall)
    return () => { clearInterval(timer); window.removeEventListener('pagehide', rememberCall) }
  }, [status, session.muteIntent, session.cameraIntent])

  // A page nobody has touched yet may not play sound. After a rejoin, the first
  // touch or key starts whatever the browser held back.
  useEffect(() => {
    if (status !== 'connected') return
    const start = () => {
      const room = roomRef.current
      if (room && !room.canPlaybackAudio) void room.startAudio().catch(e => log.debug('livekit', 'startAudio after a touch failed', { error: String(e) }))
    }
    const touches = ['pointerup', 'touchend', 'keydown'] as const
    for (const type of touches) window.addEventListener(type, start, true)
    return () => { for (const type of touches) window.removeEventListener(type, start, true) }
  }, [status])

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

  /** Points the call at the chosen camera, whether it is on yet or not. */
  const pointCamera = useCallback(async (room: Room) => {
    const { chosen } = getCameraState()
    const camera = findCamera(chosen, await listCameras().catch(() => []))
    const before = room.getActiveDevice('videoinput')
    let problem = chosen && !camera ? `${chosen.label || 'The camera you chose'} isn’t here, so this is the browser’s choice.` : null
    try {
      await room.switchActiveDevice('videoinput', camera?.id ?? 'default', !!camera)
    } catch (e) {
      // Switching lets go of the old camera first, so take that one up again.
      log.warn('livekit', 'camera switch failed', { error: String(e) })
      problem = `${camera?.label || 'That camera'} wouldn’t start${e instanceof Error && e.name === 'NotReadableError' ? '; another app may be using it' : ''}.`
      await room.switchActiveDevice('videoinput', before || 'default', false).catch(() => {})
    }
    return problem
  }, [])

  const reportCameraInUse = useCallback((problem: string | null) => {
    const track = roomRef.current?.localParticipant.getTrackPublication(Track.Source.Camera)?.videoTrack?.mediaStreamTrack
    reportCamera({ using: track ? { id: track.getSettings().deviceId ?? '', label: track.label } : null, problem })
  }, [])

  // Another choice, or a camera plugged in or out, takes effect in the call.
  useEffect(() => {
    if (status !== 'connected' || !cameraOn) return
    let turn = 0
    let chosen = getCameraState().chosen
    const change = async () => {
      const mine = ++turn
      const room = roomRef.current
      if (!room) return
      const problem = await pointCamera(room)
      if (mine !== turn || roomRef.current !== room) return
      setLocalVideoTile()
      reportCameraInUse(problem)
    }
    const unsubscribe = subscribeCamera(() => {
      if (getCameraState().chosen === chosen) return
      chosen = getCameraState().chosen
      void change()
    })
    const plugged = () => { void change() }
    navigator.mediaDevices?.addEventListener?.('devicechange', plugged)
    return () => { turn++; unsubscribe(); navigator.mediaDevices?.removeEventListener?.('devicechange', plugged) }
  }, [status, cameraOn, pointCamera, reportCameraInUse, setLocalVideoTile])

  // Camera intent mirrors the mic control: the contents owns the intent, this
  // controller owns the LiveKit local publication and self-view tile.
  useEffect(() => {
    if (status !== 'connected') return
    const room = roomRef.current
    if (!room) return
    const wantCamera = session.cameraIntent
    if (wantCamera === cameraOn) return
    let cancelled = false
    const turnCamera = async () => {
      const problem = wantCamera ? await pointCamera(room) : null
      const publication = await room.localParticipant.setCameraEnabled(wantCamera)
      reportCameraInUse(problem)
      return publication
    }
    turnCamera()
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
  }, [session.cameraIntent, status, cameraOn, removeLocalVideoTile, reportCameraInUse, setLocalVideoTile, pointCamera])

  // Publish runtime back to the store (drives the TOC label) and fold mic
  // status into the dictation speech HUD — never a standalone floating chip.
  const participantCount = useSyncExternalStore(subscribeCallMics, () => getCallMics().size)
  useEffect(() => {
    setLiveRuntime({ status, micOn, cameraOn, error })
    setCallMicState(status === 'connected' ? { inCall: true, micOn, participantCount } : null)
  }, [status, micOn, cameraOn, participantCount, error])
  useEffect(() => () => setCallMicState(null), [])

  // What echo cancelling the call's microphone really got, whenever that changes.
  // At a level the log keeps: an echo is only ever reported afterwards.
  useEffect(() => {
    let was = ''
    const note = () => {
      const mic = playbackSuppressionObservation().consumers.livekit
      if (!mic) return
      const { reportedEchoCancellation: echoCancellation, capabilities, requested, applied, status } = mic
      const now = { echoCancellation: echoCancellation ?? null, capabilities, requested, applied, status }
      if (JSON.stringify(now) === was) return
      log.warn('livekit', was ? 'the call’s microphone changed' : 'the call’s microphone started', now)
      was = JSON.stringify(now)
    }
    note()
    return subscribeMicAudioPolicy(note)
  }, [])

  useEffect(() => {
    return () => { void disconnect() }
  }, [disconnect])

  useEffect(() => {
    ;(window as any).__tldaLiveSession = {
      room: () => roomRef.current,
      videos: () => getLiveVideoTiles().map(({ stream: _stream, ...tile }) => tile),
      camera: () => ({
        intent: session.cameraIntent,
        on: cameraOn,
        localKey: localVideoKeyRef.current,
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
  }, [cameraOn, session.cameraIntent])

  // Headless: the controls set intents, mic status lives in the speech HUD, and
  // `CallVideo` draws the video tiles.
  return null
}
