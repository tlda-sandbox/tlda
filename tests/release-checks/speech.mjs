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

// Evaluated in the browser. Quiet means one continuous line, not a row
// of minimum-height bars or an invisible recording indicator.
export function quietLine(wave) {
  const line = getComputedStyle(wave, '::before')
  return !wave.hasAttribute('data-speaking') && getComputedStyle(wave).opacity === '1'
    && line.content !== 'none' && line.height === '1px' && +line.opacity > 0 && +line.opacity < 1
    && line.backgroundColor !== 'rgba(0, 0, 0, 0)' && wave.clientWidth > 0
    && Math.abs(parseFloat(line.width) - wave.clientWidth) < 1
    && wave.childElementCount > 0 && Array.from(wave.children).every(bar => bar.getBoundingClientRect().height === 0)
}

/** Gives every page of this context a microphone that hears `say`. */
export async function addMicrophone(context, { roomLevel = 0.004 } = {}) {
  await context.addInitScript(roomLevel => {
    localStorage.setItem('tlda:device-pref:voice-backend', 'deepgram-sdk')
    let audio = null, tone, level
    const open = async () => {
      if (!audio) {
        audio = new AudioContext()
        tone = audio.createOscillator(); level = audio.createGain(); level.gain.value = 0
        tone.connect(level); tone.start()
        // A room is never quite silent, and the app takes real silence for a dead microphone.
        const room = audio.createOscillator(), hush = audio.createGain(); room.frequency.value = 60; hush.gain.value = roomLevel; room.connect(hush); room.start()
        level.hush = hush
      }
      const out = audio.createMediaStreamDestination()
      level.connect(out); level.hush.connect(out)
      if (audio.state !== 'running') await audio.resume()
      window.__checksMicTrack = out.stream.getAudioTracks()[0]
      return out.stream
    }
    window.__checksSay = async (tones, wordMs, gapMs) => {
      if (!audio) throw new Error('the microphone was never opened')
      let at = audio.currentTime + 0.02
      for (const hertz of tones) {
        tone.frequency.setValueAtTime(hertz, at); level.gain.setValueAtTime(0.4, at)
        level.gain.setValueAtTime(0, at + wordMs / 1000); at += (wordMs + gapMs) / 1000
      }
      let lastTime = audio.currentTime
      let lastProgressAt = performance.now()
      const maxStallMs = 3000
      while (audio.currentTime < at) {
        const remainingMs = (at - audio.currentTime) * 1000
        await new Promise(done => setTimeout(done, Math.min(50, Math.max(10, remainingMs))))
        const now = audio.currentTime
        if (now >= at) break
        if (now > lastTime) {
          lastTime = now
          lastProgressAt = performance.now()
        } else if (performance.now() - lastProgressAt >= maxStallMs) {
          throw new Error(`microphone audio clock stalled at ${now.toFixed(3)}s before ${at.toFixed(3)}s (state=${audio.state}, stalledMs=${Math.round(performance.now() - lastProgressAt)})`)
        }
      }
    }
    const devices = {
      getUserMedia: open, addEventListener() {}, removeEventListener() {}, getSupportedConstraints: () => ({}),
      enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'default', label: 'Microphone', groupId: 'one', toJSON() { return this } }],
    }
    Object.defineProperty(Navigator.prototype, 'mediaDevices', { configurable: true, get: () => devices })
  }, roomLevel)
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
export async function addSpeechService(page, { delayMs = 120, vocabulary = VOCABULARY, splitFinal = false } = {}) {
  // Each non-edit speech_epoch replaces the box so pre-send results stay frozen
  // on the old epoch and new-epoch audio can never inherit it; edit advances
  // update liveEpoch.value in place, matching deepgram-sdk-bridge.mjs.
  let socket = null, down = false, liveEpoch = { value: 0 }, asleep = false
  let left = new Int16Array(0), run = { word: -1, frames: 0 }, words = [], quiet = 0
  let receivedBytes = 0, heardThrough = 0
  let held = null
  let lastResult = ''
  let finalizedAt = null
  const later = (message, delay = delayMs) => {
    const to = socket
    const build = typeof message === 'function' ? message : () => message
    const send = () => { try { if (to === socket) to?.send(JSON.stringify(build())) } catch { /* closed meanwhile */ } }
    if (held) held.push(send)
    else setTimeout(send, delay)
  }
  const result = (epochBox, final, asked = false) => {
    const text = words.join(' ')
    lastResult = text
    const answeredPcmBytes = heardThrough
    const through = receivedBytes
    const send = (part, end, isFinal, fromFinalize, delay) => later(() => ({
      type: 'transcript', text: part, answeredPcmBytes: Math.min(end, answeredPcmBytes),
      is_final: isFinal, speech_final: isFinal && !fromFinalize, from_finalize: fromFinalize,
      start: 0, duration: end / 32000, finalizedPcmBytes: isFinal ? end : null,
      timestamp: Date.now(), epoch: epochBox.value, words: [],
    }), delay)
    if (splitFinal && asked && words.length >= 2) {
      // The flush answered for an earlier segment. The last word had
      // already reached the service but took another 865 ms to finish.
      const first = words.slice(0, -1).join(' ')
      const last = words.at(-1)
      send(first, heardThrough - 3200, true, true, 87)
      send(last, through, false, false, 162)
      send(last, through, true, false, 952)
    } else send(text, through, final, asked)
  }
  const keepWord = () => {
    if (run.word < 0 || run.frames < 3) return false
    words.push(vocabulary[run.word])
    heardThrough = run.end
    return true
  }
  const finish = (asked, epochBox = liveEpoch) => { keepWord(); run = { word: -1, frames: 0 }; if (words.length) result(epochBox, true, asked); words = [] }
  const hear = samples => {
    const start = receivedBytes - left.byteLength
    receivedBytes += samples.byteLength
    if (asleep) return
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
        if (keepWord()) result(liveEpoch, false)
        run = { word, frames: word === run.odd ? 2 : 1 }
      }
      if (word === run.word) run.end = start + (at + FRAME) * 2
      quiet = word < 0 ? quiet + 20 : 0
      if (quiet === (splitFinal ? 1200 : 400) && words.length) { const box = liveEpoch; finish(false, box); later(() => ({ type: 'utterance_end', timestamp: Date.now(), epoch: box.value })) }
    }
    left = all.slice(at)
  }
  const ready = () => { const stamp = liveEpoch.value; later({ type: 'epoch_ready', epoch: stamp }); later({ type: 'status', status: 'connected', implementation: 'sdk', epoch: stamp, recordingTranscript: 1, participantTranscripts: 1 }) }
  await page.route('**/api/voice/deepgram-sdk/start', route => route.fulfill({ json: { ok: true, started: false, remote: '', directUrl: '' } }))
  await page.routeWebSocket(/\/voice\/deepgram-sdk/, ws => {
    if (down) { ws.close({ code: 1011 }); return }
    receivedBytes = heardThrough = 0
    socket = ws; liveEpoch = { value: 0 }; left = new Int16Array(0); run = { word: -1, frames: 0 }; words = []
    ws.onClose(() => { if (socket === ws) socket = null })
    ws.send(JSON.stringify({ type: 'hello', implementation: 'sdk', instance: 'checks', recordingTranscript: 1, participantTranscripts: 1, finalPositions: 1 }))
    ws.onMessage(message => {
      if (typeof message !== 'string') { hear(new Int16Array(new Uint8Array(message).buffer)); return }
      const asked = JSON.parse(message)
      if (asked.type === 'timed_audio') { hear(new Int16Array(Uint8Array.from(Buffer.from(asked.audio, 'base64')).buffer)); return }
      if (asked.type === 'speech_epoch') {
        if (asked.edit) {
          liveEpoch.value = asked.epoch
          finish(true, liveEpoch)
        } else {
          const prev = liveEpoch
          finish(true, prev)
          liveEpoch = { value: asked.epoch }
        }
        ready()
      }
      else if (asked.type === 'start') setTimeout(() => { asleep = false; ready() }, asleep ? 1200 : 0)
      else if (asked.type === 'finalize') {
        finalizedAt ??= receivedBytes
        if (!words.length && run.word < 0) later({ type: 'finalized', epoch: liveEpoch.value, finalizedPcmBytes: receivedBytes })
        finish(true, liveEpoch)
      }
    })
  })
  return {
    say: (said, { wordMs = 180, gapMs = 70 } = {}) => page.evaluate(([tones, wordMs, gapMs]) => window.__checksSay(tones, wordMs, gapMs), [said.map(word => toneOf(vocabulary.indexOf(word))), wordMs, gapMs]),
    cut: () => { down = true; const was = socket; socket = null; was?.close({ code: 1011 }) },
    restore: () => { down = false },
    /** The recognizer behind the bridge goes away, with whatever it was still working out. */
    restart: () => { asleep = true; left = new Int16Array(0); run = { word: -1, frames: 0 }; words = []; quiet = 0; later({ type: 'epoch_loss', epoch: liveEpoch.value }) },
    connected: () => !!socket,
    lastResult: () => lastResult,
    bytesAfterFinalize: () => finalizedAt == null ? null : receivedBytes - finalizedAt,
    speechStarted: () => later({ type: 'speech_started', epoch: liveEpoch.value }),
    holdReplies() {
      const replies = []
      held = replies
      return () => { held = null; for (const send of replies) send() }
    },
  }
}

/**
 * Hears sound as words: `onWord(index, ms)` as each ends, with how long before
 * the end of this sound it began, and `onQuiet()` after a pause. A busy test
 * WebKit drops a moment of sound now and then, and a person would still hear one
 * word: a break shorter than any between words doesn't end it.
 */
export function listener({ onWord, onQuiet }) {
  const breakFrames = 3
  let left = new Int16Array(0), word = -1, frames = 0, odd, quiet = 0, before = 0, broken = 0
  const end = () => { if (word >= 0 && frames >= 4) onWord(word, before); word = -1; frames = 0 }
  return {
    end,
    sound(samples) {
      const all = new Int16Array(left.length + samples.length); all.set(left); all.set(samples, left.length)
      let at = 0
      for (; at + FRAME <= all.length; at += FRAME) {
        const now = wordIn(all.subarray(at, at + FRAME))
        if (now === word) { frames += 1 + broken; broken = 0; odd = undefined }
        else if (now < 0 && word >= 0 && broken < breakFrames) broken++
        // One slice that passes for another word doesn't end this one: see above.
        else if (now >= 0 && word >= 0 && odd === undefined) odd = now
        else { before = (all.length - at) / RATE * 1000 + (frames + broken) * 20; broken = 0; end(); word = now; frames = now === odd ? 2 : 1; odd = undefined }
        quiet = now < 0 ? quiet + 20 : 0
        if (quiet === 400) onQuiet()
      }
      left = all.slice(at)
    },
  }
}

/**
 * Two cameras, whose pictures are drawn here: "Front camera" and "Back camera",
 * which faces away. It adds to the devices `addMicrophone` makes, so call that first.
 */
export async function addCameras(context) {
  await context.addInitScript(() => {
    const cameras = [['front', 'Front camera', 'user'], ['back', 'Back camera', 'environment']]
    const picture = ([id, label, facingMode]) => {
      const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 240
      const draw = canvas.getContext('2d'); let turn = 0
      const timer = setInterval(() => { draw.fillStyle = id === 'front' ? '#345' : '#543'; draw.fillRect(0, 0, 320, 240); draw.fillStyle = '#fff'; draw.fillRect(turn++ * 7 % 320, 40, 30, 30) }, 60)
      const [track] = canvas.captureStream(15).getVideoTracks(), stop = track.stop.bind(track)
      track.stop = () => { clearInterval(timer); stop() }
      Object.defineProperty(track, 'label', { value: label })
      track.getSettings = () => ({ deviceId: id, facingMode, width: 320, height: 240, frameRate: 15 })
      track.getConstraints = () => ({ deviceId: { exact: id } }); track.applyConstraints = async () => {}
      return track
    }
    const { mediaDevices } = navigator, sound = mediaDevices.getUserMedia, listed = mediaDevices.enumerateDevices
    mediaDevices.getUserMedia = async wanted => {
      const stream = wanted.audio ? await sound(wanted) : new MediaStream()
      if (wanted.video) {
        const id = wanted.video.deviceId?.exact
        const camera = id ? cameras.find(([known]) => known === id) : cameras[0]
        if (!camera) throw new DOMException('no such camera', 'OverconstrainedError')
        stream.addTrack(picture(camera))
      }
      return stream
    }
    mediaDevices.enumerateDevices = async () => [...await listed(), ...cameras.map(([deviceId, label]) => ({ kind: 'videoinput', deviceId, label, groupId: deviceId, toJSON() { return this } }))]
  })
}
