/**
 * micAudioPolicy.ts — shared microphone playback-suppression policy,
 * constraint construction, track capability/setting verification, and safe
 * fallback without permission-prompt loops.
 *
 * Shared across all microphone capture surfaces:
 *  - Deepgram voice transcription (`src/voice.mjs`)
 *  - Lecture / AV-sticky recording (`src/recording/recorder.ts`)
 *  - LiveKit room audio (`src/livekit/LiveRoomAudio.tsx`)
 *  - Microphone menu UI (`src/panels/VoiceMicrophonePicker.tsx`)
 */

export const MIC_SUPPRESS_PLAYBACK_STORAGE_KEY = 'tlda:device-pref:mic-suppress-playback'
export const VOICE_INPUT_STORAGE_KEY = 'tlda:device-pref:voice-input'

export function readStoredVoiceInputDeviceId(): string {
  try {
    return localStorage.getItem(VOICE_INPUT_STORAGE_KEY) || ''
  } catch {
    return ''
  }
}

export const MACOS_SYSTEM_AUDIO_PERMISSION_HINT =
  'On macOS, allow Chrome in System Settings → Privacy & Security → Screen & System Audio Recording.'

export type EchoCancellationValue = boolean | 'all' | 'remote-only'
export type EchoCancellationConstraint =
  | EchoCancellationValue
  | { exact?: EchoCancellationValue; ideal?: EchoCancellationValue }

export type MicAudioConsumer = 'voice' | 'recording' | 'livekit'

export type PlaybackSuppressionApplied = 'standard' | 'all' | 'none'

export type PlaybackSuppressionStatusKind =
  | 'standard'
  | 'active'
  | 'pending'
  | 'unsupported'
  | 'permission-denied'
  | 'failed'

export type PlaybackSuppressionBlockReason = 'unsupported' | 'permission-denied'

export interface ExtendedAudioTrackConstraints extends Omit<MediaTrackConstraints, 'echoCancellation'> {
  echoCancellation?: EchoCancellationConstraint
  voiceIsolation?: ConstrainBoolean
}

export interface TrackEchoCancellationInspection {
  live: boolean
  muted: boolean
  supportedAll: boolean | null
  appliedAll: boolean
  reportedEchoCancellation: unknown
  capabilities: unknown[] | null
  deviceId: string | null
  label: string | null
}

export interface PlaybackSuppressionConsumerReport {
  consumer: MicAudioConsumer
  requested: boolean
  applied: PlaybackSuppressionApplied
  status: PlaybackSuppressionStatusKind
  reportedEchoCancellation: unknown
  capabilities: unknown[] | null
  deviceId: string | null
  label: string | null
  detail: string | null
  updatedAt: number
}

export interface PlaybackSuppressionSummary {
  requested: boolean
  savedForTabOnly: boolean
  applied: PlaybackSuppressionApplied
  status: PlaybackSuppressionStatusKind
  headline: string
  detail: string | null
  blockedReason: PlaybackSuppressionBlockReason | null
  consumers: Partial<Record<MicAudioConsumer, PlaybackSuppressionConsumerReport>>
}

export interface AcquireMicStreamOptions {
  consumer: MicAudioConsumer
  deviceId?: string
  suppressPlayback?: boolean
  base?: Record<string, unknown>
  /** LiveKit drops otherConstraints on track.restart() if deviceId is falsy; set true for LiveKit. */
  includeDefaultDeviceId?: boolean
  /** Fall back to the system default microphone when a saved deviceId is unavailable. */
  allowDeviceFallback?: boolean
  /** Avoid a second getUserMedia call when an unprompted speculative call fails with NotAllowedError. */
  skipFallbackOnGestureRefusal?: boolean
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>
  queryMicPermission?: () => Promise<PermissionState | null>
}

export interface AcquireMicStreamResult {
  stream: MediaStream
  track: MediaStreamTrack | null
  requestedSuppressPlayback: boolean
  appliedSuppressPlayback: boolean
  appliedConstraints: ExtendedAudioTrackConstraints
  inspection: TrackEchoCancellationInspection
  status: PlaybackSuppressionStatusKind
  detail: string | null
  usedDefaultDeviceFallback: boolean
  resolvedDeviceId: string
}

let _unsavedSuppressPlayback: boolean | null = null
let _suppressionBlockedReason: PlaybackSuppressionBlockReason | null = null
let _suppressionBlockedDetail: string | null = null
let _policyIntentRevision = 0
const _consumerReports = new Map<MicAudioConsumer, PlaybackSuppressionConsumerReport>()
const _listeners = new Set<() => void>()

export function getMicAudioPolicyIntentRevision(): number {
  return _policyIntentRevision
}

function emitPolicyChange(): void {
  for (const listener of _listeners) {
    try { listener() } catch { /* listener errors must not break policy updates */ }
  }
}

export function subscribeMicAudioPolicy(listener: () => void): () => void {
  _listeners.add(listener)
  return () => { _listeners.delete(listener) }
}

export function preferredSuppressPlayback(): boolean {
  if (_unsavedSuppressPlayback !== null) return _unsavedSuppressPlayback
  try {
    const raw = localStorage.getItem(MIC_SUPPRESS_PLAYBACK_STORAGE_KEY)
    return raw === '1' || raw === 'true'
  } catch {
    return false
  }
}

export function setSuppressPlayback(enabled: boolean): void {
  const next = Boolean(enabled)
  // An explicit user toggle clears any session-level failure latch so turning
  // the feature off and back on after granting permission retries cleanly once.
  _suppressionBlockedReason = null
  _suppressionBlockedDetail = null
  _policyIntentRevision += 1
  try {
    localStorage.setItem(MIC_SUPPRESS_PLAYBACK_STORAGE_KEY, next ? '1' : '0')
    _unsavedSuppressPlayback = null
  } catch {
    _unsavedSuppressPlayback = next
  }
  emitPolicyChange()
}

export function retryPlaybackSuppression(): void {
  if (!_suppressionBlockedReason) return
  _suppressionBlockedReason = null
  _suppressionBlockedDetail = null
  _policyIntentRevision += 1
  emitPolicyChange()
}

export function getPlaybackSuppressionBlock(): {
  reason: PlaybackSuppressionBlockReason | null
  detail: string | null
} {
  return { reason: _suppressionBlockedReason, detail: _suppressionBlockedDetail }
}

export function markPlaybackSuppressionBlocked(
  reason: PlaybackSuppressionBlockReason,
  detail?: string | null,
): void {
  const resolvedDetail = detail ?? defaultDetailForBlock(reason)
  const changed = _suppressionBlockedReason !== reason || _suppressionBlockedDetail !== resolvedDetail
  _suppressionBlockedReason = reason
  _suppressionBlockedDetail = resolvedDetail
  if (changed) emitPolicyChange()
}

function defaultDetailForBlock(reason: PlaybackSuppressionBlockReason): string {
  if (reason === 'permission-denied') {
    return `System-audio access unavailable. ${MACOS_SYSTEM_AUDIO_PERMISSION_HINT}`
  }
  return 'This browser or microphone does not support full computer-audio suppression.'
}

export function reportMicAudioConsumer(
  consumer: MicAudioConsumer,
  report: Omit<PlaybackSuppressionConsumerReport, 'consumer' | 'updatedAt'>,
): void {
  _consumerReports.set(consumer, {
    consumer,
    ...report,
    updatedAt: Date.now(),
  })
  emitPolicyChange()
}

export function clearMicAudioConsumer(consumer: MicAudioConsumer): void {
  if (_consumerReports.delete(consumer)) emitPolicyChange()
}

export function inspectTrackEchoCancellation(track: MediaStreamTrack | null | undefined): TrackEchoCancellationInspection {
  if (!track) {
    return {
      live: false,
      muted: false,
      supportedAll: null,
      appliedAll: false,
      reportedEchoCancellation: undefined,
      capabilities: null,
      deviceId: null,
      label: null,
    }
  }
  let settings: Record<string, unknown> | null = null
  try {
    settings = (track.getSettings?.() as Record<string, unknown> | undefined) ?? null
  } catch {
    settings = null
  }
  let capabilities: unknown[] | null = null
  try {
    const rawCaps = (track as MediaStreamTrack & { getCapabilities?: () => Record<string, unknown> }).getCapabilities?.()
    if (Array.isArray(rawCaps?.echoCancellation)) {
      capabilities = [...rawCaps.echoCancellation]
    }
  } catch {
    capabilities = null
  }
  const reportedEchoCancellation = settings?.echoCancellation
  const live = track.readyState === 'live'
  const supportedAll = capabilities ? capabilities.includes('all') : null
  const appliedAll = live && reportedEchoCancellation === 'all'
  return {
    live,
    muted: Boolean(track.muted),
    supportedAll,
    appliedAll,
    reportedEchoCancellation,
    capabilities,
    deviceId: typeof settings?.deviceId === 'string' ? settings.deviceId : null,
    label: track.label || null,
  }
}

export function buildMicAudioConstraints({
  base = {},
  deviceId = '',
  suppressPlayback = false,
  includeDefaultDeviceId = false,
}: {
  base?: Record<string, unknown>
  deviceId?: string
  suppressPlayback?: boolean
  includeDefaultDeviceId?: boolean
} = {}): ExtendedAudioTrackConstraints {
  const constraints: ExtendedAudioTrackConstraints = {
    ...base,
    echoCancellation: suppressPlayback ? { exact: 'all' } : true,
  }
  if (constraints.noiseSuppression === undefined) {
    constraints.noiseSuppression = true
  }
  if (deviceId) {
    constraints.deviceId = { exact: deviceId }
  } else if (includeDefaultDeviceId) {
    constraints.deviceId = { ideal: 'default' }
  }
  return constraints
}

/**
 * LiveKit's published AudioCaptureOptions TypeScript interface still types
 * `echoCancellation` as `boolean`, while livekit-client >=2.20 passes the
 * audio options object straight through `constraintsForOptions()` to
 * `getUserMedia()` and persists it on `LocalTrack._constraints`.
 */
export function buildLiveKitAudioCaptureOptions({
  deviceId = '',
  suppressPlayback = preferredSuppressPlayback(),
}: {
  deviceId?: string
  suppressPlayback?: boolean
} = {}): ExtendedAudioTrackConstraints {
  const effectiveSuppress = Boolean(suppressPlayback) && !_suppressionBlockedReason
  return buildMicAudioConstraints({
    base: {
      autoGainControl: true,
      noiseSuppression: true,
      voiceIsolation: true,
    },
    deviceId,
    suppressPlayback: effectiveSuppress,
    includeDefaultDeviceId: true,
  })
}

async function defaultQueryMicPermission(): Promise<PermissionState | null> {
  try {
    const perms = navigator.permissions
    if (!perms?.query) return null
    const result = await perms.query({ name: 'microphone' as PermissionName })
    return result?.state ?? null
  } catch {
    return null
  }
}

function errorName(err: unknown): string {
  return (err as { name?: string } | null)?.name || 'UnknownError'
}

function errorConstraint(err: unknown): string {
  return (err as { constraint?: string } | null)?.constraint || ''
}

function isConstraintRejection(err: unknown): boolean {
  const name = errorName(err)
  return name === 'OverconstrainedError' || name === 'TypeError'
}

function isDeviceMissingError(err: unknown): boolean {
  const name = errorName(err)
  return name === 'OverconstrainedError' || name === 'NotFoundError'
}

function isPermissionOrCaptureBlock(err: unknown): boolean {
  const name = errorName(err)
  return name === 'NotAllowedError' || name === 'SecurityError' || name === 'AbortError' || name === 'NotReadableError'
}

function stopStreamQuietly(stream: MediaStream | null | undefined): void {
  if (!stream) return
  for (const track of stream.getTracks()) {
    try { track.stop() } catch { /* best-effort teardown of superseded or already-ended media track */ }
  }
}

/**
 * Acquire a microphone MediaStream applying the playback-suppression policy,
 * inspecting capabilities/settings on the actual track, preserving the chosen
 * device, and falling back to standard cancellation without prompt loops.
 */
export async function acquireMicStreamWithPolicy(
  options: AcquireMicStreamOptions,
): Promise<AcquireMicStreamResult> {
  const {
    consumer,
    deviceId = '',
    suppressPlayback = preferredSuppressPlayback(),
    base = {},
    includeDefaultDeviceId = false,
    allowDeviceFallback = true,
    skipFallbackOnGestureRefusal = false,
    queryMicPermission = defaultQueryMicPermission,
  } = options

  const gum = options.getUserMedia
    ?? ((constraints: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(constraints))

  const requestRaw = async (
    targetDeviceId: string,
    wantAll: boolean,
  ): Promise<{ stream: MediaStream; track: MediaStreamTrack | null; appliedConstraints: ExtendedAudioTrackConstraints }> => {
    const audioConstraints = buildMicAudioConstraints({
      base,
      deviceId: targetDeviceId,
      suppressPlayback: wantAll,
      includeDefaultDeviceId,
    })
    const stream = await gum({ audio: audioConstraints as MediaTrackConstraints })
    const track = stream.getAudioTracks()[0] ?? null
    const reportedId = track?.getSettings?.()?.deviceId
    if (targetDeviceId && reportedId !== targetDeviceId) {
      stopStreamQuietly(stream)
      const mismatch = Object.assign(
        new Error('Browser did not confirm the selected microphone'),
        { name: 'OverconstrainedError', constraint: 'deviceId' },
      )
      throw mismatch
    }
    return { stream, track, appliedConstraints: audioConstraints }
  }

  const acquireStandard = async (
    targetDeviceId: string,
    status: PlaybackSuppressionStatusKind,
    detail: string | null,
    usedDefaultAlready = false,
  ): Promise<AcquireMicStreamResult> => {
    let resolvedDeviceId = targetDeviceId
    let usedDefaultDeviceFallback = usedDefaultAlready
    let opened: { stream: MediaStream; track: MediaStreamTrack | null; appliedConstraints: ExtendedAudioTrackConstraints }
    try {
      opened = await requestRaw(targetDeviceId, false)
    } catch (err) {
      if (!targetDeviceId || !allowDeviceFallback || !isDeviceMissingError(err)) throw err
      opened = await requestRaw('', false)
      resolvedDeviceId = ''
      usedDefaultDeviceFallback = true
    }
    const inspection = inspectTrackEchoCancellation(opened.track)
    reportMicAudioConsumer(consumer, {
      requested: Boolean(suppressPlayback),
      applied: 'standard',
      status,
      reportedEchoCancellation: inspection.reportedEchoCancellation,
      capabilities: inspection.capabilities,
      deviceId: inspection.deviceId,
      label: inspection.label,
      detail,
    })
    return {
      stream: opened.stream,
      track: opened.track,
      requestedSuppressPlayback: Boolean(suppressPlayback),
      appliedSuppressPlayback: false,
      appliedConstraints: opened.appliedConstraints,
      inspection,
      status,
      detail,
      usedDefaultDeviceFallback,
      resolvedDeviceId,
    }
  }

  // Case 1: Standard mic processing requested (unchecked).
  if (!suppressPlayback) {
    return acquireStandard(deviceId, 'standard', null)
  }

  // Case 2: Full suppression requested, but already latched as blocked this session.
  // Never re-trigger failing constraints or permission prompts in a loop.
  if (_suppressionBlockedReason) {
    return acquireStandard(deviceId, _suppressionBlockedReason, _suppressionBlockedDetail)
  }

  // Case 3: Attempt `echoCancellation: { exact: "all" }` on the requested device (or default).
  const attemptAllOnDevice = async (
    targetDeviceId: string,
    usedDefaultDeviceFallback: boolean,
  ): Promise<AcquireMicStreamResult> => {
    const opened = await requestRaw(targetDeviceId, true)
    const inspection = inspectTrackEchoCancellation(opened.track)

    // macOS Screen & System Audio Recording quirk: getUserMedia can resolve
    // with a track that is already ended/stopped. Replace with standard capture
    // and latch so we never loop permission prompts.
    if (!opened.track || !inspection.live) {
      stopStreamQuietly(opened.stream)
      const detail = defaultDetailForBlock('permission-denied')
      markPlaybackSuppressionBlocked('permission-denied', detail)
      return acquireStandard(targetDeviceId, 'permission-denied', detail, usedDefaultDeviceFallback)
    }

    if (inspection.appliedAll) {
      reportMicAudioConsumer(consumer, {
        requested: true,
        applied: 'all',
        status: 'active',
        reportedEchoCancellation: inspection.reportedEchoCancellation,
        capabilities: inspection.capabilities,
        deviceId: inspection.deviceId,
        label: inspection.label,
        detail: null,
      })
      return {
        stream: opened.stream,
        track: opened.track,
        requestedSuppressPlayback: true,
        appliedSuppressPlayback: true,
        appliedConstraints: opened.appliedConstraints,
        inspection,
        status: 'active',
        detail: null,
        usedDefaultDeviceFallback,
        resolvedDeviceId: targetDeviceId,
      }
    }

    // Browser accepted the call without throwing but did NOT apply "all"
    // (common on browsers that treat unknown string values as boolean true).
    // Retain the already-working live track without a second getUserMedia call.
    const status: PlaybackSuppressionStatusKind = inspection.supportedAll === false ? 'unsupported' : 'failed'
    const detail = inspection.supportedAll === false
      ? defaultDetailForBlock('unsupported')
      : 'Browser did not confirm full computer-audio suppression; using standard cancellation.'
    if (inspection.supportedAll === false) {
      markPlaybackSuppressionBlocked('unsupported', detail)
    }
    reportMicAudioConsumer(consumer, {
      requested: true,
      applied: 'standard',
      status,
      reportedEchoCancellation: inspection.reportedEchoCancellation,
      capabilities: inspection.capabilities,
      deviceId: inspection.deviceId,
      label: inspection.label,
      detail,
    })
    return {
      stream: opened.stream,
      track: opened.track,
      requestedSuppressPlayback: true,
      appliedSuppressPlayback: false,
      appliedConstraints: opened.appliedConstraints,
      inspection,
      status,
      detail,
      usedDefaultDeviceFallback,
      resolvedDeviceId: targetDeviceId,
    }
  }

  try {
    return await attemptAllOnDevice(deviceId, false)
  } catch (err) {
    // Disambiguate a disconnected saved microphone vs unsupported `echoCancellation: "all"`.
    if (deviceId && allowDeviceFallback && (errorName(err) === 'NotFoundError' || errorConstraint(err) === 'deviceId')) {
      try {
        return await attemptAllOnDevice('', true)
      } catch (defaultErr) {
        if (isConstraintRejection(defaultErr)) {
          const detail = defaultDetailForBlock('unsupported')
          markPlaybackSuppressionBlocked('unsupported', detail)
          return acquireStandard('', 'unsupported', detail, true)
        }
        if (isPermissionOrCaptureBlock(defaultErr)) {
          const micPerm = await queryMicPermission()
          if (micPerm === 'denied') throw defaultErr
          if (skipFallbackOnGestureRefusal && errorName(defaultErr) === 'NotAllowedError' && micPerm !== 'granted') {
            throw defaultErr
          }
          const detail = defaultDetailForBlock('permission-denied')
          const standard = await acquireStandard('', 'permission-denied', detail, true)
          markPlaybackSuppressionBlocked('permission-denied', detail)
          return standard
        }
        throw defaultErr
      }
    }

    if (isConstraintRejection(err)) {
      // Try standard cancellation on the SAME requested device first. If that
      // succeeds, the device is present and "all" is unsupported. If that fails
      // with a missing-device error, try "all" on the default microphone.
      try {
        const standard = await requestRaw(deviceId, false)
        const inspection = inspectTrackEchoCancellation(standard.track)
        const detail = defaultDetailForBlock('unsupported')
        markPlaybackSuppressionBlocked('unsupported', detail)
        reportMicAudioConsumer(consumer, {
          requested: true,
          applied: 'standard',
          status: 'unsupported',
          reportedEchoCancellation: inspection.reportedEchoCancellation,
          capabilities: inspection.capabilities,
          deviceId: inspection.deviceId,
          label: inspection.label,
          detail,
        })
        return {
          stream: standard.stream,
          track: standard.track,
          requestedSuppressPlayback: true,
          appliedSuppressPlayback: false,
          appliedConstraints: standard.appliedConstraints,
          inspection,
          status: 'unsupported',
          detail,
          usedDefaultDeviceFallback: false,
          resolvedDeviceId: deviceId,
        }
      } catch (standardErr) {
        if (deviceId && allowDeviceFallback && isDeviceMissingError(standardErr)) {
          try {
            return await attemptAllOnDevice('', true)
          } catch (defaultAllErr) {
            if (isConstraintRejection(defaultAllErr)) {
              const detail = defaultDetailForBlock('unsupported')
              markPlaybackSuppressionBlocked('unsupported', detail)
              return acquireStandard('', 'unsupported', detail, true)
            }
            throw defaultAllErr
          }
        }
        throw standardErr
      }
    }

    if (isPermissionOrCaptureBlock(err)) {
      const micPerm = await queryMicPermission()
      if (micPerm === 'denied') throw err
      if (skipFallbackOnGestureRefusal && errorName(err) === 'NotAllowedError' && micPerm !== 'granted') {
        throw err
      }
      const detail = defaultDetailForBlock('permission-denied')
      const standard = await acquireStandard(deviceId, 'permission-denied', detail)
      markPlaybackSuppressionBlocked('permission-denied', detail)
      return standard
    }

    throw err
  }
}

export interface TrackHealthMonitor {
  /** Feed PCM frame activity (e.g. from AudioWorklet) into the digital-silence detector. */
  notePcmFrame: (hasNonZeroSample: boolean, nowMs?: number) => void
  /** Stop watching without triggering fallback (call on intentional stop/replacement). */
  stop: () => void
}

/**
 * Guard against macOS Screen & System Audio Recording failure modes where
 * `getUserMedia({ audio: { echoCancellation: { exact: "all" } } })` resolves
 * with a live-looking track that immediately ends or outputs pure digital zero.
 */
export function watchPlaybackSuppressionTrackHealth(
  track: MediaStreamTrack | null | undefined,
  onBroken: (reason: 'ended' | 'silent') => void,
  {
    startupGraceMs = 2500,
    silentGraceMs = 2500,
    probeWithAnalyser = false,
    now = () => Date.now(),
  }: {
    startupGraceMs?: number
    silentGraceMs?: number
    probeWithAnalyser?: boolean
    now?: () => number
  } = {},
): TrackHealthMonitor {
  if (!track) {
    return { notePcmFrame() {}, stop() {} }
  }
  const startedAt = now()
  let stopped = false
  let triggered = false
  let sawNonZero = false
  let zeroSince: number | null = null
  let analyserCtx: AudioContext | null = null
  let analyserTimer: ReturnType<typeof setInterval> | null = null

  const trigger = (reason: 'ended' | 'silent') => {
    if (stopped || triggered) return
    triggered = true
    cleanup()
    markPlaybackSuppressionBlocked('permission-denied', defaultDetailForBlock('permission-denied'))
    onBroken(reason)
  }

  const onEnded = () => {
    if (stopped || triggered) return
    if (now() - startedAt <= startupGraceMs) {
      trigger('ended')
    }
  }

  const cleanup = () => {
    stopped = true
    try { track.removeEventListener?.('ended', onEnded) } catch { /* track listener cleanup during teardown */ }
    if (analyserTimer) {
      clearInterval(analyserTimer)
      analyserTimer = null
    }
    if (analyserCtx) {
      void analyserCtx.close?.().catch(() => {})
      analyserCtx = null
    }
  }

  track.addEventListener?.('ended', onEnded)

  if (probeWithAnalyser && typeof AudioContext === 'function' && typeof MediaStream === 'function') {
    try {
      const ctx = new AudioContext()
      if (ctx.state === 'running' && typeof ctx.createAnalyser === 'function' && typeof ctx.createMediaStreamSource === 'function') {
        analyserCtx = ctx
        const source = ctx.createMediaStreamSource(new MediaStream([track]))
        const analyser = ctx.createAnalyser()
        analyser.fftSize = 256
        source.connect(analyser)
        const buf = new Float32Array(analyser.fftSize)
        let checks = 0
        analyserTimer = setInterval(() => {
          if (stopped || triggered) return
          if (track.readyState !== 'live') {
            if (now() - startedAt <= startupGraceMs) trigger('ended')
            else cleanup()
            return
          }
          if (track.muted) return
          checks += 1
          analyser.getFloatTimeDomainData(buf)
          let hasNonZero = false
          for (let i = 0; i < buf.length; i++) {
            if (buf[i] !== 0) { hasNonZero = true; break }
          }
          if (hasNonZero) {
            sawNonZero = true
            // Once live audio is confirmed, stop the probe AudioContext to save CPU.
            cleanup()
            return
          }
          if (zeroSince === null) zeroSince = now()
          if (checks >= 3 && now() - zeroSince >= silentGraceMs) {
            trigger('silent')
          }
        }, 500)
        ;(analyserTimer as { unref?: () => void }).unref?.()
      } else {
        void ctx.close?.().catch(() => {})
      }
    } catch {
      /* AudioContext probe unavailable (e.g. headless/JSDOM); rely on ended + PCM hooks */
    }
  }

  return {
    notePcmFrame(hasNonZeroSample: boolean, atMs = now()) {
      if (stopped || triggered) return
      if (hasNonZeroSample) {
        sawNonZero = true
        zeroSince = null
        return
      }
      if (sawNonZero || track.muted) return
      if (zeroSince === null) {
        zeroSince = atMs
        return
      }
      if (atMs - zeroSince >= silentGraceMs) {
        trigger('silent')
      }
    },
    stop: cleanup,
  }
}

export function playbackSuppressionObservation(): PlaybackSuppressionSummary {
  const requested = preferredSuppressPlayback()
  const savedForTabOnly = _unsavedSuppressPlayback !== null
  const consumers: Partial<Record<MicAudioConsumer, PlaybackSuppressionConsumerReport>> = {}
  const activeReports: PlaybackSuppressionConsumerReport[] = []
  for (const [key, report] of _consumerReports.entries()) {
    consumers[key] = report
    activeReports.push(report)
  }

  if (!requested) {
    return {
      requested: false,
      savedForTabOnly,
      applied: 'standard',
      status: 'standard',
      headline: 'Standard mic processing',
      detail: null,
      blockedReason: null,
      consumers,
    }
  }

  // Never show full suppression as active unless at least one live consumer
  // has verified echoCancellation === 'all' and none are reporting a block.
  const anyBlocked = _suppressionBlockedReason
  const anyActiveAll = activeReports.some(r => r.applied === 'all' && r.status === 'active')
  const anyPermissionDenied = anyBlocked === 'permission-denied' || activeReports.some(r => r.status === 'permission-denied')
  const anyUnsupported = anyBlocked === 'unsupported' || activeReports.some(r => r.status === 'unsupported')
  const anyFailed = activeReports.some(r => r.status === 'failed')

  if (anyPermissionDenied) {
    const detail = _suppressionBlockedDetail
      ?? activeReports.find(r => r.status === 'permission-denied')?.detail
      ?? defaultDetailForBlock('permission-denied')
    return {
      requested: true,
      savedForTabOnly,
      applied: 'standard',
      status: 'permission-denied',
      headline: 'Standard cancellation',
      detail,
      blockedReason: _suppressionBlockedReason ?? 'permission-denied',
      consumers,
    }
  }

  if (anyUnsupported) {
    const detail = _suppressionBlockedDetail
      ?? activeReports.find(r => r.status === 'unsupported')?.detail
      ?? defaultDetailForBlock('unsupported')
    return {
      requested: true,
      savedForTabOnly,
      applied: 'standard',
      status: 'unsupported',
      headline: 'Standard cancellation',
      detail,
      blockedReason: _suppressionBlockedReason ?? 'unsupported',
      consumers,
    }
  }

  if (anyActiveAll) {
    return {
      requested: true,
      savedForTabOnly,
      applied: 'all',
      status: 'active',
      headline: 'Suppressing all computer audio',
      detail: null,
      blockedReason: null,
      consumers,
    }
  }

  if (anyFailed) {
    const detail = activeReports.find(r => r.status === 'failed')?.detail
      ?? 'Browser did not confirm full computer-audio suppression.'
    return {
      requested: true,
      savedForTabOnly,
      applied: 'standard',
      status: 'failed',
      headline: 'Standard cancellation',
      detail,
      blockedReason: null,
      consumers,
    }
  }

  return {
    requested: true,
    savedForTabOnly,
    applied: 'none',
    status: 'pending',
    headline: 'Requested · activates when mic opens',
    detail: null,
    blockedReason: null,
    consumers,
  }
}

/** Test-only reset of module state. */
export function resetMicAudioPolicyForTest(): void {
  _unsavedSuppressPlayback = null
  _suppressionBlockedReason = null
  _suppressionBlockedDetail = null
  _policyIntentRevision = 0
  _consumerReports.clear()
  try { localStorage.removeItem(MIC_SUPPRESS_PLAYBACK_STORAGE_KEY) } catch { /* storage unavailable in headless test env */ }
}
