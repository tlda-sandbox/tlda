// What a call needs besides tlda, run on this machine only: LiveKit, which
// carries the sound, and a stand-in for the speech service, which hears each
// person's tones as words.
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { openSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { unusedPorts } from './app-copy.mjs'
import { VOCABULARY, listener } from './speech.mjs'

const SECRET = 'a-secret-only-these-checks-use-for-one-run'

export async function startCallServices({ appDir, dir }) {
  const [http, tcp, udp] = await unusedPorts(3)
  const first = Math.min(udp, 60_000)
  writeFileSync(join(dir, 'livekit.yaml'), `port: ${http}
bind_addresses: ["127.0.0.1"]
rtc: { tcp_port: ${tcp}, port_range_start: ${first}, port_range_end: ${first + 200}, node_ip: 127.0.0.1, use_external_ip: false, enable_loopback_candidate: true, ips: { includes: [127.0.0.1/32] } }
keys: { checks: ${SECRET} }
`)
  const log = openSync(join(dir, 'livekit.log'), 'a')
  const livekit = spawn('livekit-server', ['--config', join(dir, 'livekit.yaml')], { stdio: ['ignore', log, log] })
  livekit.on('error', () => {}) // the wait below says it is missing

  const { WebSocketServer } = createRequire(join(appDir, 'package.json'))('ws')
  const speech = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise((resolve, reject) => { speech.once('listening', resolve); speech.once('error', reject) })
  const heard = new Map() // name → chunks of sound
  const doubled = []
  speech.on('connection', socket => {
    const people = new Map()
    const answer = (id, person, final) => {
      if (person.words.length) socket.send(JSON.stringify({ type: 'participant_transcript', participantId: id, is_final: final, text: person.words.map(({ word }) => word).join(' '), words: person.words.map(({ at }) => ({ startMs: at, endMs: at + 100 })) }))
      if (final) person.words = []
    }
    socket.on('message', raw => {
      const { type, participantId: id, participantName: name, audio, endMs } = JSON.parse(String(raw))
      let person = people.get(id)
      if (type === 'participant_audio') {
        if (!person) {
          person = { words: [] }
          person.hear = listener({
            onWord: (word, before) => { const at = person.endMs - before; if (person.last?.word === word) doubled.push(`${name}’s “${VOCABULARY[word]}”, ${Math.round(at - person.last.at)} ms after it began`); person.last = { word, at }; person.words.push({ word: VOCABULARY[word], at: person.endMs - before }); answer(id, person, false) },
            onQuiet: () => answer(id, person, true),
          })
          people.set(id, person)
        }
        const bytes = Buffer.from(audio, 'base64')
        person.endMs = endMs
        heard.set(name, (heard.get(name) || 0) + 1)
        person.hear.sound(new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length)))
      } else if (type === 'participant_finalize' && person) { person.hear.end(); answer(id, person, true) }
    })
  })

  const deadline = Date.now() + 15_000
  while (!await fetch(`http://127.0.0.1:${http}`).then(answer => answer.ok, () => false)) {
    if (Date.now() > deadline) throw new Error('LiveKit did not start. setup.sh installs livekit-server; its log is livekit.log.')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return {
    env: { LIVEKIT_URL: `ws://127.0.0.1:${http}`, LIVEKIT_API_KEY: 'checks', LIVEKIT_API_SECRET: SECRET },
    serverSettings: { deepgramBridgeUrl: `ws://127.0.0.1:${speech.address().port}` },
    /** How much of this person's sound has reached the speech service. */
    soundFrom: name => heard.get(name) || 0,
    /** Words the service itself was given twice, which no transcript can tell from saying them twice. */
    doubled: () => doubled,
    stop: () => { livekit.kill(); for (const client of speech.clients) client.terminate(); speech.close() },
  }
}
