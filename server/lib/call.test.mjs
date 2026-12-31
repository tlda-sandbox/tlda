import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'
import { createCall, readerOf } from './call.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, what) => { for (let i = 0; i < 300; i++) { const got = await check(); if (got) return got; await sleep(10) } throw new Error(`never happened: ${what}`) }
const TIMES = { returnWithin: 150, meetingEndsAfter: 400, lastWords: 200, troubleAfter: 100, gap: 1000 }

/**
 * A speech service whose "sound" is the words themselves. It settles on them
 * when asked to finish or when it hears a full stop, and until then only guesses.
 */
async function speechService(t, port = 0) {
  const server = new WebSocketServer({ host: '127.0.0.1', port })
  await new Promise(resolve => server.once('listening', resolve))
  const service = { url: `ws://127.0.0.1:${server.address().port}`, port: server.address().port, neverSettles: false, heard: [], stop: () => { for (const client of server.clients) client.terminate(); return new Promise(resolve => server.close(resolve)) } }
  server.on('connection', socket => {
    const said = new Map()
    const answer = (id, final) => {
      const words = said.get(id) || []
      if (!words.length) return
      if (final) said.set(id, [])
      socket.send(JSON.stringify({ type: 'participant_transcript', participantId: id, text: words.map(word => word.text).join(' '), is_final: final, words: words.map(({ endMs }) => ({ startMs: endMs, endMs })) }))
    }
    socket.on('message', raw => {
      const message = JSON.parse(String(raw))
      if (message.type === 'participant_audio') {
        const text = Buffer.from(message.audio, 'base64').toString()
        service.heard.push(text)
        said.set(message.participantId, [...said.get(message.participantId) || [], { text, endMs: message.endMs }])
        answer(message.participantId, text.endsWith('.') && !service.neverSettles)
      } else if (message.type === 'participant_finalize' && !service.neverSettles) answer(message.participantId, true)
    })
  })
  t.after(() => { void service.stop() })
  return service
}

function setup(t, { bridgeUrl, dir, times } = {}) {
  dir ??= mkdtempSync(join(tmpdir(), 'call-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const call = createCall({ dir, bridgeUrl, times: { ...TIMES, ...times }, titleOf: async name => `The ${name}`, log: { error() {} } })
  t.after(() => call.close())
  const browser = readerOf('a-browser-that-is-in-every-call-here')
  const open = (name, reader = browser) => {
    const page = Object.assign(new EventEmitter(), { readyState: 1, seen: null, send(text) { const message = JSON.parse(text); if (message.type === 'call') page.seen = message } })
    const tell = message => page.emit('message', JSON.stringify(message))
    call.connect(page, reader)
    return {
      page, tell,
      join: (project = null) => { tell({ type: 'join', identity: name, name }); tell({ type: 'place', project }) },
      say: text => { for (const word of text.split(' ')) tell({ type: 'sound', pcm: Buffer.from(word).toString('base64') }) },
      vanish: () => { page.readyState = 3; page.emit('close') },
    }
  }
  const transcript = async () => { const [latest] = await call.list(browser); return latest ? await call.read(latest.id, { reader: browser }) : '' }
  return { call, dir, open, browser, transcript, has: text => until(async () => (await transcript()).includes(text) && transcript(), text) }
}
/** The document without times, and without repeated headings, as one string per paragraph. */
const paragraphs = text => text.split('\n').filter(Boolean).map(line => line.replace(/ · \d{4}-\d\d-\d\d \d\d:\d\d UTC/, '')).slice(1)

test('who said what, and in which project', async t => {
  const { open, has } = setup(t, { bridgeUrl: (await speechService(t)).url })
  const robin = open('Robin'), wren = open('Wren'), watcher = open('Finch')
  robin.join('north-bed')
  await until(() => watcher.page.seen?.people.length === 1, 'a page not in the call sees Robin in it')
  assert.deepEqual([watcher.page.seen.people[0].name, watcher.page.seen.transcript], ['Robin', 'on'])
  wren.join()
  robin.say('hello wren.'); await has('hello wren.')
  wren.say('morning.'); await has('morning.')
  robin.tell({ type: 'place', project: 'south-bed' }); await sleep(5); robin.say('look here.')
  assert.deepEqual(paragraphs(await has('look here.')), [
    '*Robin joined*', '*Wren joined*',
    '**Robin** · [The north-bed](/?project=north-bed)', 'hello wren.',
    '**Wren** · the index', 'morning.',
    '**Robin** · [The south-bed](/?project=south-bed)', 'look here.',
  ])
})

test('a reload in the middle of a sentence loses none of it, and is not leaving', async t => {
  const { open, has, call, browser } = setup(t, { bridgeUrl: (await speechService(t)).url })
  const before = open('Robin'); before.join('north-bed'); before.say('I was just saying'); await sleep(30)
  before.vanish()
  const after = open('Robin'); after.join('north-bed'); after.say('that it reloaded.')
  const text = await has('that it reloaded.')
  await sleep(TIMES.returnWithin + TIMES.lastWords + 50)
  assert.deepEqual(paragraphs(text).filter(line => !line.startsWith('**')), ['*Robin joined*', 'I was just saying', 'that it reloaded.'])
  assert.equal(call.state().people.length, 1)
  assert.equal((await call.list(browser)).length, 1)
})

test('last words are written even if the service never settles on them', async t => {
  const service = await speechService(t); service.neverSettles = true
  const { open, has } = setup(t, { bridgeUrl: service.url })
  const robin = open('Robin'); robin.join(); robin.say('see you tomorrow'); await sleep(40); robin.tell({ type: 'leave' })
  assert.deepEqual(paragraphs(await has('left')).slice(-2), ['see you tomorrow', '*Robin left*'])
})

test('the speech service going away loses nothing, and people are told', async t => {
  const service = await speechService(t)
  const { open, has } = setup(t, { bridgeUrl: service.url })
  const robin = open('Robin'); robin.join(); robin.say('one two.'); await has('one two.')
  robin.say('three'); await sleep(30); await service.stop()
  robin.say('four'); await until(() => robin.page.seen.transcript === 'failing', 'told of the failure')
  const again = await speechService(t, service.port)
  robin.say('five.')
  const text = await has('five.')
  assert.deepEqual(paragraphs(text).slice(1).filter(line => !line.startsWith('**')).join(' '), 'one two. three four five.')
  assert.ok(again.heard.length); await until(() => robin.page.seen.transcript === 'on', 'told it works again')
})

test('anybody can pause it for everybody, and the document says so', async t => {
  const { open, has, transcript } = setup(t, { bridgeUrl: (await speechService(t)).url })
  const robin = open('Robin'), wren = open('Wren'); robin.join(); wren.join()
  robin.say('on the record'); await sleep(30); wren.tell({ type: 'pause' })
  await until(() => robin.page.seen.transcript === 'paused', 'Robin sees the pause'); assert.equal(robin.page.seen.pausedBy, 'Wren')
  robin.say('off the record.'); await has('paused'); robin.tell({ type: 'resume' }); await has('resumed'); robin.say('back on.'); await has('back on.')
  assert.deepEqual(paragraphs(await transcript()).filter(line => !line.startsWith('**')).slice(2), ['on the record', '*Wren paused the transcript*', '*Robin resumed the transcript*', 'back on.'])
})

test('a quick pause and resume are written in order, around what was said', async t => {
  const { open, has } = setup(t, { bridgeUrl: (await speechService(t)).url })
  const robin = open('Robin'), wren = open('Wren'); robin.join(); wren.join()
  robin.tell({ type: 'pause' }); await until(() => robin.page.seen?.transcript === 'paused', 'paused')
  robin.tell({ type: 'resume' }); await until(() => robin.page.seen.transcript === 'on', 'resumed'); await sleep(5); wren.say('go on.')
  assert.deepEqual(paragraphs(await has('go on.')).slice(2), ['*Robin paused the transcript*', '*Robin resumed the transcript*', '**Wren** · the index', 'go on.'])
})

test('two people leaving together both leave, and nobody else is said to', async t => {
  const { open, has, transcript, call } = setup(t, { bridgeUrl: (await speechService(t)).url })
  const before = open('Robin'), wren = open('Wren'); before.join(); wren.join(); before.say('bye now.'); await has('bye now.')
  before.vanish(); const robin = open('Robin'); robin.join(); await sleep(20)
  for (const person of [robin, wren]) { person.tell({ type: 'muted' }); person.tell({ type: 'leave' }) }
  await has('Wren left'); await has('Robin left')
  assert.equal((await transcript()).match(/left/g).length, 2)
  assert.deepEqual(call.state().people, [])
})

const wav = text => Buffer.from(text).toString('base64')
/** Says one word at a time by the speaker's own clock, in ms. */
const at = (person, when, word) => person.tell({ type: 'sound', pcm: wav(word), when })
const spokenAndMarked = text => paragraphs(text).filter(line => !line.startsWith('**')).slice(1)

test('sound that never arrives is marked where it is missing', async t => {
  const { open, has } = setup(t, { bridgeUrl: (await speechService(t)).url })
  const robin = open('Robin'); robin.join()
  at(robin, 1000, 'before'); await sleep(20); robin.vanish()
  const back = open('Robin'); back.join(); await sleep(5); at(back, 5000, 'after.')
  assert.deepEqual(spokenAndMarked(await has('after.')), ['before', '*Robin’s sound was cut off for 4 seconds*', 'after.'])
})

test('being quiet, muted, paused or on a slow network is no gap', async t => {
  const { open, has, transcript } = setup(t, { bridgeUrl: (await speechService(t)).url })
  const robin = open('Robin'); robin.join()
  at(robin, 1000, 'one.'); at(robin, 1900, 'two.'); await has('two.')
  robin.tell({ type: 'muted' }); await sleep(20); at(robin, 60_000, 'three.'); await has('three.')
  robin.tell({ type: 'pause' }); robin.tell({ type: 'resume' }); await has('resumed'); at(robin, 90_000, 'four.'); await has('four.')
  await sleep(1100); at(robin, 90_500, 'five.'); await has('five.')
  assert.doesNotMatch(await transcript(), /cut off/)
})

test('somebody who never comes back was cut off, and didn’t leave', async t => {
  const { open, has, transcript } = setup(t, { bridgeUrl: (await speechService(t)).url })
  const robin = open('Robin'), wren = open('Wren'); robin.join(); wren.join()
  at(robin, 1000, 'hello.'); await has('hello.'); robin.vanish(); wren.vanish()
  await has('Robin was cut off, so their last words may be missing'); await has('Wren was disconnected')
  assert.doesNotMatch(await transcript(), /left/)
})

test('what the speech service never got is marked when it was down to the end', async t => {
  const service = await speechService(t)
  const { open, has } = setup(t, { bridgeUrl: service.url })
  const robin = open('Robin'); robin.join(); robin.say('one.'); await has('one.'); void service.stop(); await sleep(30)
  robin.say('two'); await sleep(20); robin.tell({ type: 'leave' })
  await has('some of what Robin said is missing')
})

test('a guess that was written early is not written again when the service settles', async t => {
  const service = await speechService(t); service.neverSettles = true
  const { open, has } = setup(t, { bridgeUrl: service.url })
  const robin = open('Robin'); robin.join(); robin.say('see you'); await sleep(20); robin.tell({ type: 'muted' }); await has('see you')
  service.neverSettles = false; robin.say('tomorrow.'); await has('tomorrow.')
  assert.deepEqual(spokenAndMarked(await has('tomorrow.')), ['see you', 'tomorrow.'])
})

test('one document per meeting: it goes on after a server restart, and ends when the call stays empty', async t => {
  const { url } = await speechService(t)
  const first = setup(t, { bridgeUrl: url }); const robin = first.open('Robin'); robin.join(); robin.say('before.'); await first.has('before.')
  await first.call.close()
  const second = setup(t, { bridgeUrl: url, dir: first.dir }); const back = second.open('Robin'); back.join(); back.say('after.'); await second.has('after.')
  assert.equal((await second.call.list(second.browser)).length, 1)
  assert.equal(((await second.transcript()).match(/joined/g)).length, 1)
  assert.match(await second.transcript(), /tlda restarted/)
  back.tell({ type: 'leave' }); await until(async () => (await second.call.list(second.browser))[0].endedAt, 'the meeting ends')
  const next = second.open('Robin'); next.join(); await until(async () => (await second.call.list(second.browser)).length === 2, 'a new meeting starts')
})

test('speech is text, whatever it looks like, and only a meeting can be read', async t => {
  const { open, has, call } = setup(t, { bridgeUrl: (await speechService(t)).url })
  const robin = open('Ro*bin'); robin.join(); robin.say('<img src=x> [a](b).')
  assert.ok(!(await has('src=x')).includes('<img'))
  assert.equal(await call.read('../../etc/passwd'), null)
})

test('a call is read by the browsers that were in it, and whoever has its link', async t => {
  const { open, has, call, browser } = setup(t, { bridgeUrl: (await speechService(t)).url })
  const outsider = readerOf('somebody-who-was-never-in-this-call')
  const robin = open('Robin'); robin.join(); robin.say('just between us.'); await has('just between us.')
  // Watching isn't being in it, nor is having the same name.
  open('Robin', outsider)
  const [meeting] = await call.list(browser)
  for (const reader of [outsider, null, undefined, '']) {
    assert.deepEqual(await call.list(reader), [])
    assert.equal(await call.read(meeting.id, { reader }), null)
  }
  for (const key of ['', 'x', undefined, [meeting.key], meeting.key.slice(1), meeting.key.slice(0, -1) + '~']) assert.equal(await call.read(meeting.id, { reader: outsider, key }), null)
  assert.match(await call.read(meeting.id, { key: meeting.key }), /just between us/)
  const wren = open('Wren', outsider); wren.join(); await has('Wren joined')
  assert.equal((await call.list(outsider)).length, 1)
})

test('a call from before the rule opens for nobody, and one still going then opens for those in it from then on', async t => {
  const { url } = await speechService(t)
  const first = setup(t, { bridgeUrl: url }); const robin = first.open('Robin'); robin.join(); robin.say('long ago.'); await first.has('long ago.')
  const [{ id }] = await first.call.list(first.browser)
  await first.call.close()
  const file = join(first.dir, `${id}.json`)
  const { readers, key, ...old } = JSON.parse(readFileSync(file, 'utf8'))
  assert.ok(readers.length && key)
  writeFileSync(file, JSON.stringify(old))
  const second = setup(t, { bridgeUrl: url, dir: first.dir })
  for (const as of [{ reader: second.browser }, { key: undefined }, { key: 'undefined' }, { key }]) assert.equal(await second.call.read(id, as), null)
  assert.deepEqual(await second.call.list(second.browser), [])
  second.open('Robin').join()
  await second.has('long ago.')
})
