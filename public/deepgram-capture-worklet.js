// deepgram-capture-worklet.js — AudioWorklet processor for Deepgram mic capture.
//
// Runs on the audio rendering thread. Reads mono mic input, downsamples from the
// context sample rate to 16 kHz (Deepgram's configured rate), converts Float32
// [-1,1] to Int16 linear-PCM, and posts the raw ArrayBuffer to the main thread,
// which relays it to the bridge over the WebSocket.
//
// Replaces the deprecated ScriptProcessorNode (src/voice.mjs). Unlike that node,
// a worklet does not need to be connected to the destination to run, so the
// caller drops the zero-gain / output-zeroing apparatus entirely.
//
// `sampleRate` is a global in AudioWorkletGlobalScope (the context's rate).

const TARGET_SR = 16000

class DeepgramCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    // Fractional read position carried across process() calls so nearest-neighbor
    // downsampling stays continuous across 128-sample render quanta (no clicks at
    // frame boundaries, no drift).
    this._phase = 0
    this._clock = false
    // Samples waiting to be posted. A page asks for longer chunks than one
    // render quantum (under 3 ms) so it handles tens of messages a second, not
    // hundreds; one that doesn't ask gets every quantum as before.
    this._held = []
    this._heldEnd = 0
    this._chunkSamples = 0
    this.port.onmessage = event => {
      const { type, chunkMs, id } = event.data ?? {}
      if (type === 'capture-clock') {
        this._clock = true
        if (chunkMs > 0) this._chunkSamples = chunkMs * TARGET_SR / 1000
      } else if (type === 'flush') {
        // The reply follows the held samples, so the page has them all by then.
        this._post()
        this.port.postMessage({ flushed: id })
      }
    }
  }

  _post() {
    if (!this._held.length) return
    const int16 = new Int16Array(this._held)
    this._held = []
    // Transfer the buffer (zero-copy) to the main thread.
    // Opt in so an older page can keep receiving its original raw buffer.
    // Audio-thread time survives a backed-up main-thread message queue.
    this.port.postMessage(this._clock
      ? { pcm: int16.buffer, endTime: this._heldEnd }
      : int16.buffer, [int16.buffer])
  }

  process(inputs) {
    const input = inputs[0]
    const ch = input?.[0]
    if (!ch || ch.length === 0) {
      // No source: don't join what came before the gap to what comes after it.
      this._post()
      return true
    }

    const ratio = sampleRate / TARGET_SR
    // Nearest-neighbor downsample with the carried phase.
    let phase = this._phase
    while (phase < ch.length) {
      const s = Math.max(-1, Math.min(1, ch[Math.floor(phase)]))
      this._held.push(s < 0 ? s * 0x8000 : s * 0x7fff)
      phase += ratio
    }
    this._phase = phase - ch.length // carry remainder into the next quantum

    this._heldEnd = (currentFrame + ch.length) / sampleRate
    if (this._held.length >= this._chunkSamples) this._post()
    return true // keep the processor alive
  }
}

registerProcessor('deepgram-capture', DeepgramCaptureProcessor)
