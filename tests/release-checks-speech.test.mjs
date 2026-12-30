import assert from 'node:assert/strict'
import test from 'node:test'
import { addSpeechService, VOCABULARY } from './release-checks/speech.mjs'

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
