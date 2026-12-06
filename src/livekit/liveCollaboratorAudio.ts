/**
 * liveCollaboratorAudio.ts — explicit LiveKit collaborator audio track
 * classification and shared recording-source selection store.
 *
 * Deliberately does NOT import `livekit-client` so the mic menu, recorder, and
 * voice modules can read collaborator state without pulling the LiveKit SDK
 * into the main bundle.
 *
 * Contract:
 *  - Independent from microphone playback suppression (`src/micAudioPolicy.ts`).
 *  - Changing `includeCollaborators` changes recording selection ONLY; it never
 *    mutes or alters LiveKit call playback.
 *  - Only explicitly verified remote collaborator microphone tracks are
 *    admitted; TLDA TTS, agent/bot speech, screen-share audio, and unrelated
 *    room tracks are excluded.
 */

export const INCLUDE_COLLABORATORS_STORAGE_KEY = 'tlda:device-pref:include-collaborators'

const EXCLUDED_ROLES = new Set([
  'tts',
  'agent',
  'bot',
  'assistant',
  'system',
  'playback',
  'media',
  'screen-share',
  'screen_share',
  'screen-share-audio',
  'screen_share_audio',
  'egress',
  'recorder',
  'radio',
])

const EXCLUDED_IDENTITY_RE = /^(?:tts|tlda-tts|agent|bot|fleet-bot|system|egress|recorder|radio)(?:[-:_]|$)|^fleet:(?:bot|agent|tts)(?:[-:_]|$)/i
const EXCLUDED_TRACK_NAME_RE = /\b(?:tts|agent[-_ ]?speech|bot[-_ ]?audio|screen[-_ ]?share|system[-_ ]?audio|playback|radio)\b/i

export interface LiveKitAudioTrackCandidate {
  identity: string
  name?: string | null
  source?: string | null
  trackSid?: string | null
  trackName?: string | null
  participantMetadata?: string | null
  publicationMetadata?: string | null
  participantAttributes?: Record<string, string> | null
  isLocal?: boolean
}

export interface CollaboratorTrackClassification {
  eligible: boolean
  reason: string
  participantId: string
  participantName: string
}

export interface LiveCollaboratorTrack {
  key: string
  participantId: string
  participantName: string
  trackSid: string
  source: string
  muted: boolean
  speaking: boolean
  subscribedAtMs: number
  mediaStreamTrack: MediaStreamTrack
}

export interface LiveCollaboratorParticipant {
  participantId: string
  participantName: string
  muted: boolean
  speaking: boolean
  trackSids: readonly string[]
}

export interface LiveCollaboratorAudioState {
  inRoom: boolean
  roomName: string | null
  includeCollaborators: boolean
  savedForTabOnly: boolean
  tracks: readonly LiveCollaboratorTrack[]
  participants: readonly LiveCollaboratorParticipant[]
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function normalizedString(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function hasExcludedRole(
  meta: Record<string, unknown> | null,
  attrs: Record<string, string> | null | undefined,
): string | null {
  if (meta) {
    if (meta.isAgent === true || meta.isBot === true || meta.isTts === true || meta.excludeFromCollaboratorRecording === true) {
      return 'excluded-metadata-flag'
    }
    for (const key of ['role', 'kind', 'type', 'participantRole', 'trackKind', 'audioRole']) {
      const value = normalizedString(meta[key])
      if (value && EXCLUDED_ROLES.has(value)) return `excluded-${value}`
    }
  }
  if (attrs) {
    if (normalizedString(attrs['tlda.excludeCollaborator']) === 'true') {
      return 'excluded-attribute-flag'
    }
    for (const key of ['tlda.role', 'tlda.kind', 'tlda.audioRole', 'role', 'kind']) {
      const value = normalizedString(attrs[key])
      if (value && EXCLUDED_ROLES.has(value)) return `excluded-${value}`
    }
  }
  return null
}

function hasCollaboratorProvenance(
  participantMeta: Record<string, unknown> | null,
  attrs: Record<string, string> | null | undefined,
): boolean {
  if (normalizedString(participantMeta?.role) === 'collaborator') return true
  if (normalizedString(attrs?.['tlda.role']) === 'collaborator') return true
  if (normalizedString(participantMeta?.app) === 'tlda' && typeof participantMeta?.doc === 'string' && participantMeta.doc.length > 0) {
    return true
  }
  if (typeof attrs?.['tlda.doc'] === 'string' && attrs['tlda.doc'].trim().length > 0) {
    return true
  }
  return false
}

/**
 * Explicitly classify whether a LiveKit remote audio track belongs to a known
 * human collaborator. Excludes local tracks, screen-share audio, TLDA TTS,
 * agent/bot speech, and unrelated room tracks lacking TLDA collaborator
 * provenance.
 */
export function classifyLiveKitAudioTrack(
  candidate: LiveKitAudioTrackCandidate,
): CollaboratorTrackClassification {
  const participantId = String(candidate.identity || '').trim()
  const participantName = String(candidate.name || '').trim() || participantId || 'Collaborator'

  if (candidate.isLocal) {
    return { eligible: false, reason: 'local-participant', participantId, participantName }
  }
  if (!participantId) {
    return { eligible: false, reason: 'missing-identity', participantId, participantName }
  }

  const source = normalizedString(candidate.source)
  if (source === 'screen_share_audio' || source === 'screen-share-audio') {
    return { eligible: false, reason: 'screen-share-audio', participantId, participantName }
  }
  if (source !== 'microphone' && source !== 'source_microphone') {
    return { eligible: false, reason: 'non-microphone-source', participantId, participantName }
  }

  if (EXCLUDED_IDENTITY_RE.test(participantId)) {
    return { eligible: false, reason: 'excluded-identity', participantId, participantName }
  }
  if (candidate.trackName && EXCLUDED_TRACK_NAME_RE.test(candidate.trackName)) {
    return { eligible: false, reason: 'excluded-track-name', participantId, participantName }
  }

  const participantMeta = parseJsonObject(candidate.participantMetadata)
  const publicationMeta = parseJsonObject(candidate.publicationMetadata)

  const excludedParticipant = hasExcludedRole(participantMeta, candidate.participantAttributes)
  if (excludedParticipant) {
    return { eligible: false, reason: excludedParticipant, participantId, participantName }
  }
  const excludedPublication = hasExcludedRole(publicationMeta, null)
  if (excludedPublication) {
    return { eligible: false, reason: excludedPublication, participantId, participantName }
  }

  if (!hasCollaboratorProvenance(participantMeta, candidate.participantAttributes)) {
    return { eligible: false, reason: 'unverified-room-track', participantId, participantName }
  }

  return { eligible: true, reason: 'collaborator-microphone', participantId, participantName }
}

let _inRoom = false
let _roomName: string | null = null
let _unsavedIncludeCollaborators: boolean | null = null
const _tracks = new Map<string, LiveCollaboratorTrack>()
let _activeSpeakers = new Set<string>()
const _listeners = new Set<() => void>()

let _snapshot: LiveCollaboratorAudioState = buildSnapshot()

function readStoredIncludeCollaborators(): boolean {
  if (_unsavedIncludeCollaborators !== null) return _unsavedIncludeCollaborators
  try {
    const raw = localStorage.getItem(INCLUDE_COLLABORATORS_STORAGE_KEY)
    return raw === '1' || raw === 'true'
  } catch {
    return false
  }
}

function buildSnapshot(): LiveCollaboratorAudioState {
  const tracks = Array.from(_tracks.values()).sort((a, b) => a.subscribedAtMs - b.subscribedAtMs)
  const byParticipant = new Map<string, {
    participantId: string
    participantName: string
    muted: boolean
    speaking: boolean
    trackSids: string[]
  }>()

  for (const track of tracks) {
    const existing = byParticipant.get(track.participantId)
    if (existing) {
      if (!track.muted) existing.muted = false
      if (track.speaking) existing.speaking = true
      if (track.trackSid && !existing.trackSids.includes(track.trackSid)) {
        existing.trackSids.push(track.trackSid)
      }
    } else {
      byParticipant.set(track.participantId, {
        participantId: track.participantId,
        participantName: track.participantName,
        muted: track.muted,
        speaking: track.speaking,
        trackSids: track.trackSid ? [track.trackSid] : [],
      })
    }
  }

  return {
    inRoom: _inRoom,
    roomName: _roomName,
    includeCollaborators: readStoredIncludeCollaborators(),
    savedForTabOnly: _unsavedIncludeCollaborators !== null,
    tracks,
    participants: Array.from(byParticipant.values()),
  }
}

function emit(): void {
  _snapshot = buildSnapshot()
  for (const listener of _listeners) {
    try { listener() } catch { /* listener errors must not break collaborator state */ }
  }
}

export function preferredIncludeCollaborators(): boolean {
  return readStoredIncludeCollaborators()
}

export function setIncludeCollaborators(enabled: boolean): void {
  const next = Boolean(enabled)
  try {
    localStorage.setItem(INCLUDE_COLLABORATORS_STORAGE_KEY, next ? '1' : '0')
    _unsavedIncludeCollaborators = null
  } catch {
    _unsavedIncludeCollaborators = next
  }
  emit()
}

export function getLiveCollaboratorAudioState(): LiveCollaboratorAudioState {
  return _snapshot
}

export function subscribeLiveCollaboratorAudio(listener: () => void): () => void {
  _listeners.add(listener)
  return () => { _listeners.delete(listener) }
}

export function setLiveCollaboratorRoom(inRoom: boolean, roomName: string | null = null): void {
  const nextRoom = inRoom ? roomName : null
  if (_inRoom === inRoom && _roomName === nextRoom && (inRoom || _tracks.size === 0)) return
  _inRoom = inRoom
  _roomName = nextRoom
  if (!inRoom) {
    _tracks.clear()
    _activeSpeakers.clear()
  }
  emit()
}

export function upsertLiveCollaboratorTrack(track: LiveCollaboratorTrack): void {
  const speaking = track.speaking || _activeSpeakers.has(track.participantId)
  _tracks.set(track.key, { ...track, speaking })
  emit()
}

export function removeLiveCollaboratorTrack(key: string): void {
  if (_tracks.delete(key)) emit()
}

export function removeLiveCollaboratorParticipant(participantId: string): void {
  let removed = false
  for (const [key, track] of _tracks.entries()) {
    if (track.participantId === participantId) {
      _tracks.delete(key)
      removed = true
    }
  }
  if (_activeSpeakers.delete(participantId)) removed = true
  if (removed) emit()
}

export function setLiveCollaboratorTrackMuted(
  participantId: string,
  trackSid: string | undefined,
  muted: boolean,
): void {
  let changed = false
  for (const [key, track] of _tracks.entries()) {
    if (track.participantId !== participantId) continue
    if (trackSid && track.trackSid && track.trackSid !== trackSid) continue
    if (track.muted !== muted) {
      _tracks.set(key, { ...track, muted })
      changed = true
    }
  }
  if (changed) emit()
}

export function setLiveCollaboratorActiveSpeakers(speakerIds: Iterable<string>): void {
  const next = new Set(speakerIds)
  let changed = next.size !== _activeSpeakers.size
  if (!changed) {
    for (const id of next) {
      if (!_activeSpeakers.has(id)) { changed = true; break }
    }
  }
  _activeSpeakers = next
  let trackChanged = false
  for (const [key, track] of _tracks.entries()) {
    const speaking = next.has(track.participantId)
    if (track.speaking !== speaking) {
      _tracks.set(key, { ...track, speaking })
      trackChanged = true
    }
  }
  if (changed || trackChanged) emit()
}

export function syncLiveCollaboratorTracks(tracks: LiveCollaboratorTrack[]): void {
  _tracks.clear()
  for (const track of tracks) {
    _tracks.set(track.key, {
      ...track,
      speaking: track.speaking || _activeSpeakers.has(track.participantId),
    })
  }
  emit()
}

export function resetLiveCollaboratorAudioForTest(): void {
  _inRoom = false
  _roomName = null
  _unsavedIncludeCollaborators = null
  _tracks.clear()
  _activeSpeakers.clear()
  try { localStorage.removeItem(INCLUDE_COLLABORATORS_STORAGE_KEY) } catch { /* storage unavailable in headless test env */ }
  _snapshot = buildSnapshot()
}
