// Dictation without a microphone or a speech service.
//
// Each word is a tone of its own. The pretend speaker plays them into the
// app's microphone; the pretend service works out the words from the sound the
// app really sends it, and answers as bin/deepgram-runtime's bridge does. So
// sound that never arrives is a word that never appears, as in life.
const RATE = 16000
const FRAME = 320 // 20 ms
export const VOCABULARY = ['apples', 'baskets', 'carrots', 'daisies', 'empties', 'ferns', 'grapes', 'hedges', 'insects', 'jars', 'kettles', 'ladders', 'melons', 'nettles', 'onions', 'potatoes', 'quinces', 'radishes', 'seedlings', 'tulips', 'urns', 'violets', 'willows', 'yarrows']
const toneOf = i => 400 + i * 110

/** Gives every page of this context a microphone that hears `say`. */
export async function addMicrophone(context) {
  await context.addInitScript(() => {
    localStorage.setItem('tlda:device-pref:voice-backend', 'deepgram-sdk')
    let audio = null, tone, level
    const open = async () => {
      if (!audio) {
        audio = new AudioContext()
        tone = audio.createOscillator(); level = audio.createGain(); level.gain.value = 0
        tone.connect(level); tone.start()
        // A room is never quite silent, and the app takes real silence for a dead microphone.
        const room = audio.createOscillator(), hush = audio.createGain(); room.frequency.value = 60; hush.gain.value = 0.004; room.connect(hush); room.start()
        level.hush = hush
      }
      const out = audio.createMediaStreamDestination()
      level.connect(out); level.hush.connect(out)
      if (audio.state !== 'running') await audio.resume()
      return out.stream
    }
    window.__checksSay = async (tones, wordMs, gapMs) => {
      if (!audio) throw new Error('the microphone was never opened')
      let at = audio.currentTime + 0.02
      for (const hertz of tones) {
        tone.frequency.setValueAtTime(hertz, at); level.gain.setValueAtTime(0.4, at)
        level.gain.setValueAtTime(0, at + wordMs / 1000); at += (wordMs + gapMs) / 1000
      }
      await new Promise(done => setTimeout(done, (at - audio.currentTime) * 1000))
    }
    const devices = {
      getUserMedia: open, addEventListener() {}, removeEventListener() {}, getSupportedConstraints: () => ({}),
      enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'default', label: 'Microphone', groupId: 'one', toJSON() { return this } }],
    }
    Object.defineProperty(Navigator.prototype, 'mediaDevices', { configurable: true, get: () => devices })
  })
}

/** Which word a 20 ms frame of sound is part of, or -1 for none. */
function wordIn(frame) {
  let power = 0
  for (const sample of frame) power += sample * sample
  if (Math.sqrt(power / frame.length) < 1500) return -1
  let best = -1, most = 0
  for (let i = 0; i < VOCABULARY.length; i++) {
    const turn = 2 * Math.cos(2 * Math.PI * toneOf(i) / RATE)
    let a = 0, b = 0
    for (const sample of frame) { const next = sample + turn * a - b; b = a; a = next }
    const strength = a * a + b * b - turn * a * b
    if (strength > most) { most = strength; best = i }
  }
  return best
}

/** Stands in for the speech service on one page. */
export async function addSpeechService(page, { delayMs = 120 } = {}) {
  let socket = null, down = false, epoch = 0, carriedEpoch = null, asleep = false
  let left = new Int16Array(0), run = { word: -1, frames: 0 }, words = [], quiet = 0
  const later = message => {
    const to = socket
    const build = typeof message === 'function' ? message : () => message
    setTimeout(() => { try { if (to === socket) to?.send(JSON.stringify(build())) } catch { /* closed meanwhile */ } }, delayMs)
  }
  const result = (stamp, final, asked = false) => {
    const text = words.join(' ')
    later(() => {
      const msgEpoch = stamp === null ? (carriedEpoch ?? epoch) : stamp
      if (final && stamp !== null && stamp === carriedEpoch) carriedEpoch = null
      return { type: 'transcript', text, is_final: final, speech_final: final && !asked, from_finalize: asked, start: 0, duration: 1, timestamp: Date.now(), epoch: msgEpoch, words: [] }
    })
  }
  const finish = (asked, stamp = null) => { if (run.word >= 0 && run.frames >= 3) words.push(VOCABULARY[run.word]); run = { word: -1, frames: 0 }; if (words.length) result(stamp, true, asked); words = [] }
  const hear = samples => {
    const all = new Int16Array(left.length + samples.length); all.set(left); all.set(samples, left.length)
    let at = 0
    for (; at + FRAME <= all.length; at += FRAME) {
      const word = wordIn(all.subarray(at, at + FRAME))
      if (word === run.word) { run.frames++; run.odd = undefined }
      // The test WebKit sometimes puts a click in the sound before the app gets it,
      // and that slice can pass for another word. One such slice doesn't end a word.
      // A silent one does: that is sound gone missing.
      else if (word >= 0 && run.word >= 0 && run.odd === undefined) run.odd = word
      else {
        if (run.word >= 0 && run.frames >= 3) { words.push(VOCABULARY[run.word]); result(null, false) }
        run = { word, frames: word === run.odd ? 2 : 1 }
      }
      quiet = word < 0 ? quiet + 20 : 0
      if (quiet === 400 && words.length) { finish(false, null); later(() => ({ type: 'utterance_end', timestamp: Date.now(), epoch: carriedEpoch ?? epoch })) }
    }
    left = all.slice(at)
  }
  const ready = () => { const stamp = epoch; later({ type: 'epoch_ready', epoch: stamp }); later({ type: 'status', status: 'connected', implementation: 'sdk', epoch: stamp, recordingTranscript: 1, participantTranscripts: 1 }) }
  await page.route('**/api/voice/deepgram-sdk/start', route => route.fulfill({ json: { ok: true, started: false, remote: '', directUrl: '' } }))
  await page.routeWebSocket(/\/voice\/deepgram-sdk/, ws => {
    if (down) { ws.close({ code: 1011 }); return }
    socket = ws; carriedEpoch = null; left = new Int16Array(0); run = { word: -1, frames: 0 }; words = []
    ws.send(JSON.stringify({ type: 'hello', implementation: 'sdk', instance: 'checks', participantTranscripts: 1 }))
    ws.onMessage(message => {
      if (typeof message !== 'string') { if (!asleep) hear(new Int16Array(new Uint8Array(message).buffer)); return }
      const asked = JSON.parse(message)
      if (asked.type === 'speech_epoch') {
        if (asked.edit) {
          epoch = asked.epoch
          finish(true, null)
        } else {
          if (words.length || run.word >= 0) carriedEpoch = carriedEpoch ?? epoch
          finish(true, carriedEpoch ?? epoch)
          epoch = asked.epoch
        }
        ready()
      } // matches deepgram-sdk-bridge: edit keeps speech on the new epoch, send carries it on the old one
      else if (asked.type === 'start') setTimeout(() => { asleep = false; ready() }, asleep ? 1200 : 0)
      else if (asked.type === 'finalize') finish(true, null)
    })
  })
  return {
    say: (said, { wordMs = 180, gapMs = 70 } = {}) => page.evaluate(([tones, wordMs, gapMs]) => window.__checksSay(tones, wordMs, gapMs), [said.map(word => toneOf(VOCABULARY.indexOf(word))), wordMs, gapMs]),
    cut: () => { down = true; const was = socket; socket = null; was?.close({ code: 1011 }) },
    restore: () => { down = false },
    /** The recognizer behind the bridge goes away, with whatever it was still working out. */
    restart: () => { asleep = true; left = new Int16Array(0); run = { word: -1, frames: 0 }; words = []; quiet = 0; later({ type: 'epoch_loss', epoch }) },
    connected: () => !!socket,
  }
}
