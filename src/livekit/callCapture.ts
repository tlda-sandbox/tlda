/**
 * Takes the sound of this person's own microphone, as the call sends it, for the
 * transcript. It needs no dictation, and nothing it hears reaches a message box.
 */
import { log } from '../logger'
import { reportCaptureTrouble, sayMuted, sendCallSound } from './callConnection'

const CHUNK_MS = 50
const HELD_BACK = 'Touch the page once, so your words can be written down'

let context: AudioContext | null = null
let loading: Promise<unknown> | null = null
let tap: { track: MediaStreamTrack, copy: MediaStreamTrack, source: MediaStreamAudioSourceNode, worklet: AudioWorkletNode } | null = null
let wanted: MediaStreamTrack | null = null
let troubled = false

function trouble(text: string | null) {
  if (!text && !troubled) return
  troubled = !!text
  reportCaptureTrouble(text)
}

function base64(buffer: ArrayBuffer) {
  let binary = ''
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function untap() {
  if (!tap) return
  tap.worklet.port.onmessage = null
  tap.source.disconnect()
  tap.worklet.disconnect()
  tap.copy.stop()
  tap = null
}

// A page nobody has touched since it loaded may not be allowed to listen.
function wake() {
  if (context && context.state !== 'running') void context.resume().catch(() => {})
}

/** Starts, or moves on to a replaced track. The same track again changes nothing. */
export async function captureForTranscript(track: MediaStreamTrack | null | undefined) {
  if (!track) return
  wanted = track
  if (tap?.track === track) return
  try {
    if (!context) {
      const made = context = new AudioContext()
      made.addEventListener('statechange', () => {
        if (context !== made || !wanted) return
        if (made.state === 'running') trouble(null)
      })
      for (const touch of ['pointerup', 'touchend', 'keydown']) window.addEventListener(touch, wake, true)
      loading = made.audioWorklet.addModule(`${import.meta.env.BASE_URL}deepgram-capture-worklet.js`)
      setTimeout(() => { if (context === made && wanted && made.state !== 'running') trouble(HELD_BACK) }, 1500)
    }
    wake()
    await loading
    if (wanted !== track || !context) return
    untap()
    // The call lets go of its microphone as soon as a page starts to leave, or the
    // network drops, and people go on talking. A copy goes on hearing them.
    const copy = track.clone()
    const source = context.createMediaStreamSource(new MediaStream([copy]))
    const worklet = new AudioWorkletNode(context, 'deepgram-capture')
    worklet.port.postMessage({ type: 'capture-clock', chunkMs: CHUNK_MS })
    worklet.port.onmessage = event => {
      const { pcm, endTime } = event.data ?? {}
      if (!pcm?.byteLength || !context) return
      const late = Number.isFinite(endTime) ? Math.max(0, context.currentTime - endTime) * 1000 : 0
      sendCallSound(base64(pcm), Date.now() - late)
    }
    source.connect(worklet)
    tap = { track, copy, source, worklet }
    if (context.state === 'running') trouble(null)
  } catch (error) {
    // The call goes on without this person's words; trouble() below says so on everyone's button.
    log.warn('livekit', 'transcript capture failed', { error: String(error) })
    context = null
    loading = null
    trouble(`This browser can't pass on what you say: ${error instanceof Error ? error.message : error}`)
  }
}

/** Muted, or out of the call. */
export function stopTranscriptCapture() {
  if (!wanted) return
  wanted = null
  untap()
  trouble(null)
  sayMuted()
}
