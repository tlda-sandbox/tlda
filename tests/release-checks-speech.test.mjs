import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { addMicrophone, addSpeechService, VOCABULARY } from './release-checks/speech.mjs'

const RATE = 16000
const FRAME = 320
const toneOf = word => 400 + VOCABULARY.indexOf(word) * 110

function pcmTone(word, frames) {
  const freq = toneOf(word)
  const buf = new Int16Array(FRAME * frames)
  for (let i = 0; i < buf.length; i++) {
    buf[i] = Math.round(Math.sin(2 * Math.PI * freq * i / RATE) * 12000)
  }
  return new Uint8Array(buf.buffer)
}

function pcmSilence(frames) {
  return new Uint8Array(FRAME * frames * 2)
}

async function openFakeSpeech(delayMs = 40) {
  let wsHandler = null
  const page = {
    route: async () => {},
    routeWebSocket: async (_re, handler) => { wsHandler = handler },
  }
  await addSpeechService(page, { delayMs })
  const sent = []
  let onMsg = null
  wsHandler({
    send: raw => sent.push(JSON.parse(raw)),
    onMessage: cb => { onMsg = cb },
    close: () => {},
  })
  const control = obj => onMsg(JSON.stringify(obj))
  const audio = bytes => onMsg(bytes)
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  return { sent, control, audio, wait }
}

test('non-edit speech_epoch with a <3-frame partial never wedges later epochs', async () => {
  const { sent, control, audio, wait } = await openFakeSpeech(40)
  control({ type: 'speech_epoch', epoch: 4 })
  await wait(80)
  // Two frames (<3): finish() discards the run without emitting a final.
  audio(pcmTone('apples', 2))
  control({ type: 'speech_epoch', epoch: 5 })
  // Post-send audio arriving immediately (before delayMs) must carry epoch 5, not 4.
  audio(pcmTone('empties', 6))
  audio(pcmSilence(25))
  await wait(120)
  const transcripts = sent.filter(m => m.type === 'transcript')
  assert.ok(transcripts.length > 0, 'new-epoch speech emitted transcripts')
  assert.ok(transcripts.every(m => m.epoch === 5), `expected epoch 5, got ${JSON.stringify(transcripts)}`)
  const end = sent.find(m => m.type === 'utterance_end')
  assert.equal(end?.epoch, 5)
})

test('edit speech_epoch keeps in-flight speech on the latest edit epoch, while non-edit freezes pre-send speech', async () => {
  const { sent, control, audio, wait } = await openFakeSpeech(60)
  control({ type: 'speech_epoch', epoch: 1 })
  await wait(100)
  audio(pcmTone('apples', 5))
  // First edit bumps epoch to 2 and triggers finalize; second edit bumps to 3 before delayMs.
  control({ type: 'speech_epoch', epoch: 2, edit: true })
  await wait(15)
  control({ type: 'speech_epoch', epoch: 3, edit: true })
  await wait(120)
  const editFinal = sent.find(m => m.type === 'transcript' && m.is_final && m.from_finalize)
  assert.equal(editFinal?.text, 'apples')
  assert.equal(editFinal?.epoch, 3, 'edit finalize takes the latest edit epoch')

  sent.length = 0
  audio(pcmTone('baskets', 5))
  control({ type: 'speech_epoch', epoch: 4 })
  audio(pcmTone('carrots', 5))
  audio(pcmSilence(25))
  await wait(150)
  const baskets = sent.find(m => m.type === 'transcript' && m.is_final && m.text === 'baskets')
  const carrots = sent.find(m => m.type === 'transcript' && m.is_final && m.text === 'carrots')
  assert.equal(baskets?.epoch, 3, 'pre-send final stays frozen on epoch 3')
  assert.equal(carrots?.epoch, 4, 'post-send final moves to epoch 4')
})

async function loadFakeMicrophone(initialState = 'running') {
  let initScript = null
  await addMicrophone({ addInitScript: fn => { initScript = fn } })
  let wallMs = 0
  let audioTime = 0
  const timers = []
  const audio = {
    state: initialState,
    get currentTime() { return audioTime },
    resume: async () => { audio.state = 'running' },
    createOscillator: () => ({
      frequency: { value: 0, setValueAtTime() {} },
      connect() {},
      start() {},
    }),
    createGain: () => ({
      gain: { value: 0, setValueAtTime() {} },
      connect() {},
    }),
    createMediaStreamDestination: () => ({ stream: {} }),
  }
  const win = {}
  class FakeNavigator {}
  const ctx = {
    localStorage: { setItem() {} },
    AudioContext: function () { return audio },
    Navigator: FakeNavigator,
    window: win,
    performance: { now: () => wallMs },
    setTimeout: (cb, ms) => { timers.push({ cb, at: wallMs + ms }) },
  }
  vm.runInNewContext(`(${initScript.toString()})()`, ctx)
  await FakeNavigator.prototype.mediaDevices.getUserMedia()
  const tickTo = async (targetMs, nextAudioTime) => {
    while (timers.length) {
      timers.sort((a, b) => a.at - b.at)
      if (timers[0].at > targetMs) break
      const timer = timers.shift()
      wallMs = timer.at
      audioTime = nextAudioTime(wallMs)
      timer.cb()
      await Promise.resolve()
      await Promise.resolve()
    }
    wallMs = targetMs
    audioTime = nextAudioTime(wallMs)
    await Promise.resolve()
    await Promise.resolve()
  }
  return { win, audio, tickTo }
}

test('__checksSay waits for audio.currentTime when it lags behind wall clock', async () => {
  const { win, tickTo } = await loadFakeMicrophone()
  let done = false
  const saying = win.__checksSay([400, 510], 180, 20).then(() => { done = true })
  // Scheduled end is 0.02 + 2 * 0.20 = 0.42s, but audio clock runs at 0.5x wall clock.
  await tickTo(420, ms => ms / 2000)
  assert.equal(done, false, 'must not resolve at wall-clock 420ms while audio.currentTime is 0.21s')
  await tickTo(800, ms => ms / 2000)
  assert.equal(done, false, 'must not resolve at audio.currentTime 0.40s before 0.42s')
  await tickTo(900, ms => ms / 2000)
  await saying
  assert.equal(done, true, 'resolves once audio.currentTime reaches scheduled end')
})

test('__checksSay fails loudly if audio.currentTime stalls before scheduled end', async () => {
  const { win, audio, tickTo } = await loadFakeMicrophone()
  audio.state = 'suspended'
  let caught = null
  const saying = win.__checksSay([400], 180, 20).catch(err => { caught = err })
  await tickTo(100, () => 0.1)
  assert.equal(caught, null, 'must not fail before stall threshold')
  await tickTo(3200, () => 0.1)
  await saying
  assert.equal(caught?.name, 'Error', 'rejects when audio clock stops advancing')
  assert.match(caught?.message ?? '', /microphone audio clock stalled at 0\.100s before 0\.220s \(state=suspended, stalledMs=\d+\)/)
})
