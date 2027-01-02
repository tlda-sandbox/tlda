// voice.mjs — Voice input for fleet chat.
//
// Voice shortcut (Preferences): tap to toggle recording.
// Transcription fills the active chat textarea — edit before sending.
// Backend: local whisper.cpp server (preferred) or Web Speech API (fallback).
//
// Usage:
//   import { initVoice, setVoiceTarget } from './voice.mjs'
//   initVoice()
//   // When user focuses a chat input:
//   setVoiceTarget(textarea, targetHandle)

import { appendToken } from './authToken.ts'
import { log } from './logger.ts'
import { createSocketTransitionTracker } from './socketTransitions.mjs'
import { createVoiceTransitionRing } from './voiceTransitions.mjs'
import { PENDING_SPEECH_MARK, stripPendingSpeechMark } from './voice-pending-mark.mjs'
import { perfTabId } from './perfTabId.ts'

// Observation only: one record per open/close of the Deepgram bridge socket.
// Paths that retire a socket with onclose nulled record their close here too.
const _bridgeTransitions = createSocketTransitionTracker('voice-bridge')
// Dropout instrumentation: timing and counts only, for this tab, sent with the
// voice runtime summary (live-perf). No audio, transcript text or device label.
const _voiceTransitions = createVoiceTransitionRing()
const newVoiceFrames = () => ({
  sent: 0, lastSentAt: 0,                       // PCM frames sent straight to the bridge (backlog replays are flushedAudioFrames)
  bridgeAudioReports: 0, bridgeLastAudioAt: 0,  // bridge_telemetry reporting newer browser audio received; no per-frame ack exists
  bridgeReconnects: null,                       // the bridge's reconnectCount: consecutive failed upstream connects
  results: 0,                                   // transcript results (Chrome onresult, Whisper transcript, Deepgram result)
})
let _voiceFrames = newVoiceFrames()
// A bridge report counts as newer received audio only when the audio it reports
// is this much later than the last counted: delivery jitter moves
// receivedAt - lastBrowserAudioAgoMs by tens of milliseconds with no new audio.
const BRIDGE_AUDIO_ADVANCE_MS = 250
let _lastNonZeroMicFrameAt = 0                  // last worklet frame with any non-zero sample; zero-PCM frames never move it
function setRecordingFlag(value) {
  if (_recording !== value) _voiceTransitions.record('recording', value ? 'on' : 'off')
  _recording = value
}
function setActiveTextarea(textarea) {
  if (Boolean(_activeTextarea) !== Boolean(textarea)) _voiceTransitions.record('composer', textarea ? 'attached' : 'detached')
  _activeTextarea = textarea
}
function markVoiceResult() {
  _lastResultTime = Date.now()
  _speechHeardAt = null
  _voiceFrames.results += 1
  renderPendingSpeech()
}
// The bridge reports how long ago it last received browser audio. A report of
// audio at least BRIDGE_AUDIO_ADVANCE_MS newer than the last counted one counts
// as the bridge confirming receipt. Its reconnectCount is consecutive failed
// upstream connects (reset to 0 on success), so a rise is a failed attempt.
function noteBridgeTelemetry(bridge) {
  const ago = bridge?.lastBrowserAudioAgoMs
  if (Number.isFinite(ago)) {
    const at = bridge.receivedAt - ago
    if (at - _voiceFrames.bridgeLastAudioAt > BRIDGE_AUDIO_ADVANCE_MS) {
      _voiceFrames.bridgeLastAudioAt = at
      _voiceFrames.bridgeAudioReports += 1
    }
  }
  const reconnects = bridge?.reconnectCount
  if (Number.isFinite(reconnects)) {
    if (_voiceFrames.bridgeReconnects !== null && reconnects > _voiceFrames.bridgeReconnects) _voiceTransitions.record('bridge', 'upstream-connect-failed')
    _voiceFrames.bridgeReconnects = reconnects
  }
}
// The whisper bridge is a separate socket and a separate kind.
const _whisperTransitions = createSocketTransitionTracker('voice-whisper')
import { getPref, normalizeRadioSubtitleDwellSec, parseCsvPref, subscribePref, whenPrefsLoaded } from './preferences.ts'
import { DEFAULT_PCM_BACKLOG_MAX_BYTES, PCM_BYTES_PER_SECOND, PcmBacklog, deliverVoiceComposition, externalMicSilentWarning, isPriorFinalSuffixEcho, normalizeTranscriptText as normalizeDeepgramText, partitionAtCursor, trimShownInterimFromDeepgramText, pcmHasNonZeroSample, pcmInputLevel, reclaimVoiceInterim, trimSubmittedPrefixFromDeepgramText, voiceIndicatorState } from './voice-indicator.mjs'
import { agentKeytermNames } from './voice-keyterms.mjs'
import { getFleetAgents, getFleetEvents } from './fleet/fleet-data.ts'
import { getHumanId, getHumanName } from './fleet/fleet-data.mjs'
import { terminalGlyphNode } from './fleet/terminal-glyph.mjs'
import { getLiveCollaboratorAudioState } from './livekit/liveCollaboratorAudio.ts'
import { createCollaboratorTranscriptCapture } from './recording/collaboratorTranscriptCapture.ts'
import { formatAttributedTranscriptLine } from './recording/recordingTranscript.ts'
import { appendTranscript } from './voiceTranscript.ts'
import { isClassroomSurface } from './classroom/classroomSurface.ts'
import { isClassroomDocumentWorkspace } from './classroom/classroomDocumentWorkspace.ts'
import {
  acquireMicStreamWithPolicy,
  clearMicAudioConsumer,
  getMicAudioPolicyIntentRevision,
  getPlaybackSuppressionBlock,
  inspectTrackEchoCancellation,
  playbackSuppressionObservation,
  preferredSuppressPlayback,
  reportMicAudioConsumer,
  subscribeMicAudioPolicy,
  watchPlaybackSuppressionTrackHealth,
} from './micAudioPolicy.ts'

// A sticky observes recognized speech; it never becomes a textarea/accumulator
// and never reads their edited contents. There is still one recognizer session.
const _recordingTranscripts = new Set()
const _pcmClocks = new WeakMap()
let _timedAudioSupported = false
let _participantTranscriptsSupported = false
let _collaboratorTranscriptCapture = null
let _transcriptOnly = false
let _transcriptVoiceOwner = null

function shouldAttributeRecordingSpeakers() {
  const collab = getLiveCollaboratorAudioState()
  return Boolean(collab.inRoom && collab.includeCollaborators)
}

function localSpeakerIdentity() {
  const id = getHumanId() || 'local'
  const name = getHumanName() || getHumanId() || 'You'
  return { participantId: id, participantName: name }
}

// The project transcript observes dictation. It never opens the microphone
// or takes speech from a sticky-only capture or a classroom recording.
const workshop = !isClassroomSurface() && !isClassroomDocumentWorkspace(window.location.search)
function transcribing() {
  return workshop && _recording && !_transcriptOnly && !!getHumanId()
}

function transcribe(text, collaborator = '') {
  if (!transcribing() || !text?.trim()) return
  const project = new URLSearchParams(window.location.search).get('project')
  if (!project) return
  const recipient = collaborator ? 'LiveKit' : _voiceDumping ? 'nowhere'
    : _accumulator?.highlight?.destination || targetLabel() || 'Transcript'
  appendTranscript(project, collaborator || localSpeakerIdentity().participantName, recipient, text).catch(error => {
    showHud('Voice transcript · ' + project + ' could not save speech at ' + new Date().toLocaleTimeString() + ' · ' + error.message, '#c87070')
    fadeHud(8000)
  })
}

// A target switch retires the recognizer's epoch. If the visible tail is
// still provisional it won't get a final in that epoch. Keep it labeled.
function keepTranscriptTail() {
  if (_state === 'speech' && _interim?.trim() && transcribing()) transcribe(_interim.trim() + ' [interim]')
}

function canStreamCollaboratorTranscripts() {
  return Boolean(
    _backend === 'deepgram'
    && _recording
    && _deepgramRelayConnected
    && _participantTranscriptsSupported
    && (_recordingTranscripts.size > 0 || _documentRecording || (transcribing() && !document.hidden)),
  )
}

function ensureCollaboratorTranscriptCapture() {
  const needed = _backend === 'deepgram' && (_recordingTranscripts.size > 0 || Boolean(_documentRecording) || transcribing())
  if (!needed) {
    if (_collaboratorTranscriptCapture) {
      _collaboratorTranscriptCapture.stop()
      _collaboratorTranscriptCapture = null
    }
    return
  }
  if (!_collaboratorTranscriptCapture) {
    _collaboratorTranscriptCapture = createCollaboratorTranscriptCapture({
      isActive: () => canStreamCollaboratorTranscripts(),
      send: (msg) => {
        if (!_deepgramWs || _deepgramWs.readyState !== WebSocket.OPEN) return false
        try {
          _deepgramWs.send(JSON.stringify(msg))
          return true
        } catch (err) {
          vlog('collaborator audio send failed', { error: err?.message || String(err) })
          return false
        }
      },
      onUnavailable: (reason) => {
        vlog('collaborator transcript capture unavailable; using local speaker only', { reason })
      },
    })
  } else {
    _collaboratorTranscriptCapture.reconcile()
  }
}

export function subscribeRecordingTranscript(sink) {
  if (_backend !== 'deepgram') {
    sink.error('Sticky transcription needs Deepgram enabled in voice preferences.')
    return { flush: () => false, release() {} }
  }
  _recordingTranscripts.add(sink)
  if (!_recording) {
    _transcriptOnly = true
    _transcriptVoiceOwner = sink
    startRecording()
  }
  ensureCollaboratorTranscriptCapture()
  return {
    flush() {
      if (!_recording || !_deepgramRelayConnected || !_timedAudioSupported) {
        sink.error('Transcription was unavailable; the recording is still available.')
        return false
      }
      requestDeepgramFinalize()
      _collaboratorTranscriptCapture?.flush()
      return true
    },
    release() {
      _recordingTranscripts.delete(sink)
      if (_transcriptVoiceOwner === sink) {
        _transcriptVoiceOwner = _recordingTranscripts.values().next().value ?? null
        if (!_transcriptVoiceOwner) {
          stopRecording()
          _transcriptOnly = false
        }
      }
      ensureCollaboratorTranscriptCapture()
    },
  }
}

function recordingTranscriptError(reason) {
  for (const sink of _recordingTranscripts) sink.error(reason)
}

function sendVoicePcm(relay, data) {
  const endMs = _pcmClocks.get(data)
  // Capability-gated: an older bridge still gets ordinary PCM and dictation
  // keeps working. It cannot safely supply recording-scoped transcripts.
  if (_timedAudioSupported && Number.isFinite(endMs)) {
    const bytes = new Uint8Array(data)
    let binary = ''
    for (const byte of bytes) binary += String.fromCharCode(byte)
    relay.send(JSON.stringify({ type: 'timed_audio', endMs, audio: btoa(binary) }))
  } else relay.send(data)
}

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition
const _isSafari = !navigator.userAgent.includes('Chrome') && navigator.userAgent.includes('Safari')
// Touch-device test = has a touchscreen. Must use maxTouchPoints, NOT
// matchMedia('(pointer: coarse)'): with a Magic Keyboard / trackpad attached the
// iPad's *primary* pointer is "fine", so (pointer: coarse) is false and the iPad
// would wrongly fall back to iOS speech (the beeping). maxTouchPoints stays true
// on any iPad and is 0 on the Mac.
const _isTouchDevice = typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0
// iOS = iPhone/iPad/iPod (incl. iPadOS pretending to be a Mac). EVERY iOS browser
// runs on WebKit (Apple's App Store rule), so Chrome/Firefox-on-iOS are WKWebView.
// Web Speech availability varies across iOS/WebKit builds and can fail at
// SpeechRecognition.start() with 'service-not-allowed'. Before treating that as
// a hard recognizer failure, run one explicit mic-permission probe and retry.
const _isIOS = typeof navigator !== 'undefined' && (
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent))
)

// User-facing message for Web Speech 'service-not-allowed'. Keep it plain:
// this is a hard recognizer failure, and extra browser/backend advice has been
// more confusing than useful on phone.
function serviceUnavailableMessage(isIOS) {
  return isIOS
    ? 'Browser voice refused by iPhone browser'
    : 'Browser voice service refused'
}

async function classifyMicFailure(err, source = 'capture') {
  let permissionState = null
  let permissionError = null
  try {
    const permissions = navigator.permissions
    if (!permissions?.query) throw new Error('Permissions API unavailable')
    permissionState = (await permissions.query({ name: 'microphone' }))?.state || null
  } catch (permissionErr) {
    permissionError = permissionErr?.name || String(permissionErr)
  }

  const errorName = err?.name || 'UnknownError'
  if (permissionState === 'denied') {
    return { kind: 'denied', label: 'mic denied — check permissions', errorName, permissionState, permissionError }
  }
  if (source === 'recognition-start') {
    return { kind: 'recognition-unavailable', label: 'Browser voice unavailable — retry failed', errorName, permissionState, permissionError }
  }
  if (errorName === 'NotFoundError') {
    return { kind: 'not-found', label: 'no microphone found', errorName, permissionState, permissionError }
  }
  if (errorName === 'NotReadableError' || errorName === 'AbortError') {
    return { kind: 'unavailable', label: 'microphone unavailable or busy', errorName, permissionState, permissionError }
  }
  return { kind: 'unavailable', label: 'microphone unavailable', errorName, permissionState, permissionError }
}

// --- Backend selection ---
const WHISPER_BRIDGE_URL = location.protocol === 'https:' ? 'wss://127.0.0.1:8179' : 'ws://127.0.0.1:8179'

// Deepgram bridge URL. Deepgram is SDK-only — one implementation — and there is
// ONE bridge, on its own machine. Either we are told its address and connect to
// it directly, or we relay through the same-origin /voice/deepgram-sdk WS proxy
// on the tlda server, reusing the page's TLS + token. There is no third route:
// the "we happen to be on the server's own host, so try 127.0.0.1:8180" branch is
// gone with the local bridge it reached. The voice box's own address, handed to
// us by the server (TLDA_VOICE_DIRECT_URL) in the /api/voice/deepgram-sdk/start
// reply, which every connect path awaits before opening this socket. Empty means
// no voice box is configured.
let _directBridgeUrl = ''

// The voice box address, remembered across reloads.
//
// The start request that carries this address goes to the APP server, and the
// same-origin fallback below is also the app server. So an app deploy took voice
// down with it: restart the app, reload the page, module state is empty, the
// start request fails against the restarting server, and voice then falls back
// to that same restarting server instead of the voice box — which is the one
// thing the separate voice box exists to prevent. Remembering the address is
// what lets a reload during a deploy still reach it.
const VOICE_BOX_URL_KEY = 'tlda.voiceBoxUrl'

function rememberVoiceBoxUrl(url) {
  try {
    if (url) localStorage.setItem(VOICE_BOX_URL_KEY, url)
    else localStorage.removeItem(VOICE_BOX_URL_KEY)
  } catch { /* private mode or storage disabled — in-memory value still works this session */ }
}

function rememberedVoiceBoxUrl() {
  try { return localStorage.getItem(VOICE_BOX_URL_KEY) || '' } catch { return '' }
}

// Record the voice-box address the server advertises. Logged on change, because
// which machine his audio goes to is exactly the thing that must never quietly
// differ from what we think it is.
//
// Only a reply reaches here — the callers do not call this when the request
// throws, so a failed start leaves both the live value and the remembered one
// alone. A reply that names no voice box still means there is none, and clears
// the remembered address, or a decommissioned box would be reached forever.
function setDirectBridgeUrl(url) {
  const next = typeof url === 'string' ? url : ''
  rememberVoiceBoxUrl(next)
  if (next === _directBridgeUrl) return
  _directBridgeUrl = next
  console.log(next
    ? `voice: deepgram bridge is the voice box at ${next}`
    : 'voice: no voice box configured - using the same-origin proxy')
}

function deepgramBridgeUrl() {
  // Prefer the voice box. Connecting to it directly is the entire point: the
  // socket then lives on a machine that app deploys do not restart, so deploying
  // the app cannot cut anyone off mid-sentence. Reachability is by tailnet
  // membership, which is the whole auth posture - no token is appended.
  if (_directBridgeUrl) return _directBridgeUrl
  // The server did not tell us this session — typically because it is mid-deploy,
  // which is exactly when falling back to it is wrong. Use the box we reached last
  // time. Logged, never silent: this is a claim about where his audio is going.
  const remembered = rememberedVoiceBoxUrl()
  if (remembered) {
    console.log(`voice: server unreachable for the voice box address - using the one from last session at ${remembered}`)
    return remembered
  }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  return appendToken(`${proto}://${location.host}/voice/deepgram-sdk`)
}

let _backend = 'deepgram'       // 'deepgram' | 'chrome' | 'whisper-stream'
let _whisperAvailable = false   // true if whisper bridge WebSocket connected at init
let _deepgramAvailable = false  // true if deepgram bridge WebSocket connected at init

// --- Whisper-stream backend state ---
let _whisperWs = null           // WebSocket connection to whisper-bridge
let _whisperConnected = false   // true when WS is open

// Math mode — when on, aggressive replacements for Greek letters
// (replaces common English words that sound like Greek letters)
let _mathMode = false

// --- Math/stats vocabulary post-processing ---
// Web Speech API frequently misrecognizes domain-specific terms.
// This map fixes common substitutions after transcription.

// Greek letters and their known Chrome misrecognitions
const GREEK = {
  phi:   ['five', 'fly', 'fire', 'fee', 'fi', 'phi'],
  theta: ['fat a', 'the a', 'theta a', 'theta', 'data', 'feta'],
  gamma: ['gama', 'gamma'],
  psi:   ['sigh', 'psi'],
  tau:   ['tao', 'tau'],
  eta:   ['aida', 'eta'],
  chi:   ['chee', 'chi'],
  xi:    ['zie', 'ksee', 'xi'],
  zeta:  ['zeeta', 'zeta'],
  mu:    ['mew', 'mu'],
  nu:    ['knew', 'nu'],
  rho:   ['rho'],
  sigma: ['sigma'],
}
const MODIFIERS = ['hat', 'tilda', 'tilde', 'star', 'bar', 'check', 'dot']

function buildDecoratedPatterns() {
  const patterns = []
  for (const [greek, aliases] of Object.entries(GREEK)) {
    for (const alias of aliases) {
      for (const mod of MODIFIERS) {
        const cleanMod = mod === 'tilda' ? 'tilde' : mod
        patterns.push([
          new RegExp(`\\b${alias.replace(/ /g, ' ?')} ${mod}\\b`, 'gi'),
          `${greek} ${cleanMod}`
        ])
      }
    }
  }
  return patterns
}
const VOCAB_REPLACEMENTS = [
  ...buildDecoratedPatterns(),

  // Standalone Greek letter fixes
  [/\bfat a\b/gi, 'theta'],
  [/\bthe a\b/gi, 'theta'],
  [/\btheta a\b/gi, 'theta'],
  [/\bfeta\b/gi, 'theta'],
  [/\bgama\b/gi, 'gamma'],
  [/\btao\b/gi, 'tau'],
  [/\baida\b/gi, 'eta'],
  [/\bchee\b/gi, 'chi'],
  [/\bzie\b/gi, 'xi'],
  [/\bksee\b/gi, 'xi'],
  [/\bzeeta\b/gi, 'zeta'],
  [/\bmew\b/gi, 'mu'],
  [/\bfive\b/gi, 'phi'],
  [/\bfly\b/gi, 'phi'],
  [/\bfire\b/gi, 'phi'],
  [/\bfee\b/gi, 'phi'],
  [/\bfi\b/gi, 'phi'],

  // App name: "tilde" (tlda) — Chrome almost never outputs "tilde",
  // preferring common phrases like "till the", "kill the", etc.
  [/\btill the\b/gi, 'tilde'],
  [/\bkill the\b/gi, 'tilde'],
  [/\bkilda\b/gi, 'tilde'],
  [/\btilled? a\b/gi, 'tilde'],
  [/\bkilled? a\b/gi, 'tilde'],
  [/\btilda\b/gi, 'tilde'],
  [/\btill da\b/gi, 'tilde'],

  // Notation modifiers
  [/\bsuper ?script star\b/gi, '*'],

  // Named methods / frameworks
  [/\bbreck ?man\b/gi, 'Bregman'],
  [/\bbreg ?man\b/gi, 'Bregman'],
  [/\bberkman\b/gi, 'Bregman'],
  [/\bpregnant\b/gi, 'Bregman'],
  [/\breese\b/gi, 'Riesz'],
  [/\breeze\b/gi, 'Riesz'],
  [/\brees\b/gi, 'Riesz'],
  [/\bar ?k ?h ?s\b/gi, 'RKHS'],
  [/\barchitis\b/gi, 'RKHS'],
  [/\bark iss\b/gi, 'RKHS'],
  [/\bdonohoe\b/gi, 'Donoho'],
  [/\bemily\b/gi, 'AMLE'],
  [/\bhershberg\b/gi, 'Hirshberg'],
  [/\bvager\b/gi, 'Wager'],
  [/\bmatern\b/gi, 'Matérn'],
  [/\bsobo ?lev\b/gi, 'Sobolev'],
  [/\bso will have\b/gi, 'Sobolev'],
  [/\bsober of\b/gi, 'Sobolev'],
  [/\bsobolef\b/gi, 'Sobolev'],
  [/\bso bella?\b/gi, 'Sobolev'],
  [/\bso below\b/gi, 'Sobolev'],

  // Math terms
  [/\blima\b/gi, 'lemma'],
  [/\blemon\b/gi, 'lemma'],
  [/\bdilemma\b/gi, 'the lemma'],

  // Statistical terms
  [/\bsemi ?norm\b/gi, 'seminorm'],
  [/\basymptomatic\b/gi, 'asymptotic'],
  [/\bestimand\b/gi, 'estimand'],
  [/\bestimands\b/gi, 'estimands'],
  [/\bnewsonce\b/gi, 'nuisance'],
  [/\bnewsance\b/gi, 'nuisance'],
  [/\bhilbert\b/gi, 'Hilbert'],

  // Paper-specific compound terms
  [/\bcross[ -]?fitting\b/gi, 'cross-fitting'],
  [/\bdouble[ -]?robust\b/gi, 'doubly robust'],
  [/\bkernel[ -]?ridge\b/gi, 'kernel ridge'],
  [/\bkernel[ -]?balance\b/gi, 'kernel balancing'],
  [/\bkernel[ -]?balancing\b/gi, 'kernel balancing'],
  [/\bsynthetic[ -]?control\b/gi, 'synthetic control'],
]

// Math-mode-only replacements — too aggressive for normal speech
const MATH_MODE_REPLACEMENTS = (() => {
  const pats = []
  const greekNames = Object.keys(GREEK).join('|')
  for (const mod of MODIFIERS) {
    const cleanMod = mod === 'tilda' ? 'tilde' : mod
    pats.push([
      new RegExp(`(?<!(?:${greekNames}) )\\b${mod}\\b`, 'gi'),
      `phi ${cleanMod}`
    ])
  }
  return pats
})()

function postProcessTranscript(text) {
  let result = text
  for (const [pattern, replacement] of VOCAB_REPLACEMENTS) {
    result = result.replace(pattern, replacement)
  }
  if (_mathMode) {
    for (const [pattern, replacement] of MATH_MODE_REPLACEMENTS) {
      result = result.replace(pattern, replacement)
    }
  }
  return result
}

let _hud = null
let _recognition = null
let _recording = false
const VOICE_HUD_MIN_WIDTH = 240
const VOICE_HUD_WIDTH = `${VOICE_HUD_MIN_WIDTH}px`
const VOICE_METER_BACKGROUND = 'background'
const VOICE_METER_EDGE = 'edge'
const RADIO_HUD_MAX_CHARS = 700
const RADIO_HUD_HISTORY_LIMIT = 4

// Recording on/off listeners — lets the viewer react when recording starts/stops
// (e.g. to re-aim the dictation target at the currently-selected note).
const _recordingListeners = new Set()
function emitRecordingChange() { for (const cb of _recordingListeners) { try { cb(_recording) } catch {} } }
export function onRecordingChange(cb) { _recordingListeners.add(cb); return () => { _recordingListeners.delete(cb) } }
const _targetListeners = new Set()
function emitVoiceTargetChange() {
  ensureCollaboratorTranscriptCapture()
  for (const cb of _targetListeners) {
    try { cb() } catch (error) {
      if (!globalThis.reportError) throw error
      globalThis.reportError(error)
    }
  }
}
export function onVoiceTargetChange(cb) { _targetListeners.add(cb); return () => { _targetListeners.delete(cb) } }
const _voiceIndicatorListeners = new Set()
function emitVoiceIndicatorChange(snapshot) { for (const cb of _voiceIndicatorListeners) { try { cb(snapshot) } catch { /* one bad subscriber must not break the rest */ } } }
export function onVoiceIndicatorChange(cb) { _voiceIndicatorListeners.add(cb); return () => { _voiceIndicatorListeners.delete(cb) } }
const _micLevelListeners = new Set()
function emitMicLevelChange(level) { for (const cb of _micLevelListeners) { try { cb(level) } catch { /* isolate audio meter subscribers from voice capture */ } } }
export function onMicLevelChange(cb) { _micLevelListeners.add(cb); return () => { _micLevelListeners.delete(cb) } }
export function isVoiceDumping() { return _voiceDumping }

// Voice tap dispatcher — the single source of truth for the voice tap gesture,
// shared by the keydown handler AND the on-screen mic button so they behave
// identically: 1 tap = toggle recording, 2 taps = soft reset (mic cycle +
// restart), 3 taps = kill Chrome and reopen. Tap counting uses a 300ms window.
let _voiceTapCount = 0
let _voiceTapTimer = null
export function voiceTap() {
  if (tapFailedMic('tap')) return
  _voiceTapCount++
  clearTimeout(_voiceTapTimer)
  if (_voiceTapCount >= 3) {
    // Triple tap: kill Chrome and reopen via the tlda:// URL scheme (an iframe
    // bypasses Chrome's JS restrictions on custom protocols).
    _voiceTapCount = 0
    showHud('restarting Chrome…', '#c87070')
    const iframe = document.createElement('iframe')
    iframe.style.display = 'none'
    iframe.src = 'tlda://voice-reset'
    document.body.appendChild(iframe)
    setTimeout(() => iframe.remove(), 2000)
    return
  }
  _voiceTapTimer = setTimeout(() => {
    const taps = _voiceTapCount
    _voiceTapCount = 0
    if (taps === 1) {
      if (_recording) { stopRecording() } else { startRecording() }
    } else if (taps === 2) {
      showHud('voice reset', '#9370db')
      hardResetVoice().then(() => startRecording())
    }
  }, 300)
}

// --- State machine: 'edit' | 'speech' ---
// edit:   Chrome buffer clean, user may be typing. onresult events ignored.
// speech: Chrome active, voice fills textarea at cursor.
let _state = 'edit'
// Text split around cursor at moment of Speech entry:
let _left = ''    // frozen text before cursor
let _interim = '' // Chrome's current interim result
let _right = ''   // frozen text after cursor
// Legacy aliases — used by send/watchdog code below, kept for compatibility
// _left replaces _finalTranscript, _interim replaces _interimTranscript
Object.defineProperty(globalThis, '__voiceCompat', { value: true })

let _filling = false
let _editStopped = false  // true after enterEdit() calls stop(), false after onend
let _removeInputListeners = null
let _nativeComposition = null
let _deferredTyping = null
let _fadeTimer = null
let _lastTapTime = 0
let _singleTapTimer = null
let _audioCaptureRetries = 0
let _serviceUnavailableRetries = 0
let _lastResultTime = 0  // timestamp of last onresult — used for HUD health color
let _recordStartTime = 0   // Date.now() at record start — for time-to-first-interim instrumentation
let _firstInterimLogged = false
let _lastChromeMissingnessMarker = ''
let _chromeUnexpectedRestartFailures = 0
const CHROME_UNEXPECTED_RESTART_LIMIT = 5
const CHROME_MIN_MISSINGNESS_MARKER_MS = 100

// Generation counter — bumped whenever _left is cleared (send, chat-switch,
// startRecording, setVoiceTarget). Each _setupRecognition() snapshots the
// current value; onresult discards callbacks from an older generation.
// Prevents stale in-flight results from writing to the textarea after a send.
let _speechEpoch = 0
// The epoch speech was carried into at an edit: queued audio, and the utterance
// the recognizer was still finishing (the bridge stamps it with the new epoch when
// told the advance is an edit). Its text was spoken before the edit, so it is
// delivered at the cursor even inside the edit-suppress window.
let _carriedSpeechEpoch = null
// Words already shown before an edit. Even if the user removed them, a
// continuation of this utterance must not insert them again.
let _editShownInterim = ''
// Committed segment prefix active before an edit; a cumulative Finalize reply
// stamped with the edit epoch still begins with it and must not revive deleted words.
let _editCommittedPrefix = ''
// A tap or keystroke in the composer, or an interim arriving while he edits.
// These are normal user actions, not message boundaries.
function isEditBoundary(reason) {
  return /^edit: /.test(reason || '') || reason === 'interim while editing'
}
function advanceSpeechEpoch(reason) {
  // Captured PCM belongs to one transcript/message epoch. A message boundary
  // (send, target switch, reset, restart) discards the old audio; the cleared
  // amount is logged under the epoch the speech belonged to. An edit is not a
  // boundary for speech. Speech is never discarded because of a normal user
  // action. Queued audio is carried into the new epoch and its text lands at
  // the cursor the tap set.
  const keep = isEditBoundary(reason)
  if (!keep) clearDeepgramAudioBacklog(reason)
  _speechEpoch++
  if (!keep) {
    _carriedSpeechEpoch = null
    _editShownInterim = ''
    _editCommittedPrefix = ''
    _nativeComposition = null
    clearDeferredTyping()
    _speechHeardAt = null
    _soundMsSinceFinal = 0
    _lastSpeechByte = 0
    _lastSpeechAt = 0
  } else {
    _carriedSpeechEpoch = _speechEpoch
    // Preserve the committed segment prefix before resetDeepgramTextState clears
    // _dgFinalEchoPrefixNorm so a cumulative Finalize reply cannot revive it.
    if (_dgFinalEchoPrefixNorm) _editCommittedPrefix = _dgFinalEchoPrefixNorm
    // After a second edit the visible interim is only the continuation.
    // The recognizer still sends the whole utterance, including deleted words.
    if (_interim) _editShownInterim = [_editShownInterim, _interim].filter(Boolean).join(' ')
    const { frames, bytes } = _deepgramAudioBacklog.retag(_speechEpoch)
    if (frames) {
      vlog('carried queued speech into new epoch', {
        reason, frames, bytes, seconds: Math.round(bytes / PCM_BYTES_PER_SECOND * 100) / 100, epoch: _speechEpoch,
      })
    }
  }
  // The bridge gates audio on `_deepgramReadyEpoch === _speechEpoch`, so an
  // advance the bridge is never told about closes that gate permanently: every
  // frame goes to the backlog and no transcript comes back. This used to be
  // done at three of the call sites (setVoiceTarget, afterSend, relay connect)
  // and not at the others, so whether dictation worked depended on WHICH
  // boundary you crossed. Measured on deployed main: entering a voice note
  // advances the epoch three times via resetTranscript/setVoiceAccumulator with
  // the bridge still acked at the old one — speechEpoch 6, readyEpoch 3,
  // gateOpen false, 15777 frames dropped, not one word returned. The epoch is
  // the client's own state; announcing it belongs with the bump, once.
  notifyBridgeOfSpeechEpoch({ edit: keep })
}

// Count local PCM bytes on this browser socket, across edits, recognizer restarts
// and replays. A delayed transcript can cover only part of what we already sent.
const UNANSWERED_PCM_MAX_BYTES = 5 * PCM_BYTES_PER_SECOND
let _sentPcmBytes = 0
let _unansweredPcm = []
function noteSentPcm(chunk) {
  _sentPcmBytes += chunk.byteLength
  _unansweredPcm.push({ chunk, end: _sentPcmBytes })
  while (_unansweredPcm.length) {
    const first = _unansweredPcm[0]
    if (_sentPcmBytes - first.end + first.chunk.byteLength <= UNANSWERED_PCM_MAX_BYTES) break
    _unansweredPcm.shift()
  }
}

function noteAnsweredPcm(through) {
  // Older bridges send no offset. Keep their original replay boundary.
  if (through === undefined) through = _sentPcmBytes
  while (_unansweredPcm.length && _unansweredPcm[0].end <= through) _unansweredPcm.shift()
}

// Every discard of queued speech goes through here, with the boundary that caused
// it, so the log says how much speech a tap, keystroke, send, retarget, reset or
// recording start threw away. A clear that held nothing is not logged.
function clearDeepgramAudioBacklog(reason) {
  stopDeepgramBacklogDrain()
  _unansweredPcm = []
  const { frames, bytes } = _deepgramAudioBacklog.clear()
  if (!frames) return
  noteLostSpeech(bytes / PCM_BYTES_PER_SECOND, `queued speech discarded (${reason})`)
  vlog('discarded queued speech', {
    reason: reason || 'unspecified',
    frames,
    bytes,
    seconds: Math.round(bytes / PCM_BYTES_PER_SECOND * 100) / 100,
    epoch: _speechEpoch,
  })
}

// Tell the Deepgram bridge which epoch the client is now on, and reopen the
// audio gate for it. The bridge answers with `epoch_ready`, which is what sets
// `_deepgramReadyEpoch` and flushes the backlog.
function notifyBridgeOfSpeechEpoch({ edit = false } = {}) {
  if (_backend !== 'deepgram' || _deepgramWs?.readyState !== WebSocket.OPEN) return
  _deepgramPcmPaused = false
  _deepgramReadyEpoch = null
  _deepgramRecognizerStatus = null
  try {
    _deepgramWs.send(JSON.stringify({ type: 'speech_epoch', epoch: _speechEpoch, ...(edit ? { edit: true } : {}) }))
  } catch (err) {
    _deepgramPcmPaused = true
    _deepgramRecoveringEpoch = _speechEpoch
    console.warn('voice: speech epoch control failed', err)
    showDontSpeak('recognizer unavailable; recovering')
  }
}

// --- The one behaviour, for every sink ---
//
// The text field being written into does not change how anything behaves. There
// is one behavior.
//
// There is exactly one thing voice does to a piece of text: it APPENDS words
// that have finalized, and it REPLACES the live interim tail. Finalized words
// belong to the speaker — they are never rewritten, whatever the recognizer or
// the buffers do afterwards. Typing into a transcript is allowed; deleting
// finalized text is not.
//
// This used to be four separate answers. Each accumulator sink got `_left +
// _interim` as one opaque blob and re-derived for itself how much of its own
// document that blob was allowed to overwrite — and every one of them concluded
// "all of it". Measured on the real surface, dictating into a note: ~20 rewrites
// per 45 seconds, ten of them clobbering more than 25 characters that were
// already on the screen, "the boundless deep" coming back as "the boundless".
//
// So the sink is no longer told a blob and left to guess. voice.mjs owns the
// span it has written and hands every sink the same primitive — replace
// [from, to) with this string — computed here, once.
//
// `committed` is the finalized text we have already put in the sink; `anchor` is
// where it starts in the sink's document; `interimLen` is the length of the
// replaceable tail sitting just after it.
let _span = null
const _voiceBoundaryTelemetry = {
  messageSends: 0,
  lineBreaks: 0,
  closedSpanOnMessageSend: 0,
  closedSpanOnLineBreak: 0,
  contaminationTrimmed: 0,
  contaminationDropped: 0,
  lastBoundary: null,
}

function closeVoiceSpanBoundary(kind, submittedText = null) {
  const hadSpan = !!_span
  _state = 'edit'
  _left = _interim = _right = ''
  _span = null
  if (kind === 'message-send') {
    _asmPrevLeft = ''
    _voiceBoundaryTelemetry.messageSends++
    if (hadSpan) _voiceBoundaryTelemetry.closedSpanOnMessageSend++
  } else if (kind === 'line-break') {
    _voiceBoundaryTelemetry.lineBreaks++
    if (hadSpan) _voiceBoundaryTelemetry.closedSpanOnLineBreak++
  }
  _voiceBoundaryTelemetry.lastBoundary = {
    kind,
    hadSpan,
    spanOpenAfter: !!_span,
    submittedTextLen: submittedText == null ? null : String(submittedText).length,
    at: Date.now(),
  }
}

function beginVoiceSpan() {
  // Called at speech entry, where `_left` is exactly what is already in the
  // sink: for a textarea, the text before the cursor (the field is voice's to
  // rewrite whole, so the span starts at 0); for an accumulator, empty, and the
  // span starts wherever the caret is in a document voice does not own.
  const anchor = _accumulator ? (_accumulator.getCursor?.() ?? 0) : 0
  _span = { anchor, committed: _left || '', interimLen: 0 }
  // `_left` is empty in an accumulator, so nothing else sees the word already
  // there, and the first new word would be written against it.
  if (!_left && /\S/.test(_accumulator?.getCharBefore?.() ?? '')) _left = ' '
}

// Deepgram's interim is a separate word run from the committed text: every display
// string built for it is `_left + ' ' + _interim`. The span edit is what actually
// reaches the field, so it has to put that space in too, or the interim lands glued
// to the last committed word ("abstractsome").
function deepgramInterimSeparator(left, interim) {
  return _backend === 'deepgram' && left && interim && !/\s$/.test(left) && !/^\s/.test(interim) ? ' ' : ''
}

// The single edit. Pure: give it the span and the buffers, it says what to change.
function voiceSpanEdit(span, left, interim) {
  // If `left` no longer extends what we already wrote, the recognizer restarted
  // its buffer — a new utterance, an epoch advance, a re-partition. Those are
  // ordinary. What is NOT allowed is letting that walk back over words already
  // on screen, so the span re-bases past them instead: what is written stays
  // written, and the new buffer appends after it. This one branch is what makes
  // finalized text append-only no matter what happens upstream.
  if (!left.startsWith(span.committed)) {
    span.anchor = span.anchor + span.committed.length + span.interimLen
    span.committed = ''
    span.interimLen = 0
  }
  const from = span.anchor + span.committed.length
  const to = from + span.interimLen
  const insert = left.slice(span.committed.length) + interim
  span.committed = left
  span.interimLen = interim.length
  return { from, to, insert }
}

// Active chat target
let _activeTextarea = null
let _activeTargetHandle = null
let _activeTargetTargetsKey = ''
let _activeTargetHasTargetsKey = false
let _voiceDumping = false
// The real field voice was routed to just before going to <nowhere>, captured so
// the sink's second click can wipe its in-flight interim (left+right kept).
let _sinkPrevTextarea = null
let _sinkPrevAccumulator = null
let _sinkPrevLeft = ''
let _sinkPrevRight = ''
// The span as it stood when voice was routed to <nowhere>, so the second click
// can wipe just the interim tail of an accumulator sink rather than its document.
let _sinkPrevSpan = null

// Accumulator target — alternative to _activeTextarea for code editors etc.
// When set, fillTextarea() calls onUpdate instead of writing to a DOM element.
// { onUpdate(text), onSend(text)|null, onStop()|null, label } | null
let _accumulator = null
let _documentRecording = null
const DOUBLE_TAP_MS = 350

const _micChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('fleet-voice-mic') : null

// --- HUD ---

let _radioSubtitle = null
let _radioHistory = []
let _radioExpanded = false
let _radioReaderExpanded = false
let _radioCollapseTimer = null
let _radioReplyHandler = null
let _radioDraftText = ''

export function setRadioReplyHandler(handler) {
  _radioReplyHandler = typeof handler === 'function' ? handler : null
}

export function setRadioDraftText(text) {
  _radioDraftText = String(text || '')
  if (!_radioSubtitle || !_radioDraftText.trim()) return
  const draft = _hud?.querySelector?.('[data-radio-draft="true"]')
  if (draft) {
    draft.textContent = `you: ${_radioDraftText}`
    const viewport = _radioReaderExpanded ? draft.closest('[data-radio-transcript="true"]') : draft
    if (viewport) viewport.scrollTop = viewport.scrollHeight
    return
  }
  _radioExpanded = true
  clearTimeout(_radioCollapseTimer)
  showHud(`radio <- ${_radioSubtitle.label}`, '#7ab8a0')
}

export function commitRadioDraft(text) {
  const cleaned = cleanRadioSubtitleText(text)
  if (!_radioSubtitle || !cleaned) return
  const entry = {
    from: 'you',
    label: 'you',
    text: cleaned,
    timestamp: new Date().toISOString(),
  }
  _radioHistory = [_radioSubtitle, entry, ..._radioHistory.slice(1)].slice(0, RADIO_HUD_HISTORY_LIMIT)
}

function cleanRadioSubtitleText(text) {
  const cleaned = String(text || '')
    .replace(/<(?:task-notification|system-reminder|local-command-caveat|command-name|command-message|command-args|local-command-stdout)[^>]*>[\s\S]*?<\/(?:task-notification|system-reminder|local-command-caveat|command-name|command-args|local-command-stdout)>/g, '')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\bhttps?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([:;,.!?])/g, '$1')
    .trim()
  if (cleaned.length <= RADIO_HUD_MAX_CHARS) return cleaned
  const prefix = cleaned.slice(0, RADIO_HUD_MAX_CHARS - 3).replace(/\s+\S*$/, '')
  return `${prefix || cleaned.slice(0, RADIO_HUD_MAX_CHARS - 3)}...`
}

function labelForRadioAgent(agentId, agents = []) {
  const agent = agents.find(a => a.id === agentId || a.friendly_name === agentId)
  return agent?.friendly_name || agent?.name || String(agentId || '').replace(/^fleet:/, '') || 'agent'
}

function activeRadioTargetLabels() {
  const labels = new Set()
  const targets = activeSendTargets()
  const names = activeAgentNames()
  for (const target of targets) {
    if (!target) continue
    labels.add(String(target).toLowerCase())
    const display = names[target]
    if (display) labels.add(String(display).toLowerCase())
  }
  return labels
}

function radioAgentMatchesActiveTarget(agentId, agents = []) {
  if (!agentId) return false
  const labels = activeRadioTargetLabels()
  if (labels.size === 0) return false
  const agent = agents.find(a => a.id === agentId || a.friendly_name === agentId)
  const candidates = [
    agentId,
    String(agentId).replace(/^fleet:/, ''),
    agent?.id,
    agent?.friendly_name,
    agent?.name,
    agent?.pretty_name,
  ]
  return candidates.some(v => v && labels.has(String(v).toLowerCase()))
}

function isDocSurface() {
  if (typeof document === 'undefined') return false
  try {
    return new URLSearchParams(window.location.search).has('project')
  } catch {
    return false
  }
}

function radioHudPageLayout() {
  if (typeof document === 'undefined') return null
  const candidates = []
  for (const el of document.querySelectorAll('.svg-page-background, iframe')) {
    if (el.tagName === 'IFRAME') {
      const src = el.getAttribute('src') || ''
      if (!src.includes('/docs/')) continue
    }
    const rect = el.getBoundingClientRect()
    if (rect.width < 120 || rect.height < 120) continue
    if (rect.right < 0 || rect.left > window.innerWidth) continue
    candidates.push(rect)
  }
  if (!candidates.length) return null
  candidates.sort((a, b) => {
    const aVisible = Math.max(0, Math.min(a.right, window.innerWidth) - Math.max(a.left, 0))
    const bVisible = Math.max(0, Math.min(b.right, window.innerWidth) - Math.max(b.left, 0))
    return bVisible - aVisible || b.width - a.width
  })
  const page = candidates[0]
  const maxVisibleWidth = Math.max(VOICE_HUD_MIN_WIDTH, window.innerWidth - 24)
  const width = Math.max(VOICE_HUD_MIN_WIDTH, Math.min(page.width * 0.75, maxVisibleWidth))
  const pageCenter = page.left + page.width / 2
  const half = width / 2
  const left = Math.max(12 + half, Math.min(window.innerWidth - 12 - half, pageCenter))
  return { width, left }
}

function collapseRadioSubtitle() {
  _radioExpanded = false
  _radioReaderExpanded = false
  if (_recording) showRecordingHud()
  else hideHud()
}

function showRadioSubtitle(event, agents = []) {
  const text = cleanRadioSubtitleText(event?.text)
  if (!text) return false
  const from = event.from || event.agent || ''
  const entry = {
    from,
    label: labelForRadioAgent(from, agents),
    text,
    timestamp: event.timestamp || new Date().toISOString(),
  }
  _radioSubtitle = entry
  _radioHistory = [entry, ..._radioHistory].slice(0, RADIO_HUD_HISTORY_LIMIT)
  _radioExpanded = true
  _radioReaderExpanded = false
  clearTimeout(_radioCollapseTimer)
  showHud(`radio <- ${_radioSubtitle.label}`, '#7ab8a0')
  const dwellSec = normalizeRadioSubtitleDwellSec(getPref('radio-subtitle-dwell-sec'))
  _radioCollapseTimer = setTimeout(collapseRadioSubtitle, dwellSec * 1000)
  return true
}

/** @param {string|null} humanId */
export function maybeShowRadioSubtitleForIncomingChat(event, agents = [], humanId = null) {
  if (!getPref('radio-subtitles-enabled')) return false
  if (!isDocSurface()) return false
  if (!event || event.type !== 'chat') return false
  if (!humanId || !(event.recipients || []).includes(humanId)) return false
  if (!event.from || event.from === humanId) return false
  return showRadioSubtitle(event, agents)
}

function hexToRgba(hex, alpha) {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function ensureHud() {
  if (_hud) return _hud
  _hud = document.createElement('div')
  _hud.id = 'voice-hud'
  Object.assign(_hud.style, {
    position: 'fixed',
    bottom: '20px',
    left: '50%',
    transform: 'translateX(-50%)',
    borderRadius: '4px',
    padding: '3px 10px',
    zIndex: '99999',
    fontFamily: "'SF Mono', Menlo, Consolas, monospace",
    fontSize: '10px',
    letterSpacing: '0.02em',
    background: 'rgba(255,255,255,0.08)',
    backdropFilter: 'blur(12px)',
    WebkitBackdropFilter: 'blur(12px)',
    border: '1px solid rgba(255,255,255,0.12)',
    display: 'none',
    transition: 'opacity 0.2s',
    opacity: '0',
    pointerEvents: 'none',
    whiteSpace: 'nowrap',
    width: VOICE_HUD_WIDTH,
    maxWidth: 'calc(100vw - 40px)',
    boxSizing: 'border-box',
    justifyContent: 'center',
    overflow: 'hidden',
  })
  // On a phone the mic button is a small target, so while recording is paused
  // the banner itself resumes on tap — the same toggleRecording path the mic
  // button takes, which is what lets iOS grant the mic from the tap. Capture
  // phase, so this wins over the reason row's detail cycler. Real buttons
  // inside the banner (radio target, radio transcript) keep their own taps,
  // and outside the paused state the banner stays untappable.
  _hud.addEventListener('click', (event) => {
    if (!(_recording && _micPausedForBackground)) return
    const target = event.target
    if (target && typeof target.closest === 'function' && target.closest('button, [data-radio-transcript]')) return
    event.preventDefault()
    event.stopPropagation()
    toggleRecording()
  }, true)
  document.body.appendChild(_hud)
  positionHud(_hud)
  return _hud
}

function positionHud(hud) {
  const phone = document.body?.classList?.contains('phone-mode')
  hud.style.top = phone ? '12px' : ''
  hud.style.bottom = phone ? '' : '20px'
}

// HUD meter: fixed color; amplitude changes the painted area only. Voice state
// remains text, not a meter color channel.
const DOT_GREEN = '#7ab8a0'
const DOT_AMBER = '#c8956a'
const AUDIO_FLOWING_MS = 3000  // switch to amber after this long without a result
const MIC_INPUT_TIMEOUT_MS = 1500  // no raw mic frame for this long → honest "no mic input"
const VOICE_LIVENESS_INTERVAL_MS = 1000
const CHROME_DEAD_RESULT_TIMEOUT_MS = 30000
const WHISPER_INPUT_TIMEOUT_MS = 10000

// Honest mic status from RAW frame arrival (not Deepgram results), so a
// silently-dead/muted mic reads as "no mic input" instead of a fake "mic live".
// Pure → unit-tested. `micAgo` = ms since the last worklet frame (null = none yet).
function micPresence(micAgo, ctxState, timeoutMs = MIC_INPUT_TIMEOUT_MS) {
  if (ctxState && ctxState !== 'running') return 'no-input'
  if (micAgo == null || micAgo > timeoutMs) return 'no-input'
  return 'live'
}

function deepgramMicTrack(stream = _deepgramStream) {
  return stream?.getAudioTracks?.()?.[0] ?? null
}

function deepgramTrackHasLiveInput(stream = _deepgramStream) {
  if (!stream) return true
  const track = deepgramMicTrack(stream)
  if (!track) return false
  if (track.readyState !== undefined && track.readyState !== 'live') return false
  if (track.enabled === false) return false
  if (track.muted === true) return false
  return true
}

function currentExternalMicSilentWarning(now = Date.now()) {
  const micTrack = deepgramMicTrack(_deepgramStream)
  const trackLabel = micTrack?.label || _micTrackLabel || null
  const zeroPcmMs = _zeroPcmSince !== null ? Math.max(0, now - _zeroPcmSince) : 0
  return externalMicSilentWarning({
    recording: _recording,
    backend: _backend,
    trackLabel,
    trackMuted: Boolean(micTrack?.muted),
    zeroPcmMs,
    everSawNonZeroPcm: _micSawNonZeroPcm,
  })
}

// Chrome Web Speech can be legitimately silent for a long time. Treat silence
// as live while a recognition object is active; report death only when the
// session is no longer active and either never produced results or has been
// resultless for a long window.
function chromeLiveness(resultAgo, hasActiveSession, editStopped, deadTimeoutMs = CHROME_DEAD_RESULT_TIMEOUT_MS) {
  if (hasActiveSession) return 'live'
  if (editStopped) return 'live'
  if (resultAgo == null || resultAgo > deadTimeoutMs) return 'dead'
  return 'live'
}

function whisperLiveness(messageAgo, wsReadyState, connected, timeoutMs = WHISPER_INPUT_TIMEOUT_MS) {
  if (!connected || wsReadyState == null || wsReadyState > 1) return 'dead'
  if (messageAgo == null || messageAgo > timeoutMs) return 'no-input'
  return 'live'
}

// A socket whose send buffer is growing is not delivering. During a Wi-Fi or
// Tailscale stall the socket stays OPEN for 5-20 s before closing 1006, and every
// frame handed to it in that window dies with it. Above this many unsent bytes
// (about half a second of PCM) audio stays in the client backlog instead, where it
// survives the close and replays on reconnect.
const DEEPGRAM_WS_BUFFERED_LIMIT_BYTES = 16 * 1024

function deepgramWsBackpressured(ws = _deepgramWs) {
  return (ws?.bufferedAmount ?? 0) > DEEPGRAM_WS_BUFFERED_LIMIT_BYTES
}

function voiceCanReportRawAudioFlowing() {
  if (_backend !== 'deepgram') return true
  return _deepgramRelayConnected &&
    deepgramRecognizerAcceptsAudio() &&
    _deepgramReadyEpoch === _speechEpoch &&
    !_deepgramPcmPaused &&
    !deepgramWsBackpressured() &&
    _deepgramAudioBacklog.length === 0
}

function shouldAutoStartOnInit() {
  // initVoice() should only install controls and select the saved backend. Starting
  // capture on page load creates hidden prompts, Web Speech gesture failures, and
  // confusing retry/status churn on phone.
  return false
}

let _micLevel = 0
let _micLevelPending = 0
let _micLevelRaf = null
let _micAudible = false
let _healthDotTimer = null
let _voiceHealthLabel = ''
let _lastStatusWord = null   // last status word actually rendered, so the 1 Hz watchdog repaints only on a real change
let _voiceLivenessInterval = null
let _lastWhisperMessageTime = 0

function normalizeVoiceMeterMode(value) {
  return value === VOICE_METER_EDGE ? VOICE_METER_EDGE : VOICE_METER_BACKGROUND
}

const VOICE_INDICATOR_HUD = 'hud'
const VOICE_INDICATOR_COMPOSER = 'composer'

function normalizeVoiceIndicatorMode(value) {
  return value === VOICE_INDICATOR_HUD ? VOICE_INDICATOR_HUD : VOICE_INDICATOR_COMPOSER
}

function micLevelGradient(level, color, alpha) {
  const pct = Math.round(Math.min(1, Math.max(0, level)) * 100)
  return `linear-gradient(90deg, ${hexToRgba(color, alpha * 0.35)} 0%, ${hexToRgba(color, alpha)} ${pct}%, transparent ${pct}%, transparent 100%)`
}

function paintMicLevel(level = _micLevel) {
  if (!_hud) return
  const displayedLevel = _recording ? Math.max(0.025, Math.min(1, Math.max(0, level))) : 0
  const mode = normalizeVoiceMeterMode(getPref('voice-hud-meter'))
  const base = 'rgba(255,255,255,0.08)'
  _hud.style.backgroundColor = base
  _hud.style.backgroundImage = micLevelGradient(displayedLevel, DOT_GREEN, mode === VOICE_METER_EDGE ? 0.5 : 0.16)
  _hud.style.backgroundRepeat = 'no-repeat'
  _hud.style.backgroundSize = mode === VOICE_METER_EDGE ? '100% 2px' : '100% 100%'
  _hud.style.backgroundPosition = mode === VOICE_METER_EDGE ? 'left bottom' : 'left top'
}

function setMicInputLevel(level) {
  _micLevelPending = level
  if (_micLevelRaf != null) return
  _micLevelRaf = requestAnimationFrame(() => {
    _micLevelRaf = null
    _micLevel = Math.max(_micLevelPending, _micLevel * 0.72)
    paintMicLevel()
    paintComposerMeter()
    // Roomy's trace has its own averaging and quiet interval. Start
    // that interval from the input, independent of the HUD's frame rate.
    emitMicLevelChange(_micLevelPending)
    const audible = _recording && (_micAudible ? _micLevel >= 0.02 : _micLevel >= 0.035)
    if (audible !== _micAudible) {
      _micAudible = audible
      _voiceHealthLabel = audible && voiceCanReportRawAudioFlowing() ? 'speech detected' : liveLivenessLabel()
      if (_recording) showRecordingHud()
      else showHud('off', '#9370db')
    }
  })
}

// --- Textarea glow — shows voice state on the input you're looking at ---
const GLOW_GREEN = 'rgba(122, 184, 160, 0.5)'   // results flowing
const GLOW_AMBER = 'rgba(200, 149, 106, 0.3)'   // recording, silence
const GLOW_RED   = 'rgba(200, 112, 112, 0.5)'   // error
let _glowTimer = null

function setTextareaGlow(color) {
  const ta = _activeTextarea
  if (!ta) return
  // Keep the 2px ring ALWAYS present — transparent when idle — so only the
  // colour ever changes, never the geometry. Toggling box-shadow between '' and
  // '0 0 0 2px' made the ring pop in/out on every record-start/stop, which reads
  // as the border "changing size" / bouncing. A constant-size ring transitions
  // colour-only and never moves.
  ta.style.transition = 'box-shadow 0.3s'
  ta.style.boxShadow = `0 0 0 2px ${color || 'transparent'}`
}

// Call when onresult fires — audio is flowing
function dotAudioFlowing() {
  if (!_recording) return
  hideDontSpeak()
  _voiceHealthLabel = 'speech detected'
  showRecordingHud()
  paintMicLevel()
  setTextareaGlow(GLOW_GREEN)
  // Schedule transition to amber after silence
  clearTimeout(_healthDotTimer)
  _healthDotTimer = setTimeout(dotAudioStale, AUDIO_FLOWING_MS)
}

// Audio went stale — no results for AUDIO_FLOWING_MS
function dotAudioStale() {
  if (!_recording) return
  _voiceHealthLabel = liveLivenessLabel()
  showRecordingHud()
  paintMicLevel()
  setTextareaGlow(GLOW_AMBER)
}

// Show amber dot immediately (recording started, no audio yet)
function dotRecordingStart() {
  _voiceHealthLabel = 'starting voice'
  paintMicLevel()
  setTextareaGlow(GLOW_AMBER)
}

function showVoiceLiveness(status, liveLabel) {
  // Paused for a tap: no capture is expected, so there is no liveness to report.
  if (_micPausedForBackground) return
  if (status === 'live') {
    if (_voiceHealthLabel === 'no mic input' || _voiceHealthLabel === 'connection lost' ||
        _voiceHealthLabel === 'mic stopped; restarting') {
      _voiceHealthLabel = liveLabel
      showRecordingHud()
    }
    return
  }

  const nextLabel = status === 'dead' ? 'connection lost' : 'no mic input'
  if (_voiceHealthLabel === nextLabel) return
  _voiceHealthLabel = nextLabel
  paintMicLevel()
  setTextareaGlow(GLOW_AMBER)
  showRecordingHud()
}

function voiceLivenessStatus(now = Date.now()) {
  if (_backend === 'deepgram') {
    if (_deepgramHardFailure || !deepgramTrackHasLiveInput(_deepgramStream)) return 'no-input'
    const micAgo = _lastMicFrameTime ? now - _lastMicFrameTime : null
    return micPresence(micAgo, _deepgramContext?.state)
  }
  if (_backend === 'chrome') {
    const resultAgo = _lastResultTime ? now - _lastResultTime : null
    return chromeLiveness(resultAgo, !!_recognition, _editStopped)
  }
  if (_backend === 'whisper-stream') {
    const messageAgo = _lastWhisperMessageTime ? now - _lastWhisperMessageTime : null
    return whisperLiveness(messageAgo, _whisperWs?.readyState, _whisperConnected)
  }
  return 'live'
}

function liveLivenessLabel() {
  if (_backend === 'deepgram') return deepgramHealthLabel()
  if (_backend === 'whisper-stream') return 'mic live; waiting for speech'
  return 'mic live'
}

function runVoiceLivenessWatchdog() {
  if (!_recording) return
  checkVoiceTargetVisibility()
  showVoiceLiveness(voiceLivenessStatus(), liveLivenessLabel())
  // Computing the word honestly isn't enough on its own — the HUD only re-renders on
  // events, and the events that go quiet are exactly the ones that mean trouble. So
  // re-render whenever the true word changes. Bounded at 1 Hz and gated on an actual
  // change, so a stable state never repaints: the word can be wrong for at most a
  // second, and it cannot sit there lying while nothing happens to wake it.
  const word = voiceStatusLabel()
  const now = Date.now()
  if (_deepgramAudioBacklog.bytes > 0) _backlogSince ??= now
  else _backlogSince = null
  const cause = voiceCause(now)
  // Logged when the kind of cause changes, not as its seconds count up: the same
  // "no text yet for N s" was written once a second.
  const causeKind = cause && `${word}: ${cause.replace(/\d+/g, '#')}`
  if (causeKind && causeKind !== _lastLoggedCause) vlog('voice cause', { word, cause, details: voiceCauseDetails(now) })
  _lastLoggedCause = causeKind
  if (word !== _lastStatusWord || cause) {
    _lastStatusWord = word
    showRecordingHud()
  } else if (_lastVoiceIndicatorSnapshot?.target) renderVoiceIndicator()
  renderPendingSpeech(now)
}

function startVoiceLivenessWatchdog() {
  clearInterval(_voiceLivenessInterval)
  _voiceLivenessInterval = setInterval(runVoiceLivenessWatchdog, VOICE_LIVENESS_INTERVAL_MS)
}

function stopVoiceLivenessWatchdog() {
  clearInterval(_voiceLivenessInterval)
  _voiceLivenessInterval = null
}

function showVoiceRestarting(reason = 'recognition restart') {
  if (!_recording) return
  _voiceHealthLabel = 'restarting voice'
  log.info('voice', 'restarting', { backend: _backend, reason, hostname: location.hostname })
  showRecordingHud()
}

function markVoiceRestarted() {
  setTimeout(() => {
    if (!_recording || _voiceHealthLabel !== 'restarting voice') return
    _voiceHealthLabel = liveLivenessLabel()
    showRecordingHud()
  }, 700)
}

function showErrorGlow() {
  setTextareaGlow(GLOW_RED)
}

function hideHealthDot() {
  clearTimeout(_healthDotTimer)
  _healthDotTimer = null
  clearTimeout(_glowTimer)
  _glowTimer = null
  hideDontSpeak()
  _voiceHealthLabel = ''
  setTextareaGlow(null)
  if (_hud) {
    setMicInputLevel(0)
  }
}

// --- Voice reconnect notice ---
let _dontSpeakOverlay = null

function ensureDontSpeakOverlay() {
  if (_dontSpeakOverlay) return _dontSpeakOverlay
  _dontSpeakOverlay = document.createElement('div')
  Object.assign(_dontSpeakOverlay.style, {
    display: 'none',
    position: 'fixed',
    top: '0',
    left: '0',
    width: '100vw',
    zIndex: '999999',
    fontSize: '48px',
    fontWeight: 'bold',
    textAlign: 'center',
    background: 'rgba(200, 50, 50, 0.85)',
    color: 'white',
    padding: '20px',
    pointerEvents: 'none',
  })
  _dontSpeakOverlay.textContent = 'Pause — voice is reconnecting'
  document.body.appendChild(_dontSpeakOverlay)
  return _dontSpeakOverlay
}

function showDontSpeak(reason = 'voice is reconnecting') {
  if (!_recording) return
  _voiceHealthLabel = reason
  showRecordingHud()
}

function hideDontSpeak() {
  if (_dontSpeakOverlay) _dontSpeakOverlay.style.display = 'none'
}

// The `start` message carries the user-tunable conservation params (Preferences →
// fleet_prefs) so a person can adjust the feel from the panel without a rebuild;
// the bridge applies them per-connection (falling back to its own defaults).
//
// It also carries, as Deepgram keyterms, the handful of agents the person is
// likely to be talking about — the ones they have been chatting with, topped up
// from roster recency. Read fresh on every `start`, and `start` is what makes the
// bridge dial Deepgram, so each upstream connection is primed with the set as it
// stood at that moment. An agent that appears mid-connection is boosted at the
// next connect — the bridge redials on idle/resume, so the set refreshes on its
// own without anyone restarting voice.
function dgStartMsg() {
  return JSON.stringify({
    type: 'start',
    transcriptOnly: _transcriptOnly,
    idleMs: getPref('voice-idle-cutoff-ms'),
    prerollMs: getPref('voice-preroll-ms'),
    resumeRms: getPref('voice-resume-rms'),
    carryBackstopMs: getPref('voice-carry-backstop-ms'),
    // Deepgram recognition-window params (applied via the bridge's voiceParams hook).
    endpointing: getPref('voice-endpointing'),
    utterance_end_ms: getPref('voice-utterance-end-ms'),
    keyterms: agentKeytermNames(getFleetAgents(), getFleetEvents(), getHumanId()),
  })
}

// Tell the bridge to drop/restore the upstream Deepgram session as routing and
// tab visibility change, so we stream only while actively dictating in the active
// tab. The mic stays live throughout — only the upstream routing toggles, so
// resume is instant.
function reconcileUpstream() {
  if (!_deepgramWs || _deepgramWs.readyState !== WebSocket.OPEN || !_deepgramRelayConnected || _backend !== 'deepgram') return
  const action = upstreamAction({
    recording: _recording,
    routed: voiceHasRoute(),
    tabHidden: typeof document !== 'undefined' && document.hidden,
    paused: _dgUpstreamPaused,
  })
  // Speech already spoken is still queued and this socket can take it: pausing
  // now would send `stop` ahead of it and strand it. The drain timer reconciles
  // again once the backlog is empty.
  if (action === 'pause' && _deepgramAudioBacklog.length > 0 && deepgramBacklogCanDrain()) {
    scheduleDeepgramBacklogDrain()
    return
  }
  if (action === 'pause') {
    try { _deepgramWs.send(JSON.stringify({ type: 'stop' })) } catch { /* WS race; reconcile retries next tick */ }
    _dgUpstreamPaused = true
    vlog('upstream paused (routed-to-nowhere or tab backgrounded)')
  } else if (action === 'resume') {
    try { _deepgramWs.send(dgStartMsg()) } catch { /* WS race; reconcile retries next tick */ }
    _dgUpstreamPaused = false
    vlog('upstream resumed (routed + foreground)')
  }
}

// Ask Deepgram to commit the utterance now. The last word may still be in the
// worklet's unposted chunk, and a Finalize sent ahead of it would cut the word
// off, so the worklet empties first. It answers within a few ms; a worklet that
// doesn't (closed, or cached from before it knew how) must not hold up a send.
const MIC_CHUNK_MS = 20
// Leave room for the queued audio and its acknowledgement to cross the
// port even on a busy page. A responsive worklet never waits on this timer.
const MIC_FLUSH_WAIT_MS = 250
let _micFlushId = 0
const _micFlushes = new Map()

function requestDeepgramFinalize(stopInput = false, pending = null) {
  const relay = _deepgramWs
  if (relay?.readyState !== WebSocket.OPEN) {
    if (stopInput) flushDeepgramMic(true)
    return false
  }
  return flushDeepgramMic(stopInput, () => {
    if (relay !== _deepgramWs || relay.readyState !== WebSocket.OPEN) return false
    if (pending) {
      if (_pendingVoiceSend !== pending || pending.epoch !== _speechEpoch) return false
      // Keep the word under the keypress intact. Recheck after the worklet
      // flush, which can itself have produced the last part of that word.
      const now = Date.now()
      // A pause already present at the press separates the next sentence
      // from this one, even when that sentence starts during the wait.
      // Keep the mid-word grace tight so Enter never stalls for 1.5s on noise.
      pending.followSpeech ??= pending.armedAt - _lastSpeechAt < 60
      const remaining = pending.followSpeech ? Math.min(_lastSpeechAt + 180, pending.armedAt + 400) - now : 0
      if (pending.stopGeneration == null && remaining > 0) {
        pending.pauseTimer = setTimeout(() => {
          pending.pauseTimer = null
          if (_pendingVoiceSend === pending) requestDeepgramFinalize(false, pending)
        }, remaining)
        return true
      }
      // Wait only through the last audible speech byte, not trailing silence
      // sent after the speaker stopped talking.
      const queuedEnd = _sentPcmBytes + _deepgramAudioBacklog.bytes
      pending.through = _lastSpeechByte > 0 ? Math.min(_lastSpeechByte, queuedEnd) : queuedEnd
      if (_deepgramAudioBacklog.length) {
        pending.waitingForDrain = true
        scheduleDeepgramBacklogDrain()
        return true
      }
      if (pending.through > 0 && _finalPositions !== false && !_interim && _finalizedBytes >= pending.through) {
        resolvePendingVoiceSend('recording covered')
        return true
      }
    }
    return sendFinalize(relay)
  })
}

function sendFinalize(relay) {
  try { relay.send(JSON.stringify({ type: 'finalize' })); return true } catch (err) {
    console.warn('voice: finalize request failed', err)
    return false
  }
}

function flushDeepgramMic(stopInput, finalize) {
  const worklet = _deepgramWorklet
  // Stop admits no new sound. Drain the last partial chunk before tearing
  // down the port and track. The relay stays open for the words it owes.
  if (stopInput) _deepgramSource?.disconnect()
  const done = () => {
    if (stopInput && worklet === _deepgramWorklet) stopDeepgramMic()
    return finalize?.()
  }
  if (!worklet) return done()
  const id = ++_micFlushId
  const timer = setTimeout(() => micFlushed(id), MIC_FLUSH_WAIT_MS)
  _micFlushes.set(id, () => { clearTimeout(timer); done() })
  worklet.port.postMessage({ type: 'flush', id })
  return true
}

function micFlushed(id) {
  const done = _micFlushes.get(id)
  _micFlushes.delete(id)
  done?.()
}

function sendDeepgramAudioChunk(data, capturedAt = performance.now()) {
  if (_backend !== 'deepgram' || !_recording) return false
  // Either end: a chunk that straddles the start of the recording holds its first sound.
  if (_transcriptOnly && ![..._recordingTranscripts].some(sink =>
    sink.active(capturedAt - data.byteLength / 32) || sink.active(capturedAt))) return false
  if (_recordingTranscripts.size) _pcmClocks.set(data, capturedAt)
  if (!voiceHasRoute() || (typeof document !== 'undefined' && document.hidden)) return false
  if (_deepgramWs?.readyState === WebSocket.OPEN && _deepgramRelayConnected) reconcileUpstream()
  if (_dgUpstreamPaused) return false
  _deepgramAudioBacklog.maxBytes = voicePcmBacklogMaxBytes()
  if (_deepgramPcmPaused || !_deepgramWs || _deepgramWs.readyState !== WebSocket.OPEN ||
      !_deepgramRelayConnected || !deepgramRecognizerAcceptsAudio() || _deepgramReadyEpoch !== _speechEpoch ||
      deepgramWsBackpressured()) {
    _deepgramAudioBacklog.push(_speechEpoch, data)
    scheduleDeepgramBacklogDrain()
    return true
  }
  // Earlier audio is still queued: this frame goes behind it, never ahead of it.
  if (_deepgramAudioBacklog.length > 0) {
    _deepgramAudioBacklog.push(_speechEpoch, data)
    flushDeepgramAudioBacklog()
    return true
  }
  try {
    sendVoicePcm(_deepgramWs, data)
    noteSentPcm(data)
  } catch (err) {
    console.warn('voice: deepgram audio send failed', err)
    _deepgramAudioBacklog.push(_speechEpoch, data)
    scheduleDeepgramBacklogDrain()
    return true
  }
  const now = Date.now()
  _audioChunkCadenceMs = _lastAudioChunkTime ? now - _lastAudioChunkTime : null
  _lastAudioChunkTime = now
  _voiceFrames.sent += 1
  _voiceFrames.lastSentAt = now
  return true
}

function voicePcmBacklogMaxBytes() {
  const mb = Number(getPref('voice-pcm-backlog-mb'))
  if (!Number.isFinite(mb) || mb <= 0) return DEFAULT_PCM_BACKLOG_MAX_BYTES
  return Math.max(1, Math.floor(mb * 1024 * 1024))
}

function flushDeepgramAudioBacklog() {
  // Same gate as the live send in sendDeepgramAudioChunk. A stricter one here would
  // strand the backlog while live frames queue behind it.
  if (!_deepgramWs || !deepgramRecognizerAcceptsAudio() || _deepgramReadyEpoch !== _speechEpoch) return false
  const relay = _deepgramWs
  const drained = _deepgramAudioBacklog.drain(_speechEpoch, chunk => {
    if (relay !== _deepgramWs || relay.readyState !== WebSocket.OPEN || deepgramWsBackpressured(relay)) return false
    try { sendVoicePcm(relay, chunk); noteSentPcm(chunk); return true } catch { return false }
  })
  if (_deepgramAudioBacklog.lastStaleBytes > 0) {
    noteLostSpeech(_deepgramAudioBacklog.lastStaleBytes / PCM_BYTES_PER_SECOND, 'queued speech from before a message boundary')
    _deepgramAudioBacklog.lastStaleBytes = 0
  }
  if (drained) {
    const now = Date.now()
    _audioChunkCadenceMs = _lastAudioChunkTime ? now - _lastAudioChunkTime : null
    _lastAudioChunkTime = now
  }
  if (_deepgramAudioBacklog.length > 0) scheduleDeepgramBacklogDrain()
  return drained
}

// The backlog drains when the socket's send buffer falls, and nothing else
// announces that: no event fires, and when the speaker pauses or the tab is
// hidden no new frame arrives to trigger a flush. So while speech is queued a
// timer retries the flush, and stops the moment the backlog is empty.
const DEEPGRAM_BACKLOG_DRAIN_MS = 50
let _deepgramBacklogDrainTimer = null

function deepgramBacklogCanDrain() {
  return !!_deepgramWs && _deepgramWs.readyState === WebSocket.OPEN && _deepgramRelayConnected &&
    deepgramRecognizerAcceptsAudio() && _deepgramReadyEpoch === _speechEpoch
}

function scheduleDeepgramBacklogDrain() {
  if (_deepgramBacklogDrainTimer || _deepgramAudioBacklog.length === 0) return
  _deepgramBacklogDrainTimer = setInterval(drainDeepgramBacklogTick, DEEPGRAM_BACKLOG_DRAIN_MS)
}

function stopDeepgramBacklogDrain() {
  if (!_deepgramBacklogDrainTimer) return
  clearInterval(_deepgramBacklogDrainTimer)
  _deepgramBacklogDrainTimer = null
}

function drainDeepgramBacklogTick() {
  if (_deepgramAudioBacklog.length > 0) flushDeepgramAudioBacklog()
  if (_deepgramAudioBacklog.length > 0) return
  stopDeepgramBacklogDrain()
  if (_pendingVoiceSend?.waitingForDrain && _pendingVoiceSend.epoch === _speechEpoch && deepgramBacklogCanDrain()) {
    _pendingVoiceSend.waitingForDrain = false
    sendFinalize(_deepgramWs)
  }
  // Backlog just emptied: let upstream pause if the tab is hidden or unrouted,
  // and take the HUD off "buffered".
  reconcileUpstream()
  if (_recording) showRecordingHud()
}

// `text` is a string, or a list of strings and DOM nodes when the line carries a
// mark (a terminal target's glyph) as well as words.
function showHud(text, stateColor) {
  const flat = Array.isArray(text)
    ? text.map(part => (part && typeof part === 'object' && 'textContent' in part ? part.textContent : part)).join('')
    : String(text ?? '')
  // When voice is off and neither a radio subtitle nor an active call needs
  // the HUD, keep #voice-hud hidden instead of painting an idle "off" plaque:
  // the absence of voice glow plus crossed-out mic icons carry the off state.
  if (!_recording && (flat === 'off' || flat === '') && !voiceHudForced()) {
    _composerTransientText = null
    hideHudElement()
    renderVoiceIndicator()
    return
  }
  // Composer-owned indicator: direct status lines become the strip's
  // transient toast instead of floating the HUD.
  const composerOwner = voiceComposerTarget()
  if (composerOwner) {
    _composerTransientText = flat
    hideHudElement()
    renderVoiceIndicator()
    return
  }
  const hud = ensureHud()
  positionHud(hud)
  clearTimeout(_fadeTimer)
  // Build HUD content with text. Radio subtitle, when active, is
  // a second line in the same quiet plaque rather than a separate chat panel.
  hud.textContent = ''
  hud.style.display = 'flex'
  hud.style.alignItems = _radioExpanded && _radioSubtitle ? 'stretch' : 'center'
  hud.style.flexDirection = 'column'
  const phone = document.body?.classList?.contains('phone-mode')
  const radioLayout = _radioExpanded && _radioSubtitle ? radioHudPageLayout() : null
  const readerNarrow = _radioReaderExpanded && window.innerWidth < 640
  const readerWidth = _radioReaderExpanded
    ? Math.min(readerNarrow ? window.innerWidth - 24 : 520, window.innerWidth - 24)
    : null
  hud.style.width = readerWidth ? `${readerWidth}px` : radioLayout ? `${radioLayout.width}px` : VOICE_HUD_WIDTH
  hud.style.maxWidth = _radioReaderExpanded ? 'calc(100vw - 24px)' : 'calc(100vw - 40px)'
  hud.style.height = _radioReaderExpanded ? (readerNarrow ? 'calc(100vh - 24px)' : 'min(70vh, 640px)') : ''
  hud.style.maxHeight = _radioReaderExpanded ? 'calc(100vh - 24px)' : ''
  hud.style.top = readerNarrow || phone ? '12px' : ''
  hud.style.bottom = readerNarrow ? '12px' : phone ? '' : '20px'
  hud.style.left = '50%'
  hud.style.padding = _radioExpanded && _radioSubtitle ? '7px 12px' : '3px 10px'
  const statusRow = document.createElement('div')
  Object.assign(statusRow.style, {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '0',
    overflow: 'hidden',
    width: VOICE_HUD_WIDTH,
    alignSelf: 'center',
  })
  statusRow.dataset.voiceState = _recording ? voiceStatusLabel() : voiceIndicatorState(_recording, _voiceHealthLabel)
  statusRow.setAttribute('aria-label', `Voice ${statusRow.dataset.voiceState}`)
  const span = document.createElement('span')
  if (Array.isArray(text)) span.append(...text)
  else span.textContent = text
  Object.assign(span.style, {
    minWidth: '0',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  })
  statusRow.appendChild(span)
  if (_radioExpanded && _radioSubtitle && _radioReplyHandler) {
    const target = document.createElement('button')
    target.type = 'button'
    target.textContent = 'voice →'
    target.setAttribute('aria-label', `Set voice target to ${_radioSubtitle.label}`)
    Object.assign(target.style, {
      marginLeft: '6px',
      border: '0',
      padding: '1px 4px',
      borderRadius: '3px',
      background: 'rgba(255,255,255,0.12)',
      color: 'inherit',
      font: 'inherit',
      cursor: 'pointer',
      pointerEvents: 'auto',
      flex: '0 0 auto',
    })
    target.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      _radioReplyHandler(_radioSubtitle)
    })
    statusRow.appendChild(target)
  }
  if (_radioExpanded && _radioSubtitle) {
    const transcript = document.createElement('div')
    transcript.dataset.radioTranscript = 'true'
    transcript.setAttribute('role', 'button')
    transcript.tabIndex = 0
    transcript.setAttribute('aria-label', _radioReaderExpanded ? 'Collapse radio transcript' : 'Expand radio transcript')
    transcript.setAttribute('aria-expanded', String(_radioReaderExpanded))
    Object.assign(transcript.style, {
      display: 'flex',
      flexDirection: phone ? 'column-reverse' : 'column',
      minHeight: '0',
      overflowY: _radioReaderExpanded ? 'auto' : 'hidden',
      flex: _radioReaderExpanded ? '1 1 auto' : '0 1 auto',
      pointerEvents: 'auto',
      cursor: 'pointer',
      width: '100%',
    })
    const toggleTranscript = () => {
      _radioReaderExpanded = !_radioReaderExpanded
      clearTimeout(_radioCollapseTimer)
      if (!_radioReaderExpanded) {
        const dwellSec = normalizeRadioSubtitleDwellSec(getPref('radio-subtitle-dwell-sec'))
        _radioCollapseTimer = setTimeout(collapseRadioSubtitle, dwellSec * 1000)
      }
      showHud(`radio <- ${_radioSubtitle.label}`, '#7ab8a0')
    }
    transcript.addEventListener('click', toggleTranscript)
    transcript.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      toggleTranscript()
    })
    const line = document.createElement('div')
    line.textContent = _radioSubtitle.text
    Object.assign(line.style, {
      marginTop: '2px',
      minWidth: '0',
      overflow: 'hidden',
      display: _radioReaderExpanded ? 'block' : '-webkit-box',
      WebkitBoxOrient: 'vertical',
      WebkitLineClamp: _radioReaderExpanded ? 'unset' : '6',
      whiteSpace: 'normal',
      wordBreak: 'break-word',
      color: 'rgba(255,255,255,0.82)',
      fontSize: '13px',
      lineHeight: '1.35',
      textAlign: 'left',
      width: '100%',
    })
    transcript.appendChild(line)
    if (_radioDraftText.trim()) {
      const draft = document.createElement('div')
      draft.textContent = `you: ${_radioDraftText}`
      draft.dataset.radioDraft = 'true'
      Object.assign(draft.style, {
        marginTop: '4px',
        minWidth: '0',
        overflow: 'hidden',
        maxHeight: _radioReaderExpanded ? '' : '5.4em',
        whiteSpace: 'normal',
        wordBreak: 'break-word',
        color: 'rgba(255,255,255,0.72)',
        fontSize: '12px',
        lineHeight: '1.35',
        textAlign: 'left',
        width: '100%',
      })
      transcript.appendChild(draft)
    }
    const prior = _radioHistory.slice(1)
    if (prior.length) {
      const trace = document.createElement('div')
      Object.assign(trace.style, {
        marginTop: '3px',
        width: '100%',
        display: 'flex',
        flexDirection: phone ? 'column-reverse' : 'column',
        gap: '1px',
      })
      for (const item of prior) {
        const row = document.createElement('div')
        row.textContent = `${item.label}: ${item.text}`
        Object.assign(row.style, {
          minWidth: '0',
          overflow: 'hidden',
          textOverflow: _radioReaderExpanded ? '' : 'ellipsis',
          whiteSpace: _radioReaderExpanded ? 'normal' : 'nowrap',
          color: 'rgba(255,255,255,0.42)',
          fontSize: '10px',
          lineHeight: '1.2',
          textAlign: 'left',
        })
        trace.appendChild(row)
      }
      transcript.appendChild(trace)
    }
    hud.appendChild(transcript)
    const draft = transcript.querySelector('[data-radio-draft="true"]')
    const viewport = _radioReaderExpanded ? transcript : draft
    if (viewport) viewport.scrollTop = viewport.scrollHeight
  }
  // The status row is the stable spatial anchor. Desktop plaques grow upward
  // from the bottom, phone plaques downward from the top.
  if (phone) hud.prepend(statusRow)
  else hud.appendChild(statusRow)
  const micWarning = voiceMicWarningState()
  // The one line under the status: the mic warning, or why voice is not live.
  // Same row, same size; the details are behind a tap (cycling through them in
  // this line) and in the title.
  const reason = !micWarning?.detail && _recording ? voiceReasonShort() : null
  if (micWarning?.detail || reason) {
    const warningRow = document.createElement('div')
    warningRow.dataset.voiceMicWarning = micWarning?.detail ? 'true' : 'false'
    if (reason) {
      const details = [reason, ...voiceCauseDetails().split('\n')]
      warningRow.dataset.voiceReason = 'true'
      warningRow.title = `${voiceCause() || reason}\n${voiceCauseDetails()}`
      warningRow.textContent = details[_voiceCauseDetailIndex % details.length]
      warningRow.style.pointerEvents = 'auto'
      warningRow.style.cursor = 'pointer'
      warningRow.addEventListener('click', event => {
        event.preventDefault()
        event.stopPropagation()
        if (tapFailedMic('status tap')) return
        _voiceCauseDetailIndex++
        showRecordingHud()
      })
    } else {
      warningRow.textContent = micWarning.detail
    }
    Object.assign(warningRow.style, {
      fontSize: '9px',
      opacity: '0.78',
      color: '#e0a96d',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      maxWidth: '100%',
    })
    hud.appendChild(warningRow)
  }
  // Paused recording is the one state where the banner itself takes taps
  // (see ensureHud); every other render leaves it transparent to touches.
  const pausedTap = _recording && _micPausedForBackground
  hud.style.pointerEvents = pausedTap ? 'auto' : 'none'
  hud.style.cursor = pausedTap ? 'pointer' : ''
  hud.style.color = activeAgentColor() || stateColor || 'rgba(255,255,255,0.7)'
  paintMicLevel()
  requestAnimationFrame(() => { hud.style.opacity = '1' })
  // Composer mode rendering the HUD (fallback, radio, idle): sync
  // React so composer chrome clears. Skipped in hud mode — nothing new runs.
  if (normalizeVoiceIndicatorMode(getPref('voice-indicator-mode')) === VOICE_INDICATOR_COMPOSER) renderVoiceIndicator()
}

function speechContext(extra = {}) {
  let standalone = false
  try {
    standalone = !!navigator.standalone || !!window.matchMedia?.('(display-mode: standalone)').matches
  } catch {
    // Best effort: browser standalone probes can be unavailable during tests.
  }
  let topLevel = true
  try { topLevel = window.top === window.self } catch { topLevel = false }
  return {
    backend: _backend,
    isIOS: _isIOS,
    isSafari: _isSafari,
    isTouch: _isTouchDevice,
    hasSpeechRecognition: !!SpeechRecognition,
    hasMediaDevices: !!navigator.mediaDevices?.getUserMedia,
    isSecureContext: typeof window !== 'undefined' ? !!window.isSecureContext : null,
    standalone,
    topLevel,
    visibilityState: typeof document !== 'undefined' ? document.visibilityState : null,
    userActivationActive: navigator.userActivation?.isActive ?? null,
    userActivationSeen: navigator.userActivation?.hasBeenActive ?? null,
    hostname: location.hostname,
    protocol: location.protocol,
    ...extra,
  }
}

async function logSpeechContext(stage, extra = {}) {
  const data = speechContext(extra)
  try {
    const permissions = navigator.permissions
    if (permissions?.query) {
      const status = await permissions.query({ name: 'microphone' })
      data.microphonePermission = status?.state || null
    }
  } catch (err) {
    data.microphonePermission = 'query-failed'
    data.microphonePermissionError = err?.name || String(err)
  }
  log.metric('voice', stage, data)
  return data
}

// Is a transcript actually coming back right now? This is the honest "receiving"
// signal — it means the whole chain answered, not that the microphone heard something.
// Damped by AUDIO_FLOWING_MS, so it can't flutter at syllable rate.
function receivingRecently(now = Date.now()) {
  return !!_lastResultTime && (now - _lastResultTime) < AUDIO_FLOWING_MS
}

// Show recording status — text uses agent color, dot shows health separately.
//
// THE WORD HAS TO BE TRUE. It used to read only `_voiceHealthLabel`, which is a cached
// string with several writers and no single recompute path — so when the chain died,
// nothing refreshed it and the HUD kept saying `mic live`. Measured 2026-07-25: 133
// Deepgram redials in 80 minutes, and the status word did not change once. A cache is
// a second copy of the truth that drifts; compute it instead.
//
// The lie only ran one way: the cache went stale *healthy* while the chain was down. A
// cached UNHEALTHY value is a real event worth showing (transient things like
// 'restarting voice' or a showDontSpeak reason live only there). So unhealthy from
// either source wins, and reporting healthy requires the live chain check and the
// cached label to agree.
function voiceStatusLabel() {
  if (!_recording) return 'off'
  // One short word in place of "mic live"; the reason goes in the line under it.
  if (_micPausedForBackground) return 'paused'
  if (iosMicMuted()) return 'mic dead'
  if (_backend === 'deepgram' && !_deepgramHardFailure && !_lastMicFrameTime &&
      Date.now() - _recordStartTime < VOICE_START_MS) return 'starting'
  const cached = voiceIndicatorState(true, _voiceHealthLabel)   // transient events
  const live = voiceIndicatorState(true, liveLivenessLabel())   // live chain state, recomputed now
  if (cached === 'mic dead' || live === 'mic dead') return 'mic dead'
  if (cached === 'reconnecting' || live === 'reconnecting') return 'reconnecting'
  if (cached === 'buffered' || live === 'buffered') return 'buffered'
  // The audio gate itself. This is the predicate the audio path already trusts to decide
  // whether to send or backlog (see sendDeepgramAudioChunk), and it is the term that was
  // false during every one of the 133 redials — `_deepgramReadyEpoch !== _speechEpoch`
  // for the whole window the words were going into a buffer. Reusing it rather than
  // inventing a second health notion that can disagree with the one the audio obeys.
  if (_backend === 'deepgram' && !voiceCanReportRawAudioFlowing()) return 'buffered'
  // Everything above is a readiness claim from our own side: socket up, bridge says
  // connected, gate open. All of it can stay true while Deepgram silently stops
  // answering. So one end-to-end check the readiness terms cannot give: the
  // recognizer itself heard speech (speech_started) and no text has come back.
  // Mic level used to stand in for that, and noise (the bath, 2026-12-02) read as
  // "reconnecting" for minutes with the socket and recognizer fine. It says only
  // what is known: no text yet. "reconnecting" is for a socket that is down.
  if (noTextYetSeconds() !== null) return 'waiting'
  const silentExternalWarning = currentExternalMicSilentWarning()
  if (silentExternalWarning) return silentExternalWarning.statusWord
  return receivingRecently() ? 'speaking' : 'mic live'
}

// --- Why voice is not live, and what has been said but not written ---
//
// The HUD says more than "dead", and shows a line of underscores while speech
// waits for text. The HUD keeps its two lines. The status word replaces "mic
// live"; the line under it gives a short reason (voiceReasonShort), and a tap
// steps through the details in that same line. Speech said but not yet written
// shows under the composer as underscores that grow a second at a time, and
// speech that was dropped stays there as "~N s not transcribed".
const VOICE_EVENTS_MAX = 12
const _voiceEvents = []
let _trackEndedAt = null
let _trackMutedAt = null
let _bridgeClosedAt = null
let _bridgeCloseCode = null
let _backlogSince = null
let _lostSpeech = null
let _voiceCauseDetailIndex = 0
let _lastLoggedCause = null
const NOT_LIVE_WORDS = new Set(['mic dead', 'buffered', 'reconnecting', 'paused', 'waiting'])
// When the recognizer last heard speech that has not yet produced text.
let _speechHeardAt = null
const NO_TEXT_YET_AFTER_MS = 10_000

// Seconds since the recognizer heard speech with no text back, once past the
// threshold; null otherwise.
function noTextYetSeconds(now = Date.now()) {
  if (!_recording || _backend !== 'deepgram' || !_speechHeardAt || !_deepgramRelayConnected) return null
  // A recognizer can mistake room noise for a speech start. Require
  // the same amount of audible input that makes Send wait for words.
  if (_soundMsSinceFinal < UNANSWERED_SPEECH_MS) return null
  const ms = now - _speechHeardAt
  return ms >= NO_TEXT_YET_AFTER_MS ? Math.round(ms / 1000) : null
}

function noteVoiceEvent(what) {
  _voiceEvents.push({ at: Date.now(), what })
  if (_voiceEvents.length > VOICE_EVENTS_MAX) _voiceEvents.shift()
}

function clockTime(ms) {
  const d = new Date(ms)
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':')
}

function queuedSpeechSeconds() {
  return _deepgramAudioBacklog.bytes / PCM_BYTES_PER_SECOND
}

// The cause of the current status word, in words; null when voice is live.
function voiceCause(now = Date.now()) {
  if (!_recording) return null
  const word = voiceStatusLabel()
  if (!NOT_LIVE_WORDS.has(word)) return null
  if (word === 'paused') return MIC_PAUSED_LABEL
  if (_backend !== 'deepgram') return _voiceHealthLabel || word
  const queued = queuedSpeechSeconds()
  const queuedText = queued >= 0.5 ? `; ${Math.round(queued)} s of speech queued${_backlogSince ? ` since ${clockTime(_backlogSince)}` : ''}` : ''
  if (word === 'mic dead') {
    if (_deepgramHardFailure) return _deepgramHardFailure
    const track = deepgramMicTrack(_deepgramStream)
    if (!_deepgramStream || !track) {
      return _trackEndedAt ? `mic track ended by the OS at ${clockTime(_trackEndedAt)}` : 'the microphone is not open'
    }
    if (track.readyState === 'ended') return `mic track ended${_trackEndedAt ? ` at ${clockTime(_trackEndedAt)}` : ''}`
    if (track.muted) return `muted by the OS${_trackMutedAt ? ` since ${clockTime(_trackMutedAt)}` : ''}`
    const silentFor = _lastMicFrameTime ? Math.round((now - _lastMicFrameTime) / 1000) : null
    return `no audio from the mic${silentFor !== null ? ` for ${silentFor} s` : ''} (AudioContext ${_deepgramContext?.state || 'none'})`
  }
  if (!_deepgramRelayConnected) {
    return `voice socket closed${_bridgeCloseCode != null ? ` (code ${_bridgeCloseCode})` : ''}${_bridgeClosedAt ? ` at ${clockTime(_bridgeClosedAt)}` : ''}; reconnecting${queuedText}`
  }
  if (word === 'buffered') {
    if (deepgramWsBackpressured()) {
      return `phone→server send buffer full: ${Math.round((_deepgramWs?.bufferedAmount || 0) / 1024)} KB not yet sent${queuedText}`
    }
    if (_deepgramReadyEpoch !== _speechEpoch) return `waiting for the recognizer to accept audio${queuedText}`
    return `holding speech${queuedText}`
  }
  if (word === 'waiting') return `no text yet for ${noTextYetSeconds(now)} s since the recognizer heard speech`
  if (word === 'reconnecting') return `recognizer ${_deepgramRecognizerStatus || 'not ready'}${queuedText}`
  return null
}

// The reason on the HUD's second line: a few plain words, under 40 characters.
// The full sentence (voiceCause) goes to the log and to the details behind a
// tap. The HUD keeps its shape, one status line and one short line under it;
// nothing wraps and nothing grows.
function voiceReasonShort(now = Date.now()) {
  if (!_recording) return null
  if (_micRetryArmed) return MIC_RETRY_STOP_LABEL
  if (iosMicMuted()) return MIC_MUTED_LABEL
  const word = voiceStatusLabel()
  if (!NOT_LIVE_WORDS.has(word)) return null
  if (word === 'paused') return 'tap to resume'
  if (word === 'waiting') return `no text yet · ${noTextYetSeconds(now)} s`
  if (_backend !== 'deepgram') return null
  const queued = Math.round(queuedSpeechSeconds())
  const queuedText = queued >= 1 ? ` · ${queued} s queued` : ''
  if (word === 'mic dead') {
    if (_deepgramHardFailure) return _deepgramHardFailure
    const track = deepgramMicTrack(_deepgramStream)
    if (!_deepgramStream || !track) return _trackEndedAt ? 'mic ended by the OS' : 'mic not open'
    if (track.readyState === 'ended') return 'mic ended by the OS'
    if (track.muted) return 'muted by the OS'
    const silentFor = _lastMicFrameTime ? Math.round((now - _lastMicFrameTime) / 1000) : null
    return silentFor !== null ? `no audio for ${silentFor} s` : 'no audio'
  }
  if (!_deepgramRelayConnected) return `connection lost${queuedText}`
  if (word === 'buffered') {
    if (deepgramWsBackpressured()) return `upload stalled${queuedText}`
    // The handoff after every send is normal and brief: nothing to say until
    // speech is actually queued behind it.
    return queued >= 1 ? `starting recognizer${queuedText}` : null
  }
  if (word === 'reconnecting') return `recognizer ${_deepgramRecognizerStatus || 'not ready'}${queuedText}`
  return null
}

function voiceCauseDetails(now = Date.now()) {
  const track = deepgramMicTrack(_deepgramStream)
  const lines = [
    `mic: ${track?.label || _micTrackLabel || 'none'} · track ${track ? `${track.readyState}${track.muted ? ', muted' : ''}` : 'none'} · AudioContext ${_deepgramContext?.state || 'none'}`,
    `socket: ${_deepgramRelayConnected ? 'open' : 'closed'} · recognizer ${_deepgramRecognizerStatus || 'none'} · queued ${queuedSpeechSeconds().toFixed(1)} s`,
    ...(_lostSpeech ? [`lost since the last send: ${pendingSpeechText()}`] : []),
    ..._voiceEvents.slice(-8).map(event => `${clockTime(event.at)} ${event.what}`),
  ]
  return lines.join('\n')
}

export function voiceDetails() {
  return [voiceCause(), voiceCauseDetails()].filter(Boolean).join('\n')
}

// About how long it takes to say `text`, for a loss given in words.
function spokenSeconds(text) {
  return Math.max(1, String(text || '').trim().split(/\s+/).filter(Boolean).length / 2.5)
}

function noteLostSpeech(seconds, why) {
  if (!(seconds > 0)) return
  _lostSpeech = { seconds: (_lostSpeech?.seconds || 0) + seconds, why }
  noteVoiceEvent(`~${Math.round(seconds)} s not transcribed (${why})`)
  vlog('speech not transcribed', { seconds: Math.round(seconds * 10) / 10, why })
}

// What was lost since the last send, for the mic indicator's details.
function pendingSpeechText() {
  if (_lostSpeech) return `~${Math.max(1, Math.round(_lostSpeech.seconds))} s not transcribed — ${_lostSpeech.why}`
  return null
}

// Speech owed text for longer than this shows where the text will land.
const PENDING_MARK_AFTER_S = 3
let _pendingMarkActive = false

// This only works in the text field, where the text will go. While captured speech waits to be sent, the
// interim slot (where the words will land, and which the arriving transcript replaces) holds a mark a block
// per second of queued speech, up to twelve. It is never sent (stripPendingSpeechMark) and goes when text
// arrives or the utterance closes. Only speech captured here and not yet sent counts: a delay that is
// certainly real. Neither the mic level nor the recognizer's speech_started does; noise (running water,
// 2026-12-02 08:45) moves both and never produces words or an utterance end, so a mark started from them
// crept and never cleared. A recognizer that is silent while someone speaks is named in the cause line.
function syncPendingMarker() {
  const owed = _recording && _backend === 'deepgram' && _state === 'speech' ? queuedSpeechSeconds() : 0
  const isMark = text => !!text && /^▁+$/.test(text)
  if (_pendingMarkActive && !isMark(_interim)) _pendingMarkActive = false
  if (owed >= PENDING_MARK_AFTER_S && (!_interim || _pendingMarkActive)) {
    const mark = PENDING_SPEECH_MARK.repeat(Math.min(12, Math.round(owed)))
    if (_interim === mark) return
    _interim = mark
    _pendingMarkActive = true
    fillTextarea(_left + _interim + _right)
  } else if (_pendingMarkActive && owed < PENDING_MARK_AFTER_S) {
    _interim = ''
    _pendingMarkActive = false
    fillTextarea(_left + _right)
  }
}

export { stripPendingSpeechMark }

// Nothing goes outside the text field and the mic indicator. The pending mark
// lives in the composer's text (syncPendingMarker); what was lost goes to the
// log and to the mic indicator's details.
function renderPendingSpeech(now = Date.now()) {
  syncPendingMarker(now)
}

function clearLostSpeech() {
  _lostSpeech = null
  renderPendingSpeech()
}

function showRecordingHud() {
  // Composer-owned indicator: recording state renders as glyph + reason in
  // the composer, never as a floating plaque.
  _composerTransientText = null
  if (voiceComposerTarget()) {
    _lastStatusWord = voiceStatusLabel()
    hideHudElement()
    renderVoiceIndicator()
    return
  }
  const who = targetLabel() || (transcribing() ? 'Transcript' : 'nowhere')
  const mode = _mathMode ? ' [math]' : ''
  const word = voiceStatusLabel()
  _lastStatusWord = word
  const lead = `${word} -> `
  const mark = activeTargetKind() === 'terminal' ? terminalMark() : null
  showHud(mark ? [lead, mark, `${who}${mode}`] : `${lead}${who}${mode}`, '#c87070')
}

function hideHud() {
  clearTimeout(_fadeTimer)
  if (_recording) {
    if (_initialized) showRecordingHud()
    return
  }
  if (voiceHudForced()) {
    if (_initialized) showHud('off', '#9370db')
    return
  }
  _composerTransientText = null
  hideHudElement()
  renderVoiceIndicator()
}

function fadeHud(delayMs = 2000) {
  _fadeTimer = setTimeout(hideHud, delayMs)
}

// --- Composer voice indicator (default; the floating HUD is opt-in) ---
// When voice-indicator-mode is 'composer' and the voice target is a chat
// composer textarea on screen — and no radio subtitle needs the HUD — recording state renders in the composer itself: the glow ring
// (existing), a 2px bottom-edge meter, a mic glyph beside the send target,
// and ghost/strip status for non-live states. The floating HUD stays off
// screen. Anything else — hud mode, no visible composer, radio —
// renders the HUD exactly as before. React subscribes through
// onVoiceIndicatorChange; the meter paints imperatively every mic frame so
// 60 Hz levels never re-render components.

function voiceHudForced() {
  return Boolean(_radioExpanded && _radioSubtitle)
}

// The chat composer currently owning the voice indicator, or null. DOM-
// grounded: the target textarea must sit inside a .fleet-chat-input-area,
// which terminal panes (portaled to body), CodeMirror accumulators (no
// textarea at all), document recording, and sticky notes never do.
function voiceComposerTarget() {
  if (normalizeVoiceIndicatorMode(getPref('voice-indicator-mode')) !== VOICE_INDICATOR_COMPOSER) return null
  if (voiceHudForced()) return null
  const ta = _activeTextarea
  if (!ta || !ta.isConnected) return null
  const area = typeof ta.closest === 'function' ? ta.closest('.fleet-chat-input-area') : null
  if (!area || !area.isConnected) return null
  let rect = null
  try { rect = area.getBoundingClientRect() } catch { return null }
  if (!rect || rect.width <= 0 || rect.height <= 0) return null
  const vw = window.innerWidth || 0
  const vh = window.innerHeight || 0
  if (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) return null
  return { ta, area }
}

// Every start spends a moment connecting. Saying so put a word in the chat's
// status line and took it out again, and in a narrow chat that moved the whole
// conversation. A start that has really failed is still said, and so is one
// that takes longer than this.
const VOICE_START_MS = 3000

function voiceGlyphState(problem) {
  if (!_recording) return null
  if (_micPausedForBackground) return 'paused'
  if (problem) return 'alert'
  return _micAudible || voiceStatusLabel() === 'speaking' ? 'waves' : 'mic'
}

// Transient one-line status routed from a direct showHud call while the
// composer owns the indicator (failures, toasts). Recording-state renders
// and the fade timer replace it with the live reason.
let _composerTransientText = null

// The external microphone's diagnostic in the floating HUD.
function voiceMicWarningState() {
  if (!_recording) return null
  if (voiceStatusLabel() !== 'no sound') return null
  return currentExternalMicSilentWarning()
}

// A quiet room, delayed text, backpressure and recognizer handoffs are
// diagnostics. Only a failed input or a sustained outage belongs in chat.
function micFailure() {
  if (!_recording || _backend !== 'deepgram') return null
  if (_deepgramHardFailure) return _deepgramHardFailure
  const track = deepgramMicTrack()
  if (track?.muted) return 'muted by the OS'
  if (track?.readyState === 'ended') return 'mic ended by the OS'
  return null
}

function voiceComposerProblem(now = Date.now()) {
  if (!_recording) return null
  if (_micRetryArmed) return MIC_RETRY_STOP_LABEL
  if (_micPausedForBackground) return MIC_PAUSED_LABEL
  if (iosMicMuted()) return MIC_MUTED_LABEL
  if (_backend !== 'deepgram') return null
  const failure = micFailure()
  if (failure) return failure
  const lastInput = _zeroPcmSince ?? (_lastMicFrameTime || _recordStartTime)
  if (!_deepgramMicStarting && lastInput && now - lastInput >= 10000) return 'No mic input'
  if (_relayMissingSince !== null && now - _relayMissingSince >= 10000) return 'Voice disconnected'
  return null
}

function voiceComposerStatus(problem) {
  if (_recording && _micRetryArmed) return { text: MIC_RETRY_STOP_LABEL, title: MIC_RETRY_STOP_LABEL, action: 'stop' }
  if (_composerTransientText != null) return { text: _composerTransientText, title: null, action: null }
  if (!_recording) return { text: null, title: null, action: null }
  if (_micPausedForBackground) return { text: MIC_PAUSED_LABEL, title: MIC_PAUSED_LABEL, action: 'resume' }
  if (iosMicMuted()) return { text: MIC_MUTED_LABEL, title: MIC_MUTED_LABEL, action: 'resume' }
  if (_deepgramHardFailure === MIC_START_FAILED_LABEL) return { text: problem, title: problem, action: 'resume' }
  if (!problem) return { text: null, title: null, action: null }
  const details = [problem, ...voiceCauseDetails().split('\n')]
  return {
    text: details[_voiceCauseDetailIndex % details.length],
    title: voiceDetails(),
    action: 'details',
  }
}

const VOICE_INDICATOR_SNAPSHOT_KEYS = ['mode', 'target', 'glyph', 'glyphLabel', 'statusText', 'statusTitle', 'statusAction', 'empty']

function buildVoiceIndicatorSnapshot() {
  const mode = normalizeVoiceIndicatorMode(getPref('voice-indicator-mode'))
  const owner = voiceComposerTarget()
  const problem = owner ? voiceComposerProblem() : null
  if (owner && !problem) _voiceCauseDetailIndex = 0
  const glyph = owner ? voiceGlyphState(problem) : null
  const status = owner ? voiceComposerStatus(problem) : { text: null, title: null, action: null }
  return {
    mode,
    target: owner ? owner.ta : null,
    glyph,
    glyphLabel: glyph === 'alert' ? voiceStatusLabel()
      : glyph === 'paused' ? 'paused — tap to resume'
      : glyph === 'waves' ? 'hearing you'
      : glyph === 'mic' ? (voiceStatusLabel() === 'mic live' ? 'mic live' : 'starting microphone')
      : null,
    statusText: status.text,
    statusTitle: status.title,
    statusAction: status.action,
    empty: owner ? owner.ta.value.length === 0 : null,
  }
}

function voiceIndicatorSnapshotsEqual(a, b) {
  if (!a || !b) return false
  return VOICE_INDICATOR_SNAPSHOT_KEYS.every(key => a[key] === b[key])
}

let _lastVoiceIndicatorSnapshot = null

export function getVoiceIndicatorState() {
  if (!_lastVoiceIndicatorSnapshot) _lastVoiceIndicatorSnapshot = buildVoiceIndicatorSnapshot()
  return { ..._lastVoiceIndicatorSnapshot }
}

export function getVoiceStatusSnapshot() {
  const micWarning = voiceMicWarningState()
  return {
    recording: _recording,
    backend: _backend,
    statusWord: voiceStatusLabel(),
    reason: voiceComposerProblem(),
    micFailure: micFailure(),
    micWarning: micWarning ? { ...micWarning } : null,
    level: _micLevel,
    audible: _micAudible,
    capturing: _recording && !_micPausedForBackground && voiceLivenessStatus() === 'live',
    paused: _micPausedForBackground,
    muted: iosMicMuted(),
    micOpening: _deepgramMicStarting,
    inputMissing: _backend === 'deepgram' && (_zeroPcmSince !== null ||
      !_lastMicFrameTime || Date.now() - _lastMicFrameTime > MIC_INPUT_TIMEOUT_MS),
    soundPending: _soundMsSinceFinal > 0,
    retryMic: iosMicMuted() || (_recording && _backend === 'deepgram' && _deepgramHardFailure === MIC_START_FAILED_LABEL),
    stopAfterRetry: _recording && _micRetryArmed,
  }
}

// Re-resolve the surface, repaint the meter, and notify React subscribers —
// but only when something they render actually changed, so result chatter
// and 1 Hz watchdog passes never re-render the composer.
function renderVoiceIndicator() {
  const next = buildVoiceIndicatorSnapshot()
  const prev = _lastVoiceIndicatorSnapshot
  _lastVoiceIndicatorSnapshot = next
  paintComposerMeter()
  if (!voiceIndicatorSnapshotsEqual(prev, next)) emitVoiceIndicatorChange({ ...next })
  return next
}

// The strip/glyph tap retries audio startup, resumes a paused mic, dismisses
// a transient toast, or steps through reason details.
export function activateVoiceIndicatorStatus() {
  const retry = tapFailedMic('status tap')
  if (retry) return retry
  if (_recording && _micPausedForBackground) { toggleRecording(); return 'resumed' }
  if (_composerTransientText != null) { _composerTransientText = null; renderVoiceIndicator(); return 'cleared' }
  if (voiceComposerProblem()) { _voiceCauseDetailIndex++; renderVoiceIndicator(); return 'details' }
  return null
}

function hideHudElement() {
  if (!_hud) return
  clearTimeout(_fadeTimer)
  _hud.style.opacity = '0'
  _hud.style.display = 'none'
}

// 2px bottom-edge audio meter on the owning composer's field. Pure
// background painting — React sets the field's `background` shorthand once
// (a constant it never rewrites) and never touches these image properties,
// so clearing back to '' restores the element exactly and no box ever changes
// size. Same VOICE_METER_EDGE recipe as the HUD.
let _composerMeterTextarea = null

function clearComposerMeter() {
  if (!_composerMeterTextarea) return
  _composerMeterTextarea.style.backgroundImage = ''
  _composerMeterTextarea.style.backgroundSize = ''
  _composerMeterTextarea.style.backgroundPosition = ''
  _composerMeterTextarea.style.backgroundRepeat = ''
  _composerMeterTextarea = null
}

function paintComposerMeter(level = _micLevel) {
  // The composer that owns the indicator, as last resolved. Resolving it reads
  // layout, and this runs every mic frame right after writing styles: a forced
  // style and layout pass at 60 Hz. Scrolls, resizes and unmounts re-resolve
  // it through scheduleVoiceVisibilityCheck.
  const ta = _recording ? _lastVoiceIndicatorSnapshot?.target ?? null : null
  const owner = ta && ta.isConnected ? { ta } : null
  if (_composerMeterTextarea && (!owner || _composerMeterTextarea !== owner.ta)) clearComposerMeter()
  if (!owner) return
  const displayedLevel = Math.max(0.025, Math.min(1, Math.max(0, level)))
  _composerMeterTextarea = owner.ta
  owner.ta.style.backgroundImage = micLevelGradient(displayedLevel, DOT_GREEN, 0.5)
  owner.ta.style.backgroundRepeat = 'no-repeat'
  owner.ta.style.backgroundSize = '100% 2px'
  owner.ta.style.backgroundPosition = 'left bottom'
}

// The owning composer scrolls, resizes, or unmounts under a recording: flip
// the surface exactly once per change, never per scroll frame.
let _voiceVisibilityRaf = 0

function checkVoiceTargetVisibility() {
  if (!_recording) return
  if (normalizeVoiceIndicatorMode(getPref('voice-indicator-mode')) !== VOICE_INDICATOR_COMPOSER) return
  const owner = voiceComposerTarget()
  const nowKey = owner ? owner.ta : null
  const wasKey = _lastVoiceIndicatorSnapshot ? _lastVoiceIndicatorSnapshot.target : null
  if (nowKey === wasKey) return
  showRecordingHud()
}

function scheduleVoiceVisibilityCheck() {
  if (_voiceVisibilityRaf) return
  if (!_recording) return
  if (normalizeVoiceIndicatorMode(getPref('voice-indicator-mode')) !== VOICE_INDICATOR_COMPOSER) return
  _voiceVisibilityRaf = requestAnimationFrame(() => {
    _voiceVisibilityRaf = null
    checkVoiceTargetVisibility()
  })
}

// --- Target Management ---

// Enter Edit state — accept current textarea as ground truth, stop Chrome.
// Safe to call multiple times (idempotent after first call per editing session).
function currentVoiceCompositionText() {
  return `${_left || ''}${deepgramInterimSeparator(_left, _interim)}${_interim || ''}${_right || ''}`
}

function describeEditTrigger(trigger) {
  if (!trigger || typeof trigger === 'string') {
    return { origin: trigger || 'unknown', inputTrusted: null }
  }
  const origin = trigger.type || 'unknown'
  const inputTrusted = origin === 'input' ? trigger.isTrusted === true : null
  return { origin, inputTrusted }
}

function isDownstreamInputDuringSpeech(trigger) {
  return _backend === 'deepgram' &&
    _state === 'speech' &&
    trigger &&
    typeof trigger !== 'string' &&
    trigger.type === 'input' &&
    trigger.isTrusted === false
}

function isEventlessVoiceEchoDuringSpeech(trigger) {
  return _backend === 'deepgram' &&
    _state === 'speech' &&
    (!trigger || trigger === 'unknown') &&
    _activeTextarea?.value === currentVoiceCompositionText()
}

// Previous value of _left, so a write that shortens or rewrites COMMITTED text can be
// told apart from ordinary interim revision. Committed words must only grow or be
// deliberately cleared.
let _asmPrevLeft = ''

// Short tail of a string — enough to see a repeated segment without putting whole
// sentences of someone's dictation in the log.
function vtail(s, n = 48) {
  const str = String(s ?? '')
  return str.length > n ? '…' + str.slice(-n) : str
}

let _pendingVoiceInterim = ''
let _lastUserEditAt = 0
let _lastVoiceRetargetTextarea = null
let _lastVoiceRetargetAt = 0
const DEEPGRAM_EDIT_SUPPRESS_MS = 450

function enterEdit(trigger = 'unknown') {
  const { origin, inputTrusted } = describeEditTrigger(trigger)
  const isUserEdit = inputTrusted === true || origin === 'keydown' || origin === 'click'
  if (_state === 'edit') {
    if (_backend === 'deepgram' && _recording && isUserEdit) {
      _lastUserEditAt = Date.now()
      if (inputTrusted === true && _carriedSpeechEpoch !== null && !_nativeComposition && !_documentRecording) {
        scheduleDeferredTypingFlush()
      }
    }
    return
  }
  // ASSEMBLY INSTRUMENT. A speech→edit transition mid-dictation is the suspected
  // doubling engine: it clears _left/_interim/_right, and the next final then takes
  // the `_state !== 'speech'` branch, re-partitions _left from the text ALREADY
  // DISPLAYED, and appends the same words a second time. Record the transition and
  // whether the composition-equality guard below held, because that guard is the only
  // thing standing between an interim echo and a duplicated segment.
  if (_backend === 'deepgram' && _state === 'speech') {
    const value = _activeTextarea?.value
    const composition = currentVoiceCompositionText()
    vlog('assembly: enterEdit during speech', {
      origin,
      guardHolds: isDownstreamInputDuringSpeech(trigger),
      inputTrusted,
      inputType: trigger?.inputType,
      composing: trigger?.isComposing,
      valueMatchesComposition: value === composition,
      valueTail: vtail(value),
      compositionTail: vtail(composition),
      leftLen: (_left || '').length,
      interimLen: (_interim || '').length,
    })
  }
  // Deepgram voice writes already dispatch a synthetic textarea `input` event,
  // and React/downstream code can re-emit one after `_filling` has dropped or
  // without preserving the original InputEvent.
  // Do not infer authorship from text equality here: punctuation, autocorrect,
  // or an empty field can make the DOM differ from the voice buffers while the
  // event is still downstream of our own write. Browser-trusted `input` events
  // are user edits and interrupt speech; untrusted ones are programmatic echoes.
  if (isDownstreamInputDuringSpeech(trigger) || isEventlessVoiceEchoDuringSpeech(trigger)) {
    return
  }
  // Whisper-stream: flush the bridge — drops old audio output for ~4s
  // so text the user just edited doesn't get overwritten.
  // Show amber glow so user knows voice is suppressed.
  if (_backend === 'whisper-stream') {
    whisperLog(`enterEdit — flushing, gen=${_speechEpoch}`)
    flushWhisperBridge()
    setTextareaGlow(GLOW_AMBER)
  }
  if (_backend === 'deepgram') {
    if (isUserEdit) _lastUserEditAt = Date.now()
    _state = 'edit'
    advanceSpeechEpoch(`edit: ${origin}`)
    resetDeepgramTextState({ preserveSubmittedCarry: true })
    setTextareaGlow(GLOW_AMBER)
    _left = _interim = _right = ''
    // The edit re-partitions at the cursor, so the next _left need not extend
    // the old one. Without this, every tap mid-text then speech was reported as
    // "text that was in the composer went missing".
    _asmPrevLeft = ''
    _span = null
    if (inputTrusted === true && !_nativeComposition && !_documentRecording) {
      scheduleDeferredTypingFlush()
    }
    return
  }
  _state = 'edit'
  advanceSpeechEpoch(`edit: ${origin}`)
  _left = _interim = _right = ''
  _span = null
  if (_recording && _recognition) {
    _editStopped = true
    try { _recognition.stop() } catch {}
  }
}

function clearDeferredTyping() {
  if (!_deferredTyping) return
  clearTimeout(_deferredTyping.timer)
  _deferredTyping = null
}

// Active typing triggers edit-epoch advances on every keystroke. Hold
// Deepgram results until typing pauses so speech is never discarded and never
// spliced into the middle of a word being typed.
function scheduleDeferredTypingFlush() {
  if (!_deferredTyping) _deferredTyping = { results: [], timer: null }
  clearTimeout(_deferredTyping.timer)
  _deferredTyping.timer = setTimeout(flushDeferredTyping, DEEPGRAM_EDIT_SUPPRESS_MS)
}

function flushDeferredTyping() {
  const deferred = _deferredTyping
  if (!deferred) return
  clearTimeout(deferred.timer)
  _deferredTyping = null
  if (!_recording || _backend !== 'deepgram' || !deferred.results.length) return
  _carriedSpeechEpoch = _speechEpoch
  for (const result of deferred.results) {
    if (_recording) deliverDeepgramTranscript({ ...result, epoch: _speechEpoch })
  }
}

// Assigning textarea.value during a browser composition commits its provisional
// text. The next browser revision then appends the whole phrase again. Hold
// Deepgram's finals and only its latest partial until the browser releases it.
function beginNativeComposition(event) {
  if (!_recording || _backend !== 'deepgram' || event.target !== _activeTextarea) return
  const ta = event.target
  const adjacent = ta.selectionStart === ta.selectionEnd && ta.selectionStart === ta.value.length - _right.length &&
    ta.value === currentVoiceCompositionText()
  const interim = adjacent ? _interim : ''
  const carried = _deferredTyping?.results || []
  clearDeferredTyping()
  enterEdit(event)
  _nativeComposition = { start: ta.selectionStart, interim, results: carried }
}

function endNativeComposition(event) {
  const composition = _nativeComposition
  if (!composition || event.target !== _activeTextarea) return
  _nativeComposition = null
  if (!_recording || _backend !== 'deepgram') return
  const { start, interim, results } = composition
  const ta = event.target
  const text = event.data
  // "And youand you" can span both committed and live words. A typed
  // separator or a single repeated word is not evidence of that overlap.
  if (results.length && interim && /^\p{L}/u.test(text) && normalizeDeepgramText(text).includes(' ') &&
      ta.value.slice(start, start + text.length) === text) {
    const from = start - interim.length
    const tail = stripCommittedEchoPrefix(interim, text) !== null
      ? trimSubmittedPrefixFromDeepgramText(text, ta.value.slice(0, from)).text
      : text
    const heard = results.map(result => result.text).join(' ')
    if (tail && text.endsWith(tail) && ta.value.slice(from, start) === interim &&
        stripCommittedEchoPrefix(interim, tail) === null && stripCommittedEchoPrefix(tail, heard) === null) {
      ta.setRangeText('', from, start + text.length - tail.length, 'preserve')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      _editShownInterim = tail
    }
  }
  if (results.length) _carriedSpeechEpoch = _speechEpoch
  for (const result of results) {
    if (result.epoch === _speechEpoch && _recording) deliverDeepgramTranscript(result)
  }
}

function activeSendTargets() {
  return _activeTargetHandle?.getSendTargets?.() || []
}

function activeAgentNames() {
  return _activeTargetHandle?.getAgentNames?.() || {}
}

function activeAgentColor() {
  return _activeTargetHandle?.getAgentColor?.() || null
}

// A target that is a terminal pane rather than a chat says so, and the HUD marks
// it with the same glyph the composer's terminal button draws — the control you
// clicked and the target you are speaking into read as one thing.
// Precedence matches targetLabel(): a dump or an accumulator owns the line, and
// the handle underneath it may be a stale terminal that is not what you're
// speaking into. Only mark the kind when the handle is what the label names.
function activeTargetKind() {
  if (_documentRecording || _voiceDumping || _accumulator) return null
  return _activeTargetHandle?.getTargetKind?.() || null
}

function terminalMark() {
  const svg = terminalGlyphNode()
  Object.assign(svg.style, { marginRight: '4px', verticalAlign: '-1px' })
  return svg
}

function targetHandleTargetsKey(targetHandle) {
  const targets = targetHandle?.getSendTargets?.()
  return Array.isArray(targets) ? targets.join('\u0000') : ''
}

// The last word or two said before the box is pointed elsewhere can come back from
// the recognizer after it, marked with the epoch they were spoken in. They belong to
// the message they were said into, not the new one, and not nowhere.
let _leftBehind = null // { epoch, written, interimWords, apply }

function noteWordsLeftBehind(textarea) {
  _leftBehind = null
  if (_documentRecording || _backend !== 'deepgram' || !_recording || !textarea) return
  _leftBehind = {
    epoch: _speechEpoch,
    written: _left + (_interim ? ' ' + _interim : ''),
    interimWords: normalizeDeepgramText(_interim || '').split(' ').filter(Boolean).length,
    apply: add => {
      if (!textarea.isConnected) return
      textarea.value = add(textarea.value)
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    },
  }
}

/** Where the words left behind go, when it isn't simply the field they were said into. */
export function keepWordsLeftBehind(apply) {
  if (_leftBehind) _leftBehind.apply = apply
}

/** The words of a late final that are not in what was already written: `heard` can repeat some. */
export function wordsNotYetWritten(written, interimWords, heard) {
  const have = normalizeDeepgramText(written).split(' ').filter(Boolean)
  const words = heard.split(/\s+/).filter(Boolean)
  const said = words.map(word => normalizeDeepgramText(word))
  for (let k = Math.min(said.length, have.length); k > 0; k--) {
    if (said.slice(0, k).join(' ') === have.slice(-k).join(' ')) return words.slice(k).join(' ')
  }
  // Heard differently the second time: what was written stays, and only what came after it is added.
  return words.slice(interimWords).join(' ')
}

function deliverWordsLeftBehind(msg) {
  const behind = _leftBehind
  if (!behind || msg.epoch !== behind.epoch) return false
  const more = postProcessTranscript(wordsNotYetWritten(behind.written, behind.interimWords, msg.text)).trim()
  vlog('late words go to the message they were said into', { epoch: msg.epoch, text: vtail(more, 60) })
  if (more) {
    const { written } = behind
    behind.apply(text => {
      const at = written && text.startsWith(written) ? written.length : text.length
      const [before, after] = [text.slice(0, at), text.slice(at)]
      return `${before}${before && !/\s$/.test(before) ? ' ' : ''}${more}${after}`
    })
    behind.written = `${written} ${more}`.trim()
  }
  behind.interimWords = 0
  return true
}

export function setVoiceTarget(textarea, targetHandle) {
  // Already dictating for this box, with the words held back until it stops.
  // Pressing or typing in it meanwhile must not end that and drop them.
  if (textarea && _accumulator?.field === textarea) return
  const nextTargetsKey = targetHandleTargetsKey(targetHandle)
  const nextHasTargetsKey = typeof targetHandle?.getSendTargets === 'function'
  const sameTextareaTargetSwitch = Boolean(
    textarea &&
    textarea === _activeTextarea &&
    _activeTargetHasTargetsKey &&
    nextHasTargetsKey &&
    nextTargetsKey !== _activeTargetTargetsKey
  )
  // A textarea target and an accumulator are alternatives, never both: fillTextarea
  // and targetLabel both consult the accumulator FIRST, so leaving one set here
  // welded voice to it. setVoiceAccumulator already enforces this in the other
  // direction (it nulls _activeTextarea); this side never did, which made a voice
  // note a one-way door — tapping into a chat composer set _activeTextarea, the
  // note's accumulator survived, and dictation kept landing in the note with the
  // HUD still reading "note". The only escape was reloading the app.
  //
  // Pending interim words go into the target they were spoken into, so this runs
  // while that target, a voice note's accumulator included, still exists.
  if (!_documentRecording && (_accumulator || textarea !== _activeTextarea || sameTextareaTargetSwitch)) {
    flushDeferredTyping()
    showPendingTrickleWords()
    keepTranscriptTail()
  }
  _voiceDumping = false
  // Roomy keeps speech outside its textarea until this handoff. A final
  // returned after the tap still belongs in that original field.
  const previousField = _accumulator?.field || _activeTextarea
  const taken = _accumulator?.onTaken
  _accumulator = null
  taken?.()
  if (!_documentRecording && (textarea !== _activeTextarea || sameTextareaTargetSwitch || _state !== 'speech')) {
    _lastVoiceRetargetTextarea = textarea || null
    _lastVoiceRetargetAt = Date.now()
  }
  if (textarea !== _activeTextarea || sameTextareaTargetSwitch) {
    const wasRecording = _recording
    noteWordsLeftBehind(previousField)
    vlog(sameTextareaTargetSwitch ? 'setVoiceTarget: switching recipient on active textarea' : 'setVoiceTarget: switching chat', {
      wasRecording,
      backend: _backend,
      wsOpen: _deepgramRelayConnected,
      hasMic: !!_deepgramStream,
      ...(sameTextareaTargetSwitch ? { prevTargets: _activeTargetTargetsKey, nextTargets: nextTargetsKey } : {}),
    })
    if (!_documentRecording && _backend === 'whisper-stream') flushWhisperBridge()
    if (textarea !== _activeTextarea) _removeInputListeners?.()
    if (!_documentRecording) {
      _state = 'edit'
      _lastUserEditAt = 0
      advanceSpeechEpoch('retarget')
      _left = _interim = _right = ''
      _span = null
      _asmPrevLeft = ''
      if (_backend === 'deepgram') {
        // The bridge was told the new epoch by advanceSpeechEpoch() above.
        resetDeepgramTextState()
      } else if (wasRecording && _recognition) {
        // Browser callbacks belong to the old target's epoch. Retire that
        // recognizer so onend starts one for the new target; otherwise every
        // subsequent result is rejected while the HUD still says mic live.
        _editStopped = true
        _recognition.stop()
      }
    }
    if (!_documentRecording && textarea && textarea !== _activeTextarea) {
      const onEdit = (event) => {
        if (_filling) return
        // Composer mode: tapping the owning composer while paused resumes
        // capture — the same gesture as the mic button. Runs ahead of the
        // retarget suppression below, so the tap that claims the field counts
        // too. No preventDefault, so the tap still focuses the field naturally.
        if (event && event.type === 'click' && _recording && _micPausedForBackground
          && normalizeVoiceIndicatorMode(getPref('voice-indicator-mode')) === VOICE_INDICATOR_COMPOSER
          && textarea === _activeTextarea && typeof textarea.closest === 'function'
          && textarea.closest('.fleet-chat-input-area')) {
          toggleRecording()
        }
        // Ghost text shows only in an empty composer; flip the indicator the
        // moment typing crosses the boundary, in either direction.
        if (event && event.type === 'input' && textarea === _activeTextarea
          && normalizeVoiceIndicatorMode(getPref('voice-indicator-mode')) === VOICE_INDICATOR_COMPOSER
          && _lastVoiceIndicatorSnapshot && _lastVoiceIndicatorSnapshot.target === textarea
          && _lastVoiceIndicatorSnapshot.empty !== (textarea.value.length === 0)) {
          renderVoiceIndicator()
        }
        if (
          event &&
          typeof event === 'object' &&
          event.type === 'click' &&
          _lastVoiceRetargetTextarea === textarea &&
          Date.now() - _lastVoiceRetargetAt < 1000
        ) {
          _lastVoiceRetargetTextarea = null
          _lastVoiceRetargetAt = 0
          return
        }
        enterEdit(event || 'unknown')
      }
      const onKeydown = (e) => {
        if (_filling) return
        if (['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(e.key)) {
          enterEdit(e)
        }
      }
      textarea.addEventListener('input', onEdit)
      textarea.addEventListener('click', onEdit)
      textarea.addEventListener('keydown', onKeydown, true)
      textarea.addEventListener('compositionstart', beginNativeComposition)
      textarea.addEventListener('compositionend', endNativeComposition)
      _removeInputListeners = () => {
        textarea.removeEventListener('input', onEdit)
        textarea.removeEventListener('click', onEdit)
        textarea.removeEventListener('keydown', onKeydown, true)
        textarea.removeEventListener('compositionstart', beginNativeComposition)
        textarea.removeEventListener('compositionend', endNativeComposition)
        _nativeComposition = null
        _removeInputListeners = null
      }
    }
  }
  setActiveTextarea(textarea)
  _activeTargetHandle = targetHandle || null
  _activeTargetTargetsKey = nextTargetsKey
  _activeTargetHasTargetsKey = nextHasTargetsKey
  // Prime the always-present transparent ring so the first record-start is a
  // colour-only transition, not a 0→2px geometry pop (see setTextareaGlow).
  if (textarea && !textarea.style.boxShadow) textarea.style.boxShadow = '0 0 0 2px transparent'
  if (_recording) {
    showRecordingHud()
  }
  emitVoiceTargetChange()
}

export function clearVoiceTarget(textarea) {
  if (_activeTextarea === textarea) {
    if (!_documentRecording) {
      flushDeferredTyping()
      showPendingTrickleWords({
        allowDisconnectedTextarea: true,
        saveDraft: _activeTargetHandle?.savePendingDraft,
      })
    }
    _removeInputListeners?.()
    _voiceDumping = false
    setActiveTextarea(null)
    _activeTargetHandle = null
    _activeTargetTargetsKey = ''
    _activeTargetHasTargetsKey = false
    _lastVoiceRetargetTextarea = null
    _lastVoiceRetargetAt = 0
    // Keep recording; just refresh the HUD to the targetless label.
    if (_recording) showRecordingHud()
    emitVoiceTargetChange()
  }
}

// --- Accumulator target ---
// An alternative to setVoiceTarget for non-textarea editors (CodeMirror, a note's
// text prop) — anything voice writes into but does not own.
//
// sink.applyEdit(from, to, insert)  replace [from, to) in the sink's document.
//     This is the ONLY way text reaches a sink. It used to be `onUpdate(text)`,
//     handing over the whole spoken text and leaving each sink to decide how much
//     of its own document that was allowed to replace; all four decided "all of
//     it", which is how finalized words got overwritten. Deciding is no longer
//     the sink's job: voice.mjs computes the edit (see voiceSpanEdit) so that
//     finalized text is only ever appended.
// sink.getCursor()  where in the sink's document dictation should start.
// sink.getCharBefore() the character before that place, '' at the start (optional).
//     When it isn't a space, dictation starts with one.
// sink.onSend(text, spoken) submits via the composer, which owns afterSend.
// Only the configured send word applies in that composer, never chat switching.
// sink.onStop()     recording stopped (optional).
// sink.label        shown in the HUD, e.g. 'note'.
export function setVoiceAccumulator(sink) {
  if (_documentRecording) return
  const { applyEdit, label } = sink
  // If the same sink is already registered, no-op — avoids interrupting an
  // active recording session when focus re-fires (e.g. clicking within CodeMirror).
  if (_accumulator && _accumulator.applyEdit === applyEdit) return
  showPendingTrickleWords()
  keepTranscriptTail()
  const wasRecording = _recording
  _voiceDumping = false
  // When a Roomy field takes a live mic, setVoiceTarget already separated
  // the two recipients. Only the way we display the new words changes here.
  const sameField = wasRecording && sink.field && sink.field === _activeTextarea
  const keepRecording = wasRecording && (sink.highlight || sameField)
  if (_recognition && !keepRecording) {
    try {
      _recognition.onresult = null
      _recognition.onend = null
      _recognition.onerror = null
      _recognition.onsoundstart = null
      _recognition.abort()
    } catch {}
    _recognition = null
  }
  if (!keepRecording) setRecordingFlag(false)
  // Clear textarea target if one is set
  _removeInputListeners?.()
  setActiveTextarea(null)
  _activeTargetHandle = null
  _activeTargetTargetsKey = ''
  _activeTargetHasTargetsKey = false
  _state = 'edit'
  _lastUserEditAt = 0
  if (!sameField) advanceSpeechEpoch('accumulator')
  _left = _interim = _right = ''
  _span = null
  _asmPrevLeft = ''
  _accumulator = {
    applyEdit,
    getCursor: sink.getCursor || null,
    getCharBefore: sink.getCharBefore || null,
    onSend: sink.onSend || null,
    onStop: sink.onStop || null,
    label: label || 'note',
    field: sink.field || null,
    onTaken: sink.onTaken || null,
    highlight: sink.highlight,
  }
  if (sameField) {
    showRecordingHud()
  } else if (keepRecording) {
    _lastUserEditAt = 0
    if (_backend === 'deepgram') resetDeepgramTextState()
    else if (_backend === 'whisper-stream') flushWhisperBridge()
    else if (_recognition) {
      _editStopped = true
      try { _recognition.stop() } catch (error) {
        stopRecording()
        showHud('Browser dictation could not switch to the highlight (' + error.name + ')', '#c87070')
        fadeHud(5000)
        return
      }
    }
    showRecordingHud()
  } else if (wasRecording) startRecording()
  emitVoiceTargetChange()
}

export function ownsVoiceAccumulator(applyEdit) {
  return !!applyEdit && _accumulator?.applyEdit === applyEdit
}

// Reopen only the silent input. Keep the recognizer, the words, and their owner.
export function retryQuietMicrophone(applyEdit) {
  if (!ownsVoiceAccumulator(applyEdit) || !_recording || _backend !== 'deepgram' ||
      _micPausedForBackground || document.hidden || iosMicMuted()) return
  stopDeepgramMic()
  void startDeepgramMic()
}

export function clearVoiceAccumulator(applyEdit) {
  if (_accumulator && _accumulator.applyEdit === applyEdit) {
    _voiceDumping = false
    _accumulator = null
    // Deselecting a note clears its target but keeps the recorder running.
    if (_recording) showRecordingHud()
    emitVoiceTargetChange()
  }
}

// A stroke may take an already live dictation destination. It must never
// start voice, interrupt a pending send, or take over a recording document.
export function canDictateHighlight() {
  return transcribing() && !_micPausedForBackground && !_documentRecording &&
    (!_pendingVoiceSend || !!_pendingVoiceSend.highlight)
}

export function ownsHighlightVoice(applyEdit) {
  return !!_accumulator?.highlight && _accumulator.applyEdit === applyEdit
}

// The next recognition result replaces the displayed interim at this offset.
// With no interim it appends to whichever passage is now active.
export function highlightInterimStart(applyEdit) {
  return ownsHighlightVoice(applyEdit) && _span?.interimLen
    ? _span.anchor + _span.committed.length
    : Infinity
}

export function releaseHighlightVoice(applyEdit) {
  if (_pendingVoiceSend?.highlight === applyEdit) {
    clearTimeout(_pendingVoiceSend.timer)
    clearTimeout(_pendingVoiceSend.settleTimer)
    clearTimeout(_pendingVoiceSend.pauseTimer)
    _pendingVoiceSend = null
  }
  if (!ownsHighlightVoice(applyEdit)) return
  showPendingTrickleWords()
  keepTranscriptTail()
  _asmPrevLeft = ''
  clearVoiceAccumulator(applyEdit)
  resetTranscript()
}

// Called when the cursor is moved by the user while an accumulator is active.
// Mirrors enterEdit() — interrupts the current speech session so the next
// session will snapshot the new cursor position on first result.
export function notifyAccumulatorCursorMoved() {
  if (_documentRecording) return
  if (!_accumulator) return
  enterEdit()
}

export function setRecordingDocumentTarget({ append, label }) {
  if (typeof append !== 'function') throw new Error('recording document target requires append(text)')
  if (!_documentRecording) showPendingTrickleWords()
  keepTranscriptTail()
  _removeInputListeners?.()
  _voiceDumping = false
  _accumulator = null
  const target = { append, label: label || 'transcript.md' }
  _documentRecording = target
  _state = 'edit'
  advanceSpeechEpoch('recording document')
  _left = _interim = _right = ''
  _span = null
  if (_backend === 'deepgram') resetDeepgramTextState()
  if (_backend === 'whisper-stream') flushWhisperBridge()
  startRecording()
  ensureCollaboratorTranscriptCapture()
  if (_recording) showRecordingHud()
  emitVoiceTargetChange()
  return {
    stop() {
      if (_documentRecording !== target) return
      const pending = (_interim || postProcessTranscript(_dgTrickleWords.join(' '))).trim()
      _dgTrickleFlush()
      const attributeLocal = shouldAttributeRecordingSpeakers()
      if (pending) transcribe(pending + ' [interim]')
      _documentRecording = null
      _state = 'edit'
      _left = _interim = _right = ''
      _span = null
      if (_backend === 'deepgram') resetDeepgramTextState()
      if (pending) {
        target.append(attributeLocal
          ? formatAttributedTranscriptLine(pending, localSpeakerIdentity().participantName)
          : pending)
      }
      _collaboratorTranscriptCapture?.flush()
      ensureCollaboratorTranscriptCapture()
      stopRecording()
      emitVoiceTargetChange()
    },
  }
}

export function dumpVoiceTarget() {
  if (_documentRecording) return
  enterVoiceSink()
}

// “Nowhere” detaches delivery to fields. The shared transcript keeps listening.
function voiceHasRoute() {
  return transcribing() || _recordingTranscripts.size > 0 || Boolean(_documentRecording) || (!_voiceDumping && (_activeTextarea?.isConnected === true || !!_accumulator))
}

export function getVoiceRuntimeSummary(now = Date.now()) {
  const deepgramBacklog = _deepgramAudioBacklog.snapshot(now)
  return {
    backend: _backend,
    recording: _recording,
    state: _state,
    healthLabel: _voiceHealthLabel || null,
    liveness: voiceLivenessStatus(now),
    hasRoute: voiceHasRoute(),
    targetLabel: targetLabel(),
    voiceDumping: _voiceDumping,
    hasTextarea: !!_activeTextarea,
    hasAccumulator: !!_accumulator,
    activeSendTargetCount: activeSendTargets().length,
    generation: _speechEpoch,
    editStopped: _editStopped,
    spanOpen: !!_span,
    spanCommittedLen: _span?.committed?.length ?? 0,
    spanInterimLen: _span?.interimLen ?? 0,
    submittedCarryArmed: !!_dgCarriedSubmittedText,
    boundaryTelemetry: { ..._voiceBoundaryTelemetry },
    deepgram: {
      relayConnected: _deepgramRelayConnected,
      recognizerStatus: currentDeepgramRecognizerStatus(),
      recognizerConnected: deepgramRecognizerConnected(),
      commonState: deepgramCommonState(now),
      available: _deepgramAvailable,
      wsReadyState: _deepgramWs?.readyState ?? null,
      wsBufferedAmount: _deepgramWs?.bufferedAmount ?? null,
      hasMicStream: !!_deepgramStream,
      trackLabel: deepgramMicTrack()?.label || _micTrackLabel || null,
      trackMuted: Boolean(deepgramMicTrack()?.muted),
      zeroPcmMs: _zeroPcmSince !== null ? Math.max(0, now - _zeroPcmSince) : 0,
      everSawNonZeroPcm: _micSawNonZeroPcm,
      audioContextState: _deepgramContext?.state ?? null,
      upstreamPaused: _dgUpstreamPaused,
      micFrameCadenceMs: _micFrameCadenceMs,
      audioChunkCadenceMs: _audioChunkCadenceMs,
      lastMicFrameAgoMs: _lastMicFrameTime ? now - _lastMicFrameTime : null,
      lastNonZeroMicFrameAgoMs: _lastNonZeroMicFrameAt ? now - _lastNonZeroMicFrameAt : null,
      lastAudioChunkAgoMs: _lastAudioChunkTime ? now - _lastAudioChunkTime : null,
      audioBacklogMaxBytes: deepgramBacklog.maxBytes,
      audioBacklogFrames: deepgramBacklog.frames,
      audioBacklogBytes: deepgramBacklog.bytes,
      audioBacklogOldestAgeMs: deepgramBacklog.oldestAgeMs,
      droppedAudioFrames: deepgramBacklog.droppedFrames,
      flushedAudioFrames: deepgramBacklog.flushedFrames,
      proxy: _lastProxyTelemetry,
      bridge: _lastBridgeTelemetry,
    },
    chrome: {
      recognizerActive: !!_recognition,
      speechRecognitionAvailable: !!SpeechRecognition,
    },
    whisper: {
      connected: _whisperConnected,
      available: _whisperAvailable,
      wsReadyState: _whisperWs?.readyState ?? null,
      wsBufferedAmount: _whisperWs?.bufferedAmount ?? null,
      lastMessageAgoMs: _lastWhisperMessageTime ? now - _lastWhisperMessageTime : null,
    },
    lastResultAgoMs: _lastResultTime ? now - _lastResultTime : null,
    frames: {
      sent: _voiceFrames.sent,
      lastSentAgoMs: _voiceFrames.lastSentAt ? now - _voiceFrames.lastSentAt : null,
      flushed: deepgramBacklog.flushedFrames,
      bridgeAudioReports: _voiceFrames.bridgeAudioReports,
      bridgeLastAudioAgoMs: _voiceFrames.bridgeLastAudioAt ? now - _voiceFrames.bridgeLastAudioAt : null,
      results: _voiceFrames.results,
    },
    transitions: _voiceTransitions.snapshot(now),
    recentLogCount: _voiceLogs.length,
    documentHidden: typeof document !== 'undefined' ? document.hidden : null,
  }
}

// Pure decision for the upstream lifecycle (unit-tested). `paused` = we've already
// told the bridge to stop. Returns the action to take this tick.
//   'resume' → send {start}, stream      'pause' → send {stop}, stop streaming
//   'send'   → stream (already active)    'hold'  → stay paused, don't stream
export function upstreamAction({ recording, routed, tabHidden, paused }) {
  const want = recording && routed && !tabHidden
  if (want) return paused ? 'resume' : 'send'
  return paused ? 'hold' : 'pause'
}

function targetLabel() {
  if (_documentRecording) return _documentRecording.label
  if (_voiceDumping) return '<nowhere>'
  if (_accumulator) return _accumulator.label || 'note'
  const targets = activeSendTargets()
  const names = activeAgentNames()
  if (targets.length === 0) return null
  return targets
    .map(id => names[id] || id.replace('fleet:', ''))
    .join(', ')
}

// Second click on the <nowhere> shape: wipe ONLY the in-flight interim from the
// last real field voice was dictating into (the chat/text field) — left + right
// (committed text + anything after the cursor) stay untouched. Targets the field
// captured on entry, since by now voice is routed to nowhere.
function clearCurrentSinkInterim() {
  // The fix: wipe the in-flight interim from the last real field voice was
  // dictating into (left + right kept). This is the actual visible effect — the
  // old code only cleared the sink's own buffer, which renders nowhere (a no-op).
  const hadField = !!(_sinkPrevTextarea || _sinkPrevAccumulator)
  if (_sinkPrevTextarea) {
    // _sinkPrevLeft/_sinkPrevRight are committed (pre-speech + already-corrected dictated text).
    // Never re-run postProcessTranscript here — that would rewrite URLs and re-correct committed text.
    const kept = _sinkPrevLeft + _sinkPrevRight
    const cursor = _sinkPrevLeft.length
    _filling = true
    _sinkPrevTextarea.value = kept
    try { _sinkPrevTextarea.setSelectionRange(cursor, cursor) } catch { /* cursor restore is best-effort (element may not support selection) */ }
    _sinkPrevTextarea.dispatchEvent(new Event('input', { bubbles: true }))
    _filling = false
  } else if (_sinkPrevAccumulator && _sinkPrevSpan) {
    // Wipe ONLY the interim tail. The old line here passed `_sinkPrevLeft +
    // _sinkPrevRight`, which for an accumulator is '' + '' — it emptied the whole
    // note. The span says exactly where the replaceable tail is, so say that.
    const s = _sinkPrevSpan
    const from = s.anchor + s.committed.length
    _sinkPrevAccumulator.applyEdit(from, from + s.interimLen, '')
    s.interimLen = 0
  }
  // Also reset the sink's own (nowhere) buffer so the next dictation starts fresh.
  _state = 'edit'
  _left = _interim = _right = ''
  _span = null
  if (_backend === 'deepgram') resetDeepgramTextState()
  if (_backend === 'whisper-stream') flushWhisperBridge()
  showHud(hadField ? 'interim cleared' : '<nowhere> cleared', '#9370db')
  fadeHud(1500)
}

export function clearLastInterim() {
  if (!_voiceDumping) {
    _sinkPrevTextarea = _activeTextarea
    _sinkPrevAccumulator = _accumulator
    _sinkPrevLeft = _left
    _sinkPrevRight = _right
    _sinkPrevSpan = _span
  }
  clearCurrentSinkInterim()
}

export function enterVoiceSink() {
  flushDeferredTyping()
  showPendingTrickleWords()
  keepTranscriptTail()
  if (_voiceDumping) {
    clearCurrentSinkInterim()
    return
  }
  // Remember the real field (and its committed surroundings) before we drop it,
  // so a second click can wipe just its interim.
  _sinkPrevTextarea = _activeTextarea
  _sinkPrevAccumulator = _accumulator
  _sinkPrevLeft = _left
  _sinkPrevRight = _right
  _sinkPrevSpan = _span
  _removeInputListeners?.()
  setActiveTextarea(null)
  _activeTargetHandle = null
  _activeTargetTargetsKey = ''
  _activeTargetHasTargetsKey = false
  _accumulator = null
  _voiceDumping = true
  resetTranscript()
  if (_recording) showRecordingHud()
  else {
    showHud('voice → <nowhere>', '#9370db')
    fadeHud(2000)
  }
  emitVoiceTargetChange()
}

// --- Fill textarea with transcription ---

// Time-to-first-interim instrumentation (Item 2). Logs ONCE per recording the ms
// from record-start to the first transcript content reaching the field, tagged by
// backend — the only way to measure real first-interim latency on phone/iPad where
// we can't profile. Pure: label/log only, no behavior change.
function maybeMarkFirstInterim(content) {
  // 284 sessions of real dictation and 162,728 transcripts produced zero
  // `first-interim` records, while the Mini logs one in every session that
  // receives speech (11 of 11). Which of the four guard terms is false has never
  // been observable, so name it rather than returning silently.
  //
  // `alreadyLogged` is deliberately not reported: it is the benign steady state
  // after a success, the flag is set only at the emit two lines below, and the
  // emitted record already says so. Reporting it would be one line per interim
  // for the rest of the recording, saying nothing.
  const blocked = _firstInterimLogged ? 'alreadyLogged'
    : !_recording ? 'notRecording'
    : !_recordStartTime ? 'noRecordStartTime'
    : (!content || !String(content).trim()) ? 'emptyContent'
    : null
  if (blocked) {
    if (blocked !== 'alreadyLogged') {
      // Per-interim call site: throttled per term, so a stuck state reads as a
      // rising suppressed count and the first occurrence always lands.
      vdiscard(`first-interim-blocked:${blocked}`, 'first-interim blocked', {
        blocked,
        recording: _recording,
        hasRecordStart: !!_recordStartTime,
        contentLen: content ? String(content).trim().length : 0,
        backend: _backend,
      })
    }
    return
  }
  _firstInterimLogged = true
  // metric, not info: log.info is gated at the default `warn` threshold, so this
  // never reached client.log in a normal session — the measurement it exists for
  // was not being taken.
  log.metric('voice', 'first-interim', {
    ms: Date.now() - _recordStartTime,
    backend: _backend,
    isTouch: _isTouchDevice,
    hostname: location.hostname,
  })
}

// Apply one voice edit to a textarea. Voice owns the whole field here, so the
// edit is a splice of its value; `_right` is simply whatever sits past the span
// and is never inside [from, to).
//
// The field sizes itself: every composer a voice target can be is
// `field-sizing: content` (and the radio and placement targets are hidden 1px
// fields). Voice used to set `height: auto` and read `scrollHeight` here, which
// forced a layout on every interim word and pinned an inline height over the
// field's own sizing: in real browser profiles this function led 1,144 long
// tasks in a day, and on a real chat composer 300 interims cost ~300 extra
// layouts.
function textareaValueWithVoiceEdit(value, { from, to, insert }) {
  return value.slice(0, from) + insert + value.slice(to)
}

function applyEditToTextarea(ta, edit, notifyInput) {
  const before = ta.value ?? ''
  const next = textareaValueWithVoiceEdit(before, edit)
  ta.value = next
  const caret = edit.from + edit.insert.length
  if (_state === 'speech' && caret <= next.length) ta.setSelectionRange(caret, caret)
  if (notifyInput) ta.dispatchEvent(new Event('input', { bubbles: true }))
  return { beforeLength: before.length, afterLength: next.length }
}

function fillTextarea(text, { allowDisconnectedTextarea = false, saveDraft = null } = {}) {
  maybeMarkFirstInterim(_left + _interim)
  const sinkIsAccumulator = !!_accumulator
  const ta = _activeTextarea
  if (!sinkIsAccumulator && !ta) {
    if (transcribing()) return
    // No accumulator and no textarea: the transcript has nowhere to land and is
    // dropped here with no trace. `_left` keeps growing but the next epoch advance
    // erases it, so these words are gone.
    vdiscard('no-target', 'DROPPED transcript (no target to write to)', {
      targetLabel: targetLabel(), pending: String(text || '').slice(0, 40), state: _state,
    })
    return
  }
  // A sink can be chosen mid-utterance (tap another note, focus a composer), and
  // speech entry is where the span is normally established. If we arrive without
  // one, start it here rather than writing blind.
  if (!_span) beginVoiceSpan()
  const span = saveDraft ? { ..._span } : _span
  const edit = voiceSpanEdit(span, _left || '', deepgramInterimSeparator(_left, _interim) + (_interim || ''))
  if (saveDraft) {
    // A detached field cannot deliver its input event. Persist only this voice
    // edit, and only while the stored draft still matches this field.
    const before = ta?.value ?? ''
    if (!ta || !saveDraft(before, textareaValueWithVoiceEdit(before, edit))) return false
    _span = span
  }

  // Until now the accumulator sinks — every voice note — delivered with no trace
  // at all: no record of what was handed over, and no COMMITTED TEXT LOST check,
  // which is the one signal that says words disappeared. A sink that cannot be
  // observed is a sink whose failures get reported as "voice is broken" with
  // nothing to read. Both sinks keep both records now.
  const prevLeft = _asmPrevLeft
  _asmPrevLeft = _left || ''
  // Deliberate clears (send, epoch advance, reset) empty _left and are recorded at their
  // own sites; excluding them keeps this signal specific to words going missing.
  // trimEnd on the previous value, not cosmetics: the re-partition branch re-seeds _left
  // from the textarea, which can differ from the buffer by trailing whitespace. Tested —
  // the strict form reports that as lost words, and a detector that cries vanishing when
  // nothing vanished is worse than no detector.
  const committedLost = !!prevLeft && !!_left && !String(_left).startsWith(prevLeft.trimEnd())
  if (committedLost) {
    // Never throttled: committed text disappearing is the reported symptom itself.
    // Note this is now a report about the BUFFER, not about his screen: the span
    // re-bases rather than rewriting, so a buffer walking backwards no longer
    // costs him words. It stays because it is the earliest sign of the upstream
    // fault, and losing that signal is how this went unexplained for so long.
    vlog('COMMITTED TEXT LOST (left no longer extends its previous value)', {
      prevLeftLen: prevLeft.length, leftLen: _left.length,
      prevLeftTail: vtail(prevLeft), leftTail: vtail(_left),
      state: _state, target: targetLabel(),
    })
    noteLostSpeech(spokenSeconds(prevLeft.slice(Math.max(0, _left.length))), `text that was in the composer went missing ("${vtail(prevLeft, 30)}")`)
  }
  vdiscard('voice-delivery', 'delivered voice edit', {
    target: targetLabel(), from: edit.from, to: edit.to, insertLen: edit.insert.length,
    leftLen: (_left || '').length, interimLen: (_interim || '').length,
    state: _state, tail: vtail(edit.insert),
  })

  if (sinkIsAccumulator) {
    _accumulator.applyEdit(edit.from, edit.to, edit.insert)
    return
  }
  if (!ta.isConnected && !allowDisconnectedTextarea) {
    vlog('transcript not written', { target: targetLabel(), reason: 'textarea disconnected' })
    clearVoiceTarget(ta)
    return
  }
  _filling = true
  const receipt = applyEditToTextarea(ta, edit, !saveDraft)
  _filling = false

  // THE VANISHING. A shrinking DISPLAY is not automatically a fault — Deepgram revises
  // an interim to something shorter routinely, and that is the trickle working. The
  // committed half is reported above, off the buffers, for both sinks.
  if (receipt.afterLength < receipt.beforeLength) {
    vdiscard('composer-shrank', 'composer text got shorter', {
      before: receipt.beforeLength, after: receipt.afterLength,
      leftLen: (_left || '').length, interimLen: (_interim || '').length, state: _state,
    })
  }

  if (!ta.isConnected && !allowDisconnectedTextarea && _activeTextarea === ta) clearVoiceTarget(ta)
}

function formatMissingnessSeconds(ms) {
  const seconds = Math.max(0, ms / 1000)
  const rounded = seconds < 10 ? Math.round(seconds * 10) / 10 : Math.round(seconds)
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

function insertChromeMissingnessMarker(dropStartedAt, restartedAt = Date.now()) {
  if (!_recording || _backend !== 'chrome') return
  const hadSpeechText = !!String(_interim || '').trim() || (_state === 'speech' && !!String(_left || '').trim())
  if (!hadSpeechText) return
  const missingMs = restartedAt - dropStartedAt
  if (missingMs < CHROME_MIN_MISSINGNESS_MARKER_MS) return
  const seconds = formatMissingnessSeconds(restartedAt - dropStartedAt)
  const marker = `[missed ${seconds} seconds due to technical difficulties]`
  _lastChromeMissingnessMarker = marker

  if (_state !== 'speech') {
    _state = 'speech'
    const cursor = _activeTextarea?.selectionStart ?? (_activeTextarea?.value?.length ?? 0)
    _left = _activeTextarea?.value?.slice(0, cursor) ?? ''
    _right = _activeTextarea?.value?.slice(cursor) ?? ''
    _interim = ''
    beginVoiceSpan()
  }

  if (_interim) {
    _left += postProcessTranscript(_interim)
    _interim = ''
  }
  const previousMarkerRe = /\s*\[missed [^\]]+ due to technical difficulties\]\s*$/i
  if (previousMarkerRe.test(_left)) {
    _left = _left.replace(previousMarkerRe, ` ${marker} `)
  } else {
    _left += `${_left && !_left.endsWith(' ') ? ' ' : ''}${marker} `
  }
  fillTextarea(_left + _right)
}

function startChromeAfterUnexpectedStop(myEpoch, dropStartedAt) {
  if (!_recording || _backend !== 'chrome' || _speechEpoch !== myEpoch) return
  if (_chromeUnexpectedRestartFailures >= CHROME_UNEXPECTED_RESTART_LIMIT) {
    stopRecording()
    showHud('mic failed — tap to resume', '#c87070')
    fadeHud(5000)
    return
  }
  _chromeUnexpectedRestartFailures++
  if (_speechEpoch === myEpoch) _setupRecognition()
  try {
    showVoiceRestarting('speech recognition onend')
    _recognition.start()
    insertChromeMissingnessMarker(dropStartedAt)
    markVoiceRestarted()
  } catch (err) {
    if (err.name !== 'InvalidStateError') {
      stopRecording()
      showHud('mic failed — tap to resume', '#c87070')
      fadeHud(5000)
      return
    }
    const retryOwner = _recognition
    setTimeout(() => {
      if (!_recording || _backend !== 'chrome' || _speechEpoch !== myEpoch || _recognition !== retryOwner) return
      try {
        showVoiceRestarting('speech recognition invalid-state retry')
        _recognition.start()
        insertChromeMissingnessMarker(dropStartedAt)
        markVoiceRestarted()
      } catch {
        startChromeAfterUnexpectedStop(myEpoch, dropStartedAt)
      }
    }, 100)
  }
}

// --- Speech Recognition ---

function _setupRecognition() {
  // Snapshot the generation at setup time. Any onresult that arrives after
  // _speechEpoch has been bumped (send, chat-switch, target-change, start) is
  // from a stale session and will be discarded before touching the textarea.
  const myEpoch = _speechEpoch

  _recognition = new SpeechRecognition()
  const myRecognition = _recognition
  const ownerIsCurrent = () => _speechEpoch === myEpoch && _recognition === myRecognition
  const ownedTimeout = (callback, delay) => setTimeout(() => {
    if (!ownerIsCurrent()) return
    callback()
  }, delay)
  _recognition.continuous = true
  _recognition.interimResults = true
  _recognition.lang = 'en-US'

  _recognition.onresult = (e) => {
    // Discard results from a stale session (generation bumped since setup).
    if (_speechEpoch !== myEpoch || _recognition !== myRecognition) return

    markVoiceResult()
    _chromeUnexpectedRestartFailures = 0
    dotAudioFlowing()

    // Edit state: transition to Speech on first result (entering speech)
    // Exception: if stop() was called by enterEdit(), discard until onend fires
    if (_state === 'edit') {
      if (_editStopped) return  // stale results after user edit — discard
      // First result since recording started — transition to Speech
    }

    // Speech entry: freeze cursor position on first result of this speech session
    if (_state !== 'speech') {
      _state = 'speech'
      const cursor = _activeTextarea?.selectionStart ?? (_activeTextarea?.value?.length ?? 0)
      _left = _activeTextarea?.value?.slice(0, cursor) ?? ''
      _right = _activeTextarea?.value?.slice(cursor) ?? ''
      _interim = ''
      beginVoiceSpan()
    }

    let interim = ''
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) {
        const final = postProcessTranscript(e.results[i][0].transcript)
        transcribe(final)
        if (_accumulator?.highlight && /\S$/.test(_left) && /^[\p{L}\p{N}]/u.test(final)) _left += ' '
        _left += final
      } else {
        interim += e.results[i][0].transcript
      }
    }
    _interim = postProcessTranscript(interim)

    const lastFinal = e.results[e.results.length - 1]?.isFinal
    if (_documentRecording) {
      if (lastFinal) {
        for (let i = e.resultIndex; i < e.results.length; i++) {
          if (e.results[i].isFinal) _documentRecording.append(postProcessTranscript(e.results[i][0].transcript))
        }
        _left = _interim = _right = ''
      }
      return
    }
    if (lastFinal && _accumulator?.onSend && handleSendMagicWord(_left.trim())) return
    if (lastFinal && !_accumulator?.highlight && !_accumulator?.onSend) {
      const leftTrimmed = _left.trim()

      // Voice-switch: "left chat"/"right chat" at end of text
      const switchMatch = leftTrimmed.match(/(right|write|great|left|next|other)\s+chat\s*[.!,]?\s*$/i)
      if (switchMatch) {
        const textareas = [...document.querySelectorAll('.fleet-chat-shape textarea')]
          .filter(ta => ta.offsetHeight > 0)
          .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)
        const target = textareas.find(ta => ta !== _activeTextarea) || textareas[0]
        if (target) {
          target.focus()
          showHud('→ other chat', '#9370db')
          fadeHud(1500)
          _state = 'edit'
          advanceSpeechEpoch('switch-chat command')
          _left = _interim = _right = ''
  _span = null
          // Force a fresh session so cumulative results from the previous
          // chat can't leak into the new chat's textarea.
          if (_recording && _recognition) {
            _editStopped = true
            try { _recognition.stop() } catch {}
          }
          setTimeout(() => {
            if (_recording) showRecordingHud()
          }, 1600)
          return
        }
      }

      // Voice-send: saying the magic word submits exactly like pressing Enter.
      if (handleSendMagicWord(leftTrimmed)) return
    }

    fillTextarea(_left + _interim + _right)
  }

  _recognition.onerror = (e) => {
    if (_speechEpoch !== myEpoch || _recognition !== myRecognition) return
    if (e.error === 'no-speech') return
    if (e.error === 'aborted') return
    console.warn('voice: speech recognition error', e.error)
    // console.warn is NOT POSTed to client.log; route through the log sink so a
    // phone/iPad voice error is observable server-side (CLAUDE.md §Client Logging).
    log.warn('voice', 'web speech error', {
      error: e.error, backend: _backend, isIOS: _isIOS, isSafari: _isSafari,
      isTouch: _isTouchDevice, hostname: location.hostname,
    })
    showErrorGlow()
    if (e.error === 'audio-capture') {
      if (_audioCaptureRetries < 3) {
        _audioCaptureRetries++
        const retryDelay = 500 * Math.pow(2, _audioCaptureRetries - 1)
        showHud(`mic busy — retrying (${_audioCaptureRetries}/3)…`, '#c8956a')
        ownedTimeout(() => {
          if (!_recording) return
          _setupRecognition()
          try {
            showVoiceRestarting('audio-capture retry')
            _recognition.start()
            markVoiceRestarted()
          } catch (err) {
            console.warn('voice: audio-capture retry failed', err)
            stopRecording()
            showHud('mic failed — reload tab', '#c87070')
            fadeHud(5000)
          }
        }, retryDelay)
      } else {
        stopRecording()
        showHud('mic failed — reload tab', '#c87070')
        fadeHud(5000)
      }
      return
    }
    if (e.error === 'not-allowed') {
      showHud('requesting mic…', '#c8956a')
      navigator.mediaDevices.getUserMedia({ audio: true }).then(async stream => {
        stream.getTracks().forEach(t => t.stop())
        if (!_recording || !ownerIsCurrent()) return
        _setupRecognition()
        try {
          showVoiceRestarting('permission retry')
          _recognition.start()
          markVoiceRestarted()
          showRecordingHud()
        } catch (err) {
          console.warn('voice: not-allowed retry failed', err)
          const failure = await classifyMicFailure(err, 'recognition-start')
          if (!_recording || !ownerIsCurrent()) return
          stopRecording()
          showHud(failure.label, '#c87070')
          fadeHud(5000)
        }
      }).catch(async err => {
        const failure = await classifyMicFailure(err)
        if (!_recording || !ownerIsCurrent()) return
        stopRecording()
        showHud(failure.label, '#c87070')
        fadeHud(5000)
      })
      return
    }
    if (_recording && e.error === 'network') {
      showHud('mic error — retrying…', '#c8956a')
      ownedTimeout(() => {
        if (!_recording) return
        _setupRecognition()
        try {
          showVoiceRestarting('network retry')
          _recognition.start()
          markVoiceRestarted()
          showRecordingHud()
        } catch (err) {
          console.warn('voice: retry failed', err)
          showHud('mic failed — tap to retry', '#c87070')
          fadeHud(5000)
          setRecordingFlag(false)
        }
      }, 1000)
      return
    }
    if (e.error === 'service-not-allowed') {
      logSpeechContext('browser voice service refused', { error: e.error, retry: _serviceUnavailableRetries })
      if (_serviceUnavailableRetries < 1) {
        _serviceUnavailableRetries++
        showHud('checking Browser mic permission…', '#c8956a')
        navigator.mediaDevices.getUserMedia({ audio: true }).then(stream => {
          stream.getTracks().forEach(t => t.stop())
          logSpeechContext('browser voice mic probe passed', { retry: _serviceUnavailableRetries })
          if (!_recording || !ownerIsCurrent()) return
          _setupRecognition()
          try {
            showHud('mic allowed — retrying Browser voice…', '#c8956a')
            showVoiceRestarting('service permission retry')
            _recognition.start()
            logSpeechContext('browser voice retry started', { retry: _serviceUnavailableRetries })
            markVoiceRestarted()
            showRecordingHud()
          } catch (err) {
            console.warn('voice: service-not-allowed retry failed', err)
            logSpeechContext('browser voice retry threw', { retry: _serviceUnavailableRetries, error: err?.name || String(err) })
            stopRecording()
            showHud(serviceUnavailableMessage(_isIOS), '#c87070')
            fadeHud(8000)
          }
        }).catch((err) => {
          if (!ownerIsCurrent()) return
          logSpeechContext('browser voice mic probe failed', { retry: _serviceUnavailableRetries, error: err?.name || String(err) })
          stopRecording()
          showHud(serviceUnavailableMessage(_isIOS), '#c87070')
          fadeHud(8000)
        })
      } else {
        logSpeechContext('browser voice service refused after retry', { error: e.error, retry: _serviceUnavailableRetries })
        stopRecording()
        showHud(serviceUnavailableMessage(_isIOS), '#c87070')
        fadeHud(8000)
      }
      return
    }
    showHud('mic error: ' + e.error, '#c87070')
    fadeHud(3000)
    setRecordingFlag(false)
  }

  _recognition.onend = () => {
    if (_recognition !== myRecognition) return
    if (_recording) {
      const unexpectedStop = !_editStopped && _speechEpoch === myEpoch
      const dropStartedAt = Date.now()
      // Commit any pending interim to left so it survives the restart
      if (_state === 'speech' && _interim) {
        _left += _interim
        _interim = ''
      }
      _editStopped = false  // new session starting — ready for speech again
      if (unexpectedStop) {
        startChromeAfterUnexpectedStop(myEpoch, dropStartedAt)
        return
      }
      // If generation was bumped since this session was set up (e.g. chat-switch
      // or send keyword called _speechEpoch++ before our stop() triggered onend),
      // create a new SpeechRecognition object so its onresult closure captures
      // the current _speechEpoch. Without this, the restarted session would still
      // have the old myEpoch snapshot and discard every result it receives.
      if (_speechEpoch !== myEpoch) {
        _setupRecognition()
      }
      try {
        showVoiceRestarting('speech recognition onend')
        _recognition.start()
        markVoiceRestarted()
      } catch (err) {
        if (err.name !== 'InvalidStateError') throw err
        const retryOwner = _recognition
        const retryEpoch = _speechEpoch
        setTimeout(() => {
          if (!_recording || _speechEpoch !== retryEpoch || _recognition !== retryOwner) return
          showVoiceRestarting('speech recognition invalid-state retry')
          _recognition.start()
          markVoiceRestarted()
        }, 100)
      }
    }
  }
}

// --- Whisper-stream backend ---
// Connects to whisper-bridge WebSocket (ws://localhost:8179).
// whisper-stream captures mic directly and transcribes in real-time.
// Each message is a new chunk of text — append to _left.
// No MediaRecorder, no WAV conversion, no browser mic needed.

function cleanWhisperText(text) {
  return text
    .replace(/\[BLANK_AUDIO\]/gi, '')
    .replace(/\[silence\]/gi, '')
    .replace(/\([^)]{0,30}\)/g, '')  // strip parenthetical annotations
    .replace(/\.{3,}/g, '')
    .replace(/Thank you for watching[.!]?/gi, '')
    .replace(/Thanks for watching[.!]?/gi, '')
    .replace(/\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function onWhisperMessage(event) {
  if (!_recording || _backend !== 'whisper-stream') return
  _lastWhisperMessageTime = Date.now()
  try {
    const msg = JSON.parse(event.data)

    if (msg.type !== 'transcript' || !msg.text) return
    const text = cleanWhisperText(msg.text)
    if (!text) return

    markVoiceResult()
    dotAudioFlowing()
    whisperLog(`msg: state=${_state} text="${text.slice(0,40)}"`)

    // Enter speech state on first result — snapshot cursor position
    if (_state !== 'speech') {
      _state = 'speech'
      const ta = _activeTextarea
      const cursor = ta?.selectionStart ?? (ta?.value?.length ?? 0)
      _left = ta?.value?.slice(0, cursor) ?? ''
      _right = ta?.value?.slice(cursor) ?? ''
      _interim = ''
      beginVoiceSpan()
    }

    // Append new transcription chunk to _left — once committed, text doesn't change
    const processed = postProcessTranscript(text)
    transcribe(processed)
    if (_documentRecording) {
      _documentRecording.append(processed)
      _left = _interim = _right = ''
      return
    }
    _left += (_left.length && !_left.endsWith(' ') ? ' ' : '') + processed
    _interim = ''

    const leftTrimmed = _left.trim()

    if (_accumulator?.onSend && handleSendMagicWord(leftTrimmed)) return
    if (_accumulator?.highlight || _accumulator?.onSend) return fillTextarea(_left + _interim + _right)
    // Voice-switch: "left chat"/"right chat"
    const switchMatch = leftTrimmed.match(/(right|write|great|left|next|other)\s+chat\s*[.!,]?\s*$/i)
    if (switchMatch) {
      const textareas = [...document.querySelectorAll('.fleet-chat-shape textarea')]
        .filter(ta => ta.offsetHeight > 0)
        .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)
      const target = textareas.find(ta => ta !== _activeTextarea) || textareas[0]
      if (target) {
        target.focus()
        showHud('→ other chat', '#9370db')
        fadeHud(1500)
        _state = 'edit'
        advanceSpeechEpoch('switch-chat command')
        _left = _interim = _right = ''
  _span = null
        flushWhisperBridge()
        setTimeout(() => { if (_recording) showRecordingHud() }, 1600)
        return
      }
    }

    // Voice-send: saying the magic word submits exactly like pressing Enter.
    if (handleSendMagicWord(leftTrimmed)) return

    fillTextarea(_left + _interim + _right)
  } catch (err) {
    console.warn('voice: whisper message error', err)
  }
}

function connectWhisperBridge() {
  if (_whisperWs) return
  try {
    _whisperWs = new WebSocket(WHISPER_BRIDGE_URL)
    _whisperWs.onopen = () => {
      _whisperTransitions.opened()
      _whisperConnected = true
      console.log('voice: connected to whisper bridge')
    }
    _whisperWs.onmessage = onWhisperMessage
    _whisperWs.onclose = (event) => {
      _whisperTransitions.closed({ code: event?.code, reason: event?.reason, wasClean: event?.wasClean })
      _whisperConnected = false
      _whisperWs = null
      // Don't auto-reconnect — Safari shows mic permission dialogs for
      // each new WebSocket connection. Reconnect only on next recording start.
    }
    _whisperWs.onerror = () => {} // onclose handles reconnect
  } catch {
    _whisperWs = null
  }
}

function flushWhisperBridge() {
  if (_whisperWs && _whisperConnected) {
    try { _whisperWs.send(JSON.stringify({ type: 'flush' })) } catch {}
  }
}

function whisperLog(text) {
  console.log('voice:', text)
  if (_whisperWs && _whisperConnected) {
    try { _whisperWs.send(JSON.stringify({ type: 'log', text })) } catch {}
  }
}

function disconnectWhisperBridge() {
  if (_whisperWs) {
    _whisperWs.onclose = null // prevent reconnect
    _whisperTransitions.closed({ intentional: true, cause: 'whisper-stopped', codeAvailable: false })
    _whisperWs.close()
    _whisperWs = null
    _whisperConnected = false
  }
}

// --- Deepgram backend ---
// Browser captures mic via AudioWorklet, sends raw PCM to deepgram-sdk-bridge (ws:8180).
// Bridge relays to Deepgram API and returns transcripts with is_final flags.
// No echo/doubling — Deepgram manages interim vs final results cleanly.

let _deepgramWs = null
let _deepgramReconnectTimer = null
let _deepgramConnectDeadline = null
const DEEPGRAM_CONNECT_TIMEOUT_MS = 10000
let _deepgramRelayGeneration = 0
let _deepgramRelayConnected = false
// Failed dials during one outage must not keep restarting the ten seconds.
let _relayMissingSince = null
let _deepgramRecognizerStatus = null // authoritative connected|idle|error from the bridge
let _deepgramRecognizerRelay = null  // relay socket that delivered the status
let _deepgramHardFailure = null      // explicit local capture failure
const MIC_START_FAILED_LABEL = 'mic unavailable — tap to retry'
const MIC_RETRY_STOP_LABEL = 'mic unavailable — tap again to stop'
const MIC_MUTED_LABEL = 'mic muted — tap to reopen'
const MIC_MUTE_REOPEN_DELAY_MS = 2000
const MIC_MUTE_REOPEN_WINDOW_MS = 5 * 60 * 1000
const MIC_MUTE_REOPEN_LIMIT = 2
let _micMute = null
const _automaticMicReopens = []
let _micRetryArmed = false
// Capture stopped because the page left the screen on a touch device, or the
// platform refused a mic request the app made on its own: iOS ends a hidden page's
// mic and grants it again only from a tap (on an iPhone, an automatic restart on
// return was refused with NotAllowedError and read "mic dead"). Recording stays
// on; the next tap on the mic or the HUD banner resumes capture.
let _micPausedForBackground = false
const MIC_PAUSED_LABEL = 'paused — tap to resume'
// Browser device IDs are origin-local. Pin the choice for one dictation so
// reconnecting an existing session cannot silently pick a newly saved input.
const VOICE_INPUT_KEY = 'tlda:device-pref:voice-input'
let _sessionVoiceInput = ''
let _unsavedVoiceInput = null
let _checkActiveVoiceInput = null
let _countDeviceChange = null
const _voiceInputListeners = new Set()
export function preferredVoiceInput() {
  if (_unsavedVoiceInput !== null) return _unsavedVoiceInput
  try { return localStorage.getItem(VOICE_INPUT_KEY) || '' } catch { return '' }
}
export function chooseVoiceInput(id) {
  try {
    localStorage.setItem(VOICE_INPUT_KEY, id)
    _unsavedVoiceInput = null
  } catch { _unsavedVoiceInput = id }
  notifyVoiceInput()
}
export function subscribeVoiceInput(listener) {
  _voiceInputListeners.add(listener)
  return () => _voiceInputListeners.delete(listener)
}
function notifyVoiceInput() { for (const listener of _voiceInputListeners) listener() }
export function voiceInputObservation() {
  const track = deepgramMicTrack()
  return {
    active: track && track.readyState !== 'ended' ? { label: track.label, id: track.getSettings?.().deviceId } : null,
    savedForTabOnly: _unsavedVoiceInput !== null,
    error: _backend === 'deepgram' && _recording ? _deepgramHardFailure : null,
    // Set while the device's default mic stands in for a saved one that is not connected.
    fallback: _backend === 'deepgram' && _recording ? _voiceInputFallbackNote : null,
    playbackSuppression: playbackSuppressionObservation(),
  }
}
let _voiceInputFallbackNote = null
let _deepgramMicAttempt = 0          // exact owner of async mic-start publication
let _deepgramMicStarting = false
let _deepgramPcmPaused = false
let _deepgramRecoveringEpoch = null
let _deepgramReadyEpoch = null
const _deepgramAudioBacklog = new PcmBacklog()
let _dgUpstreamPaused = false   // we've told the bridge to `stop` (routed-to-nowhere or tab backgrounded); not streaming
let _deepgramStream = null      // MediaStream from getUserMedia
let _deepgramContext = null      // AudioContext
let _deepgramSource = null      // MediaStreamAudioSourceNode feeding _deepgramWorklet
let _deepgramWorklet = null      // AudioWorkletNode — captures mic on the audio thread, posts Int16 PCM
let _deepgramSuppressionMonitor = null // watches for macOS stopped/digital-zero track under echoCancellation:'all'
let _deepgramAppliedSuppressPlayback = false
let _deepgramSuppressSwapInFlight = false
let _deepgramPolicyIntentRevision = getMicAudioPolicyIntentRevision()

subscribeMicAudioPolicy(() => {
  const nextRevision = getMicAudioPolicyIntentRevision()
  if (nextRevision !== _deepgramPolicyIntentRevision) {
    _deepgramPolicyIntentRevision = nextRevision
    if (_recording && _backend === 'deepgram' && _deepgramStream && !_micPausedForBackground) {
      void replaceDeepgramMicStream()
    }
  }
  notifyVoiceInput()
})
let _deepgramInterim = ''        // current interim result (replaced on each interim)
let _dgHasSeenInterim = false   // true after first interim in current session; guards against post-send final bleed
let _lastAudioChunkTime = 0     // timestamp of last audio chunk sent to bridge (for heartbeat logging)
let _lastMicFrameTime = 0       // timestamp of last RAW worklet frame (mic delivering), stamped pre-gate
let _zeroPcmSince = null        // timestamp when consecutive all-zero PCM started (null after any non-zero sample)
let _micTrackLabel = null       // label of the active Deepgram MediaStreamTrack
let _micSawNonZeroPcm = false   // true once any non-zero Int16 PCM sample arrives on the current stream
let _audioHeartbeatInterval = null  // periodic interval that logs audio-flow health
let _dgTrickleWords = []         // words currently being trickled in
let _dgTrickleShown = 0          // how many trickle words are visible
let _dgTrickleTimer = null       // setTimeout id for next trickle step
let _dgTrickleEpoch = 0
let _dgTrickleDelay = 40         // ms between words (adjusted per burst)
let _dgIgnoreUntilUtteranceEnd = false // true after voice-send; drops trailing old-utterance results
let _dgIgnoredSubmittedText = null // normalized utterance submitted before waiting for utterance_end
let _dgCarriedSubmittedText = null // submitted message tail that cannot contaminate the next message
let _dgCarriedSubmittedAt = 0    // when that carry was armed; bounds how long it can eat text
// THE BOUND THAT MAKES THE CARRY SAFE. `trimSubmittedPrefixFromDeepgramText` drops a
// transcript ENTIRELY when its whole text is a suffix of the submitted message
// (voice-indicator.mjs:75), so a carry left armed swallows any later utterance that happens
// to end the same way. A send word ends every message, so an unbounded carry ate the send
// word and nothing could be sent by voice. The carry protects against ONE thing — the
// pre-send tail Deepgram flushes after a Finalize — and that arrives inside a second.
// `utterance_end_ms` is 1000 and the bridge's own carry backstop is 800
// (deepgram-sdk-bridge.mjs:85), so 1500 is past both.
const DG_CARRY_WINDOW_MS = 1500
function releaseSubmittedCarry(reason) {
  if (!_dgCarriedSubmittedText) return
  vlog('released submitted carry', { reason, carried: vtail(_dgCarriedSubmittedText) })
  _dgCarriedSubmittedText = null
  _dgCarriedSubmittedAt = 0
}
// --- Enter waits for the transcript to finalize ---
//
// Waiting a moment for voice to finalize after Enter is fine. Playing back old text is
// not.
//
// "Playing back" was the previous message's un-finalized tail arriving after the send and
// becoming the head of the next one. Enter used to submit `ta.value`, which holds `_left`
// PLUS `_interim` — text Deepgram has not committed. The finalized version then arrived
// behind it, and the three filters below (_dgIgnoreUntilUtteranceEnd, its submitted-text
// twin, and _dgCarriedSubmittedText) tried to recognise it by string comparison against
// what was sent. A final is a REVISION — repunctuated, recapitalized, re-segmented — so it
// is by construction not that string, the comparison misses, and the words land in the
// composer that was just emptied, and the same run is sent twice.
//
// So: hold the send until the outstanding utterance finalizes, then send the final. There
// is no post-send tail to filter because the tail already arrived.
//
// A hard upper bound when an interim clause is still actively streaming in
// after Enter; never hang the composer for 10 seconds or refuse to send words
// that have already arrived.
const VOICE_DRAFT_WAIT_MS = 3_000
let _pendingVoiceSend = null
// Whether the last send went without its final. Its words can then still come back
// revised; after any other send, late words it doesn't hold were said after them.
let _sentBeforeFinal = false

// Whether a dictated tail is on screen that Deepgram has not committed yet. Exactly the
// condition that makes a send provisional; when it is false the send is already final and
// waiting would cost him latency for nothing.
function voiceTailAwaitingFinal() {
  return _backend === 'deepgram' && _state === 'speech' && !!_interim
}

// Everything on screen can be final while the last sentence has not come back at all:
// he says "Send the note. Thanks." and presses Enter with only the first part shown.
// Sending then left the rest out, and it was dropped when it arrived. So the mic keeps
// count of the sound heard since the last final. A tenth of a second is a word, not a
// click; the level is the one at which the meter calls the mic audible.
const UNANSWERED_SPEECH_LEVEL = 0.035
const UNANSWERED_SPEECH_MS = 100
let _soundMsSinceFinal = 0
let _lastSpeechAt = 0
let _lastSpeechByte = 0
let _finalizedBytes = 0
let _submittedBytes = 0
let _finalPositions = null

function resetPcmPosition() {
  _finalPositions = null
  _sentPcmBytes = _finalizedBytes = _submittedBytes = _lastSpeechByte = _lastSpeechAt = 0
}

function voiceSpeechUnanswered(draftKey) {
  // Until the very first answer the recorder is still in 'edit', even
  // when it has already sent a whole word to the recognizer.
  return _backend === 'deepgram' && (_state === 'speech' || (draftKey && _recording))
    && (_soundMsSinceFinal >= UNANSWERED_SPEECH_MS || (_finalPositions && _lastSpeechByte > _finalizedBytes))
}

function pendingVoiceDeadline() {
  const pending = _pendingVoiceSend
  if (!pending) return
  const connected = pending.relay && pending.relay === _deepgramWs && pending.relay.readyState === WebSocket.OPEN &&
    _deepgramRecoveringEpoch !== pending.epoch
  const elapsed = Date.now() - pending.armedAt
  const maxWaitMs = Math.max(pending.waitMs * 2, VOICE_DRAFT_WAIT_MS)
  // On a bridge with positions, if an interim clause is still actively
  // streaming over a healthy socket, allow a brief extension up to maxWaitMs.
  if (connected && !pending.waitingForDrain && pending.through > 0 && _finalPositions !== false && _interim && elapsed < maxWaitMs) {
    pending.timer = setTimeout(pendingVoiceDeadline, Math.min(500, maxWaitMs - elapsed))
    return
  }
  const hasSpoken = Boolean(_left.trim() || _interim.trim() || pending.hasSpoken?.())
  if (hasSpoken || (connected && !pending.waitingForDrain && pending.through != null && (!pending.through || _finalPositions === false))) {
    resolvePendingVoiceSend('backstop elapsed')
    return
  }
  resolvePendingVoiceSend('kept unfinished draft', false)
}

function resolvePendingVoiceSend(reason, send = true) {
  const pending = _pendingVoiceSend
  if (!pending) return
  _pendingVoiceSend = null
  _sentBeforeFinal = reason === 'backstop elapsed'
  clearTimeout(pending.timer)
  clearTimeout(pending.settleTimer)
  clearTimeout(pending.pauseTimer)
  showPendingTrickleWords()
  vlog('pending send resolved', { reason, waitedMs: Date.now() - pending.armedAt,
    through: pending.through, finalized: _finalizedBytes })
  pending.stop?.()
  if (send) pending.submit?.()
  else pending.onUnsent?.()
}

// How long a send waits for words Deepgram may still owe. On the live bridge the first
// of them came 70 to 300 ms after Enter.
const PENDING_SEND_SETTLE_MS = 400
// When Deepgram answered Finalize or progressed on a positioned bridge, give a
// split follow-up clause a short quiet window before sending instead of hanging.
const PENDING_SEND_FINALIZE_SETTLE_MS = 700

function settlePendingVoiceSend(pending, delayMs = PENDING_SEND_SETTLE_MS) {
  clearTimeout(pending.settleTimer)
  pending.settleTimer = setTimeout(() => {
    if (_pendingVoiceSend === pending && !_interim && pending.relay === _deepgramWs &&
        pending.relay?.readyState === WebSocket.OPEN) resolvePendingVoiceSend('nothing more heard')
  }, delayMs)
}

// A reply marked from_finalize can finish an earlier sentence or land just
// short of trailing silence. Complete immediately once recorded speech is
// covered; otherwise give any split follow-up clause one short settle window
// instead of hanging until a timeout.
function finalForPendingVoiceSend(msg) {
  const pending = _pendingVoiceSend
  if (!pending || pending.through == null || pending.waitingForDrain || _interim) return
  if (msg.epoch !== pending.epoch || pending.relay !== _deepgramWs) return
  if (pending.through > 0 && _finalPositions !== false) {
    if (_finalizedBytes >= pending.through) {
      resolvePendingVoiceSend('recording covered')
    } else if (msg.from_finalize || pending.settleTimer) {
      settlePendingVoiceSend(pending, PENDING_SEND_FINALIZE_SETTLE_MS)
    }
  } else if (msg.from_finalize) resolvePendingVoiceSend('final')
  else settlePendingVoiceSend(pending)
}

// The user pressed Stop while Send was already waiting for its final.
// Keep the original submission and cut off just this recording's input.
export function stopPendingVoiceInput(draftKey) {
  const pending = _pendingVoiceSend
  if (!pending || pending.draftKey !== draftKey || pending.stopGeneration != null) return
  pending.stopGeneration = _deepgramRelayGeneration
  if (pending.pauseTimer) {
    clearTimeout(pending.pauseTimer)
    requestDeepgramFinalize(true, pending)
  } else flushDeepgramMic(true)
}

/** Enter's entry point. Returns true when the send has been DEFERRED — the caller must
 *  not submit and must not clear the field; this owns the submit from here. Returns false
 *  when there is nothing to wait for and the caller should submit normally.
 *  @param {() => void} submit
 *  @param {{ draftKey?: string, onPending?: () => void, onUnsent?: () => void, hasSpoken?: () => boolean, stopInput?: boolean }} [options]
 */
export function submitWhenVoiceFinal(submit, { draftKey, onPending, onUnsent, hasSpoken, stopInput } = {}) {
  return waitForVoiceFinal({ submit, draftKey, onPending, onUnsent, hasSpoken, stopInput })
}

function waitForVoiceFinal({ submit, stop, draftKey, onPending, onUnsent, hasSpoken, stopInput = !!stop }) {
  // Stop and Send can arrive in either order. Share one final for this
  // draft, without swallowing a Send that follows Stop or sending twice.
  if (_pendingVoiceSend) {
    if (anotherDraftIsWaiting(draftKey)) return false
    if (stopInput) stopPendingVoiceInput(draftKey)
    if (stop) _pendingVoiceSend.stop = stop
    if (submit && !_pendingVoiceSend.submit) {
      _pendingVoiceSend.submit = submit
      _pendingVoiceSend.onUnsent = onUnsent
      if (hasSpoken) _pendingVoiceSend.hasSpoken = hasSpoken
      onPending?.()
    }
    return true
  }
  flushDeferredTyping()
  _sentBeforeFinal = false
  const tail = voiceTailAwaitingFinal()
  if (!tail && !voiceSpeechUnanswered(draftKey)) return false
  showPendingTrickleWords()
  const waitMs = getPref('voice-finalize-wait-ms')
  _pendingVoiceSend = {
    submit,
    onUnsent,
    hasSpoken,
    stop,
    draftKey,
    relay: _deepgramWs,
    stopGeneration: stopInput ? _deepgramRelayGeneration : null,
    epoch: _speechEpoch,
    firstEpoch: draftKey && _state !== 'speech' ? _speechEpoch : null,
    highlight: _accumulator?.highlight ? _accumulator.applyEdit : null,
    armedAt: Date.now(),
    waitMs,
    timer: setTimeout(pendingVoiceDeadline, Math.min(waitMs, VOICE_DRAFT_WAIT_MS)),
  }
  const finalizeRequested = requestDeepgramFinalize(stopInput, _pendingVoiceSend)
  vlog('send pending on final', { interimLen: (_interim || '').length, waitMs, finalizeRequested, soundMsSinceFinal: Math.round(_soundMsSinceFinal) })
  // A tap with audio still outstanding needs the recognizer's first reply.
  // Silence in the box for 400 ms does not mean the microphone was silent.
  if (!tail && !draftKey && !_sentPcmBytes && !_deepgramAudioBacklog.length) settlePendingVoiceSend(_pendingVoiceSend)
  onPending?.()
  return true
}

let _dgLastFinalNorm = ''        // last committed final; used to drop duplicate stale finals
let _dgLastFinalAt = 0           // timestamp for same-final echo suppression
// Words already committed by the last final that a CONTINUING interim restates.
// Kept separately from _dgLastFinalNorm, which the interim path clears on sight.
let _dgFinalEchoPrefixNorm = ''
const DEEPGRAM_REPEAT_ECHO_WINDOW_MS = 1200
let _micFrameCadenceMs = null
let _audioChunkCadenceMs = null
let _lastProxyTelemetry = null
let _lastBridgeTelemetry = null

function currentDeepgramRecognizerStatus() {
  return _deepgramRelayConnected && _deepgramRecognizerRelay === _deepgramWs
    ? _deepgramRecognizerStatus
    : null
}

function deepgramRecognizerConnected() {
  return currentDeepgramRecognizerStatus() === 'connected'
}

// Whether the bridge will do something useful with an audio frame right now.
// Wider than `connected` by exactly one state, and the difference is the whole
// bug behind "a disconnect that won't be resolved on its own":
//
// After IDLE_CUTOFF_MS with no speech the bridge closes its upstream, sets
// `idleClosed`, and reports `status:'idle'`. Its ONLY way back is an inbound
// frame whose RMS clears `resumeRms` — see the `if (idleClosed)` resume in
// deepgram-sdk-bridge.mjs. So while it is idle it is not deaf; it is listening
// for exactly one thing. Gating our send on `connected` withheld that one thing
// and parked his speech in the backlog: the frame the bridge was waiting for
// was the frame we had decided not to send, both sides waited forever, and only
// a fresh `start` from the mic button broke the tie.
//
// 'error' stays excluded on purpose — that upstream is not idle-closed and does
// not resume on audio, so it has its own reconnect and frames would be wasted.
function deepgramRecognizerAcceptsAudio() {
  const status = currentDeepgramRecognizerStatus()
  return status === 'connected' || status === 'idle'
}

function deepgramCommonState(now = Date.now()) {
  if (!_recording || _backend !== 'deepgram') return 'inactive'
  if (_deepgramHardFailure) return 'failed'
  if (!_deepgramRelayConnected) {
    return _deepgramWs?.readyState === WebSocket.CONNECTING ? 'starting' : 'recovering'
  }
  const status = currentDeepgramRecognizerStatus()
  if (status === 'connected') return voiceLivenessStatus(now) === 'live' ? 'usable' : 'recovering'
  // Idle is not a fault and nothing needs to recover from it: the upstream is
  // closed to conserve a quiet mic, we keep streaming, and the bridge reopens on
  // his first words (with pre-roll, so they aren't clipped). Reporting
  // 'recovering' here described a repair that was never happening.
  if (status === 'idle') return voiceLivenessStatus(now) === 'live' ? 'usable' : 'recovering'
  if (status === 'error') return 'recovering'
  return 'starting'
}

function deepgramHealthLabel(now = Date.now()) {
  if (_deepgramHardFailure) return _deepgramHardFailure
  if (!deepgramTrackHasLiveInput(_deepgramStream)) return 'no mic input'
  if (_deepgramStream && voiceLivenessStatus(now) !== 'live') return 'no mic input'
  if (!_deepgramRelayConnected) {
    return 'holding speech; not sending'
  }
  const status = currentDeepgramRecognizerStatus()
  if (status === 'connected') {
    return voiceLivenessStatus(now) === 'live' ? 'mic live; waiting for speech' : 'no mic input'
  }
  if (status === 'idle') {
    return voiceLivenessStatus(now) === 'live' ? 'paused; speak to resume' : 'no mic input'
  }
  if (status === 'error') return 'recognizer unavailable; recovering'
  return 'holding speech; not sending'
}

function _dgTrickleFlush() {
  clearTimeout(_dgTrickleTimer)
  _dgTrickleTimer = null
}

// Put every interim word Deepgram has sent on screen now, instead of waiting for the
// trickle. _dgTrickleFlush only cancels the timer, so at a send, a stop or a
// retarget the words not yet trickled in were never shown and never sent: Enter on
// a backstop submitted a truncated interim.
function showPendingTrickleWords(options = undefined) {
  if (_backend !== 'deepgram' || _state !== 'speech') return
  if (_dgTrickleShown >= _dgTrickleWords.length) return
  const shown = _dgTrickleShown
  const interim = _interim
  _dgTrickleFlush()
  _dgTrickleShown = _dgTrickleWords.length
  _interim = postProcessTranscript(_dgTrickleWords.join(' '))
  if (fillTextarea(_left + (_interim ? ' ' + _interim : '') + _right, options) === false) {
    _dgTrickleShown = shown
    _interim = interim
  }
}

function voiceConnectionLost(reason) {
  keepWordsWithNoFinalComing(reason)
  const unanswered = _unansweredPcm.map(frame => frame.chunk)
  _unansweredPcm = []
  if (!unanswered.length) return
  _deepgramAudioBacklog.putBack(_speechEpoch, unanswered)
  vlog('sending unanswered speech again', { reason, frames: unanswered.length })
}

// The recognizer that heard these words is gone, so no final will come for them, and
// the next one's first result would replace them. They become ordinary text.
function keepWordsWithNoFinalComing(reason) {
  // Only that recognizer could have sent these again.
  _editShownInterim = ''
  _editCommittedPrefix = ''
  const composing = _nativeComposition?.results
  if (composing?.length) composing.push({ ...composing.pop(), is_final: true })
  if (_backend !== 'deepgram' || _state !== 'speech') return
  showPendingTrickleWords()
  if (!_interim) return
  vlog('kept words no final is coming for', { reason, text: vtail(_interim, 60) })
  keepTranscriptTail()
  recordLocalSpeech(_interim)
  _left += deepgramInterimSeparator(_left, _interim) + _interim
  _interim = ''
  resetDeepgramTextState({ preserveSubmittedCarry: true })
  if (!_documentRecording) fillTextarea(_left + _right)
}

function recordLocalSpeech(text) {
  if (!_documentRecording) return
  const line = shouldAttributeRecordingSpeakers()
    ? formatAttributedTranscriptLine(text, localSpeakerIdentity().participantName)
    : text
  if (line) _documentRecording.append(line)
}

// Drop the leading words of an interim that merely restate what the previous
// final already committed. Deepgram ends a segment on a pause and then, when the
// sentence continues, re-sends the finalized words with the continuation glued
// on: final "Cool." then interim "Cool. I". The old guard compared the two for
// EQUALITY, so it only ever fired when the speaker stopped at exactly the segment
// boundary — every continuation slipped through and rendered "Cool.Cool."
// Word-wise so punctuation and spacing cannot hide the overlap.
// Returns null when nothing is left, i.e. a pure repeat the caller should drop.
export function stripCommittedEchoPrefix(text, committedNorm) {
  const words = String(text || '').split(/\s+/).filter(Boolean)
  const committed = normalizeDeepgramText(committedNorm).split(' ').filter(Boolean)
  if (!words.length || !committed.length) return { text, dropped: 0 }
  let i = 0
  while (i < committed.length && i < words.length && normalizeDeepgramText(words[i]) === committed[i]) i++
  if (i === words.length) return null
  if (i !== committed.length) return { text, dropped: 0 }  // not an echo of the whole final
  const rest = words.slice(i)
  return rest.length ? { text: rest.join(' '), dropped: i } : null
}

function resetDeepgramTextState({ ignoreUntilUtteranceEnd = false, submittedText = null, preserveLastFinal = false, preserveUtteranceGuard = false, preserveSubmittedCarry = false } = {}) {
  _deepgramInterim = ''
  _dgHasSeenInterim = false
  _pendingVoiceInterim = ''
  if (!preserveUtteranceGuard) {
    _dgIgnoreUntilUtteranceEnd = ignoreUntilUtteranceEnd
    _dgIgnoredSubmittedText = ignoreUntilUtteranceEnd ? normalizeDeepgramText(submittedText) : null
    if (!preserveSubmittedCarry) {
      _dgCarriedSubmittedText = _dgIgnoredSubmittedText
      _dgCarriedSubmittedAt = _dgCarriedSubmittedText ? Date.now() : 0
    }
  }
  if (!preserveLastFinal) _dgLastFinalNorm = ''
  if (!preserveLastFinal) _dgLastFinalAt = 0
  if (!preserveLastFinal) _dgFinalEchoPrefixNorm = ''
  _dgTrickleFlush()
  _dgTrickleWords = []
  _dgTrickleShown = 0
}

function currentSubmittedVoiceText() {
  if (_activeTextarea?.value) return _activeTextarea.value
  return [_left, _interim].filter(Boolean).join(' ')
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function sendMagicWordRe() {
  const words = parseCsvPref(getPref('voice-submit-words'))
  if (words.length === 0) return null
  const body = words
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join('|')
  return new RegExp(`(?:${body})\\s*[.!,]?\\s*$`, 'i')
}

function splitSendMagicWord(text) {
  const re = sendMagicWordRe()
  if (!re) return null
  const match = text.trim().match(re)
  if (!match) return null
  return text.trim().slice(0, match.index).trim()
}

// Before speech_started, a fresh command can repeat the last few words
// of the previous message. Still filter its echo and any carried prefix.
function trimSubmittedSpeech(msg, submitted) {
  return trimSubmittedPrefixFromDeepgramText(msg.text, submitted, {
    keepRepeatedEnding: msg.epoch === _speechEpoch && splitSendMagicWord(msg.text) !== null,
  })
}

function splitSendAndCloseMagicWord(text) {
  const words = parseCsvPref(getPref('voice-submit-words'))
  if (words.length === 0) return null
  const body = words.sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')
  const re = new RegExp(`(?:${body})\\s+and\\s+close\\s*[.!,]?\\s*$`, 'i')
  const match = text.trim().match(re)
  if (!match) return null
  return text.trim().slice(0, match.index).trim()
}

function replaceTextareaValue(text) {
  const ta = _activeTextarea
  if (!ta) return false
  _filling = true
  ta.value = text
  ta.style.height = text && ta.scrollHeight ? Math.min(ta.scrollHeight, 200) + 'px' : 'auto'
  ta.dispatchEvent(new Event('input', { bubbles: true }))
  _filling = false
  return true
}

// The field holds `_left + interim + _right`; the send word is spoken at the caret, so
// only the speech before it loses the word. Text right of the caret is his too: when a
// re-partition left the earlier dictation there, writing the buffers alone sent only
// the newest words and erased the rest.
function withTextRightOfVoice(text) {
  return [text, (_right || '').trim()].filter(Boolean).join(' ')
}

function submitTextareaViaMagicWord(cleanText, submittedText) {
  if (!_activeTextarea || activeSendTargets().length === 0) return false
  if (!_activeTargetHandle?.submitCurrent) return false
  const composed = withTextRightOfVoice(cleanText)
  replaceTextareaValue(composed)
  _voiceSendComposerText = composed
  return _activeTargetHandle.submitCurrent(submittedText)
}

function handleSendMagicWord(leftTrimmed) {
  const closeText = splitSendAndCloseMagicWord(leftTrimmed)
  if (closeText !== null && _activeTextarea && _activeTargetHandle?.submitAlternate) {
    const composed = withTextRightOfVoice(closeText)
    replaceTextareaValue(composed)
    _voiceSendComposerText = composed
    return _activeTargetHandle.submitAlternate(leftTrimmed)
  }
  const cleanText = splitSendMagicWord(leftTrimmed)
  if (cleanText === null) return false

  if (_accumulator?.onSend) return _accumulator.onSend(cleanText, leftTrimmed)

  if (_activeTextarea) {
    return submitTextareaViaMagicWord(cleanText, leftTrimmed)
  }

  // The person finished a sentence and said the send word with nothing focused.
  // afterSend() is about to erase _left/_interim/_right, so this line is the only
  // surviving copy of what they said. Recording it is a stopgap, not the answer — the
  // text still is not retrievable from the UI, which is the open proposal.
  vlog('DESTROYED speech (send word with no target)', { text: leftTrimmed })
  showHud('no chat focused', '#c8956a')
  fadeHud(2000)
  afterSend()
  if (_backend === 'deepgram') resetDeepgramTextState({ ignoreUntilUtteranceEnd: true, submittedText: leftTrimmed })
  return true
}

function scheduleDgTrickle(epoch) {
  const timer = setTimeout(() => _dgTrickleStep(timer, epoch), _dgTrickleDelay)
  _dgTrickleTimer = timer
}

function _dgTrickleStep(timer, epoch) {
  if (_dgTrickleTimer !== timer) return
  _dgTrickleTimer = null
  if (epoch !== _speechEpoch) return
  if (_dgTrickleShown >= _dgTrickleWords.length) return
  _dgTrickleShown++
  _interim = postProcessTranscript(_dgTrickleWords.slice(0, _dgTrickleShown).join(' '))
  const display = _left + (_interim ? ' ' + _interim : '') + _right
  fillTextarea(display)
  if (_dgTrickleShown < _dgTrickleWords.length) {
    scheduleDgTrickle(epoch)
  }
}

function onDeepgramMessage(event, relay = _deepgramWs) {
  if (!_recording || _backend !== 'deepgram') {
    try {
      const m = JSON.parse(event.data)
      if (m.type === 'transcript' && m.text) vlog('DROPPED transcript (not recording)', { text: m.text.slice(0, 30) })
    } catch {}
    return
  }
  let msg
  try {
    msg = JSON.parse(event.data)
    if (msg.type === 'transcript' && msg.is_final && msg.text && !transcriptOrHighlightOnly()) recordVoiceEvidenceFinal(msg)

    // Before composer epoch/content guards: these words belong to captured
    // audio, including a late final after Wrap, not to the current text field.
    if (relay === _deepgramWs) {
      // A refused dial can open and close without a single bridge message.
      // Only a reply tells us that the connection is back.
      _relayMissingSince = null
      // Replay drains on epoch_ready, before the connected status arrives.
      if (msg.type === 'hello') _finalPositions = msg.finalPositions === 1
      if (msg.type === 'transcript') {
        if ('finalizedPcmBytes' in msg) _finalPositions = true
        else if (msg.is_final && _finalPositions == null) _finalPositions = false
      }
      if (msg.type === 'hello' && msg.recordingTranscript === 1) _timedAudioSupported = true
      if (msg.type === 'hello' && msg.participantTranscripts === 1) {
        _participantTranscriptsSupported = true
        _collaboratorTranscriptCapture?.reconcile()
      }
      if (msg.type === 'status' && msg.status === 'connected') {
        _timedAudioSupported = msg.recordingTranscript === 1
        _participantTranscriptsSupported = msg.participantTranscripts === 1
        _collaboratorTranscriptCapture?.reconcile()
      }
      // Remote LiveKit collaborator transcripts belong ONLY to recording
      // transcripts and transcript documents — never to local chat dictation.
      if (msg.type === 'participant_transcript') {
        const participantId = typeof msg.participantId === 'string' && msg.participantId.trim() ? msg.participantId.trim() : ''
        const participantName = typeof msg.participantName === 'string' && msg.participantName.trim()
          ? msg.participantName.trim()
          : (participantId || 'Collaborator')
        if (_recordingTranscripts.size && Array.isArray(msg.words)) {
          const attributedWords = msg.words.map(word => ({
            ...word,
            participantId: word.participantId || participantId,
            participantName: word.participantName || participantName,
          }))
          for (const sink of _recordingTranscripts) sink.result({ final: !!msg.is_final, words: attributedWords })
        }
        if (msg.is_final && msg.text && shouldAttributeRecordingSpeakers()) {
          transcribe(postProcessTranscript(msg.text), participantName)
        }
        if (_documentRecording && msg.is_final && msg.text) {
          const line = formatAttributedTranscriptLine(postProcessTranscript(msg.text), participantName)
          if (line) _documentRecording.append(line)
        }
        return
      }
      if (msg.type === 'participant_error') {
        vlog('collaborator transcript error; keeping local transcript active', {
          participantId: msg.participantId || null,
          error: msg.error || null,
        })
        return
      }
      if (msg.type === 'transcript' && msg.text && _recordingTranscripts.size) {
        if (!Array.isArray(msg.words)) {
          recordingTranscriptError('This voice bridge cannot attach speech timing to a sticky yet.')
        } else {
          const attributeLocal = shouldAttributeRecordingSpeakers()
          const localSpeaker = attributeLocal ? localSpeakerIdentity() : null
          const words = localSpeaker
            ? msg.words.map(word => ({ ...word, ...localSpeaker }))
            : msg.words
          for (const sink of _recordingTranscripts) sink.result({ final: !!msg.is_final, words })
        }
        // A sticky that opened the microphone stores only timed finals. A
        // sticky observing dictation shares the composer's interim text.
        if (_transcriptOnly) {
          if (msg.is_final && msg.words?.length && Number.isSafeInteger(msg.answeredPcmBytes)
              && _deepgramRecoveringEpoch !== msg.epoch) noteAnsweredPcm(msg.answeredPcmBytes)
          return
        }
      }
      if (msg.type === 'epoch_error' || msg.type === 'epoch_loss' || (msg.type === 'status' && msg.status === 'error')) {
        recordingTranscriptError('The voice service interrupted transcription; the recording is still available.')
      }
    }

    if (msg.type === 'proxy_status') {
      if (relay !== _deepgramWs) return
      _lastProxyTelemetry = { ...(msg.proxy || {}), receivedAt: Date.now() }
      // One stored session had no durable proxy records, even though live-perf
      // ordinarily persists this snapshot. Logging receipt directly separates a
      // missing sampler record from a missing proxy_status message. The relay
      // reports only while it is BUFFERING (before upstream opens) and once on
      // flush, so these are connect-window numbers, not steady state.
      const proxy = msg.proxy || {}
      // The buffering path can fire per audio frame (~50/s); the flush report is
      // one-shot and carries what the connect window actually cost.
      if (proxy.upstreamReadyState === 1) vlog('proxy status', proxy)
      else vdiscard('proxy-status', 'proxy status', proxy)
      return
    }

    if (msg.type === 'bridge_telemetry') {
      if (relay !== _deepgramWs) return
      _lastBridgeTelemetry = { ...(msg.bridge || {}), receivedAt: Date.now() }
      noteBridgeTelemetry(_lastBridgeTelemetry)
      return
    }

    if (msg.type === 'finalized') {
      if (relay === _deepgramWs && msg.epoch === _speechEpoch && _deepgramRecoveringEpoch !== msg.epoch && Number.isSafeInteger(msg.finalizedPcmBytes)) {
        _finalPositions = true
        _finalizedBytes = Math.max(_finalizedBytes, msg.finalizedPcmBytes)
        finalForPendingVoiceSend(msg)
      }
      return
    }
    if (msg.type === 'transcript' && relay === _deepgramWs) {
      // From the session that was just lost. Its sound is already going again.
      if (_deepgramRecoveringEpoch === msg.epoch) {
        vlog('DROPPED transcript (from a lost session)', { text: vtail(msg.text, 60) })
        return
      }
      if (msg.text) noteAnsweredPcm(msg.answeredPcmBytes)
      if (!msg.is_final && _pendingVoiceSend?.settleTimer) {
        clearTimeout(_pendingVoiceSend.settleTimer)
        _pendingVoiceSend.settleTimer = null
      }
      if (msg.is_final && msg.epoch === _speechEpoch && Number.isSafeInteger(msg.finalizedPcmBytes)) {
        _finalizedBytes = Math.max(_finalizedBytes, msg.finalizedPcmBytes)
      }
    }

    if (msg.type === 'epoch_ready') {
      if (relay !== _deepgramWs || msg.epoch !== _speechEpoch) return
      // A second one for the same epoch: the bridge has a new Deepgram session.
      if (_deepgramReadyEpoch === msg.epoch) keepWordsWithNoFinalComing('new recognizer session')
      _deepgramRecoveringEpoch = null
      _deepgramReadyEpoch = msg.epoch
      _deepgramPcmPaused = false
      _deepgramRecognizerStatus = 'connected'
      _deepgramRecognizerRelay = relay
      hideDontSpeak()
      showRecordingHud()
      flushDeepgramAudioBacklog()
      return
    }

    if (msg.type === 'epoch_loss' || msg.type === 'epoch_error') {
      if (relay !== _deepgramWs) return
      if (msg.type === 'epoch_loss' && msg.epoch !== _speechEpoch) {
        showDontSpeak('speech lost before send')
        return
      }
      if (msg.epoch !== _speechEpoch) return
      _deepgramPcmPaused = true
      _deepgramRecoveringEpoch = msg.epoch
      _deepgramRecognizerStatus = 'error'
      _deepgramRecognizerRelay = relay
      showDontSpeak(msg.type === 'epoch_loss' ? 'speech lost; recognizer recovering' : 'recognizer unavailable; recovering')
      if (msg.type === 'epoch_loss') {
        voiceConnectionLost('the bridge lost speech')
        try {
          relay.send(JSON.stringify({ ...JSON.parse(dgStartMsg()), epoch: msg.epoch }))
        } catch (err) {
          // Best effort: if this send fails the relay is closing, and its close starts a fresh epoch.
          console.warn('voice: same-epoch recovery start failed', err)
        }
      }
      return
    }

    // THE CARRIED TAIL. The bridge deliberately stamps results describing audio he spoke
    // BEFORE a send with the epoch he was on BEFORE it (`carriedEpoch`,
    // deepgram-sdk-bridge.mjs:advanceEpochOnLiveSocket). Its comment states the intent
    // plainly: the tail "is already handled, content-first, on the client: after a send
    // it holds _dgIgnoredSubmittedText and drops any result matching the text it just
    // sent, releasing on the first result that doesn't match."
    //
    // That content guard never gets to run. This epoch check sits above it and
    // discards the carried result first — so the two halves of one design disagree, and
    // the words spoken just before the send are destroyed. A final once came back
    // stamped epoch 93 while the client was on 94, was dropped here, and was missing
    // from the message that was sent.
    //
    // So: at the send boundary only, let a final from the immediately-preceding epoch
    // reach the guard that was designed to judge it. The guard is content-based — it
    // drops anything matching what was just sent and releases on genuinely new words —
    // so a duplicate tail still cannot leak, and only words that were never delivered
    // survive. `_dgIgnoreUntilUtteranceEnd` is set only by a send, which confines this
    // to exactly the moment the bridge carries the epoch; any other reason for an epoch
    // change (target switch, stop) leaves it false and old results stay stale.
    //
    // NOT keyed on `from_finalize`, deliberately: the bridge comment records only 22 of
    // those in an entire log against ordinary is_final crossings being the common case,
    // so keying on it would fix the observed instance and miss the general one.
    const isCarriedTail = msg.type === 'transcript' && !!msg.text && !!msg.is_final &&
      _dgIgnoreUntilUtteranceEnd && msg.epoch === _speechEpoch - 1 && !!_dgIgnoredSubmittedText
    if (isCarriedTail) {
      vlog('carried tail accepted (previous epoch, send boundary)', {
        msgEpoch: msg.epoch, speechEpoch: _speechEpoch,
        fromFinalize: !!msg.from_finalize, text: vtail(msg.text, 60),
      })
      msg.saidAfterSent = !_sentBeforeFinal
    }
    if (!isCarriedTail &&
        (msg.type === 'transcript' || msg.type === 'speech_started' || msg.type === 'utterance_end') && msg.epoch !== _speechEpoch) {
      // Speech dies here with no trace. Recording it is the whole point: an epoch
      // mismatch on a *transcript* means words came back and were thrown away.
      if (msg.type === 'transcript' && msg.text && msg.is_final && deliverWordsLeftBehind(msg)) {
        if (_pendingVoiceSend?.stop && _pendingVoiceSend.epoch === msg.epoch) finalForPendingVoiceSend(msg)
        return
      }
      if (msg.type === 'transcript' && msg.text) {
        // WAS ANYTHING ACTUALLY LOST? A dropped final is only a spec violation if those
        // words never reached him. The obvious check — is the text already in `_left` —
        // is useless here: the epoch only advances via afterSend(), which has already
        // cleared _left/_interim/_right by the time this stale transcript arrives, so
        // _left is always empty at this point and would always read "lost".
        //
        // `_dgIgnoredSubmittedText` is the normalized text of the message that was just
        // sent, which is the thing to compare against: if the dropped words are inside
        // it, they reached him and nothing was lost. Null when the epoch moved for a
        // reason other than a send (target switch, stop) — reported as unknown rather
        // than guessed either way.
        const droppedNorm = normalizeDeepgramText(msg.text)
        const submitted = _dgIgnoredSubmittedText
        const alreadySent = submitted && droppedNorm ? submitted.includes(droppedNorm) : null
        const record = {
          msgEpoch: msg.epoch,
          speechEpoch: _speechEpoch,
          final: !!msg.is_final,
          text: msg.text.slice(0, 60),
          alreadySent,
          lost: alreadySent === false,
          submittedTail: vtail(submitted),
        }
        // Finals are never rate-limited. They are rare (4 in 11 minutes observed) and
        // each one is a candidate spec violation, so losing one to a throttle would
        // defeat the instrument — the earlier shared key already suppressed one and we
        // cannot tell whether it was a final. Interims are high-volume and repeat
        // themselves, so they keep the limiter.
        if (msg.is_final) vlog('DROPPED transcript (epoch mismatch)', record)
        if (msg.is_final && record.lost) noteLostSpeech(Math.max(1, msg.text.split(/\s+/).length / 2.5), `"${msg.text.slice(0, 40)}" arrived after the message changed`)
        else vdiscard('epoch-mismatch-interim', 'DROPPED transcript (epoch mismatch)', record)
      }
      // utterance_end is a RELEASE SIGNAL, not a notification — it is one of only two
      // things that clear _dgIgnoreUntilUtteranceEnd, and while that guard is armed
      // every transcript overlapping the submitted text is dropped. The bridge stamps
      // it with activeEpoch at emit time, and the client arms the guard right AFTER
      // advancing the epoch, so a UtteranceEnd that races the epoch bump lands here
      // and strands the guard. Log it separately: losing this is not the same event as
      // losing a transcript, and it has to be greppable on its own.
      if (msg.type === 'utterance_end') {
        vdiscard('epoch-mismatch-utterance-end', 'DROPPED utterance_end (epoch mismatch) — guard may be stranded', {
          msgEpoch: msg.epoch, speechEpoch: _speechEpoch, guardArmed: _dgIgnoreUntilUtteranceEnd,
        })
      }
      // The last silent return in this block. `speech_started` is not a notification
      // either: its handler resets _lastResultTime and clears the final-dedup state, so
      // dropping it means the client never learns he began speaking — the liveness word
      // keeps ageing and the next final can be mistaken for a duplicate. It is also the
      // only one of the three whose loss is invisible in the existing analysis: a stall
      // run is DEFINED by lastResultMs climbing, and a processed speech_started resets
      // that clock, so a dropped one cannot be distinguished from one that never came.
      if (msg.type === 'speech_started') {
        vdiscard('epoch-mismatch-speech-started', 'DROPPED speech_started (epoch mismatch)', {
          msgEpoch: msg.epoch, speechEpoch: _speechEpoch,
        })
      }
      return
    }

    if (msg.type === 'status') {
      console.log('voice: deepgram status:', msg.status)
      if (relay !== _deepgramWs || !_deepgramRelayConnected) return
      if (msg.epoch !== _speechEpoch) return
      if (msg.status !== 'connected' && msg.status !== 'idle' && msg.status !== 'error') return
      if (msg.status === 'connected' && _deepgramReadyEpoch !== _speechEpoch) return
      _deepgramRecognizerStatus = msg.status
      _deepgramRecognizerRelay = relay
      // The bridge goes idle only after its own no-speech cutoff, so no text is owed
      // for what it heard before. Noise sets off speech_started with no words and no
      // utterance_end, and "waiting" otherwise ran on for minutes.
      if (msg.status === 'idle') _speechHeardAt = null
      if (msg.status === 'connected') {
        hideDontSpeak()
      } else {
        showDontSpeak(msg.status === 'idle' ? 'paused; speak to resume' : 'recognizer unavailable; recovering')
      }
      _voiceHealthLabel = deepgramHealthLabel()
      showRecordingHud()
      return
    }

    if (msg.type === 'speech_started') {
      _lastResultTime = Date.now()
      dotAudioFlowing()
      // He is audibly talking again, so nothing arriving from here on is the
      // tail of the message he already sent. This is the same content boundary
      // the bridge uses to release its own carry (deepgram-sdk-bridge.mjs:533),
      // and releasing on it is what keeps a later "bro" — a whole utterance
      // that happens to be a suffix of the last one — from being swallowed.
      releaseSubmittedCarry('speech started')
      vlog('speech started')
      _speechHeardAt ??= Date.now()
      return
    }

    if (msg.type === 'utterance_end') {
      _speechHeardAt = null
      _dgIgnoreUntilUtteranceEnd = false
      _dgIgnoredSubmittedText = null
      // THE CARRY IS DELIBERATELY NOT RELEASED HERE, and this line was once a
      // bug on every send. The bridge releases its OWN carry on this very signal
      // and forwards this message in the same breath
      // (deepgram-sdk-bridge.mjs:546), which means the pre-send tail that
      // follows is stamped with the CURRENT epoch and sails past the epoch check
      // above. This branch used to disarm, in the same instant, the only filter
      // left that could recognise it — so the tail landed in a composer that had
      // just been emptied, and had to be deleted by hand.
      //
      // Bounded by `speech_started` above and by DG_CARRY_WINDOW_MS at the
      // trim site, so it cannot become the unbounded carry that ate the send
      // word.
      _dgLastFinalNorm = ''
      _dgLastFinalAt = 0
      return
    }

    if (msg.type !== 'transcript' || !msg.text) return

    // A repeated phrase can be new speech. Only compare text when the
    // recording position cannot distinguish it from the submitted tail.
    if ((_dgIgnoreUntilUtteranceEnd || _dgCarriedSubmittedText) && _submittedBytes > 0 &&
        (msg.answeredPcmBytes ?? msg.finalizedPcmBytes) > _submittedBytes) {
      _dgIgnoreUntilUtteranceEnd = false
      _dgIgnoredSubmittedText = null
      msg.saidAfterSent = true
      releaseSubmittedCarry('later audio')
    }
    if (_dgIgnoreUntilUtteranceEnd) {
      const trimmed = trimSubmittedSpeech(msg, _dgIgnoredSubmittedText)
      if (trimmed.droppedWords > 0) {
        if (!trimmed.text) {
          vlog('DROPPED transcript (submitted prefix consumed full carried result)', {
            final: !!msg.is_final,
            droppedWords: trimmed.droppedWords,
            text: msg.text.slice(0, 60),
          })
          return
        }
        vlog('trimmed submitted prefix from carried transcript', {
          final: !!msg.is_final,
          droppedWords: trimmed.droppedWords,
          original: msg.text.slice(0, 60),
          trimmed: trimmed.text.slice(0, 60),
        })
        msg.text = trimmed.text
      }
      vlog('released utterance-end guard on fresh transcript', { final: !!msg.is_final, text: msg.text.slice(0, 30) })
      _dgIgnoreUntilUtteranceEnd = false
      _dgIgnoredSubmittedText = null
    }

    if (_dgCarriedSubmittedText && Date.now() - _dgCarriedSubmittedAt > DG_CARRY_WINDOW_MS) {
      releaseSubmittedCarry('carry window elapsed')
    }

    if (_dgCarriedSubmittedText) {
      const trimmed = trimSubmittedSpeech(msg, _dgCarriedSubmittedText)
      if (trimmed.droppedWords > 0) {
        if (!trimmed.text) {
          _voiceBoundaryTelemetry.contaminationDropped++
          vlog('DROPPED transcript (submitted message carryover)', {
            final: !!msg.is_final,
            droppedWords: trimmed.droppedWords,
            text: msg.text.slice(0, 60),
          })
          // LOUD, at warn, not vlog. This is the one operation in the voice path
          // that destroys words a person said, and it once destroyed the send word
          // until they noticed. vlog is gated below warn, so an unbounded carry
          // was invisible in client.log while it was happening; the only
          // instrument was the person. Anything that can take a person's voice has
          // to be greppable without them.
          console.warn('voice: dropped a whole transcript as submitted-tail carryover', {
            droppedWords: trimmed.droppedWords,
            sinceSendMs: Date.now() - _dgCarriedSubmittedAt,
            final: !!msg.is_final,
            text: msg.text.slice(0, 60),
          })
          // The tail is over once its own final has been consumed — the same
          // content boundary the bridge releases on. Keeping it armed past that
          // buys nothing and only widens the window in which a real utterance
          // can be mistaken for it. It also caps the blast radius: at most ONE
          // transcript per send can ever be swallowed here, where the 04:12
          // regression swallowed every later utterance that ended the same way.
          if (msg.is_final) releaseSubmittedCarry('carried tail consumed')
          return
        }
        _voiceBoundaryTelemetry.contaminationTrimmed++
        vlog('trimmed submitted message carryover from transcript', {
          final: !!msg.is_final,
          droppedWords: trimmed.droppedWords,
          original: msg.text.slice(0, 60),
          trimmed: trimmed.text.slice(0, 60),
        })
        msg.text = trimmed.text
        if (msg.is_final) releaseSubmittedCarry('carried tail consumed')
      }
    }

    markVoiceResult()
    if (msg.is_final && (_finalizedBytes >= _lastSpeechByte || msg.finalizedPcmBytes == null)) _soundMsSinceFinal = 0
    if (_nativeComposition) {
      const { results } = _nativeComposition
      if (results.length && !results.at(-1).is_final) results.pop()
      results.push(msg)
      return
    }
    if (_deferredTyping) {
      const { results } = _deferredTyping
      if (results.length && !results.at(-1).is_final) results.pop()
      results.push(msg)
      return
    }
    deliverDeepgramTranscript(msg)
  } catch (err) {
    if (msg !== undefined || !(err instanceof SyntaxError)) throw err
    noteVoiceEvent('Unreadable recognizer message')
    console.warn('voice: invalid JSON from the recognizer', err)
  }
}

function deliverDeepgramTranscript(msg) {
  try {
    if (_editCommittedPrefix && msg.epoch === _carriedSpeechEpoch) {
      const stripped = stripCommittedEchoPrefix(msg.text, _editCommittedPrefix)
      if (msg.is_final) _editCommittedPrefix = ''
      if (stripped === null) {
        vlog('DROPPED transcript (committed prefix already in composer before edit)', {
          final: !!msg.is_final,
          text: msg.text.slice(0, 60),
        })
        if (_state === 'speech' && _interim) {
          resetDeepgramTextState({ preserveSubmittedCarry: true })
          _interim = ''
          fillTextarea(_left + _right)
        }
        if (msg.is_final) finalForPendingVoiceSend(msg)
        return
      }
      if (stripped.dropped) {
        vlog('trimmed committed prefix before edit from carried transcript', {
          final: !!msg.is_final,
          droppedWords: stripped.dropped,
          original: msg.text.slice(0, 60),
          trimmed: stripped.text.slice(0, 60),
        })
        msg.text = stripped.text
      }
    }
    if (_editShownInterim && msg.epoch === _carriedSpeechEpoch) {
      const trimmed = trimShownInterimFromDeepgramText(msg.text, _editShownInterim)
      // A segment final can close only part of what was edited. Retain
      // the remaining words until the recognizer finishes that part too.
      if (msg.is_final) {
        _editShownInterim = trimmed.droppedWords && !trimmed.text
          ? normalizeDeepgramText(_editShownInterim).split(' ').slice(trimmed.droppedWords).join(' ')
          : ''
      }
      if (trimmed.droppedWords > 0) {
        vlog('trimmed interim already in the composer from carried transcript', {
          final: !!msg.is_final, droppedWords: trimmed.droppedWords,
          original: msg.text.slice(0, 60), trimmed: trimmed.text.slice(0, 60),
        })
        if (!trimmed.text) {
          // A revision can retract the entire continuation. Its earlier
          // partial is still replaceable, even when replacement is empty.
          if (_state === 'speech' && _interim) {
            resetDeepgramTextState({ preserveSubmittedCarry: true })
            _interim = ''
            fillTextarea(_left + _right)
          }
          if (msg.is_final) finalForPendingVoiceSend(msg)
          return
        }
        msg.text = trimmed.text
      }
    }

    dotAudioFlowing()

    // ASSEMBLY INSTRUMENT — every transcript, before any buffer is touched. `speech_final`
    // is RECORDED ONLY, never branched on: `is_final=true, speech_final=false` means the
    // segment closed but the utterance continues, and whether we are wrongly committing
    // those is one of the two hypotheses. Reading it here changes no behaviour.
    const _asmStateBefore = _state
    const _asmLeftBefore = _left || ''
    vlog('assembly: transcript in', {
      final: !!msg.is_final,
      speechFinal: !!msg.speech_final,
      fromFinalize: !!msg.from_finalize,
      text: vtail(msg.text, 60),
      state: _asmStateBefore,
      hasSeenInterim: _dgHasSeenInterim,
      leftTail: vtail(_asmLeftBefore),
      interimTail: vtail(_interim),
      valueMatchesComposition: _activeTextarea?.value === currentVoiceCompositionText(),
    })

    if (_state !== 'speech') {
      const sinceUserEdit = _lastUserEditAt ? Date.now() - _lastUserEditAt : Infinity
      // Words from the moment between Enter and the send, not in what was sent, are
      // the start of the next message.
      const carried = msg.epoch === _carriedSpeechEpoch || msg.saidAfterSent
      const answeringSend = _pendingVoiceSend?.firstEpoch === _speechEpoch
      if (!carried && !answeringSend && (msg.from_finalize || sinceUserEdit < DEEPGRAM_EDIT_SUPPRESS_MS)) {
        vlog('DROPPED transcript (user editing)', {
          final: !!msg.is_final,
          fromFinalize: !!msg.from_finalize,
          sinceUserEdit: Number.isFinite(sinceUserEdit) ? sinceUserEdit : null,
          text: msg.text.slice(0, 40),
        })
        if (msg.is_final) noteLostSpeech(spokenSeconds(msg.text), `"${msg.text.slice(0, 40)}" said while you were editing`)
        if (!msg.is_final) {
          advanceSpeechEpoch('interim while editing')
          resetDeepgramTextState({ preserveSubmittedCarry: true })
        }
        return
      }
      _state = 'speech'
      const ta = _documentRecording ? null : _activeTextarea
      const partition = partitionAtCursor(ta?.value, ta?.selectionStart, ta?.selectionEnd)
      const reclaimed = reclaimVoiceInterim(partition.left, _pendingVoiceInterim)
      _pendingVoiceInterim = ''
      _left = reclaimed.left
      _interim = partition.interim
      _right = partition.right
      beginVoiceSpan()
      _span.interimLen = reclaimed.staleLen
      resetDeepgramTextState({ preserveSubmittedCarry: true })
      // THE SUSPECTED DOUBLING ENGINE. _left is re-seeded from what is already on
      // screen — which includes the interim words just displayed — and a final carrying
      // those same words is about to be appended to it. If `absorbedTail` ends with the
      // words in the incoming text, the next append duplicates them. rightLen is THE
      // corrupting precondition and it was the one thing this record did not say. Voice
      // re-partitions at the caret, so a caret that is not at the end leaves text to
      // its right and the next insert lands in front of that text rather than after it.
      // This once partitioned 313 characters into left=290 and right=23, and "server."
      // was inserted at 290 — a splice that reads back as cascading garbage. rightLen
      // === 0 is the ordinary case and says nothing.
      vlog('assembly: re-partitioned from textarea', {
        stateWas: _asmStateBefore,
        absorbedTail: vtail(_left),
        rightLen: (_right || '').length,
        reclaimedInterim: reclaimed.staleLen,
        incoming: vtail(msg.text, 60),
        final: !!msg.is_final,
      })
    }

    let text = msg.text

    // ⚠️ OPEN BUG LIVES HERE — read before patching. A segment repeats INSIDE one
    // message.
    //
    // We commit on `is_final` alone. Deepgram also sends `speech_final`, and
    // `is_final=true, speech_final=false` means "this segment is closed, the utterance
    // continues" — a mid-sentence commit, not the end of what the person is saying. A
    // segment-final is committed exactly like a sentence-final. `speech_final` decides
    // only two things after the commit: whether the rest of the interim already on screen
    // stays there, and whether a send waiting on this utterance fires. Preserved
    // specimen: bridge log, all at epoch=27.
    //
    // NOT the epoch carry — every line of the specimen is the same epoch, no advance —
    // and not new: this path is unchanged, it was just masked by the louder cross-message
    // leak until that was fixed.
    //
    // THE OBVIOUS FIX IS WRONG. "The final appends while the interim is still displayed"
    // is the natural reading and it does NOT reproduce the doubling: the branch below
    // appends to _left, then resetDeepgramTextState({preserveLastFinal:true}) clears
    // _deepgramInterim, _dgHasSeenInterim, _dgTrickleWords and _dgTrickleShown, and
    // `_interim = ''` follows. Walked by hand, the specimen yields ONE copy plus the
    // "So so" stutter — not two. Patch that story and the bug survives with a fix in
    // front of it.
    //
    // Leading unconfirmed hypothesis: a feedback loop through the textarea, not the
    // buffers. The interim path calls fillTextarea(), whose `input` listener runs
    // enterEdit() and re-partitions the field's current contents back into _left/_right,
    // guarded by `_filling`. A write reaching fillTextarea without that guard would
    // absorb the displayed interim into _left, and the arriving final would then append
    // the same words again — which matches the shape and explains why the buffer
    // arithmetic looks correct. UNVERIFIED.
    //
    // REPRODUCE THE DOUBLING BEFORE CHANGING A LINE.
    if (msg.is_final) {
      // Final result — append to committed text, clear interim
      _dgTrickleFlush()
      const prevDeepgramInterim = _deepgramInterim
      const prevTrickleShown = _dgTrickleShown
      const rawFinalNorm = normalizeDeepgramText(postProcessTranscript(text))
      if (_dgFinalEchoPrefixNorm) {
        const stripped = stripCommittedEchoPrefix(text, _dgFinalEchoPrefixNorm)
        if (stripped === null) {
          vlog('DROPPED transcript (final restates committed final)', { text: text.slice(0, 40) })
          _dgLastFinalNorm = rawFinalNorm || _dgLastFinalNorm
          _dgLastFinalAt = Date.now()
          resetDeepgramTextState({ preserveLastFinal: true, preserveSubmittedCarry: true })
          if (_interim) {
            _interim = ''
            fillTextarea(_left + _right)
          }
          finalForPendingVoiceSend(msg)
          return
        }
        if (stripped.dropped) {
          vlog('trimmed committed final echo from final', {
            droppedWords: stripped.dropped,
            original: text.slice(0, 60),
            trimmed: stripped.text.slice(0, 60),
          })
          text = stripped.text
        }
      }
      const processed = postProcessTranscript(text)
      const normalizedFinal = normalizeDeepgramText(processed)
      if (normalizedFinal && normalizedFinal === _dgLastFinalNorm && !_dgHasSeenInterim) {
        vlog('DROPPED transcript (duplicate final)', { text: text.slice(0, 30) })
        return
      }
      // ASSEMBLY INSTRUMENT — the append itself. `duplicateAppend` is the whole
      // question: it is true when _left ALREADY ends with the words we are about to
      // add, which is duplication happening at this line rather than anywhere else.
      // Computed on normalized text so punctuation and spacing can't hide it.
      const _asmLeftNorm = normalizeDeepgramText(_left || '')
      const _asmDuplicate = !!normalizedFinal && !!_asmLeftNorm && _asmLeftNorm.endsWith(normalizedFinal)
      if (isPriorFinalSuffixEcho(_dgLastFinalNorm, normalizedFinal, _dgHasSeenInterim)) {
        vlog('DROPPED transcript (committed final echo)', {
          text: text.slice(0, 60),
          leftTailBefore: vtail(_left),
          speechFinal: !!msg.speech_final,
        })
        return
      }
      vlog(_asmDuplicate ? 'assembly: DUPLICATE APPEND' : 'assembly: append final', {
        duplicateAppend: _asmDuplicate,
        stateAtEntry: _asmStateBefore,
        repartitioned: _asmStateBefore !== 'speech',
        speechFinal: !!msg.speech_final,
        appending: vtail(processed, 60),
        leftTailBefore: vtail(_left),
      })
      if (_asmDuplicate) {
        _dgLastFinalNorm = rawFinalNorm || normalizedFinal
        _dgFinalEchoPrefixNorm = rawFinalNorm || normalizedFinal
        _dgLastFinalAt = Date.now()
        resetDeepgramTextState({ preserveLastFinal: true, preserveSubmittedCarry: true })
        if (_interim) {
          _interim = ''
          fillTextarea(_left + _right)
        }
        finalForPendingVoiceSend(msg)
        return
      }
      transcribe(processed)
      _left += (_left.length && !_left.endsWith(' ') ? ' ' : '') + processed
      recordLocalSpeech(processed)
      _sentBeforeFinal = false
      _dgLastFinalNorm = normalizedFinal
      _dgFinalEchoPrefixNorm = rawFinalNorm || normalizedFinal
      _dgLastFinalAt = Date.now()
      // A segment final (is_final without speech_final) can close only the first part
      // of what the interim already showed: interim "like, abstract some of these
      // things", final "like, abstract". The rest is still his utterance in flight and
      // is already on screen; clearing it made those words vanish until Deepgram sent
      // them again, and a send in that window went without them. Keep the remainder
      // as the interim, as far as it had been shown.
      // Compared with the final as appended (`normalizedFinal`, after any restated
      // earlier final was trimmed from it), because the interim was trimmed the same
      // way: after "Alpha" is committed, the interim is held as "beta gamma" while the
      // cumulative segment final arrives as "Alpha beta".
      const continuation = !msg.speech_final && prevDeepgramInterim
        ? stripCommittedEchoPrefix(prevDeepgramInterim, normalizedFinal)
        : null
      resetDeepgramTextState({ preserveLastFinal: true, preserveSubmittedCarry: true })
      if (continuation?.dropped > 0) {
        _deepgramInterim = continuation.text
        _dgHasSeenInterim = true
        _dgTrickleWords = continuation.text.split(/\s+/).filter(Boolean)
        _dgTrickleShown = _pendingVoiceSend
          ? _dgTrickleWords.length
          : Math.min(_dgTrickleWords.length, Math.max(0, prevTrickleShown - continuation.dropped))
        _interim = postProcessTranscript(_dgTrickleWords.slice(0, _dgTrickleShown).join(' '))
        if (_dgTrickleShown < _dgTrickleWords.length && !_dgTrickleTimer) {
          _dgTrickleEpoch = _speechEpoch
          scheduleDgTrickle(_speechEpoch)
        }
      } else {
        _interim = ''
      }
    } else {
      // Interim — trickle new words in one at a time, smoothed
      const normalizedInterim = normalizeDeepgramText(postProcessTranscript(text))
      const sinceLastFinal = _dgLastFinalAt ? Date.now() - _dgLastFinalAt : Infinity
      if (normalizedInterim && normalizedInterim === _dgLastFinalNorm && sinceLastFinal <= DEEPGRAM_REPEAT_ECHO_WINDOW_MS) {
        vlog('DROPPED transcript (duplicate interim)', { text: text.slice(0, 30), sinceLastFinal })
        return
      }
      // A continuing interim restates the committed final and adds to it. Keep the
      // addition, drop the restatement — the whole-message equality check above only
      // catches the case where the speaker stopped exactly at the segment boundary.
      //
      // Deliberately NOT bounded by DEEPGRAM_REPEAT_ECHO_WINDOW_MS. In the 02:42:31
      // specimen the restating interims land 0.9s and 1.9s after the final, so a 1.2s
      // window fixes the first and lets the second duplicate again. The bound is
      // structural instead: the prefix is dropped the moment an interim stops
      // restating it, and replaced whenever the next final commits.
      if (_dgFinalEchoPrefixNorm) {
        const stripped = stripCommittedEchoPrefix(text, _dgFinalEchoPrefixNorm)
        if (stripped === null) {
          vlog('DROPPED transcript (interim restates committed final)', { text: text.slice(0, 40), sinceLastFinal })
          return
        }
        if (stripped.dropped) {
          vlog('trimmed committed final echo from interim', {
            droppedWords: stripped.dropped,
            original: text.slice(0, 60),
            trimmed: stripped.text.slice(0, 60),
          })
          text = stripped.text
        }
      }
      _deepgramInterim = text
      _dgHasSeenInterim = true   // saw an interim → finals for this utterance are valid
      _dgLastFinalNorm = ''
      const newWords = text.split(/\s+/).filter(Boolean)
      const prevLen = _dgTrickleWords.length
      _dgTrickleWords = newWords
      if (_dgTrickleShown > newWords.length) _dgTrickleShown = newWords.length
      const pending = newWords.length - _dgTrickleShown
      if (pending > 0 && newWords.length > prevLen && _dgTrickleShown >= prevLen) {
        if (_documentRecording) {
          _dgTrickleShown = newWords.length
          _interim = postProcessTranscript(newWords.join(' '))
        } else {
          // Spread burst over ~200ms so pace feels even (min 30ms, max 90ms per word)
          _dgTrickleDelay = Math.max(30, Math.min(90, Math.round(200 / pending)))
          // Show first new word immediately for responsiveness
          _dgTrickleShown++
          _interim = postProcessTranscript(newWords.slice(0, _dgTrickleShown).join(' '))
          const display = _left + (_interim ? ' ' + _interim : '') + _right
          fillTextarea(display)
          if (_dgTrickleShown < newWords.length && !_dgTrickleTimer) {
            _dgTrickleEpoch = _speechEpoch
            scheduleDgTrickle(_speechEpoch)
          }
        }
      } else {
        _interim = postProcessTranscript(newWords.slice(0, _dgTrickleShown).join(' '))
      }
    }

    if (_documentRecording) return

    if (_accumulator?.highlight || _accumulator?.onSend) {
      if (_accumulator.onSend && msg.is_final && !_pendingVoiceSend && handleSendMagicWord(_left.trim())) return
      fillTextarea(_left + deepgramInterimSeparator(_left, _interim) + _interim)
      if (msg.is_final) finalForPendingVoiceSend(msg)
      return
    }
    const leftTrimmed = (_left + (_deepgramInterim ? ' ' + postProcessTranscript(_deepgramInterim) : '')).trim()

    // Both branches below retarget or submit, and an Enter already waiting on this final
    // owns the submit. Standing down for this one cycle lets it complete against the
    // composer it was armed on; the switch or the send word takes effect on the next
    // result. Letting either run instead means two submits (the branch, then the pending
    // backstop) or a submit into a textarea that is no longer the one he pressed Enter in.
    const deferToPendingSend = !!_pendingVoiceSend

    // Voice-switch
    const switchMatch = deferToPendingSend ? null : leftTrimmed.match(/(right|write|great|left|next|other)\s+chat\s*[.!,]?\s*$/i)
    if (switchMatch) {
      const textareas = [...document.querySelectorAll('.fleet-chat-shape textarea')]
        .filter(ta => ta.offsetHeight > 0)
        .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)
      const target = textareas.find(ta => ta !== _activeTextarea) || textareas[0]
      if (target) {
        target.focus()
        showHud('→ other chat', '#9370db')
        fadeHud(1500)
        _state = 'edit'
        advanceSpeechEpoch('switch-chat command')
        _left = _interim = _right = ''
        _span = null
        resetDeepgramTextState()
        setTimeout(() => { if (_recording) showRecordingHud() }, 1600)
        return
      }
    }

    // Voice-send: only final Deepgram results may submit. Interim "send" text
    // is displayed but never fires, so the following final cannot double-send.
    if (msg.is_final && !deferToPendingSend && handleSendMagicWord(leftTrimmed)) return

    // Display: committed text + space + interim
    const display = _left + (_interim ? ' ' + _interim : '') + _right
    fillTextarea(display)

    // The wait ends HERE and not a line earlier: `submit` reads the textarea, so the
    // revision has to be in the field before it runs or the send carries the interim
    // again and the whole mechanism is decorative.
    //
    if (msg.is_final) finalForPendingVoiceSend(msg)
  } catch (err) {
    console.warn('voice: deepgram message error', err)
  }
}

function deepgramRelayAuthorityIsCurrent(generation) {
  return generation === _deepgramRelayGeneration && _recording && _backend === 'deepgram'
}

function invalidateDeepgramRelayAuthority() {
  _deepgramRelayGeneration++
  clearDeepgramConnectDeadline()
  if (_deepgramReconnectTimer !== null) {
    clearTimeout(_deepgramReconnectTimer)
    _deepgramReconnectTimer = null
  }
}

function clearDeepgramConnectDeadline(relay) {
  if (!_deepgramConnectDeadline || (relay && _deepgramConnectDeadline.relay !== relay)) return
  clearTimeout(_deepgramConnectDeadline.timer)
  _deepgramConnectDeadline = null
}

function scheduleDeepgramReconnect(generation) {
  if (_deepgramReconnectTimer !== null || !deepgramRelayAuthorityIsCurrent(generation)) return
  const timer = setTimeout(() => {
    if (_deepgramReconnectTimer !== timer) return
    _deepgramReconnectTimer = null
    if (!deepgramRelayAuthorityIsCurrent(generation)) return
    connectDeepgramBridge(generation)
  }, 1000)
  _deepgramReconnectTimer = timer
}

function connectDeepgramBridge(generation) {
  if (!deepgramRelayAuthorityIsCurrent(generation)) return
  // CONNECTING counts as in-progress, not as absent. This used to test OPEN only, so a
  // second caller arriving during the handshake fell through to the teardown below and
  // closed the socket mid-connect; its onopen then lost the `_deepgramWs !== relay` check
  // and closed again. That is the connect/disconnect/connect pair in the bridge log —
  // every voice session started by burning one dead connection, and when the two callers
  // kept racing it churned. Three callers can land here while a connect is in flight:
  // startRecording, the 1s reconnect timer, and visibilitychange (which tests
  // _deepgramRelayConnected — set only in onopen, so an in-flight socket reads as absent).
  if (_deepgramWs && (_deepgramWs.readyState === WebSocket.CONNECTING ||
                      _deepgramWs.readyState === WebSocket.OPEN)) return
  if (_deepgramWs) {
    clearDeepgramConnectDeadline(_deepgramWs)
    _deepgramWs.onclose = null
    _bridgeTransitions.closed({ intentional: true, cause: 'replaced-stale-socket', codeAvailable: false, readyState: _deepgramWs.readyState })
    _voiceTransitions.record('bridge', 'replaced')
    try { _deepgramWs.close() } catch {}
    _deepgramWs = null
    voiceConnectionLost('voice socket replaced')
  }
  try {
    _voiceHealthLabel = 'holding speech; not sending'
    if (_recording) showRecordingHud()
    const bridgeUrl = deepgramBridgeUrl()
    const relay = new WebSocket(bridgeUrl)
    // The origin identifies the failing route without logging auth query params.
    vlog('bridge WS connecting', { origin: new URL(bridgeUrl).origin, timeoutMs: DEEPGRAM_CONNECT_TIMEOUT_MS })
    _timedAudioSupported = false
    resetPcmPosition()
    _deepgramWs = relay
    if (_pendingVoiceSend && _pendingVoiceSend.epoch === _speechEpoch) {
      // The new bridge socket starts its PCM clock at 0; never compare old
      // socket byte offsets against the replacement connection.
      _pendingVoiceSend.relay = relay
      _pendingVoiceSend.through = 0
    }
    const timer = setTimeout(() => {
      if (_deepgramConnectDeadline?.timer !== timer || _deepgramWs !== relay ||
          !deepgramRelayAuthorityIsCurrent(generation)) return
      clearDeepgramConnectDeadline(relay)
      if (relay.readyState === WebSocket.OPEN) return
      // Retire before close: a stalled handshake need not emit onclose promptly.
      // Keep the mic and PCM backlog alive for the replacement connection.
      _deepgramWs = null
      _deepgramRelayConnected = false
      _relayMissingSince ??= attemptStartedAt
      relay.onclose = null
      _bridgeTransitions.closed({ cause: 'handshake-timeout', codeAvailable: false })
      _voiceTransitions.record('bridge', 'handshake-timeout')
      try { relay.close() } catch {}
      vlog('bridge WS handshake timed out', { timeoutMs: DEEPGRAM_CONNECT_TIMEOUT_MS, ageMs: Date.now() - attemptStartedAt })
      showDontSpeak('holding speech; not sending')
      scheduleDeepgramReconnect(generation)
    }, DEEPGRAM_CONNECT_TIMEOUT_MS)
    _deepgramConnectDeadline = { relay, timer }
    // When this attempt started, so a close can say whether it ever opened and
    // how long it waited. Without it the log shows 41 identical closes.
    const attemptStartedAt = Date.now()
    let openedAt = null
    relay.onopen = () => {
      clearDeepgramConnectDeadline(relay)
      openedAt = Date.now()
      if (_deepgramWs !== relay || !deepgramRelayAuthorityIsCurrent(generation)) {
        if (_deepgramWs === relay) {
          _bridgeTransitions.closed({ intentional: true, cause: 'superseded-on-open', codeAvailable: false })
          _voiceTransitions.record('bridge', 'superseded')
          _deepgramWs = null
        }
        relay.onclose = null
        relay.close()
        return
      }
      _bridgeTransitions.opened({ handshakeMs: openedAt - attemptStartedAt })
      _voiceTransitions.record('bridge', 'open')
      _deepgramRelayConnected = true
      _voiceHealthLabel = deepgramHealthLabel()
      showRecordingHud()
      vlog('bridge WS open', { handshakeMs: openedAt - attemptStartedAt })
      _dgUpstreamPaused = false   // fresh bridge session starts streaming
      relay.send(JSON.stringify({ type: 'speech_epoch', epoch: _speechEpoch }))
      relay.send(dgStartMsg())
    }
    relay.onmessage = (event) => onDeepgramMessage(event, relay)
    relay.onclose = (event) => {
      clearDeepgramConnectDeadline(relay)
      if (_deepgramWs !== relay) return
      _bridgeTransitions.closed({ code: event?.code, reason: event?.reason, wasClean: event?.wasClean, everOpened: openedAt !== null })
      _voiceTransitions.record('bridge', 'close')
      _bridgeClosedAt = Date.now()
      _relayMissingSince ??= _bridgeClosedAt
      _bridgeCloseCode = typeof event?.code === 'number' ? event.code : null
      noteVoiceEvent(`voice socket closed${_bridgeCloseCode != null ? ` (code ${_bridgeCloseCode})` : ''}`)
      _deepgramRelayConnected = false
      _deepgramWs = null
      voiceConnectionLost('voice socket closed')
      // The backlog survives the close and replays on the next epoch_ready.
      stopDeepgramBacklogDrain()
      recordingTranscriptError('The voice connection interrupted transcription; the recording is still available.')
      // WHICH KIND OF CLOSE. Every close logged `{recording}` and nothing else,
      // so a refused connection, an upstream drop after a working session and a
      // clean shutdown were one indistinguishable line -- 41 of them in about an
      // hour, with no way to tell them apart.
      //
      // `code` and `wasClean` are the browser's own verdict; `openedMs` says
      // whether the socket ever reached OPEN and for how long, and `ageMs` how
      // long the attempt lasted. A never-opened close after a long age is the
      // stalled handshake; a never-opened close in milliseconds is a refusal; an
      // opened-then-closed socket is the upstream going away. No `reason` text:
      // it is server-supplied free text and this log is not the place for it.
      vlog('bridge WS closed', {
        recording: _recording,
        code: typeof event?.code === 'number' ? event.code : null,
        wasClean: typeof event?.wasClean === 'boolean' ? event.wasClean : null,
        ageMs: Date.now() - attemptStartedAt,
        openedMs: openedAt === null ? null : Date.now() - openedAt,
        everOpened: openedAt !== null,
      })
      showDontSpeak('holding speech; not sending')
      if (deepgramRelayAuthorityIsCurrent(generation)) {
        vlog('bridge auto-reconnect in 1s')
        scheduleDeepgramReconnect(generation)
      }
    }
    relay.onerror = (err) => {
      vlog('bridge WS error', {
        message: err?.message || 'unknown',
        ageMs: Date.now() - attemptStartedAt,
        everOpened: openedAt !== null,
      })
    }
  } catch {
    clearDeepgramConnectDeadline(_deepgramWs)
    _deepgramWs = null
    scheduleDeepgramReconnect(generation)
  }
}

function disconnectDeepgramBridge() {
  invalidateDeepgramRelayAuthority()
  if (_collaboratorTranscriptCapture) {
    _collaboratorTranscriptCapture.stop()
    _collaboratorTranscriptCapture = null
  }
  stopDeepgramMic()
  if (_deepgramWs) {
    if (_deepgramRelayConnected) {
      try { _deepgramWs.send(JSON.stringify({ type: 'stop' })) } catch { /* socket may already be closing during disconnect */ }
    }
    _deepgramWs.onclose = null
    stopDeepgramBacklogDrain()
    _bridgeTransitions.closed({ intentional: true, cause: 'voice-stopped', codeAvailable: false })
    _deepgramWs.close()
    _deepgramWs = null
  }
  _deepgramRelayConnected = false
  _participantTranscriptsSupported = false
  if (!_recording) clearDeepgramAudioBacklog('bridge disconnected while stopped')
}

// What the audio heartbeat should do, decided ONLY from the AudioContext state.
// This is the root-cause rule for the intermittent cut-outs / false "stop talking"
// (see the long comment at the heartbeat call site): a 'running' (or unknown)
// context is alive — NEVER tear it down on a timing heuristic, because the
// teardown is itself what manufactures the cut-out. 'suspended' is repaired
// cheaply by resume(). A closed context warrants a rebuild. A rejected resume
// takes the failure path and waits for a recovery signal.
function micWatchdogAction(ctxState) {
  if (ctxState === 'suspended') return 'resume'
  if (ctxState === 'closed') return 'rebuild'
  return 'none'
}

// Stop capture and wait for a tap. Recording, the bridge and the text stay.
function pauseMicForTap(reason, { preserveMute = false } = {}) {
  if (!_recording || _backend !== 'deepgram') return
  stopDeepgramMic({ preserveMute })
  _micPausedForBackground = true
  _deepgramHardFailure = null
  _voiceHealthLabel = MIC_PAUSED_LABEL
  vlog('mic paused until a tap', { reason })
  noteVoiceEvent(`mic paused: ${reason}`)
  notifyVoiceInput()
  showRecordingHud()
}

function resumeMicFromTap() {
  _micPausedForBackground = false
  _voiceHealthLabel = ''
  vlog('mic resumed by a tap')
  noteVoiceEvent('mic resumed by a tap')
  noteIosMicMute()
  if (_micMute) {
    _micRetryArmed = true
    reopenMutedMic('tap')
  } else {
    startDeepgramMic()
  }
  showRecordingHud()
}

function iosMicMuted(track = deepgramMicTrack()) {
  return _isIOS && _recording && _backend === 'deepgram' && track?.readyState === 'live' && track.muted
}

function noteIosMicMute(track = deepgramMicTrack()) {
  if (iosMicMuted(track)) {
    _micMute ??= {
      track, since: Date.now(), interrupted: _deepgramContext?.state !== 'running',
      runningSince: null, reopenedBy: null,
    }
  }
}

function endIosMicMute(reason) {
  if (!_micMute) return
  if (_micMute.reopenedBy === 'tap' && reason !== 'stopped') _micRetryArmed = false
  vlog('mic mute ended', { reason, durationMs: Date.now() - _micMute.since })
  _micMute = null
}

function reopenMutedMic(reason) {
  _micMute.reopenedBy = reason
  stopDeepgramMic({ preserveMute: true })
  void startDeepgramMic()
}

function checkMutedMic(now = Date.now()) {
  if (!iosMicMuted() || !_micMute || _micMute.reopenedBy) return
  const running = _deepgramContext?.state === 'running'
  if (!running) _micMute.interrupted = true
  if (!running || document.hidden || _deepgramMicStarting) {
    _micMute.runningSince = null
    return
  }
  if (!_micMute.interrupted) return
  _micMute.runningSince ??= now
  if (now - _micMute.runningSince < MIC_MUTE_REOPEN_DELAY_MS) return
  while (_automaticMicReopens.length && now - _automaticMicReopens[0] >= MIC_MUTE_REOPEN_WINDOW_MS) {
    _automaticMicReopens.shift()
  }
  if (_automaticMicReopens.length >= MIC_MUTE_REOPEN_LIMIT) return
  _automaticMicReopens.push(now)
  reopenMutedMic('reopened')
  return true
}

function tapFailedMic(reason) {
  if (!_recording || _backend !== 'deepgram' || document.hidden) return null
  if (_micRetryArmed) {
    stopRecording()
    return 'stopped'
  }
  if (iosMicMuted() || (_micMute && _deepgramHardFailure === MIC_START_FAILED_LABEL)) {
    resumeMicFromTap()
    return 'resumed'
  }
  if (_deepgramHardFailure !== MIC_START_FAILED_LABEL) return null
  _micRetryArmed = true
  retryFailedDeepgramMic(reason)
  showRecordingHud()
  return 'resumed'
}

function retryFailedDeepgramMic(reason) {
  if (!_recording || _backend !== 'deepgram' || _deepgramHardFailure !== MIC_START_FAILED_LABEL || document.hidden) return false
  if (_micMute) return false
  if (_deepgramMicStarting) return true
  vlog('retrying microphone after audio device failure', { reason })
  stopDeepgramMic()
  void startDeepgramMic()
  return true
}

function failDeepgramCapture(error, phase, micAttempt) {
  if (micAttempt !== _deepgramMicAttempt || !_recording || _backend !== 'deepgram') return
  const track = deepgramMicTrack()
  vlog('mic audio device failed', {
    phase, micAttempt, error: error?.name, message: error?.message,
    audioCtxState: _deepgramContext?.state, trackMuted: track?.muted, trackLabel: track?.label,
  })
  noteVoiceEvent(`mic audio device failed (${error?.name || 'UnknownError'})`)
  _deepgramHardFailure = MIC_START_FAILED_LABEL
  _voiceHealthLabel = MIC_START_FAILED_LABEL
  stopDeepgramMic({ waitForUnmute: !_micMute, preserveMute: Boolean(_micMute) })
  setMicInputLevel(0)
  showRecordingHud()
}

async function resumeDeepgramContext(phase) {
  const micAttempt = _deepgramMicAttempt
  try {
    await _deepgramContext.resume()
  } catch (error) {
    failDeepgramCapture(error, phase, micAttempt)
  }
}

function detachDeepgramDeviceListeners() {
  if (_checkActiveVoiceInput) {
    navigator.mediaDevices?.removeEventListener?.('devicechange', _checkActiveVoiceInput)
    _checkActiveVoiceInput = null
  }
  if (_countDeviceChange) {
    navigator.mediaDevices?.removeEventListener?.('devicechange', _countDeviceChange)
    _countDeviceChange = null
  }
}

function attachDeepgramTrackLifecycle(stream, selectedInput, appliedSuppressPlayback) {
  detachDeepgramDeviceListeners()
  _deepgramSuppressionMonitor?.stop()
  _deepgramSuppressionMonitor = null

  const track = deepgramMicTrack(stream)
  if (!track) return
  noteIosMicMute(track)

  if (selectedInput) {
    // Some routes change without ending the old track. A browser-reported
    // change away from the exact input must also stop capture.
    _checkActiveVoiceInput = () => {
      if (_deepgramStream !== stream || track.getSettings?.().deviceId === selectedInput) return
      // The saved mic went away mid-session: reopen, and the default
      // stands in with a note, as at start.
      vlog('selected microphone left mid-session; reopening')
      stopDeepgramMic()
      startDeepgramMic()
    }
    navigator.mediaDevices?.addEventListener?.('devicechange', _checkActiveVoiceInput)
  } else {
    _checkActiveVoiceInput = () => {
      if (_deepgramStream !== stream) return
      if (!preferredSuppressPlayback() || getPlaybackSuppressionBlock().reason) return
      const inspection = inspectTrackEchoCancellation(track)
      if (!inspection.appliedAll && _deepgramAppliedSuppressPlayback) {
        vlog('default mic lost playback suppression after devicechange; reapplying')
        void replaceDeepgramMicStream()
      }
    }
    navigator.mediaDevices?.addEventListener?.('devicechange', _checkActiveVoiceInput)
  }

  if (appliedSuppressPlayback) {
    _deepgramSuppressionMonitor = watchPlaybackSuppressionTrackHealth(track, reason => {
      if (_deepgramStream !== stream) return
      vlog('playback suppression track degraded; falling back to standard', { reason })
      noteVoiceEvent(`playback suppression fallback (${reason})`)
      void replaceDeepgramMicStream({ suppressPlayback: false })
    })
  }

  track.onmute = () => {
    if (_deepgramStream !== stream) return
    _voiceTransitions.record('track', 'mute')
    _trackMutedAt = Date.now()
    _lastMicFrameTime = 0
    noteVoiceEvent(`mic track muted by the OS (${track.label || 'mic'})`)
    _micAudible = false
    _micLevel = 0
    noteIosMicMute(track)
    checkMutedMic()
    vlog('mic track muted', { label: track.label || null, readyState: track.readyState || null })
    _voiceHealthLabel = deepgramHealthLabel()
    runVoiceLivenessWatchdog()
    if (_recording) showRecordingHud()
  }
  track.onunmute = () => {
    if (_deepgramStream !== stream) return
    _voiceTransitions.record('track', 'unmute')
    _trackMutedAt = null
    if (_micMute?.track === track && !_micMute.reopenedBy) endIosMicMute('unmuted')
    noteVoiceEvent('mic track unmuted')
    _checkActiveVoiceInput?.()
    if (!_deepgramStream) return
    vlog('mic track unmuted', { label: track.label || null, readyState: track.readyState || null })
    _voiceHealthLabel = deepgramHealthLabel()
    runVoiceLivenessWatchdog()
    if (_recording) showRecordingHud()
  }
  track.onended = () => {
    if (_deepgramStream !== stream) return
    _voiceTransitions.record('track', 'ended')
    _trackEndedAt = Date.now()
    noteVoiceEvent(`mic track ended by the OS (${track.label || 'mic'}${typeof document !== 'undefined' && document.hidden ? ', page hidden' : ', page visible'})`)
    vlog('mic track ended — OS killed mic', { recording: _recording, backend: _backend })
    if (typeof document !== 'undefined' && document.hidden && _recording && _backend === 'deepgram') {
      pauseMicForTap('the OS ended the mic while the page was hidden')
      return
    }
    showDontSpeak('mic stopped; restarting')
    stopDeepgramMic()
    if (_recording && _backend === 'deepgram') {
      setTimeout(() => startDeepgramMic(), 500)
    }
  }
  // Route and device changes, counted whether or not a specific input was
  // chosen. Only the event: a track's deviceId names its source for the
  // track's life, so it cannot say whether the OS rerouted.
  _countDeviceChange = () => { _voiceTransitions.record('device', 'change') }
  navigator.mediaDevices?.addEventListener?.('devicechange', _countDeviceChange)
}

/**
 * Replace the live Deepgram microphone stream in place (e.g. when the user
 * toggles "Suppress all computer audio" or a macOS permission quirk triggers
 * fallback). Preserves the existing working stream until replacement succeeds.
 */
async function replaceDeepgramMicStream({ suppressPlayback = preferredSuppressPlayback() } = {}) {
  if (_deepgramSuppressSwapInFlight) return false
  if (!_recording || _backend !== 'deepgram' || !_deepgramStream || !_deepgramContext || !_deepgramWorklet || _micPausedForBackground) {
    return false
  }
  const previousStream = _deepgramStream
  const previousSource = _deepgramSource
  const micAttempt = _deepgramMicAttempt
  _deepgramSuppressSwapInFlight = true
  try {
    const acquired = await acquireMicStreamWithPolicy({
      consumer: 'voice',
      deviceId: _sessionVoiceInput,
      suppressPlayback,
      base: { channelCount: 1, sampleRate: 16000, noiseSuppression: true },
      allowDeviceFallback: true,
    })
    if (micAttempt !== _deepgramMicAttempt || !_recording || _pendingVoiceSend?.stopGeneration === _deepgramRelayGeneration ||
        _deepgramStream !== previousStream || !_deepgramContext || !_deepgramWorklet) {
      acquired.stream.getTracks().forEach(t => { try { t.stop() } catch { /* stale replacement track cleanup */ } })
      return false
    }
    const nextSource = _deepgramContext.createMediaStreamSource(acquired.stream)
    nextSource.connect(_deepgramWorklet)
    try { previousSource?.disconnect() } catch { /* previous source node already disconnected */ }

    _deepgramSource = nextSource
    _deepgramStream = acquired.stream
    _deepgramAppliedSuppressPlayback = acquired.appliedSuppressPlayback
    _micTrackLabel = acquired.track?.label || null
    _micSawNonZeroPcm = false
    _lastMicFrameTime = 0
    _zeroPcmSince = Date.now()

    if (acquired.usedDefaultDeviceFallback) {
      const fallbackLabel = acquired.track?.label || 'the default mic'
      _voiceInputFallbackNote = `saved mic not connected — using ${fallbackLabel}`
    } else if (acquired.resolvedDeviceId) {
      _voiceInputFallbackNote = null
    }

    attachDeepgramTrackLifecycle(acquired.stream, acquired.resolvedDeviceId, acquired.appliedSuppressPlayback)

    for (const oldTrack of previousStream.getTracks()) {
      oldTrack.onended = null
      oldTrack.onmute = null
      oldTrack.onunmute = null
      try { oldTrack.stop() } catch { /* superseded dictation track cleanup */ }
    }

    vlog('mic stream replaced in place', {
      requestedSuppressPlayback: acquired.requestedSuppressPlayback,
      appliedSuppressPlayback: acquired.appliedSuppressPlayback,
      status: acquired.status,
      echoCancellation: acquired.inspection.reportedEchoCancellation ?? null,
    })
    notifyVoiceInput()
    return true
  } catch (err) {
    // Replacement failed: preserve the existing working stream and restore its accurate status.
    vlog('mic stream replacement failed; keeping existing stream', { error: err?.name || String(err) })
    const existingTrack = deepgramMicTrack(previousStream)
    const inspection = inspectTrackEchoCancellation(existingTrack)
    reportMicAudioConsumer('voice', {
      requested: preferredSuppressPlayback(),
      applied: inspection.appliedAll ? 'all' : 'standard',
      status: preferredSuppressPlayback() ? (inspection.appliedAll ? 'active' : 'failed') : 'standard',
      reportedEchoCancellation: inspection.reportedEchoCancellation,
      capabilities: inspection.capabilities,
      deviceId: inspection.deviceId,
      label: inspection.label,
      detail: preferredSuppressPlayback() && !inspection.appliedAll
        ? 'Could not switch capture mode; keeping current microphone stream.'
        : null,
    })
    notifyVoiceInput()
    return false
  } finally {
    _deepgramSuppressSwapInFlight = false
  }
}

async function startDeepgramMic() {
  if (_deepgramStream || _deepgramMicStarting || !_recording || _micPausedForBackground) return
  if (_pendingVoiceSend?.stopGeneration === _deepgramRelayGeneration) return
  const micAttempt = ++_deepgramMicAttempt
  _deepgramMicStarting = true
  try {
    await openDeepgramMic(micAttempt)
  } catch (error) {
    failDeepgramCapture(error, 'start', micAttempt)
  } finally {
    if (micAttempt === _deepgramMicAttempt) {
      _deepgramMicStarting = false
      checkMutedMic()
    }
  }
}

async function openDeepgramMic(micAttempt) {
  const requestedInput = _sessionVoiceInput
  const requestedSuppress = preferredSuppressPlayback()
  const micStartPhase = (phase, detail = {}) => vlog('mic native start phase', {
    micAttempt,
    phase,
    ...detail,
  })

  let acquired
  try {
    micStartPhase('get-user-media-request', { suppressPlayback: requestedSuppress })
    acquired = await acquireMicStreamWithPolicy({
      consumer: 'voice',
      deviceId: requestedInput,
      suppressPlayback: requestedSuppress,
      base: { channelCount: 1, sampleRate: 16000, noiseSuppression: true },
      allowDeviceFallback: true,
    })
    const { stream, track: resolvedTrack, resolvedDeviceId: selectedInput } = acquired
    if (micAttempt !== _deepgramMicAttempt || !_recording) {
      stream.getTracks().forEach(track => track.stop())
      clearMicAudioConsumer('voice')
      return
    }
    if (acquired.usedDefaultDeviceFallback) {
      const fallbackLabel = resolvedTrack?.label || 'the default mic'
      _voiceInputFallbackNote = `saved mic not connected — using ${fallbackLabel}`
      vlog('selected microphone unavailable; using the default', { fallbackLabel })
      showHud(_voiceInputFallbackNote, '#c8956a')
      fadeHud(5000)
    } else if (selectedInput) {
      _voiceInputFallbackNote = null
    }
    const resolvedSettings = resolvedTrack?.getSettings?.() || null
    _deepgramStream = stream
    _deepgramAppliedSuppressPlayback = acquired.appliedSuppressPlayback
    _micTrackLabel = resolvedTrack?.label || null
    _micSawNonZeroPcm = false
    micStartPhase('get-user-media-resolved', {
      audioTrackCount: _deepgramStream.getAudioTracks().length,
      trackLabel: resolvedTrack?.label || null,
      trackMuted: Boolean(resolvedTrack?.muted),
      trackEnabled: Boolean(resolvedTrack?.enabled),
      trackReadyState: resolvedTrack?.readyState || null,
      sampleRate: resolvedSettings?.sampleRate ?? null,
      channelCount: resolvedSettings?.channelCount ?? null,
    })
    vlog('mic playback suppression', {
      requested: acquired.requestedSuppressPlayback,
      applied: acquired.appliedSuppressPlayback,
      status: acquired.status,
      echoCancellation: resolvedSettings?.echoCancellation ?? null,
      capabilities: acquired.inspection.capabilities,
    })
    attachDeepgramTrackLifecycle(stream, selectedInput, acquired.appliedSuppressPlayback)
    micStartPhase('track-ended-handler-attached')
    notifyVoiceInput()
  } catch (err) {
    micStartPhase('get-user-media-rejected', { error: err?.name || 'UnknownError' })
    noteVoiceEvent(`mic request refused (${err?.name || 'UnknownError'})`)
    recordingTranscriptError('Transcription could not access the microphone; the recording is still available.')
    console.error('voice: deepgram mic access failed', err)
    const failure = await classifyMicFailure(err)
    if (micAttempt !== _deepgramMicAttempt) return
    // NotAllowedError without a denied permission is the platform refusing a
    // request the app made on its own (iOS outside a tap): capture waits for
    // the next tap rather than reading as a dead mic.
    if (err?.name === 'NotAllowedError' && failure.kind !== 'denied') {
      pauseMicForTap('the platform refused a mic request made without a tap', { preserveMute: Boolean(_micMute) })
      return
    }
    _deepgramHardFailure = _micMute ? MIC_START_FAILED_LABEL : failure.label
    notifyVoiceInput()
    _voiceHealthLabel = _deepgramHardFailure
    showHud(_deepgramHardFailure, '#c87070')
    fadeHud(5000)
    return
  }

  micStartPhase('audio-context-create')
  _deepgramContext = new AudioContext()
  if (_isIOS) {
    const context = _deepgramContext
    context.addEventListener?.('statechange', () => {
      if (_deepgramContext === context) checkMutedMic()
    })
  }
  micStartPhase('audio-context-created', { state: _deepgramContext.state })
  if (_deepgramContext.state === 'suspended') {
    micStartPhase('audio-context-resume')
    await _deepgramContext.resume()
    if (micAttempt !== _deepgramMicAttempt) return
    micStartPhase('audio-context-resumed', { state: _deepgramContext.state })
  }
  // Capture on the audio thread via an AudioWorklet. Unlike ScriptProcessor it
  // does NOT need to be connected to the destination to run, so there's no
  // silent-gain hack and nothing can leak recycled garbage to the iPad speaker.
  // The worklet downsamples to 16k and posts Int16 PCM back here; we relay it to
  // the bridge. AudioWorklet is also far more robust under iOS audio-session
  // interruptions than ScriptProcessor (the source of the constant mic restarts).
  try {
    micStartPhase('audio-worklet-module-load')
    await _deepgramContext.audioWorklet.addModule(`${import.meta.env?.BASE_URL ?? '/'}deepgram-capture-worklet.js`)
    micStartPhase('audio-worklet-module-loaded')
  } catch (err) {
    if (micAttempt !== _deepgramMicAttempt) return
    micStartPhase('audio-worklet-module-rejected', { error: err?.name || 'UnknownError' })
    recordingTranscriptError('Transcription could not start audio capture; the recording is still available.')
    vlog('audioWorklet.addModule failed', { err: err?.message })
    failDeepgramCapture(err, 'load audio worklet', micAttempt)
    return
  }
  // addModule is async — a stop or backend switch may have torn the context
  // down while we awaited. Bail rather than build a node on a dead context.
  if (micAttempt !== _deepgramMicAttempt) {
    micStartPhase('cancelled-after-worklet-load')
    return
  }

  micStartPhase('audio-worklet-node-create')
  _deepgramWorklet = new AudioWorkletNode(_deepgramContext, 'deepgram-capture')
  _deepgramWorklet.port.postMessage({ type: 'capture-clock', chunkMs: MIC_CHUNK_MS })
  micStartPhase('audio-worklet-node-created')
  _deepgramWorklet.port.onmessage = (e) => {
    if (e.data?.flushed) { micFlushed(e.data.flushed); return }
    if (!deepgramTrackHasLiveInput()) return
    if (_micMute && _deepgramContext?.state === 'running') {
      endIosMicMute(_micMute.reopenedBy || (deepgramMicTrack() === _micMute.track ? 'unmuted' : 'reopened'))
    }
    const now = Date.now()
    const firstFrame = !_lastMicFrameTime
    _micFrameCadenceMs = _lastMicFrameTime ? now - _lastMicFrameTime : null
    _lastMicFrameTime = now   // raw mic delivery — stamped BEFORE the route/idle gate so a paused-but-live mic still reads as live
    const pcm = e.data?.pcm ?? e.data
    const hasNonZero = pcmHasNonZeroSample(pcm)
    _deepgramSuppressionMonitor?.notePcmFrame(hasNonZero, now)
    if (hasNonZero) {
      _zeroPcmSince = null
      _micSawNonZeroPcm = true
      _lastNonZeroMicFrameAt = now
      if (_recording && _lastStatusWord === 'no sound') {
        showRecordingHud()
      }
    } else if (_zeroPcmSince === null) {
      _zeroPcmSince = now
    }
    const capturedAt = Number.isFinite(e.data?.endTime) && _deepgramContext
      ? performance.now() - Math.max(0, _deepgramContext.currentTime - e.data.endTime) * 1000
      : performance.now()
    const level = pcmInputLevel(pcm)
    setMicInputLevel(level)
    if (firstFrame && _recording) {
      _voiceHealthLabel = deepgramHealthLabel(now)
      showRecordingHud()
    }
    // Only audio on its way to Deepgram can have words still to come back.
    const taken = sendDeepgramAudioChunk(pcm, capturedAt)
    if (taken && level >= UNANSWERED_SPEECH_LEVEL) {
      _lastSpeechAt = now
      _lastSpeechByte = _sentPcmBytes + _deepgramAudioBacklog.bytes
      const before = _soundMsSinceFinal
      _soundMsSinceFinal += pcm.byteLength / 32 // 16 kHz, 16-bit
      // A false start minutes ago cannot make the first real word late.
      if (_speechHeardAt && before < UNANSWERED_SPEECH_MS && _soundMsSinceFinal >= UNANSWERED_SPEECH_MS) _speechHeardAt = now
    }
  }
  // Create the MediaStreamAudioSourceNode only after addModule resolves and the
  // worklet node is ready: creating it before awaiting addModule lets WebKit
  // (and Chromium, to a lesser degree) buffer silence during the module load,
  // baking that load time into the session's capture latency.
  micStartPhase('media-stream-source-create')
  const source = _deepgramContext.createMediaStreamSource(_deepgramStream)
  _deepgramSource = source
  micStartPhase('media-stream-source-created')
  micStartPhase('audio-worklet-source-connect')
  source.connect(_deepgramWorklet)
  micStartPhase('audio-worklet-source-connected')
  const connectNow = Date.now()
  _deepgramHardFailure = null
  if (_micMute?.reopenedBy !== 'tap') _micRetryArmed = false
  _zeroPcmSince = connectNow
  _voiceHealthLabel = deepgramHealthLabel(connectNow)
  notifyVoiceInput()
  if (_recording) showRecordingHud()

  _lastAudioChunkTime = 0
  _audioHeartbeatInterval = setInterval(() => {
    if (!_recording) return
    const heartbeatNow = Date.now()
    const ago = _lastAudioChunkTime ? heartbeatNow - _lastAudioChunkTime : null
    const ctxState = _deepgramContext?.state
    const micTrack = deepgramMicTrack(_deepgramStream)
    const zeroPcmMs = _zeroPcmSince !== null ? Math.max(0, heartbeatNow - _zeroPcmSince) : 0
    // The old payload could not tell the two silent-discard states apart, which is
    // why a night was spent guessing between them. `lastChunkMs` is stamped only on a
    // SUCCESSFUL send, so it reads healthy in exactly one of them and dead in the
    // other; the gate terms below say which:
    //   readyEpoch !== speechEpoch  → client gate shut, audio going into the backlog
    //                                 (bounded — old audio is still erased here)
    //   readyEpoch === speechEpoch but no transcripts → we are sending and the far
    //                                 side is dropping (see the bridge's `recovering` state)
    const backlog = _deepgramAudioBacklog.snapshot(heartbeatNow)
    vlog('audio heartbeat', {
      lastChunkMs: ago,
      wsOpen: _deepgramRelayConnected,
      hasMic: !!_deepgramStream,
      trackMuted: Boolean(micTrack?.muted),
      zeroPcmMs,
      audioCtxState: ctxState,
      speechEpoch: _speechEpoch,
      readyEpoch: _deepgramReadyEpoch,
      gateOpen: _deepgramReadyEpoch === _speechEpoch,
      // Whether the person is actually making noise. Without this, a high
      // lastResultMs is ambiguous between "the words are late" and "the person
      // stopped talking", and the latency distribution has to be recovered via
      // the `speech started` proxy.
      micAudible: _micAudible,
      pcmPaused: _deepgramPcmPaused,
      upstreamPaused: _dgUpstreamPaused,
      recognizerStatus: currentDeepgramRecognizerStatus(),
      wsBufferedBytes: _deepgramWs?.bufferedAmount ?? 0,
      backlogFrames: backlog.frames,
      backlogDropped: backlog.droppedFrames,
      // Relay-side counters for the browser→bridge hop, beside the client-side
      // backlog above. proxyAgeMs is load-bearing: the relay only reports while
      // buffering, so a large age reads "no relay backlog since then" rather than
      // a fresh zero.
      proxyDropped: _lastProxyTelemetry?.droppedFrames ?? null,
      proxyPending: _lastProxyTelemetry?.pendingFrames ?? null,
      proxyFlushed: _lastProxyTelemetry?.flushedFrames ?? null,
      proxyAgeMs: _lastProxyTelemetry ? heartbeatNow - _lastProxyTelemetry.receivedAt : null,
      lastResultMs: _lastResultTime ? heartbeatNow - _lastResultTime : null,
      routed: voiceHasRoute(),
      target: targetLabel(),
    })
    if (checkMutedMic(heartbeatNow)) return
    const action = micWatchdogAction(ctxState)

    // A suspended context (tab backgrounded, OS audio pause) is the one benign
    // state we actively repair — resume() is cheap and non-destructive. It does
    // NOT interrupt an in-flight utterance the way a teardown does.
    if (action === 'resume') {
      vlog('audio heartbeat: AudioContext suspended — resuming')
      void resumeDeepgramContext('heartbeat resume')
      return
    }

    // ROOT CAUSE of the intermittent cut-outs / false "stop talking". The old code
    // restarted the whole mic pipeline on any `ago > 2000`. But
    // `_lastAudioChunkTime` is stamped on the MAIN thread (in
    // sendDeepgramAudioChunk, and ONLY while the bridge WS is open), and this
    // interval also runs on the main thread. So `ago` goes stale for reasons that
    // have NOTHING to do with the audio pipeline being dead:
    //   1. a long main-thread task (iPad TLDraw render/GC) defers the worklet's
    //      port.onmessage AND this interval — when they finally run, the interval
    //      can read a pre-jank timestamp (the 6/19 incident: lastChunkMs:2702 with
    //      wsOpen, hasMic, audioCtxState all healthy);
    //   2. a brief iOS audio-session duck: process() runs with empty input, posts
    //      nothing, context stays "running";
    //   3. a transient bridge-WS blip: the worklet keeps posting, but
    //      sendDeepgramAudioChunk early-returns without stamping the timestamp
    //      while onclose already reconnects.
    // In every one of these the AudioContext is "running"/"suspended", never dead.
    // Tearing it down (close ctx + stop tracks + new getUserMedia + async
    // addModule) GUARANTEES a 1–3s real cut-out and flashes the false "mic stalled"
    // overlay — it MANUFACTURES the exact symptom it claimed to prevent, and resets
    // the timer so it can re-arm into a loop. So: never restart on this heuristic.
    // A track ending or a bridge closing already has its own handler. A context
    // that closes on its own can also be rebuilt immediately.
    if (action === 'rebuild' && _backend === 'deepgram' && !_micPausedForBackground) {
      vlog('audio heartbeat: AudioContext closed — rebuilding mic pipeline')
      showDontSpeak('mic stopped; restarting')
      stopDeepgramMic()
      startDeepgramMic()
      return
    }

    // Honest mic status is label-only and shared with the other backends by
    // runVoiceLivenessWatchdog(). This heartbeat remains responsible only for
    // logging and event-backed Deepgram repairs.
  }, 1000)
}

function stopDeepgramMic({ waitForUnmute = false, preserveMute = false } = {}) {
  if (!preserveMute) endIosMicMute('stopped')
  _deepgramMicAttempt++
  _deepgramMicStarting = false
  clearInterval(_audioHeartbeatInterval)
  _audioHeartbeatInterval = null
  _lastMicFrameTime = 0
  _zeroPcmSince = null
  _micTrackLabel = null
  _micSawNonZeroPcm = false
  _lastNonZeroMicFrameAt = 0
  _deepgramAppliedSuppressPlayback = false
  _deepgramSuppressionMonitor?.stop()
  _deepgramSuppressionMonitor = null
  if (_deepgramSource) {
    try { _deepgramSource.disconnect() } catch { /* source node already disconnected during teardown */ }
    _deepgramSource = null
  }
  if (_deepgramWorklet) {
    try { _deepgramWorklet.port.onmessage = null; _deepgramWorklet.disconnect() } catch {}
    _deepgramWorklet = null
  }
  if (_deepgramContext && _deepgramContext.state !== 'closed') {
    _deepgramContext.close().catch(e => console.warn('[voice] AudioContext close failed:', e.message))
  }
  _deepgramContext = null
  detachDeepgramDeviceListeners()
  if (_deepgramStream) {
    const mutedTrack = waitForUnmute && !document.hidden && deepgramMicTrack()
    const listeningForUnmute = mutedTrack?.muted && mutedTrack.readyState === 'live'
    for (const track of _deepgramStream.getTracks()) {
      track.onended = null
      track.onmute = null
      track.onunmute = null
      if (listeningForUnmute && track === mutedTrack) {
        // Keep the muted track only to learn when the OS has the input back.
        // The retry releases it before opening a new stream.
        track.onunmute = () => retryFailedDeepgramMic('track unmuted')
        track.onended = () => stopDeepgramMic()
        continue
      }
      try { track.stop() } catch {}
    }
    if (!listeningForUnmute) _deepgramStream = null
  }
  clearMicAudioConsumer('voice')
  notifyVoiceInput()
}

// --- Voice evidence: one record per sent message ---
//
// When words go missing between what was said and what was sent, the question is
// whether Deepgram never returned them or this file dropped them. The record holds
// the Deepgram finals in arrival order, with their audio `start`/`duration`, and the
// composer text at send. It goes out as `voice-utterance` through /api/log, which
// retains it in the client-evidence pool of the viewer's audience
// (server/lib/client-log-sink.mjs), the same way live-perf samples are retained.
const VOICE_EVIDENCE_MAX_FINALS = 200
let _voiceEvidenceFinals = []
let _voiceSendComposerText = null

function recordVoiceEvidenceFinal(msg) {
  if (_voiceEvidenceFinals.length >= VOICE_EVIDENCE_MAX_FINALS) _voiceEvidenceFinals.shift()
  _voiceEvidenceFinals.push({
    text: String(msg.text),
    start: Number.isFinite(msg.start) ? msg.start : null,
    duration: Number.isFinite(msg.duration) ? msg.duration : null,
    speechFinal: !!msg.speech_final,
    fromFinalize: !!msg.from_finalize,
    epoch: Number.isFinite(msg.epoch) ? msg.epoch : null,
    clientEpoch: _speechEpoch,
    at: new Date().toISOString(),
  })
}

function emitVoiceUtteranceEvidence(submittedText) {
  const composerText = _voiceSendComposerText ?? submittedText
  _voiceSendComposerText = null
  const finals = _voiceEvidenceFinals
  _voiceEvidenceFinals = []
  if (_backend !== 'deepgram') return
  const humanId = getHumanId()
  log.metric('voice-utterance', 'voice utterance sent', {
    tabId: perfTabId,
    viewer: humanId ? { id: humanId } : null,
    epoch: _speechEpoch,
    finals,
    composerText: composerText == null ? null : String(composerText),
    voiceBuffers: { left: _left || '', interim: _interim || '', right: _right || '' },
  })
}

// --- After-send state reset ---
// Called after any send (Enter key or voice-send keyword) to prepare for the
// next message. Resets text buffers and handles recognition restart.
// One function, called from all send paths — no parallel implementations.
function afterSend(submittedTextOverride) {
  if (_documentRecording) return
  const submittedText = submittedTextOverride ?? currentSubmittedVoiceText()
  emitVoiceUtteranceEvidence(submittedText)
  _submittedBytes = _finalizedBytes
  advanceSpeechEpoch('send')
  closeVoiceSpanBoundary('message-send', submittedText)
  if (_backend === 'whisper-stream') {
    flushWhisperBridge()
    return
  }
  if (_backend === 'deepgram') {
    // No separate finalize here: the bridge's speech_epoch handler — sent by
    // advanceSpeechEpoch() above — sends Deepgram the Finalize itself, on a
    // socket it keeps open long enough to receive the answer. Sending our own
    // first raced it, and two mechanisms flushing the same utterance is how this
    // bug was built in the first place.
    if (normalizeDeepgramText(submittedText)) resetDeepgramTextState({ ignoreUntilUtteranceEnd: true, submittedText })
    else resetDeepgramTextState({ preserveUtteranceGuard: true })
    return
  }
  if (!_recording) return
  if (_isSafari) {
    // Safari: webkitSpeechRecognition is unreliable after stop/start; full reset needed.
    hardResetVoice().then(() => startRecording())
  } else {
    // Chrome recognition instances are epoch-owned. Retire this instance; its
    // onend handler creates a fresh instance whose callbacks capture the new
    // generation before recognition resumes.
    _editStopped = true
    try {
      _recognition?.stop()
    } catch (err) {
      console.warn('voice: epoch recognition retirement failed', err)
    }
  }
}

function anotherDraftIsWaiting(draftKey) {
  return Boolean(draftKey && _pendingVoiceSend?.draftKey && draftKey !== _pendingVoiceSend.draftKey)
}

/** @param {string} submittedText
 *  @param {string} [draftKey] */
export function completeMessageSend(submittedText, draftKey) {
  // Clearing a different draft must not retire the pending speech epoch.
  if (!anotherDraftIsWaiting(draftKey)) afterSend(submittedText)
}

// A native composer newline ends the current dictated span without sending the
// message. Keep the live Deepgram connection, but remember the text already in
// the composer so a carried result can contribute only genuinely new words on
// the blank line instead of repainting the preceding line.
export function completeVoiceLineBreak(composerText) {
  if (_documentRecording) return
  if (_backend !== 'deepgram' || _state !== 'speech') return
  closeVoiceSpanBoundary('line-break', composerText)
  resetDeepgramTextState({ ignoreUntilUtteranceEnd: true, submittedText: composerText })
}

// --- Recording ---

// Remote debug logging — sends voice logs to server so agent can read them.
// Whisper backend forwards via _whisperWs (see receive site at line 940).
// Deepgram backend forwards here when the bridge WS is open; the bridge writes
// `[voice] <text>` to ~/.config/tlda/deepgram-sdk-bridge.log so Safari debug is
// observable without Web Inspector / USB pairing.
//
// ⚠️ THIS LOG CANNOT RECORD A DISCONNECT. Read this before trusting it.
//
// These lines ship over the voice WebSocket itself, so any event at or after that
// socket closes is unloggable by construction — including the close. Measured
// 2026-07-25: 0 `bridge WS closed` lines against 129 bridge-side browser disconnects.
// Every [voice] line in that file is survivorship-biased toward a healthy socket, so
// the log is blind at exactly the moment you are trying to debug. A quiet log is not
// a working microphone; it is frequently a dead socket.
//
// Two further traps in the same file: it carries NO timestamps at all (nothing can be
// time-correlated against lag profiles or anything else), and its `browser connected`
// count includes isBridgeUp() health probes, so it is not a client count. The only
// count that means what it says is `connected to Deepgram`.
//
// Fix, when someone has the room for it: route this through src/logger.ts, which POSTs
// to /api/log independently of the voice socket and timestamps every line — that closes
// the blindness and the missing clock together. See docs/voice-path-known-defects.md.
const _voiceLogs = []
function transcriptOrHighlightOnly() {
  return transcribing() && !_documentRecording && (!_activeTextarea && !_accumulator || !!_accumulator?.highlight)
}

function vlog(msg, data) {
  // Targetless speech and unsubmitted comments do not belong in diagnostics
  // sent to the server or bridge. Keep the counters and state transitions.
  if (transcriptOrHighlightOnly() && data) {
    data = Object.fromEntries(Object.entries(data).filter(([key, value]) =>
      typeof value !== 'string' || ['state', 'backend', 'reason', 'status', 'phase', 'type'].includes(key)))
  }
  const entry = data ? `${msg} ${JSON.stringify(data)}` : msg
  console.log('voice:', entry)
  _voiceLogs.push(`${new Date().toISOString().slice(11,19)} ${entry}`)
  if (_voiceLogs.length > 50) _voiceLogs.shift()
  // Durable sink. This used to be console + the bridge socket only, which meant the
  // one channel reporting a failure died with the thing that was failing: a discard
  // that happens while the bridge WS is down left no trace anywhere, and the 50-entry
  // ring dies with the tab. log.metric is the ungated sink (log.debug/info are gated
  // at `warn` by default, so they would capture nothing in his session) — batched at
  // 250ms and queue-capped, so it cannot flood the renderer.
  log.metric('voice', msg, data)
  if (_deepgramWs && _deepgramWs.readyState === 1) {
    try { _deepgramWs.send(JSON.stringify({ type: 'log', text: entry })) } catch {}
  }
}

// Rate-limited discard record. The discard points that matter fire per audio frame
// (~50/s) or per interim transcript (~10/s), so an unthrottled line per event would
// be its own incident. First occurrence lands immediately; after that, one line per
// second carrying the suppressed count, so a stuck state reads as a rising count
// rather than disappearing into volume.
const _discardThrottle = new Map()
function vdiscard(key, msg, data) {
  const now = Date.now()
  const prev = _discardThrottle.get(key)
  if (prev && now - prev.at < 1000) { prev.suppressed++; return }
  _discardThrottle.set(key, { at: now, suppressed: 0 })
  const since = prev ? prev.suppressed : 0
  vlog(msg, since ? { ...data, alsoSuppressed: since } : data)
}
// Expose logs for reading via fetch
if (typeof window !== 'undefined') {
  window.__voiceLogs = _voiceLogs
}
// Automated-browser handle for the composer indicator suite: drives mic
// level and the paused flag through the real render paths. Gated on the same
// detection main.tsx uses (?pw=1 / webdriver) — never present for people.
if (typeof window !== 'undefined') {
  try {
    if (navigator.webdriver || new URL(window.location.href).searchParams.get('pw') === '1') {
      window.__voiceIndicatorTest = {
        setInputLevel(level) { setMicInputLevel(level) },
        setMicPausedForTap(value) {
          _micPausedForBackground = !!value
          if (_recording) showRecordingHud()
        },
      }
    }
  } catch { /* location may be unavailable */ }
}

// --- Session-independent state probe ---
//
// Every other voice diagnostic dies with the thing it is supposed to report on. The
// audio heartbeat is created by startDeepgramMic and cleared by stopDeepgramMic, and
// its callback opens with `if (!_recording) return`; runVoiceLivenessWatchdog is
// started on record-start and stopped on record-stop. So in the state people actually
// describe — locked up and not recording, with the HUD still showing a target — every
// one of them is silent, and the gate terms that tell the stuck states apart never
// get sampled.
//
// This interval is owned by the module, not by a recording session: it is never
// cleared, so it keeps sampling across exactly the transitions we cannot currently
// see. It emits only when the state fingerprint CHANGES — so an idle tab writes one
// line and then goes quiet — plus a repeat while voice believes it is recording and
// the pipeline is not delivering, which is the stuck state itself.
let _lastStateFingerprint = null
let _lastStateEmitAt = 0
const VOICE_STATE_SAMPLE_MS = 2000
const VOICE_STATE_STUCK_REPEAT_MS = 15000

function voiceStateSnapshot() {
  return {
    recording: _recording,
    backend: _backend,
    target: targetLabel(),
    routed: voiceHasRoute(),
    speechEpoch: _speechEpoch,
    readyEpoch: _deepgramReadyEpoch,
    gateOpen: _deepgramReadyEpoch === _speechEpoch,
    micAlive: !!_deepgramStream && _deepgramContext?.state === 'running' && voiceLivenessStatus() === 'live',
    hasMicStream: !!_deepgramStream,
    heartbeatAlive: !!_audioHeartbeatInterval,
    relayConnected: _deepgramRelayConnected,
    recognizerStatus: currentDeepgramRecognizerStatus(),
    pcmPaused: _deepgramPcmPaused,
    upstreamPaused: _dgUpstreamPaused,
    guardArmed: _dgIgnoreUntilUtteranceEnd,
    lastResultMs: _lastResultTime ? Date.now() - _lastResultTime : null,
  }
}

// Voice thinks it is on, but something in front of the microphone is not delivering.
// This is the shape of the failure, so it is the one state worth repeating.
function voiceLooksStuck(s) {
  if (!s.recording || s.backend !== 'deepgram') return false
  return !s.gateOpen || !s.micAlive || !s.heartbeatAlive || !s.relayConnected
}

if (typeof window !== 'undefined') {
  setInterval(() => {
    const snapshot = voiceStateSnapshot()
    // Volatile fields are excluded from the fingerprint so ordinary progress does not
    // read as a state change; they still ride along on every line we do emit.
    const { lastResultMs, ...stable } = snapshot
    const fingerprint = JSON.stringify(stable)
    const now = Date.now()
    const changed = fingerprint !== _lastStateFingerprint
    const stuckRepeat = voiceLooksStuck(snapshot) && now - _lastStateEmitAt >= VOICE_STATE_STUCK_REPEAT_MS
    if (!changed && !stuckRepeat) return
    _lastStateFingerprint = fingerprint
    _lastStateEmitAt = now
    vlog(changed ? 'voice state changed' : 'voice state STUCK', snapshot)
  }, VOICE_STATE_SAMPLE_MS)
}

function startRecording() {
  vlog('startRecording', { backend: _backend, recording: _recording, hasTextarea: !!_activeTextarea, hasAccumulator: !!_accumulator })
  if (_recording) return
  if (_backend === 'none') return   // no backend enabled — voice is off
  _micPausedForBackground = false
  if (_backend === 'chrome' && !SpeechRecognition) return
  if (_backend === 'chrome' && preferredVoiceInput()) {
    showHud('Browser dictation needs System default', '#c87070')
    fadeHud(5000)
    return
  }

  _micLevel = _micLevelPending = 0
  _micAudible = false
  _micChannel?.postMessage('mic-start')

  setRecordingFlag(true)
  ensureCollaboratorTranscriptCapture()
  _dgUpstreamPaused = false   // fresh recording — upstream is active until routing/tab says otherwise
  emitRecordingChange()
  _state = 'edit'
  advanceSpeechEpoch('recording start')
  _left = _interim = _right = ''
  _span = null
  _lastResultTime = 0
  _lastWhisperMessageTime = 0
  _lastChromeMissingnessMarker = ''
  _chromeUnexpectedRestartFailures = 0
  _recordStartTime = Date.now()   // Item 2: measure time-to-first-interim
  _relayMissingSince = _deepgramRelayConnected ? null : _recordStartTime
  _firstInterimLogged = false

  showRecordingHud()
  dotRecordingStart()
  startVoiceLivenessWatchdog()

  _audioCaptureRetries = 0
  _serviceUnavailableRetries = 0

  if (_backend === 'deepgram') {
    if (!_deepgramStream) _sessionVoiceInput = preferredVoiceInput()
    connectDeepgramBridge(_deepgramRelayGeneration)
    startDeepgramMic()
    // Ensure Deepgram session is started (may have been stopped by hardResetVoice)
    if (_deepgramWs && _deepgramRelayConnected) {
      try { _deepgramWs.send(dgStartMsg()) } catch { /* WS race; onopen re-sends start */ }
    }
  } else if (_backend === 'whisper-stream') {
    // whisper-stream captures mic directly — no browser mic needed.
    // Just ensure we're connected to the bridge WebSocket.
    connectWhisperBridge()
  } else {
    logSpeechContext('browser voice start requested')
    showHud('starting Browser voice…', '#c8956a')
    const doStart = () => {
      if (!_recording) return
      _setupRecognition()
      try {
        _recognition.start()
        logSpeechContext('browser voice recognizer start called')
      } catch (err) {
        console.warn('voice: could not start recognition', err)
        logSpeechContext('browser voice start threw', { error: err?.name || String(err) })
        setRecordingFlag(false)
        showHud('mic failed — tap to retry', '#c87070')
        fadeHud(3000)
      }
    }

    if (_micChannel) {
      setTimeout(doStart, 300)
    } else {
      doStart()
    }
  }
}

function stopRecording() {
  _micPausedForBackground = false
  _deepgramHardFailure = null
  _micRetryArmed = false
  _speechHeardAt = null
  _lostSpeech = null
  _voiceInputFallbackNote = null
  if (_recordingTranscripts.size) recordingTranscriptError('Voice transcription stopped before the sticky was wrapped.')
  flushDeferredTyping()
  showPendingTrickleWords()
  keepTranscriptTail()
  _transcriptVoiceOwner = null
  _transcriptOnly = false
  if (!_recording) {
    if (_backend === 'deepgram') disconnectDeepgramBridge()
    return
  }
  setRecordingFlag(false)
  emitRecordingChange()
  ensureCollaboratorTranscriptCapture()

  stopVoiceLivenessWatchdog()
  hideHealthDot()

  // Stop Chrome recognition if active
  if (_recognition) {
    _recognition.onresult = null
    _recognition.onend = null
    try { _recognition.stop() } catch {}
    _recognition = null
  }

  // Deepgram: stop mic capture and close session
  if (_backend === 'deepgram') {
    disconnectDeepgramBridge()
  }

  // Notify accumulator that recording stopped (caller can reset cursor anchor etc.)
  if (_accumulator?.onStop) _accumulator.onStop()

  showHud('off', '#9370db')
}

// Hard reset — the escape hatch for when Chrome's SpeechRecognition
// pipeline is poisoned and normal stop/start won't un-stick it. Triggered
// by double-tap on the voice shortcut. Aborts any live recognition, clears all
// state, and releases the browser's microphone lock by opening and
// immediately closing a getUserMedia audio stream.
//
// keepDeepgramMic: true skips mic teardown for chat-switch resets.
// The mic stream is stateless — only text state needs clearing on switch.
// Full teardown (getUserMedia round-trip) is reserved for double-tap.
async function hardResetVoice({ keepDeepgramMic = false } = {}) {
  advanceSpeechEpoch('hard reset')
  if (_recognition) {
    try {
      _recognition.onresult = null
      _recognition.onend = null
      _recognition.onerror = null
      _recognition.onsoundstart = null
      _recognition.abort()
    } catch {}
    _recognition = null
  }
  disconnectWhisperBridge()
  if (_backend === 'deepgram' && keepDeepgramMic) {
    // Lightweight reset for chat switch — keep the warm bridge/mic and drop
    // trailing transcripts from the old utterance until Deepgram ends it.
    vlog('hardReset/dg: keeping mic warm', { wsOpen: _deepgramRelayConnected, hasMic: !!_deepgramStream })
  } else {
    disconnectDeepgramBridge()
  }
  resetDeepgramTextState({ ignoreUntilUtteranceEnd: _backend === 'deepgram' && keepDeepgramMic })
  setRecordingFlag(false)
  _state = 'edit'
  _accumulator = null
  _left = _interim = _right = ''
  _span = null
  _editStopped = false
  _filling = false
  _audioCaptureRetries = 0
  _serviceUnavailableRetries = 0
  _lastResultTime = 0
  _lastWhisperMessageTime = 0
  stopVoiceLivenessWatchdog()
  hideHealthDot()
  // Force the browser to drop and reacquire the microphone at the OS level.
  // Skip for whisper-stream (captures mic via SDL) and deepgram (manages its own stream).
  if (_backend !== 'whisper-stream' && _backend !== 'deepgram' && !preferredVoiceInput()) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      for (const track of stream.getTracks()) {
        try { track.stop() } catch {}
      }
    } catch (err) {
      console.warn('voice: hard reset getUserMedia cycle failed', err)
    }
  }
}

function sendCurrentText() {
  if (_documentRecording) return
  const ta = _activeTextarea
  if (!ta) {
    showHud('no chat focused', '#c8956a')
    fadeHud(2000)
    return
  }

  const text = ta.value.trim()
  if (!text) {
    showHud('nothing to send', '#6b6b88')
    fadeHud(1500)
    return
  }

  const targets = activeSendTargets()
  if (targets.length === 0) {
    showHud('no send target', '#c8956a')
    fadeHud(2000)
    return
  }
  // The notice of untranscribed speech belonged to this message; it goes with it.
  clearLostSpeech()

  if (!_activeTargetHandle?.submitCurrent) return
  if (!_activeTargetHandle.submitCurrent(text)) return

  const who = targetLabel()
  showHud(`sent → ${who}`, '#7ab8a0')
  fadeHud(2500)
  _filling = false
}

// --- Key Binding ---

let _initialized = false

function onVoiceVisibilityChange() {
  _collaboratorTranscriptCapture?.reconcile()
  if (document.hidden && _recognition && _recording) {
    try { _recognition.abort() } catch { /* a recognizer that already stopped throws on abort; nothing to undo */ }
    _recognition = null
  }
  // Active-tab-only: a backgrounded tab releases its upstream Deepgram session
  // (don't stream from a tab nobody's looking at — those phantom sessions fed
  // the storm). reconcileUpstream() sees document.hidden and sends `stop`; the
  // AudioContext may suspend on background, so we can't rely on the audio path.
  if (document.hidden && _recording && _backend === 'deepgram') {
    reconcileUpstream()
    // A phone or tablet ends a hidden page's mic and will not reopen it
    // without a tap, so capture pauses here rather than dying later. A
    // desktop browser keeps the mic and resumes as before.
    if (_deepgramHardFailure === MIC_START_FAILED_LABEL) stopDeepgramMic()
    else if (navigator.maxTouchPoints > 0) pauseMicForTap('the page left the screen')
    return
  }
  if (!document.hidden && _recording) {
    if (_backend === 'deepgram') {
      // Resume AudioContext if suspended (tab came back from background)
      if (!retryFailedDeepgramMic('page visible') && _deepgramContext?.state === 'suspended') {
        vlog('visibilitychange: resuming AudioContext')
        void resumeDeepgramContext('foreground resume')
      }
      if (_micPausedForBackground) {
        showHud(MIC_PAUSED_LABEL, '#c8956a')
        fadeHud(5000)
      }
      // Ensure bridge WS is up
      if (!_deepgramRelayConnected) {
        vlog('visibilitychange: bridge disconnected — reconnecting')
        connectDeepgramBridge(_deepgramRelayGeneration)
      }
      // Foreground again → restore upstream (reconcileUpstream sends `start`).
      reconcileUpstream()
      return
    }
    // Tab became visible again — Chrome may have suspended recognition.
    // Restart it cleanly.
    const dying = _recognition
    if (dying) {
      dying.onresult = null
      dying.onend = null
      dying.onsoundstart = null
      try { dying.abort() } catch { /* a recognizer that already stopped throws on abort; nothing to undo */ }
    }
    _recognition = null
    if (!_recording) return
    _setupRecognition()
    try {
      _recognition.start()
    } catch (err) {
      if (err.name !== 'InvalidStateError') throw err
      setTimeout(() => { if (_recording) _recognition.start() }, 100)
    }
  }
}

export async function initVoice() {
  if (_initialized) return true

  _initialized = true

  // Voice backend selection is EXPLICIT ONLY. The backend is whatever the user
  // enabled in Preferences — there is no URL override, no implicit default, no
  // auto-selection (not even the protective iPad→deepgram one), and no fallback.
  // If nothing is enabled, voice stays OFF and silent. This is the rule that
  // keeps any backend the user didn't choose — in particular iOS/Chrome Web
  // Speech, whose start/stop earcon ignores the silent switch — from ever
  // running unbidden.
  // Wait for the saved pref to load before committing — never pick a backend
  // before we know what the user actually selected. Cap at 2s.
  await Promise.race([whenPrefsLoaded(), new Promise(r => setTimeout(r, 2000))])
  let prefBackend = getPref('voice-backend')   // 'deepgram-sdk' | 'whisper' | 'chrome' | '' (off)
  let prefMeter = getPref('voice-hud-meter')
  let prefIndicatorMode = getPref('voice-indicator-mode')

  if (prefBackend === 'chrome') {
    _backend = 'chrome'
    console.log('voice: using Chrome Web Speech API (explicitly enabled)')
  } else if (prefBackend === 'whisper') {
    _backend = 'whisper-stream'
    try {
      await fetch('/api/voice/whisper/start', { method: 'POST' })
    } catch (err) {
      console.warn('voice: whisper lazy-start request failed', err)
    }
    // Connect lazily. If the bridge never comes up, voice is simply unavailable
    // — we do NOT fall back to anything that could make a sound.
    _whisperAvailable = true
    connectWhisperBridge()
    console.log('voice: using whisper-stream backend (explicitly enabled)')
  } else if (prefBackend === 'deepgram' || prefBackend === 'deepgram-sdk') {
    _backend = 'deepgram'
    try {
      const res = await fetch('/api/voice/deepgram-sdk/start', { method: 'POST' })
      setDirectBridgeUrl((await res.json())?.directUrl)
    } catch (err) {
      console.warn('voice: deepgram lazy-start request failed', err)
    }
    // Connect lazily when recording starts. No probe-and-fallback: if the bridge
    // is unreachable, recording just does nothing — never a fallback.
    _deepgramAvailable = true
    console.log('voice: using deepgram SDK backend (explicitly enabled)')
  } else {
    // No backend enabled → voice is OFF. Nothing runs, nothing makes a sound.
    _backend = 'none'
    console.log('voice: no backend enabled — voice off (select one in Preferences)')
  }

  // Ground-truth diagnostic — lands in ~/.config/tlda/client.log so we can see
  // exactly which backend a device chose (and why) without a console.
  log.info('voice', 'backend selected', {
    backend: _backend,
    prefBackend,
    isTouch: _isTouchDevice,
    maxTouchPoints: typeof navigator !== 'undefined' ? navigator.maxTouchPoints : null,
    hostname: location.hostname,
  })

  if (_backend === 'chrome' && !SpeechRecognition) {
    console.warn('voice: chrome selected but SpeechRecognition unavailable — voice off')
    _backend = 'none'
  }

  // initVoice() runs at FleetChatShape module load, which can beat fleet login
  // and the async loadPrefs() call. If the 2s startup cap fires first, keep the
  // initialized voice shell alive and apply the saved backend when prefs arrive.
  subscribePref(() => {
    const nextPrefBackend = getPref('voice-backend')
    if (nextPrefBackend !== prefBackend) {
      prefBackend = nextPrefBackend
      setBackend(nextPrefBackend)
    }
    const nextPrefMeter = getPref('voice-hud-meter')
    if (nextPrefMeter !== prefMeter) {
      prefMeter = nextPrefMeter
      paintMicLevel()
    }
    // Voice indicator live switch: re-resolve the surface immediately, so
    // flipping between Floating HUD and In composer repaints at once.
    const nextPrefIndicator = getPref('voice-indicator-mode')
    if (nextPrefIndicator !== prefIndicatorMode) {
      prefIndicatorMode = nextPrefIndicator
      _composerTransientText = null
      if (_recording) showRecordingHud()
      renderVoiceIndicator()
    }
    // "Agent subtitles" off means off now, not off for the next one. The gate in
    // maybeShowRadioSubtitleForIncomingChat only decides whether the NEXT card
    // appears, and two paths leave a visible one with no collapse timer at all:
    // dictating a reply (setRadioDraftText) and expanding the transcript, which
    // re-arms the timer only on collapse. So unchecking the box while reading a
    // subtitle used to do nothing at all, for as long as it was left there.
    if (_radioExpanded && !getPref('radio-subtitles-enabled')) collapseRadioSubtitle()
  })

  // Configured voice shortcut: tap counting within 300ms windows.
  //   1 tap  → toggle recording
  //   2 taps → soft reset (kill playwright, getUserMedia cycle, restart)
  //   3 taps → kill Chrome and reopen (tlda://voice-reset)
  //
  // The handler is installed on document AND on any iframe contentDocuments
  // (via MutationObserver) so the shortcut works regardless of where focus is.
  function voiceShortcutHandler(e) {
    if (e.code !== getPref('voice-toggle-key')) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (e.repeat) return
    voiceTap()
  }
  document.addEventListener('keydown', voiceShortcutHandler, true)

  // Watch for iframes and inject the shortcut handler into their documents.
  // Without this, the shortcut is invisible when an iframe has focus.
  const _hookedIframes = new WeakSet()
  function hookIframe(iframe) {
    if (_hookedIframes.has(iframe)) return
    _hookedIframes.add(iframe)
    const tryHook = () => {
      try {
        const doc = iframe.contentDocument
        if (doc) doc.addEventListener('keydown', voiceShortcutHandler, true)
      } catch {} // cross-origin iframes — can't hook, that's fine
    }
    tryHook()
    iframe.addEventListener('load', tryHook)
  }
  // Hook existing iframes
  for (const iframe of document.querySelectorAll('iframe')) hookIframe(iframe)
  // Hook future iframes via MutationObserver
  new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeName === 'IFRAME') hookIframe(node)
        if (node.querySelectorAll) {
          for (const iframe of node.querySelectorAll('iframe')) hookIframe(iframe)
        }
      }
    }
  }).observe(document.body, { childList: true, subtree: true })

  if (_micChannel) {
    _micChannel.onmessage = (e) => {
      if (e.data === 'mic-start') stopRecording()
    }
  }

  // Abort recognition before page unload to prevent WebKit crash
  // (SpeechRecognitionServer::messageSenderConnection segfault when
  // the recognition callback fires into a destroyed IPC channel)
  window.addEventListener('beforeunload', () => {
    if (_recognition) {
      try { _recognition.abort() } catch {}
      _recognition = null
    }
  })

  // Also abort when tab goes hidden — Safari suspends recognition but
  // the callback can fire during the suspension transition.
  document.addEventListener('visibilitychange', onVoiceVisibilityChange)
  window.addEventListener('pagehide', () => {
    const saveDraft = _activeTargetHandle?.savePendingDraft
    if (saveDraft && _activeTextarea && !_documentRecording) {
      showPendingTrickleWords({ allowDisconnectedTextarea: true, saveDraft })
    }
  })

  // Composer indicator fallback: the owning composer scrolling or resizing
  // off screen hands the indicator back to the floating HUD (rAF-throttled;
  // the 1 Hz watchdog backstops pans and repaints that emit no event).
  window.addEventListener('scroll', scheduleVoiceVisibilityCheck, { capture: true, passive: true })
  window.addEventListener('resize', scheduleVoiceVisibilityCheck)

  const backend = _backend === 'deepgram' ? 'deepgram-sdk' : _backend === 'whisper-stream' ? 'whisper' : 'Web Speech API'
  console.log(`voice: initialized v8 — ${backend} — BroadcastChannel: ${!!_micChannel}`)
  if (typeof window !== 'undefined') {
    const params = new URLSearchParams(window.location.search)
    if (params.get('pw') === '1' || params.get('conversational') === '1') {
      window.__tldaVoiceTest = __test
    }
  }
  if (!_recording) showHud('off', '#9370db')
  if (shouldAutoStartOnInit(_isTouchDevice, _backend)) startRecording()
  return _backend !== 'none'
}

// --- Public controls ---

/** @param {HTMLTextAreaElement | null} [composer] */
export function toggleRecording(composer) {
  if (tapFailedMic('tap')) return
  if (_recording && _micPausedForBackground) { resumeMicFromTap(); return }
  if (!_recording) { startRecording(); return }
  // Compact writes straight to the field. Closing the bridge now would
  // discard words already on their way to that field.
  const draftKey = composer?.dataset.composerDraftKey
  if (draftKey && composer === _activeTextarea && _backend === 'deepgram' && !_documentRecording) {
    const generation = _deepgramRelayGeneration
    const stop = () => {
      // A switch moves the field, but only a new recording supersedes Stop.
      if (deepgramRelayAuthorityIsCurrent(generation)) stopRecording()
    }
    if (waitForVoiceFinal({ draftKey, stop })) return
  }
  stopRecording()
}

export function restartRecording() {
  if (!_recording) return
  if (_backend === 'deepgram') {
    showRecordingHud()
    return
  }
  stopRecording()
  startRecording()
}

export { sendCurrentText, stopRecording }

// --- State queries ---

export function isRecording() { return _recording }
export function getActiveVoiceTextarea() { return _activeTextarea }
export function isRecordingInto(field) {
  return _recording && !_documentRecording && !!field && field === _activeTextarea
}
export function isVoiceAccumulatorActive() { return Boolean(_accumulator) }
export function hasActiveVoiceTarget() {
  return Boolean(_documentRecording || (_activeTextarea && _activeTextarea.isConnected !== false) || _accumulator || _voiceDumping)
}
export function addVocabReplacement(pattern, replacement) {
  VOCAB_REPLACEMENTS.push([pattern, replacement])
}
export function setMathMode(on) {
  _mathMode = on
  if (_recording) showRecordingHud()
}
export function isMathMode() { return _mathMode }
export function getSpeechEpoch() { return _speechEpoch }
export function getBackend() { return _backend }
export function isWhisperAvailable() { return _whisperAvailable }
export const __test = {
  forceDeepgram() { _backend = 'deepgram' },
  setRecording(value) { _recording = !!value },
  deepgramMessage(message) { onDeepgramMessage({ data: JSON.stringify(message) }, _deepgramWs) },
  enterEdit(trigger) { enterEdit(trigger) },
  connectBridge() { connectDeepgramBridge(_deepgramRelayGeneration) },
  // A stand-in relay socket with the bridge already acknowledging the current epoch.
  setRelaySocket(ws) {
    resetPcmPosition()
    _deepgramWs = ws
    _deepgramRelayConnected = true
    _relayMissingSince = null
    _deepgramRecognizerRelay = ws
    _deepgramRecognizerStatus = 'connected'
    _deepgramReadyEpoch = _speechEpoch
    _deepgramPcmPaused = false
    _dgUpstreamPaused = false
    _timedAudioSupported = false
    if (!_lastMicFrameTime) _lastMicFrameTime = Date.now()
  },
  sendAudioChunk(buffer) {
    _lastMicFrameTime = Date.now()
    return sendDeepgramAudioChunk(buffer)
  },
  startDeepgramMic() { return startDeepgramMic() },
  stopDeepgramMic() { stopDeepgramMic() },
  setLastMicFrameTime(ts) { _lastMicFrameTime = ts },
  setRecognizerStatus(status) { _deepgramRecognizerStatus = status },
  setHealthLabel(label) { _voiceHealthLabel = label },
  runLivenessWatchdog() { runVoiceLivenessWatchdog() },
  workletMessage(data) { _deepgramWorklet?.port?.onmessage?.({ data }) },
  healthLabel(now) { return deepgramHealthLabel(now) },
  livenessStatus(now) { return voiceLivenessStatus(now) },
  statusLabel() { return voiceStatusLabel() },
  queueBacklogFrame(buffer) { _deepgramAudioBacklog.push(_speechEpoch, buffer) },
  backlogSnapshot() { return _deepgramAudioBacklog.snapshot() },
  voiceLogs() { return [..._voiceLogs] },
  boundaryTelemetry() { return { ..._voiceBoundaryTelemetry } },
  state() {
    return {
      backend: _backend,
      recording: _recording,
      speechEpoch: _speechEpoch,
      state: _state,
      left: _left,
      interim: _interim,
      right: _right,
      spanOpen: !!_span,
      submittedCarryArmed: !!_dgCarriedSubmittedText,
      dgIgnoreUntilUtteranceEnd: !!_dgIgnoreUntilUtteranceEnd,
      activeTextarea: _activeTextarea,
      activeTargetTargets: activeSendTargets(),
      targetLabel: targetLabel(),
      hasRoute: voiceHasRoute(),
    }
  },
  backlogDrainTimerRunning() { return !!_deepgramBacklogDrainTimer },
  // What the visibilitychange handler runs when the tab is hidden or shown.
  reconcileUpstream() { reconcileUpstream() },
  upstreamPaused() { return _dgUpstreamPaused },
  micPausedForTap() { return _micPausedForBackground },
  setMicPausedForTap(value) { _micPausedForBackground = !!value },
  setInputLevel(level) { setMicInputLevel(level) },
  indicatorState() { return getVoiceIndicatorState() },
  renderIndicator() { return renderVoiceIndicator() },
  composerTarget() { return voiceComposerTarget() },
  activateIndicator() { return activateVoiceIndicatorStatus() },
  reasonShort() { return voiceReasonShort() },
  speechHeardAt(ms, soundMs) { _speechHeardAt = ms; _soundMsSinceFinal = soundMs },
  setMicAudible(value, lastResultAgoMs = null) { _micAudible = !!value; if (lastResultAgoMs !== null) _lastResultTime = Date.now() - lastResultAgoMs },
  cause() { return voiceCause() },
  causeDetails() { return voiceCauseDetails() },
  tick() { runVoiceLivenessWatchdog() },
  pendingSpeechText() { return pendingSpeechText() },
  backlogSeconds() { return _deepgramAudioBacklog.bytes / PCM_BYTES_PER_SECOND },
  advanceSpeechEpoch(reason) { advanceSpeechEpoch(reason) },
  queueSpeech(seconds) { _deepgramAudioBacklog.push(_speechEpoch, new Int16Array(Math.round(seconds * PCM_BYTES_PER_SECOND / 2)).buffer) },
  discardQueuedSpeech(reason) { clearDeepgramAudioBacklog(reason) },
  markVoiceResult() { markVoiceResult() },
  pendingMarkActive() { return _pendingMarkActive },
  visibilityChange() { onVoiceVisibilityChange() },
  setSessionVoiceInput(id) { _sessionVoiceInput = id },
  replaceDeepgramMicStream(opts) { return replaceDeepgramMicStream(opts) },
  noteDeepgramPcmFrameForTest(hasNonZero, atMs) { _deepgramSuppressionMonitor?.notePcmFrame(hasNonZero, atMs) },
  resetForVoiceTest() {
    if (_pendingVoiceSend) {
      clearTimeout(_pendingVoiceSend.timer)
      clearTimeout(_pendingVoiceSend.settleTimer)
      clearTimeout(_pendingVoiceSend.pauseTimer)
      _pendingVoiceSend = null
    }
    resetPcmPosition()
    _unansweredPcm = []
    _soundMsSinceFinal = 0
    _voiceFrames = newVoiceFrames()
    _voiceTransitions.reset()
    stopDeepgramBacklogDrain()
    stopDeepgramMic()
    stopVoiceLivenessWatchdog()
    _recording = false
    _backend = 'none'
    _removeInputListeners?.()
    _state = 'edit'
    _left = _interim = _right = ''
    _span = null
    _activeTextarea = null
    _activeTargetHandle = null
    _activeTargetTargetsKey = ''
    _activeTargetHasTargetsKey = false
    _accumulator = null
    _documentRecording = null
    _voiceDumping = false
    _speechEpoch = 0
    _lastUserEditAt = 0
    _carriedSpeechEpoch = null
    _editShownInterim = ''
    _editCommittedPrefix = ''
    _nativeComposition = null
    clearDeferredTyping()
    _asmPrevLeft = ''
    _lastVoiceRetargetTextarea = null
    _lastVoiceRetargetAt = 0
    _deepgramWs = null
    _deepgramRelayConnected = false
    _timedAudioSupported = false
    _participantTranscriptsSupported = false
    if (_collaboratorTranscriptCapture) {
      _collaboratorTranscriptCapture.stop()
      _collaboratorTranscriptCapture = null
    }
    _recordingTranscripts.clear()
    _transcriptVoiceOwner = null
    _transcriptOnly = false
    _deepgramRecognizerRelay = null
    _deepgramRecognizerStatus = null
    _deepgramReadyEpoch = null
    _deepgramHardFailure = null
    _micRetryArmed = false
    _micMute = null
    _automaticMicReopens.length = 0
    _micPausedForBackground = false
    _speechHeardAt = null
    _voiceInputFallbackNote = null
    _sessionVoiceInput = ''
    _voiceEvents.length = 0
    _trackEndedAt = _trackMutedAt = _bridgeClosedAt = _bridgeCloseCode = _backlogSince = null
    _relayMissingSince = null
    _lostSpeech = null
    _voiceCauseDetailIndex = 0
    _lastLoggedCause = null
    _lastMicFrameTime = 0
    _lastAudioChunkTime = 0
    _zeroPcmSince = null
    _micTrackLabel = null
    _micSawNonZeroPcm = false
    _voiceHealthLabel = ''
    _lastStatusWord = null
    _micAudible = false
    _micLevel = 0
    _deepgramAudioBacklog.clear()
    resetDeepgramTextState()
    _voiceBoundaryTelemetry.messageSends = 0
    _voiceBoundaryTelemetry.lineBreaks = 0
    _voiceBoundaryTelemetry.closedSpanOnMessageSend = 0
    _voiceBoundaryTelemetry.closedSpanOnLineBreak = 0
    _voiceBoundaryTelemetry.contaminationTrimmed = 0
    _voiceBoundaryTelemetry.contaminationDropped = 0
    _voiceBoundaryTelemetry.lastBoundary = null
    _voiceLogs.length = 0
    _composerTransientText = null
    _lastVoiceIndicatorSnapshot = null
    clearComposerMeter()
    if (_voiceVisibilityRaf) { cancelAnimationFrame(_voiceVisibilityRaf); _voiceVisibilityRaf = 0 }
  },
}
let _backendSelection = 0
export async function setBackend(be) {
  if (be === 'whisper') be = 'whisper-stream' // prefs dropdown uses the short name
  if (be === 'deepgram' || be === 'deepgram-sdk') be = 'deepgram'
  if (!['', 'none', 'chrome', 'whisper-stream', 'deepgram'].includes(be)) return
  // A later choice owns the switch even if it chooses the current backend or
  // Off. An older start response must not undo it or restart capture twice.
  const selection = ++_backendSelection
  // Explicit "off": no backend enabled. Stop any recording and go silent.
  if (be === '' || be === 'none') {
    if (_recording) stopRecording()
    else if (_backend === 'deepgram') disconnectDeepgramBridge()
    _backend = 'none'
    showHud('off', '#9370db')
    return
  }
  if (be === _backend) return
  if (be === 'chrome' && !SpeechRecognition) return
  // Lazy-start the target backend on demand. init only starts the backend it
  // commits to; a live switch or late-loaded saved pref must start its selected
  // backend here instead of silently no-oping on a stale availability flag.
  if (be === 'deepgram') {
    try {
      const res = await fetch('/api/voice/deepgram-sdk/start', { method: 'POST' })
      const result = await res.json()
      if (selection !== _backendSelection) return
      setDirectBridgeUrl(result?.directUrl)
    } catch (err) {
      // Not swallowed: failing here means we did not learn which machine to send
      // his audio to, and the connect below will use the same-origin proxy. That
      // is a route change worth being able to see in a log.
      console.warn('voice: deepgram lazy-start request failed', err)
    }
    if (selection !== _backendSelection) return
    _deepgramAvailable = true
  }
  if (be === 'whisper-stream') {
    try {
      await fetch('/api/voice/whisper/start', { method: 'POST' })
      if (selection !== _backendSelection) return
    } catch (err) {
      if (selection !== _backendSelection) return
      console.warn('voice: whisper lazy-start request failed', err)
      showHud('voice: whisper unavailable', '#c8956a')
      fadeHud(2000)
      return
    }
    _whisperAvailable = true
    connectWhisperBridge()
  }
  const wasRecording = _recording
  if (wasRecording) stopRecording()
  else if (_backend === 'deepgram') disconnectDeepgramBridge()
  _backend = be
  if (wasRecording) startRecording()
  showHud(`voice: ${be === 'deepgram' ? 'deepgram-sdk' : be}`, '#9370db')
  fadeHud(2000)
}
/** @param {string | null | undefined} submittedText */
export function resetTranscript(submittedText = undefined) {
  if (_documentRecording) return
  _state = 'edit'
  advanceSpeechEpoch('reset transcript')
  _left = _interim = _right = ''
  _span = null
  if (_backend === 'deepgram') {
    if (submittedText != null) resetDeepgramTextState({ ignoreUntilUtteranceEnd: true, submittedText })
    else resetDeepgramTextState({ preserveUtteranceGuard: true })
  }
  if (_backend === 'whisper-stream') flushWhisperBridge()
  if (_recording && _recognition) {
    try { _recognition.stop() } catch {}
  }
}
