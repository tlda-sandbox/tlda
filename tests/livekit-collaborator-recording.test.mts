import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  classifyLiveKitAudioTrack,
  getLiveCollaboratorAudioState,
  removeLiveCollaboratorParticipant,
  resetLiveCollaboratorAudioForTest,
  setIncludeCollaborators,
  setLiveCollaboratorActiveSpeakers,
  setLiveCollaboratorRoom,
  setLiveCollaboratorTrackMuted,
  syncLiveCollaboratorTracks,
  upsertLiveCollaboratorTrack,
  type LiveCollaboratorTrack,
} from '../src/livekit/liveCollaboratorAudio.ts'
import {
  createRecordingAudioMixer,
  type CollaboratorAudioEvent,
} from '../src/recording/recordingAudioMixer.ts'
import {
  markPlaybackSuppressionBlocked,
  resetMicAudioPolicyForTest,
  setSuppressPlayback,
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

function makeMockTrack(id: string) {
  return {
    id,
    kind: 'audio',
    enabled: true,
    muted: false,
    readyState: 'live' as MediaStreamTrackState,
    stopped: false,
    stop() { this.stopped = true; this.readyState = 'ended' },
  } as unknown as MediaStreamTrack & { stopped: boolean }
}

function makeMockAudioGraph() {
  const connectedToDestination: Array<{ stream: MediaStream; gain?: number }> = []
  const speakerDestination = { __isSpeakerDestination: true }
  const mixDestination = {
    __isMixDestination: true,
    stream: { id: 'mixed-recording-stream', getAudioTracks: () => [makeMockTrack('mixed-out')], getTracks: () => [makeMockTrack('mixed-out')] },
  }
  const sources: Array<{ stream: MediaStream; disconnected: boolean; targets: unknown[] }> = []
  const gains: Array<{ gain: { value: number }; disconnected: boolean; targets: unknown[] }> = []
  let closed = false

  class MockMediaStream {
    tracks: MediaStreamTrack[]
    constructor(tracks: MediaStreamTrack[] = []) { this.tracks = tracks }
    getTracks() { return this.tracks }
    getAudioTracks() { return this.tracks }
  }

  class MockAudioContext {
    state = 'running'
    destination = speakerDestination
    async resume() { this.state = 'running' }
    createMediaStreamDestination() { return mixDestination }
    createMediaStreamSource(stream: MediaStream) {
      const node = {
        stream,
        disconnected: false,
        targets: [] as unknown[],
        connect(target: unknown) {
          this.targets.push(target)
          if (target === mixDestination) connectedToDestination.push({ stream })
        },
        disconnect() { this.disconnected = true },
      }
      sources.push(node)
      return node
    }
    createGain() {
      const node = {
        gain: { value: 1 },
        disconnected: false,
        targets: [] as unknown[],
        connect(target: unknown) {
          this.targets.push(target)
          if (target === mixDestination) connectedToDestination.push({ stream: sources.at(-1)!.stream, gain: this.gain.value })
        },
        disconnect() { this.disconnected = true },
      }
      gains.push(node)
      return node
    }
    async close() { closed = true; this.state = 'closed' }
  }

  return {
    MockMediaStream,
    MockAudioContext,
    speakerDestination,
    mixDestination,
    sources,
    gains,
    connectedToDestination,
    isClosed: () => closed,
  }
}

describe('LiveKit collaborator track classification and recording mixer', () => {
  beforeEach(() => {
    mockStorage.clear()
    resetLiveCollaboratorAudioForTest()
    resetMicAudioPolicyForTest()
  })

  it('explicitly selects human TLDA collaborator microphone tracks and excludes TTS, agents, screen-share, local, and unrelated tracks', () => {
    const valid = classifyLiveKitAudioTrack({
      identity: 'fleet-alice--macbook',
      name: 'Alice',
      source: 'microphone',
      participantMetadata: JSON.stringify({ app: 'tlda', role: 'collaborator', doc: 'paper', session: 'doc-paper-live' }),
      participantAttributes: { 'tlda.doc': 'paper', 'tlda.role': 'collaborator' },
    })
    assert.equal(valid.eligible, true)
    assert.equal(valid.participantName, 'Alice')

    const legacyValid = classifyLiveKitAudioTrack({
      identity: 'fleet-bob--ipad',
      name: 'Bob',
      source: 'microphone',
      participantMetadata: JSON.stringify({ app: 'tlda', doc: 'paper', session: 'doc-paper-live' }),
    })
    assert.equal(legacyValid.eligible, true)

    const local = classifyLiveKitAudioTrack({
      identity: 'fleet-skip--mac',
      name: 'Skip',
      source: 'microphone',
      participantMetadata: JSON.stringify({ app: 'tlda', role: 'collaborator', doc: 'paper' }),
      isLocal: true,
    })
    assert.equal(local.eligible, false)
    assert.equal(local.reason, 'local-participant')

    const screenShare = classifyLiveKitAudioTrack({
      identity: 'fleet-alice--macbook',
      name: 'Alice',
      source: 'screen_share_audio',
      participantMetadata: JSON.stringify({ app: 'tlda', role: 'collaborator', doc: 'paper' }),
    })
    assert.equal(screenShare.eligible, false)
    assert.equal(screenShare.reason, 'screen-share-audio')

    const tts = classifyLiveKitAudioTrack({
      identity: 'tlda-tts-speaker',
      name: 'TLDA TTS',
      source: 'microphone',
      participantMetadata: JSON.stringify({ app: 'tlda', role: 'tts', doc: 'paper' }),
    })
    assert.equal(tts.eligible, false)

    const agent = classifyLiveKitAudioTrack({
      identity: 'fleet-assistant',
      name: 'Agent',
      source: 'microphone',
      participantMetadata: JSON.stringify({ app: 'tlda', role: 'agent', doc: 'paper' }),
    })
    assert.equal(agent.eligible, false)

    const agentFlag = classifyLiveKitAudioTrack({
      identity: 'helper-1',
      name: 'Helper',
      source: 'microphone',
      participantMetadata: JSON.stringify({ app: 'tlda', isAgent: true, doc: 'paper' }),
    })
    assert.equal(agentFlag.eligible, false)

    const unrelated = classifyLiveKitAudioTrack({
      identity: 'external-bot-99',
      name: 'External',
      source: 'microphone',
      participantMetadata: JSON.stringify({ app: 'other' }),
    })
    assert.equal(unrelated.eligible, false)
    assert.equal(unrelated.reason, 'unverified-room-track')
  })

  it('mixes local mic + collaborator tracks once into recording-only destination without muting call playback or feeding speaker output', () => {
    const graph = makeMockAudioGraph()
    const prevAudioContext = globalThis.AudioContext
    const prevMediaStream = globalThis.MediaStream
    Object.defineProperty(globalThis, 'AudioContext', { value: graph.MockAudioContext, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'MediaStream', { value: graph.MockMediaStream, configurable: true, writable: true })

    try {
      setSuppressPlayback(true)
      setLiveCollaboratorRoom(true, 'tlda-paper-live')
      setIncludeCollaborators(true)

      const aliceRaw = makeMockTrack('alice-track-1')
      const aliceTrack: LiveCollaboratorTrack = {
        key: 'alice:TR_1',
        participantId: 'alice',
        participantName: 'Alice',
        trackSid: 'TR_1',
        source: 'microphone',
        muted: false,
        speaking: false,
        subscribedAtMs: 100,
        mediaStreamTrack: aliceRaw,
      }
      upsertLiveCollaboratorTrack(aliceTrack)
      // Upsert same track again to verify deduplication (each source routed once).
      upsertLiveCollaboratorTrack(aliceTrack)

      let clockMs = 0
      const events: CollaboratorAudioEvent[] = []
      const localStream = new graph.MockMediaStream([makeMockTrack('local-mic-all')]) as unknown as MediaStream

      const mixer = createRecordingAudioMixer({
        localStream,
        nowMs: () => clockMs,
        onEvent: (ev) => events.push(ev),
      })

      assert.equal(mixer.usesWebAudio, true)
      assert.equal(mixer.outputStream, graph.mixDestination.stream as unknown as MediaStream)
      assert.equal(graph.sources.length, 2, 'local mic + Alice routed once each')
      for (const s of graph.sources) {
        assert.ok(!s.targets.includes(graph.speakerDestination), 'recording mixer never feeds AudioContext.destination')
      }
      assert.equal(events.length, 1)
      assert.deepEqual(events[0], {
        t: 0,
        kind: 'collaborator-audio',
        action: 'included',
        participantId: 'alice',
        participantName: 'Alice',
        trackSid: 'TR_1',
      })

      // Alice speaks, then mutes, then unmutes.
      clockMs = 1200
      setLiveCollaboratorActiveSpeakers(['alice'])
      clockMs = 2400
      setLiveCollaboratorTrackMuted('alice', 'TR_1', true)
      assert.equal(graph.gains[0].gain.value, 0, 'muted collaborator gain zeroed in mix')
      assert.equal(aliceRaw.enabled, true, 'LiveKit remote track itself is never mutated')
      clockMs = 3100
      setLiveCollaboratorTrackMuted('alice', 'TR_1', false)
      assert.equal(graph.gains[0].gain.value, 1)

      // Bob joins mid-recording.
      clockMs = 4000
      const bobRaw = makeMockTrack('bob-track-1')
      upsertLiveCollaboratorTrack({
        key: 'bob:TR_2',
        participantId: 'bob',
        participantName: 'Bob',
        trackSid: 'TR_2',
        source: 'microphone',
        muted: false,
        speaking: false,
        subscribedAtMs: 200,
        mediaStreamTrack: bobRaw,
      })
      assert.equal(graph.sources.length, 3)

      // LiveKit reconnect replaces Alice's MediaStreamTrack id.
      clockMs = 5000
      const aliceReconnectRaw = makeMockTrack('alice-track-reconnected')
      syncLiveCollaboratorTracks([
        { ...aliceTrack, trackSid: 'TR_1_B', mediaStreamTrack: aliceReconnectRaw },
        {
          key: 'bob:TR_2',
          participantId: 'bob',
          participantName: 'Bob',
          trackSid: 'TR_2',
          source: 'microphone',
          muted: false,
          speaking: false,
          subscribedAtMs: 200,
          mediaStreamTrack: bobRaw,
        },
      ])
      assert.equal(graph.sources[1].disconnected, true, 'old Alice source disconnected on reconnect')
      assert.equal(graph.sources.length, 4, 'new reconnected Alice track wired once')

      // Bob departs.
      clockMs = 6000
      removeLiveCollaboratorParticipant('bob')
      assert.equal(graph.sources[2].disconnected, true)

      // Toggling "Include collaborators" OFF disconnects remaining collaborator tracks from recording mix
      // WITHOUT muting or stopping LiveKit remote tracks, while keeping playback suppression enabled!
      clockMs = 7000
      setIncludeCollaborators(false)
      assert.equal(graph.sources[3].disconnected, true)
      assert.equal(aliceReconnectRaw.enabled, true)
      assert.equal(aliceReconnectRaw.stopped, false)
      assert.equal(getLiveCollaboratorAudioState().includeCollaborators, false)

      const summary = mixer.collaborators()
      assert.equal(summary.length, 2)
      assert.equal(summary[0].participantId, 'alice')
      assert.deepEqual(summary[0].trackSids, ['TR_1', 'TR_1_B'])
      assert.equal(summary[1].participantId, 'bob')
      assert.equal(summary[1].firstIncludedMs, 4000)

      assert.ok(events.some(e => e.action === 'speaking-start' && e.participantId === 'alice' && e.t === 1200))
      assert.ok(events.some(e => e.action === 'muted' && e.participantId === 'alice' && e.t === 2400))
      assert.ok(events.some(e => e.action === 'joined' && e.participantId === 'bob' && e.t === 4000))
      assert.ok(events.some(e => e.action === 'left' && e.participantId === 'bob' && e.t === 6000))
      assert.ok(events.some(e => e.action === 'excluded' && e.participantId === 'alice' && e.t === 7000))

      mixer.close()
      assert.equal(graph.isClosed(), true)
      assert.equal(aliceReconnectRaw.stopped, false, 'closing recording mixer never stops LiveKit remote tracks')
    } finally {
      Object.defineProperty(globalThis, 'AudioContext', { value: prevAudioContext, configurable: true, writable: true })
      Object.defineProperty(globalThis, 'MediaStream', { value: prevMediaStream, configurable: true, writable: true })
    }
  })

  it('VoiceMicrophonePicker renders playback suppression and room-gated collaborator controls with honest status', async () => {
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://tlda.test/' })
    Object.assign(globalThis, {
      React,
      window: dom.window,
      document: dom.window.document,
      location: dom.window.location,
      MutationObserver: dom.window.MutationObserver,
      requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
      cancelAnimationFrame: (id: number) => clearTimeout(id),
    })
    Object.assign(dom.window, {
      __TLDA_CONFIG__: {
        name: 'testing',
        database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
        store: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
      },
    })
    const prevSetInterval = globalThis.setInterval
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const timer = prevSetInterval(...args)
      ;(timer as { unref?: () => void }).unref?.()
      return timer
    }) as typeof setInterval
    const prevBroadcast = globalThis.BroadcastChannel
    globalThis.BroadcastChannel = class { postMessage() {}; close() {} } as unknown as typeof BroadcastChannel

    try {
      const { VoiceMicrophonePicker } = await import('../src/panels/VoiceMicrophonePicker.tsx')

      // 1. Default unchecked, not in LiveKit room.
      const defaultHtml = renderToStaticMarkup(React.createElement(VoiceMicrophonePicker, { browserManaged: false }))
      assert.match(defaultHtml, /Suppress all computer audio/)
      assert.match(defaultHtml, /Reduce TV, spoken output, and other computer playback picked up by your mic\./)
      assert.match(defaultHtml, /Standard mic processing/)
      assert.doesNotMatch(defaultHtml, /Include collaborators/, 'hidden when not in a LiveKit room')
      assert.equal((defaultHtml.match(/prefs-microphone-status/g) || []).length, 1, 'preserves unique .prefs-microphone-status selector')

      // 2. Checked but blocked on macOS permission: shows Standard cancellation + permission hint + Retry, NEVER active.
      setSuppressPlayback(true)
      markPlaybackSuppressionBlocked('permission-denied')
      const deniedHtml = renderToStaticMarkup(React.createElement(VoiceMicrophonePicker, { browserManaged: false }))
      assert.match(deniedHtml, /Standard cancellation/)
      assert.match(deniedHtml, /Screen &amp; System Audio Recording/)
      assert.match(deniedHtml, /Retry/)
      assert.doesNotMatch(deniedHtml, /Suppressing all computer audio/)

      // 3. Connected to a LiveKit room with collaborators included.
      setLiveCollaboratorRoom(true, 'tlda-paper-live')
      setIncludeCollaborators(true)
      upsertLiveCollaboratorTrack({
        key: 'alice:TR_1',
        participantId: 'alice',
        participantName: 'Alice',
        trackSid: 'TR_1',
        source: 'microphone',
        muted: false,
        speaking: false,
        subscribedAtMs: 1,
        mediaStreamTrack: makeMockTrack('a1'),
      })
      upsertLiveCollaboratorTrack({
        key: 'bob:TR_2',
        participantId: 'bob',
        participantName: 'Bob',
        trackSid: 'TR_2',
        source: 'microphone',
        muted: true,
        speaking: false,
        subscribedAtMs: 2,
        mediaStreamTrack: makeMockTrack('b1'),
      })
      const roomHtml = renderToStaticMarkup(React.createElement(VoiceMicrophonePicker, { browserManaged: false }))
      assert.match(roomHtml, /Include collaborators/)
      assert.match(roomHtml, /Included \(2\) · Alice, Bob \(muted\)/)
    } finally {
      globalThis.setInterval = prevSetInterval
      globalThis.BroadcastChannel = prevBroadcast
      dom.window.close()
    }
  })
})
