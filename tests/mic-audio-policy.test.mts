import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { LocalAudioTrack, Room } from 'livekit-client'
import {
  MIC_SUPPRESS_PLAYBACK_STORAGE_KEY,
  acquireMicStreamWithPolicy,
  buildLiveKitAudioCaptureOptions,
  getPlaybackSuppressionBlock,
  playbackSuppressionObservation,
  preferredSuppressPlayback,
  resetMicAudioPolicyForTest,
  retryPlaybackSuppression,
  setSuppressPlayback,
  watchPlaybackSuppressionTrackHealth,
} from '../src/micAudioPolicy.ts'

function createMockLocalStorage() {
  const store = new Map<string, string>()
  return {
    getItem(key: string) { return store.has(key) ? store.get(key)! : null },
    setItem(key: string, value: string) { store.set(key, String(value)) },
    removeItem(key: string) { store.delete(key) },
    clear() { store.clear() },
  }
}

const mockStorage = createMockLocalStorage()
Object.defineProperty(globalThis, 'localStorage', {
  value: mockStorage,
  writable: true,
  configurable: true,
})

function makeMockTrack(opts: {
  id?: string
  label?: string
  readyState?: MediaStreamTrackState
  muted?: boolean
  settings?: Record<string, unknown>
  capabilities?: Record<string, unknown>
  constraints?: Record<string, unknown>
} = {}) {
  const listeners = new Map<string, Set<() => void>>()
  let state: MediaStreamTrackState = opts.readyState ?? 'live'
  const track = {
    id: opts.id ?? `track-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'audio',
    label: opts.label ?? 'MacBook Air Microphone',
    enabled: true,
    muted: opts.muted ?? false,
    stopped: false,
    get readyState() { return state },
    set readyState(next: MediaStreamTrackState) { state = next },
    getSettings() { return { deviceId: 'default', ...(opts.settings ?? {}) } },
    getCapabilities() { return opts.capabilities ?? {} },
    getConstraints() { return opts.constraints ?? {} },
    stop() {
      this.stopped = true
      state = 'ended'
    },
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
      set.add(fn)
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn)
    },
    dispatchEnded() {
      state = 'ended'
      for (const fn of listeners.get('ended') ?? []) fn()
    },
  }
  return track as unknown as MediaStreamTrack & { stopped: boolean; dispatchEnded: () => void }
}

function makeMockStream(tracks: MediaStreamTrack[]) {
  return {
    getAudioTracks: () => tracks,
    getTracks: () => tracks,
  } as unknown as MediaStream
}

describe('micAudioPolicy — playback suppression constraints, verification, and fallback', () => {
  beforeEach(() => {
    mockStorage.clear()
    resetMicAudioPolicyForTest()
  })

  it('defaults to unchecked (Standard mic processing) and persists per-device preference in localStorage', () => {
    assert.equal(preferredSuppressPlayback(), false)
    assert.equal(playbackSuppressionObservation().headline, 'Standard mic processing')
    assert.equal(playbackSuppressionObservation().applied, 'standard')

    setSuppressPlayback(true)
    assert.equal(mockStorage.getItem(MIC_SUPPRESS_PLAYBACK_STORAGE_KEY), '1')
    assert.equal(preferredSuppressPlayback(), true)
    assert.equal(playbackSuppressionObservation().requested, true)
    assert.equal(playbackSuppressionObservation().applied, 'none')
    assert.equal(playbackSuppressionObservation().status, 'pending')

    setSuppressPlayback(false)
    assert.equal(mockStorage.getItem(MIC_SUPPRESS_PLAYBACK_STORAGE_KEY), '0')
    assert.equal(preferredSuppressPlayback(), false)
    assert.equal(playbackSuppressionObservation().headline, 'Standard mic processing')
  })

  it('requests echoCancellation: { exact: "all" } preserving selected mic and confirms active only when track reports "all"', async () => {
    setSuppressPlayback(true)
    const seenConstraints: MediaStreamConstraints[] = []
    const track = makeMockTrack({
      label: 'USB Studio Mic',
      settings: { deviceId: 'usb-mic-1', echoCancellation: 'all', sampleRate: 16000 },
      capabilities: { echoCancellation: [true, false, 'all', 'remote-only'] },
    })

    const res = await acquireMicStreamWithPolicy({
      consumer: 'voice',
      deviceId: 'usb-mic-1',
      base: { channelCount: 1, sampleRate: 16000, noiseSuppression: true },
      getUserMedia: async (constraints) => {
        seenConstraints.push(constraints)
        return makeMockStream([track])
      },
    })

    assert.equal(seenConstraints.length, 1)
    assert.deepEqual(seenConstraints[0].audio, {
      channelCount: 1,
      sampleRate: 16000,
      noiseSuppression: true,
      echoCancellation: { exact: 'all' },
      deviceId: { exact: 'usb-mic-1' },
    })
    assert.equal(res.requestedSuppressPlayback, true)
    assert.equal(res.appliedSuppressPlayback, true)
    assert.equal(res.status, 'active')
    assert.equal(playbackSuppressionObservation().applied, 'all')
    assert.equal(playbackSuppressionObservation().headline, 'Suppressing all computer audio')
  })

  it('never reports full suppression active when browser ignores "all" and returns boolean true', async () => {
    setSuppressPlayback(true)
    let calls = 0
    const track = makeMockTrack({
      settings: { deviceId: 'default', echoCancellation: true },
      capabilities: { echoCancellation: [true, false] },
    })

    const first = await acquireMicStreamWithPolicy({
      consumer: 'voice',
      getUserMedia: async () => {
        calls++
        return makeMockStream([track])
      },
    })

    assert.equal(calls, 1, 'keeps the already-working live track without a redundant getUserMedia')
    assert.equal(first.appliedSuppressPlayback, false)
    assert.equal(first.status, 'unsupported')
    assert.equal(playbackSuppressionObservation().requested, true)
    assert.equal(playbackSuppressionObservation().applied, 'standard')
    assert.equal(playbackSuppressionObservation().headline, 'Standard cancellation')
    assert.equal(getPlaybackSuppressionBlock().reason, 'unsupported')

    // Subsequent mic restart does NOT request { exact: 'all' } again.
    const nextConstraints: MediaStreamConstraints[] = []
    await acquireMicStreamWithPolicy({
      consumer: 'voice',
      getUserMedia: async (constraints) => {
        nextConstraints.push(constraints)
        return makeMockStream([makeMockTrack({ settings: { deviceId: 'default', echoCancellation: true } })])
      },
    })
    assert.equal((nextConstraints[0].audio as Record<string, unknown>).echoCancellation, true)
  })

  it('falls back to standard cancellation on OverconstrainedError while preserving saved mic and avoids prompt/retry loops', async () => {
    setSuppressPlayback(true)
    const requests: Array<Record<string, unknown>> = []

    const res = await acquireMicStreamWithPolicy({
      consumer: 'voice',
      deviceId: 'headset-1',
      getUserMedia: async (constraints) => {
        const audio = constraints.audio as Record<string, unknown>
        requests.push(audio)
        if (typeof audio.echoCancellation === 'object') {
          throw Object.assign(new Error('Unsupported echoCancellation'), { name: 'OverconstrainedError', constraint: 'echoCancellation' })
        }
        return makeMockStream([makeMockTrack({ label: 'Headset', settings: { deviceId: 'headset-1', echoCancellation: true } })])
      },
    })

    assert.equal(requests.length, 2)
    assert.deepEqual(requests[0].echoCancellation, { exact: 'all' })
    assert.deepEqual(requests[0].deviceId, { exact: 'headset-1' })
    assert.equal(requests[1].echoCancellation, true)
    assert.deepEqual(requests[1].deviceId, { exact: 'headset-1' })
    assert.equal(res.usedDefaultDeviceFallback, false)
    assert.equal(res.resolvedDeviceId, 'headset-1')
    assert.equal(res.appliedSuppressPlayback, false)
    assert.equal(res.status, 'unsupported')

    // Second start goes straight to standard cancellation (1 call, no loop).
    requests.length = 0
    await acquireMicStreamWithPolicy({
      consumer: 'voice',
      deviceId: 'headset-1',
      getUserMedia: async (constraints) => {
        requests.push(constraints.audio as Record<string, unknown>)
        return makeMockStream([makeMockTrack({ settings: { deviceId: 'headset-1', echoCancellation: true } })])
      },
    })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].echoCancellation, true)
  })

  it('disambiguates disconnected saved device and still applies echoCancellation: "all" on default mic', async () => {
    setSuppressPlayback(true)
    const requests: Array<Record<string, unknown>> = []

    const res = await acquireMicStreamWithPolicy({
      consumer: 'voice',
      deviceId: 'unplugged-rx',
      getUserMedia: async (constraints) => {
        const audio = constraints.audio as Record<string, unknown>
        requests.push(audio)
        if (audio.deviceId) {
          throw Object.assign(new Error('Device missing'), { name: 'OverconstrainedError', constraint: 'deviceId' })
        }
        return makeMockStream([makeMockTrack({
          label: 'Built-in Mic',
          settings: { deviceId: 'default', echoCancellation: 'all' },
          capabilities: { echoCancellation: [true, false, 'all'] },
        })])
      },
    })

    assert.equal(res.usedDefaultDeviceFallback, true)
    assert.equal(res.resolvedDeviceId, '')
    assert.equal(res.appliedSuppressPlayback, true)
    assert.equal(res.status, 'active')
    assert.deepEqual(requests[1].echoCancellation, { exact: 'all' })
  })

  it('falls back cleanly with macOS permission guidance and NO prompt loop when system-audio permission is denied', async () => {
    setSuppressPlayback(true)
    const requests: Array<Record<string, unknown>> = []

    const res = await acquireMicStreamWithPolicy({
      consumer: 'recording',
      queryMicPermission: async () => 'granted',
      getUserMedia: async (constraints) => {
        const audio = constraints.audio as Record<string, unknown>
        requests.push(audio)
        if (typeof audio.echoCancellation === 'object') {
          throw Object.assign(new Error('System audio capture denied'), { name: 'NotAllowedError' })
        }
        return makeMockStream([makeMockTrack({ settings: { deviceId: 'default', echoCancellation: true } })])
      },
    })

    assert.equal(requests.length, 2)
    assert.equal(res.appliedSuppressPlayback, false)
    assert.equal(res.status, 'permission-denied')
    const obs = playbackSuppressionObservation()
    assert.equal(obs.headline, 'Standard cancellation')
    assert.match(obs.detail || '', /Screen & System Audio Recording/)

    // Next attempt (e.g. reconnect or restart) must NOT re-prompt for 'all'.
    requests.length = 0
    await acquireMicStreamWithPolicy({
      consumer: 'recording',
      queryMicPermission: async () => 'granted',
      getUserMedia: async (constraints) => {
        requests.push(constraints.audio as Record<string, unknown>)
        return makeMockStream([makeMockTrack({ settings: { deviceId: 'default', echoCancellation: true } })])
      },
    })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].echoCancellation, true)

    // Explicit user retry clears the session latch so they can re-test after granting permission.
    retryPlaybackSuppression()
    assert.equal(getPlaybackSuppressionBlock().reason, null)
  })

  it('does not swallow genuine microphone permission denial', async () => {
    setSuppressPlayback(true)
    await assert.rejects(
      acquireMicStreamWithPolicy({
        consumer: 'voice',
        queryMicPermission: async () => 'denied',
        getUserMedia: async () => {
          throw Object.assign(new Error('Mic denied'), { name: 'NotAllowedError' })
        },
      }),
      /Mic denied/,
    )
  })

  it('recovers when macOS returns an immediately stopped track under echoCancellation: "all"', async () => {
    setSuppressPlayback(true)
    const stoppedTrack = makeMockTrack({
      readyState: 'ended',
      settings: { deviceId: 'default', echoCancellation: 'all' },
    })
    const standardTrack = makeMockTrack({
      readyState: 'live',
      settings: { deviceId: 'default', echoCancellation: true },
    })
    let calls = 0

    const res = await acquireMicStreamWithPolicy({
      consumer: 'livekit',
      includeDefaultDeviceId: true,
      getUserMedia: async () => {
        calls++
        return calls === 1 ? makeMockStream([stoppedTrack]) : makeMockStream([standardTrack])
      },
    })

    assert.equal(calls, 2)
    assert.equal(stoppedTrack.stopped, true)
    assert.equal(res.track, standardTrack)
    assert.equal(res.appliedSuppressPlayback, false)
    assert.equal(res.status, 'permission-denied')
    assert.equal(getPlaybackSuppressionBlock().reason, 'permission-denied')
  })

  it('watchPlaybackSuppressionTrackHealth trips on sustained digital-zero PCM or early track end, not on live audio', () => {
    const reasons: string[] = []
    let fakeNow = 1000
    const silentTrack = makeMockTrack()
    const monitor = watchPlaybackSuppressionTrackHealth(
      silentTrack,
      (reason) => reasons.push(reason),
      { startupGraceMs: 2500, silentGraceMs: 2000, now: () => fakeNow },
    )
    monitor.notePcmFrame(false, 1000)
    monitor.notePcmFrame(false, 2500)
    assert.deepEqual(reasons, [])
    monitor.notePcmFrame(false, 3100)
    assert.deepEqual(reasons, ['silent'])
    assert.equal(getPlaybackSuppressionBlock().reason, 'permission-denied')
    monitor.stop()

    // Positive control: non-zero audio prevents false silent trigger.
    resetMicAudioPolicyForTest()
    const liveReasons: string[] = []
    const liveTrack = makeMockTrack()
    const liveMonitor = watchPlaybackSuppressionTrackHealth(
      liveTrack,
      (reason) => liveReasons.push(reason),
      { startupGraceMs: 2500, silentGraceMs: 2000, now: () => fakeNow },
    )
    liveMonitor.notePcmFrame(false, 1000)
    liveMonitor.notePcmFrame(true, 1500)
    liveMonitor.notePcmFrame(false, 5000)
    assert.deepEqual(liveReasons, [])
    liveMonitor.stop()

    // Early ended event trips immediately.
    const endedReasons: string[] = []
    const endingTrack = makeMockTrack()
    const endMonitor = watchPlaybackSuppressionTrackHealth(
      endingTrack,
      (reason) => endedReasons.push(reason),
      { startupGraceMs: 2500, now: () => 1500 },
    )
    endingTrack.dispatchEnded()
    assert.deepEqual(endedReasons, ['ended'])
    endMonitor.stop()
  })

  it('passes echoCancellation: { exact: "all" } through livekit-client Room and survives LocalAudioTrack.restartTrack()', async () => {
    setSuppressPlayback(true)
    const captureDefaults = buildLiveKitAudioCaptureOptions({ deviceId: 'usb-1', suppressPlayback: true })
    assert.deepEqual(captureDefaults.echoCancellation, { exact: 'all' })
    assert.deepEqual(captureDefaults.deviceId, { exact: 'usb-1' })

    const room = new Room({
      adaptiveStream: false,
      dynacast: true,
      audioCaptureDefaults: captureDefaults as unknown as Parameters<typeof Room>[0]['audioCaptureDefaults'],
    })
    assert.deepEqual((room.options.audioCaptureDefaults as unknown as Record<string, unknown>).echoCancellation, { exact: 'all' })

    // Verify LocalAudioTrack.restartTrack() preserves echoCancellation: { exact: 'all' }
    // when recreating the underlying MediaStreamTrack on reconnect/device restart.
    const seenRestartConstraints: MediaStreamConstraints[] = []
    const prevNavigator = globalThis.navigator
    const prevMediaStream = globalThis.MediaStream
    const recreatedTrack = makeMockTrack({
      id: 'recreated-track',
      settings: { deviceId: 'usb-1', echoCancellation: 'all' },
      constraints: captureDefaults as Record<string, unknown>,
    })
    class MockMediaStream {
      tracks: MediaStreamTrack[]
      constructor(tracks: MediaStreamTrack[] = []) { this.tracks = tracks }
      getTracks() { return this.tracks }
      getAudioTracks() { return this.tracks }
    }
    Object.defineProperty(globalThis, 'MediaStream', { value: MockMediaStream, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 Chrome/141.0.0.0',
        mediaDevices: {
          getUserMedia: async (constraints: MediaStreamConstraints) => {
            seenRestartConstraints.push(constraints)
            return new MockMediaStream([recreatedTrack]) as unknown as MediaStream
          },
        },
      },
      configurable: true,
    })

    try {
      const initialTrack = makeMockTrack({
        id: 'initial-track',
        settings: { deviceId: 'usb-1', echoCancellation: 'all' },
        constraints: captureDefaults as Record<string, unknown>,
      })
      const localAudioTrack = new LocalAudioTrack(
        initialTrack,
        captureDefaults as unknown as MediaTrackConstraints,
        false,
      )
      await localAudioTrack.restartTrack()
      assert.equal(seenRestartConstraints.length, 1)
      const audio = seenRestartConstraints[0].audio as Record<string, unknown>
      assert.deepEqual(audio.echoCancellation, { exact: 'all' })
      assert.deepEqual(audio.deviceId, { exact: 'usb-1' })
      assert.equal(localAudioTrack.mediaStreamTrack, recreatedTrack)
    } finally {
      Object.defineProperty(globalThis, 'navigator', { value: prevNavigator, configurable: true })
      Object.defineProperty(globalThis, 'MediaStream', { value: prevMediaStream, configurable: true, writable: true })
    }
  })
})
