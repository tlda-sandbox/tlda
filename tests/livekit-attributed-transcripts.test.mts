import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { JSDOM } from 'jsdom'
import {
  captureRecordingTranscript,
  formatAttributedTranscriptLine,
  formatTranscriptTurns,
  type TranscriptSource,
  type TranscriptWord,
} from '../src/recording/recordingTranscript.ts'
import { splicePrelude } from '../src/recording/prelude.ts'
import type { RecordingMeta } from '../src/recording/recorder.ts'
import {
  createCollaboratorTranscriptCapture,
  type ParticipantBridgeMessage,
} from '../src/recording/collaboratorTranscriptCapture.ts'
import {
  removeLiveCollaboratorParticipant,
  resetLiveCollaboratorAudioForTest,
  setIncludeCollaborators,
  setLiveCollaboratorRoom,
  setLiveCollaboratorTrackMuted,
  syncLiveCollaboratorTracks,
  upsertLiveCollaboratorTrack,
  type LiveCollaboratorTrack,
} from '../src/livekit/liveCollaboratorAudio.ts'

function makeAudiblePcm(samples = 1600, amplitude = 2000): Buffer {
  const buf = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, i * 2)
  }
  return buf
}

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

test('deepgram-sdk-bridge routes per-participant audio lazily, attributes words on capture clocks, and isolates silent/stopped participants', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'participant-bridge-'))
  const portServer = createServer()
  portServer.listen(0, '127.0.0.1')
  await once(portServer, 'listening')
  const port = (portServer.address() as { port: number }).port
  await new Promise<void>(resolve => portServer.close(() => resolve()))

  const sdk = `import { EventEmitter } from 'node:events';
    let seq = 0;
    export class DeepgramClient {
      listen = { v1: { connect: async () => {
        const id = ++seq;
        console.log('MOCK_CONN_OPEN_' + id);
        const c = new EventEmitter();
        c.socket = { readyState: 1, send(data) {
          if (typeof data === 'string') {
            const parsed = JSON.parse(data);
            if (parsed.type === 'Finalize') {
              const word = id === 1 ? 'Local.' : id === 2 ? 'Alice.' : 'Bob.';
              setTimeout(() => c.emit('message', {
                type: 'Results', start: 0.01, duration: 0.08, is_final: true, from_finalize: true,
                channel: { alternatives: [{ transcript: word, words: [{ start: 0.02, end: 0.08, word: word.toLowerCase(), punctuated_word: word }] }] }
              }), 10);
            }
            if (parsed.type === 'CloseStream') {
              console.log('MOCK_CONN_CLOSE_' + id);
            }
          }
        } };
        c.connect = () => queueMicrotask(() => c.emit('open'));
        c.waitForOpen = async () => {};
        c.close = () => { c.socket.readyState = 3; c.emit('close', {}); };
        return c;
      } } };
    }`
  const hook = join(dir, 'mock-sdk.mjs')
  await writeFile(hook, `import { registerHooks } from 'node:module';
    registerHooks({resolve(s,c,next){return s==='@deepgram/sdk'
      ? {url:${JSON.stringify('data:text/javascript,' + encodeURIComponent(sdk))},shortCircuit:true} : next(s,c)}});`)

  const child = spawn(
    process.execPath,
    ['--import', hook, 'bin/deepgram-runtime/deepgram-sdk-bridge.mjs', '--host', '127.0.0.1', '--port', String(port), '--key', 'synthetic-test-key'],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: dir } },
  )
  const exited = once(child, 'exit')
  let log = ''
  let ws: WebSocket | undefined
  child.stdout.on('data', b => { log += b })
  child.stderr.on('data', b => { log += b })

  try {
    for (let i = 0; !log.includes('WebSocket server on') && i < 100; i++) {
      await new Promise(r => setTimeout(r, 20))
    }
    assert.match(log, /WebSocket server on/)
    ws = new WebSocket(`ws://127.0.0.1:${port}`)
    const messages: Array<Record<string, unknown>> = []
    ws.on('message', data => messages.push(JSON.parse(String(data))))

    const waitFor = async (predicate: (m: Record<string, unknown>) => boolean) => {
      for (let i = 0; !messages.some(predicate) && i < 150; i++) {
        await new Promise(r => setTimeout(r, 15))
      }
      const found = messages.find(predicate)
      assert.ok(found, `timed out waiting; got: ${JSON.stringify(messages)}`)
      return found
    }

    await once(ws, 'open')
    const hello = await waitFor(m => m.type === 'hello')
    assert.equal(hello.participantTranscripts, 1)

    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 1 }))
    const status = await waitFor(m => m.type === 'status' && m.status === 'connected')
    assert.equal(status.recordingTranscript, 1)
    assert.equal(status.participantTranscripts, 1)

    const audible = makeAudiblePcm(1600, 2000).toString('base64')
    const silence = Buffer.alloc(3200).toString('base64')

    // Local speaker audio + two speaking collaborators + one silent collaborator.
    ws.send(JSON.stringify({ type: 'timed_audio', endMs: 1100, audio: audible }))
    ws.send(JSON.stringify({ type: 'participant_audio', participantId: 'alice', participantName: 'Alice', endMs: 1200, audio: audible }))
    ws.send(JSON.stringify({ type: 'participant_audio', participantId: 'bob', participantName: 'Bob', endMs: 1300, audio: audible }))
    ws.send(JSON.stringify({ type: 'participant_audio', participantId: 'carol-silent', participantName: 'Carol', endMs: 1400, audio: silence }))

    // Wait for Alice & Bob's lazy connections to open (conn 2 & conn 3), then finalize all.
    for (let i = 0; !log.includes('MOCK_CONN_OPEN_3') && i < 100; i++) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.match(log, /MOCK_CONN_OPEN_1/)
    assert.match(log, /MOCK_CONN_OPEN_2/)
    assert.match(log, /MOCK_CONN_OPEN_3/)
    assert.doesNotMatch(log, /MOCK_CONN_OPEN_4/, 'silent collaborator must NOT open a billed Deepgram connection')

    ws.send(JSON.stringify({ type: 'finalize' }))
    ws.send(JSON.stringify({ type: 'participant_finalize' }))

    const localMsg = await waitFor(m => m.type === 'transcript')
    const aliceMsg = await waitFor(m => m.type === 'participant_transcript' && m.participantId === 'alice')
    const bobMsg = await waitFor(m => m.type === 'participant_transcript' && m.participantId === 'bob')

    assert.equal(localMsg.text, 'Local.')
    assert.equal(aliceMsg.participantName, 'Alice')
    assert.equal(aliceMsg.text, 'Alice.')
    assert.equal((aliceMsg.words as TranscriptWord[])[0].participantId, 'alice')
    assert.equal((aliceMsg.words as TranscriptWord[])[0].participantName, 'Alice')
    assert.equal((aliceMsg.words as TranscriptWord[])[0].startMs, 1120)
    assert.equal((aliceMsg.words as TranscriptWord[])[0].endMs, 1180)

    assert.equal(bobMsg.participantName, 'Bob')
    assert.equal(bobMsg.text, 'Bob.')
    assert.equal((bobMsg.words as TranscriptWord[])[0].startMs, 1220)
    assert.equal((bobMsg.words as TranscriptWord[])[0].endMs, 1280)

    // Stopping Alice closes only Alice's upstream stream (conn 2).
    ws.send(JSON.stringify({ type: 'participant_stop', participantId: 'alice' }))
    for (let i = 0; !log.includes('MOCK_CONN_CLOSE_2') && i < 100; i++) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.match(log, /MOCK_CONN_CLOSE_2/)
    assert.doesNotMatch(log, /MOCK_CONN_CLOSE_3/)
  } finally {
    ws?.close()
    child.kill('SIGTERM')
    await exited
    await rm(dir, { recursive: true, force: true })
  }
})

test('captureRecordingTranscript merges multi-participant words across pause/resume while keeping single-speaker output unattributed', async () => {
  let sink!: Parameters<TranscriptSource>[0]
  const subscribe: TranscriptSource = (s) => {
    sink = s
    return { flush: () => true, release: () => {} }
  }

  // Multi-speaker capture
  const multi = captureRecordingTranscript(1000, subscribe, 0)
  // Alice sends an interim, Skip finalizes earlier words — Alice's interim must NOT be wiped by Skip's final.
  sink.result({
    final: false,
    words: [{ id: 'a:1', text: 'Draft', startMs: 1200, endMs: 1300, participantId: 'alice', participantName: 'Alice' }],
  })
  sink.result({
    final: true,
    words: [
      { id: 's:1', text: 'Hello', startMs: 1050, endMs: 1150, participantId: 'skip', participantName: 'Skip' },
      { id: 's:2', text: 'everyone.', startMs: 1150, endMs: 1250, participantId: 'skip', participantName: 'Skip' },
    ],
  })
  sink.result({
    final: true,
    words: [{ id: 'a:1', text: 'Hi!', startMs: 1200, endMs: 1350, participantId: 'alice', participantName: 'Alice' }],
  })
  multi.pause(1500)
  // Speech during pause is excluded for all speakers.
  sink.result({
    final: true,
    words: [{ id: 'a:paused', text: 'Off-record', startMs: 1600, endMs: 1700, participantId: 'alice', participantName: 'Alice' }],
  })
  multi.resume(2000)
  sink.result({
    final: true,
    words: [{ id: 's:3', text: 'Back.', startMs: 2100, endMs: 2200, participantId: 'skip', participantName: 'Skip' }],
  })

  const saved = await multi.finish(2500)
  assert.equal(saved.status, 'captured')
  assert.deepEqual(saved.speakers, [
    { participantId: 'skip', participantName: 'Skip' },
    { participantId: 'alice', participantName: 'Alice' },
  ])
  assert.deepEqual(saved.segments, [
    { startMs: 50, endMs: 150, text: 'Hello', participantId: 'skip', participantName: 'Skip' },
    { startMs: 150, endMs: 250, text: 'everyone.', participantId: 'skip', participantName: 'Skip' },
    { startMs: 200, endMs: 350, text: 'Hi!', participantId: 'alice', participantName: 'Alice' },
    { startMs: 600, endMs: 700, text: 'Back.', participantId: 'skip', participantName: 'Skip' },
  ])
  assert.deepEqual(formatTranscriptTurns(saved.segments), [
    { participantId: 'skip', participantName: 'Skip', startMs: 50, endMs: 250, text: 'Hello everyone.' },
    { participantId: 'alice', participantName: 'Alice', startMs: 200, endMs: 350, text: 'Hi!' },
    { participantId: 'skip', participantName: 'Skip', startMs: 600, endMs: 700, text: 'Back.' },
  ])

  // Splice preserves speaker attribution and speaker list across takes.
  const earlier: RecordingMeta = {
    id: 'rec-1', title: 'take 1', doc: 'paper', created: '', duration_ms: 1000, audioMime: 'audio/webm',
    events: [], baseSnapshot: null, transcript: saved,
  }
  const second: RecordingMeta = {
    id: 'rec-2', title: 'take 2', doc: 'paper', created: '', duration_ms: 500, audioMime: 'audio/webm',
    events: [], baseSnapshot: null, prelude: { recordingId: 'rec-1', untilMs: 500 },
    transcript: {
      source: 'deepgram', status: 'captured',
      speakers: [{ participantId: 'bob', participantName: 'Bob' }],
      segments: [{ startMs: 100, endMs: 200, text: 'Agreed.', participantId: 'bob', participantName: 'Bob' }],
    },
  }
  const spliced = await splicePrelude(second, async () => earlier, id => `/audio/${id}`)
  assert.equal(spliced.recording.transcript?.segments.at(-1)?.participantName, 'Bob')
  assert.equal(spliced.recording.transcript?.segments.at(-1)?.startMs, 600)
  assert.deepEqual(spliced.recording.transcript?.speakers?.map(s => s.participantId), ['skip', 'alice', 'bob'])

  // Single-speaker fallback: unattributed words keep exact legacy shape (no speakers key).
  const single = captureRecordingTranscript(0, subscribe, 0)
  sink.result({ final: true, words: [{ id: 'w1', text: 'Solo.', startMs: 100, endMs: 200 }] })
  const soloSaved = await single.finish(300)
  assert.equal('speakers' in soloSaved, false)
  assert.deepEqual(soloSaved.segments, [{ startMs: 100, endMs: 200, text: 'Solo.' }])
  assert.deepEqual(formatTranscriptTurns(soloSaved.segments), [{ startMs: 100, endMs: 200, text: 'Solo.' }])
  assert.equal(formatAttributedTranscriptLine('Solo.'), 'Solo.')
  assert.equal(formatAttributedTranscriptLine('Hi', 'Alice'), '**Alice:** Hi')
})

test('createCollaboratorTranscriptCapture streams tagged PCM, handles mute/reconnect/toggle without touching call playback, and falls back when WebAudio is absent', async () => {
  resetLiveCollaboratorAudioForTest()
  const storage = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, String(v)),
      removeItem: (k: string) => storage.delete(k),
      clear: () => storage.clear(),
    },
  })

  const sent: ParticipantBridgeMessage[] = []
  const prevAudioContext = globalThis.AudioContext
  const prevWorkletNode = globalThis.AudioWorkletNode
  const prevMediaStream = globalThis.MediaStream

  const worklets: Array<{ port: { onmessage: ((e: MessageEvent) => void) | null; posted: unknown[] }; disconnected: boolean }> = []
  const sources: Array<{ stream: MediaStream; targets: unknown[]; disconnected: boolean }> = []
  const speakerDest = { __speaker: true }

  class MockMediaStream {
    tracks: MediaStreamTrack[]
    constructor(tracks: MediaStreamTrack[] = []) { this.tracks = tracks }
    getTracks() { return this.tracks }
    getAudioTracks() { return this.tracks }
  }
  class MockAudioContext {
    state = 'running'
    currentTime = 10
    destination = speakerDest
    audioWorklet = { addModule: async () => {} }
    async resume() { this.state = 'running' }
    createMediaStreamSource(stream: MediaStream) {
      const node = {
        stream,
        targets: [] as unknown[],
        disconnected: false,
        connect(target: unknown) { this.targets.push(target) },
        disconnect() { this.disconnected = true },
      }
      sources.push(node)
      return node
    }
    async close() { this.state = 'closed' }
  }
  class MockAudioWorkletNode {
    port = {
      onmessage: null as ((e: MessageEvent) => void) | null,
      posted: [] as unknown[],
      postMessage(msg: unknown) { this.posted.push(msg) },
    }
    disconnected = false
    constructor() { worklets.push(this) }
    disconnect() { this.disconnected = true }
  }

  Object.defineProperty(globalThis, 'AudioContext', { value: MockAudioContext, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'AudioWorkletNode', { value: MockAudioWorkletNode, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'MediaStream', { value: MockMediaStream, configurable: true, writable: true })

  try {
    setLiveCollaboratorRoom(true, 'tlda-paper-live')
    setIncludeCollaborators(true)
    const aliceRaw = makeMockTrack('alice-raw-1')
    const aliceTrack: LiveCollaboratorTrack = {
      key: 'alice:TR_1',
      participantId: 'alice',
      participantName: 'Alice',
      trackSid: 'TR_1',
      source: 'microphone',
      muted: false,
      speaking: false,
      subscribedAtMs: 1,
      mediaStreamTrack: aliceRaw,
    }
    upsertLiveCollaboratorTrack(aliceTrack)

    const capture = createCollaboratorTranscriptCapture({
      isActive: () => true,
      send: (msg) => { sent.push(msg); return true },
      now: () => 5000,
    })
    await new Promise(r => setTimeout(r, 20))

    assert.deepEqual(capture.activeParticipantIds(), ['alice'])
    assert.equal(sources.length, 1)
    assert.ok(!sources[0].targets.includes(speakerDest), 'capture never connects to speaker output')

    // Emit one PCM frame from Alice's worklet.
    const pcm = makeAudiblePcm(160, 1500)
    const ab = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength)
    worklets[0].port.onmessage?.({ data: { pcm: ab, endTime: 9.95 } } as MessageEvent)

    assert.equal(sent.length, 1)
    assert.equal(sent[0].type, 'participant_audio')
    if (sent[0].type === 'participant_audio') {
      assert.equal(sent[0].participantId, 'alice')
      assert.equal(sent[0].participantName, 'Alice')
      assert.equal(Math.round(sent[0].endMs), 4950)
    }

    // Flush sends participant_finalize.
    assert.equal(capture.flush(), true)
    assert.equal(sent.at(-1)?.type, 'participant_finalize')

    // Muting Alice detaches her tap and sends participant_stop without muting LiveKit's remote track.
    setLiveCollaboratorTrackMuted('alice', 'TR_1', true)
    assert.deepEqual(capture.activeParticipantIds(), [])
    assert.equal(worklets[0].disconnected, true)
    assert.equal(aliceRaw.enabled, true)
    assert.equal(aliceRaw.stopped, false)
    assert.deepEqual(sent.at(-1), { type: 'participant_stop', participantId: 'alice' })

    // Reconnect with a fresh MediaStreamTrack re-attaches cleanly.
    const aliceReconnected = makeMockTrack('alice-raw-2')
    syncLiveCollaboratorTracks([{ ...aliceTrack, muted: false, mediaStreamTrack: aliceReconnected }])
    assert.deepEqual(capture.activeParticipantIds(), ['alice'])

    // Departure removes tap cleanly.
    removeLiveCollaboratorParticipant('alice')
    assert.deepEqual(capture.activeParticipantIds(), [])
    assert.equal(aliceReconnected.stopped, false)

    capture.stop()

    // Fallback when AudioContext is unavailable: cleanly no-ops without throwing.
    Object.defineProperty(globalThis, 'AudioContext', { value: undefined, configurable: true, writable: true })
    const fallback = createCollaboratorTranscriptCapture({
      isActive: () => true,
      send: () => true,
    })
    assert.deepEqual(fallback.activeParticipantIds(), [])
    assert.equal(fallback.flush(), false)
    fallback.stop()
  } finally {
    Object.defineProperty(globalThis, 'AudioContext', { value: prevAudioContext, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'AudioWorkletNode', { value: prevWorkletNode, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'MediaStream', { value: prevMediaStream, configurable: true, writable: true })
    resetLiveCollaboratorAudioForTest()
  }
})

test('voice.mjs routes collaborator transcripts only to recording/document transcripts, never into chat dictation, and falls back cleanly for single-speaker', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/', pretendToBeVisual: true })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    localStorage: dom.window.localStorage,
    Event: dom.window.Event,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    BroadcastChannel: class { postMessage() {}; close() {} },
    WebSocket: { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 },
  })
  Object.assign(dom.window, {
    __TLDA_CONFIG__: {
      name: 'attributed-voice-test',
      database: { http: 'https://example.test', ws: 'wss://example.test' },
      store: { http: 'https://example.test', ws: 'wss://example.test' },
      licenseKey: '',
    },
  })
  const prevSetInterval = globalThis.setInterval
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const timer = prevSetInterval(...args)
    ;(timer as { unref?: () => void }).unref?.()
    return timer
  }) as typeof setInterval
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      userAgent: 'Chrome/141',
      maxTouchPoints: 0,
      sendBeacon: () => true,
      mediaDevices: { getUserMedia: async () => ({ getAudioTracks: () => [], getTracks: () => [] }) },
    },
  })

  try {
    const voice = await import('../src/voice.mjs')
    resetLiveCollaboratorAudioForTest()
    voice.__test.resetForVoiceTest()
    voice.__test.forceDeepgram()
    voice.__test.setRecording(true)

    const relaySent: string[] = []
    voice.__test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send(data: string) { relaySent.push(data) }, close() {} })
    voice.__test.deepgramMessage({ type: 'status', status: 'connected', recordingTranscript: 1, participantTranscripts: 1 })

    // Attach a chat composer to prove collaborator speech NEVER leaks into dictation.
    const ta = document.createElement('textarea')
    ta.value = 'Draft: '
    document.body.appendChild(ta)
    ta.setSelectionRange(ta.value.length, ta.value.length)
    voice.setVoiceTarget(ta, { getSendTargets: () => [], getAgentNames: () => ({}) })

    setLiveCollaboratorRoom(true, 'tlda-paper-live')
    setIncludeCollaborators(true)

    const sticky = captureRecordingTranscript(100, voice.subscribeRecordingTranscript, 0)
    // Local speech goes to both composer and attributed sticky transcript.
    voice.__test.deepgramMessage({
      type: 'transcript',
      epoch: voice.getSpeechEpoch(),
      text: 'My point.',
      is_final: true,
      words: [{ id: 'local:1', text: 'My point.', startMs: 120, endMs: 180 }],
    })
    // Collaborator speech goes ONLY to sticky transcript — NOT into composer!
    voice.__test.deepgramMessage({
      type: 'participant_transcript',
      participantId: 'alice',
      participantName: 'Alice',
      text: 'Good point.',
      is_final: true,
      words: [{ id: 'alice:1', text: 'Good point.', startMs: 200, endMs: 260, participantId: 'alice', participantName: 'Alice' }],
    })
    // A collaborator stream error does NOT break the local transcript.
    voice.__test.deepgramMessage({
      type: 'participant_error',
      participantId: 'bob',
      error: 'temporary upstream drop',
    })

    assert.equal(ta.value, 'Draft: My point.', 'collaborator speech must never leak into local chat composer')
    const snap = sticky.snapshot()
    assert.equal(snap.status, 'captured')
    assert.equal(snap.segments.length, 2)
    assert.equal(snap.segments[0].text, 'My point.')
    assert.ok(snap.segments[0].participantName, 'local words carry attribution in multi-speaker mode')
    assert.equal(snap.segments[1].text, 'Good point.')
    assert.equal(snap.segments[1].participantId, 'alice')
    assert.equal(snap.segments[1].participantName, 'Alice')
    sticky.cancel()

    // Document transcript mode: attributed lines when collaborators included, plain lines when single-speaker.
    const docLines: string[] = []
    const docTarget = voice.setRecordingDocumentTarget({ label: 'meeting.md', append: (line: string) => docLines.push(line) })
    voice.__test.deepgramMessage({
      type: 'transcript',
      epoch: voice.getSpeechEpoch(),
      text: 'Opening remark.',
      is_final: true,
      words: [{ id: 'local:2', text: 'Opening remark.', startMs: 300, endMs: 360 }],
    })
    voice.__test.deepgramMessage({
      type: 'participant_transcript',
      participantId: 'alice',
      participantName: 'Alice',
      text: 'Follow up.',
      is_final: true,
      words: [{ id: 'alice:2', text: 'Follow up.', startMs: 400, endMs: 460 }],
    })
    assert.match(docLines[0], /^\*\*.+:\*\* Opening remark\.$/)
    assert.equal(docLines[1], '**Alice:** Follow up.')

    // Toggle collaborators OFF -> falls back to plain unattributed single-speaker transcript lines.
    setIncludeCollaborators(false)
    voice.__test.deepgramMessage({
      type: 'transcript',
      epoch: voice.getSpeechEpoch(),
      text: 'Solo note.',
      is_final: true,
      words: [{ id: 'local:3', text: 'Solo note.', startMs: 500, endMs: 560 }],
    })
    assert.equal(docLines[2], 'Solo note.')
    docTarget.stop()
    voice.__test.resetForVoiceTest()
    resetLiveCollaboratorAudioForTest()
  } finally {
    globalThis.setInterval = prevSetInterval
    dom.window.close()
  }
})
