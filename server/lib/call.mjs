// The call between people: who is in it, and the transcript of what they say.
//
// LiveKit carries the sound people hear. This carries the rest. Every open page
// holds one connection here, so it can show that somebody is in the call. A page
// in the call also sends its own microphone, and only that, so each person's
// words come once and under their name. The server passes the sound to the
// speech service and writes the words down itself, so a page that reloads or
// closes doesn't take its last sentence with it. Sound can still be lost, when a
// phone dies or a page is thrown away with some of it unsent. The document then
// says so: a missing piece nobody can see is worse than one that is marked.
import { appendFile, chmod, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { ResilientWS } from '../../shared/resilient-ws.mjs'
import { literal } from './voice-transcript.mjs'

/** What is kept of a browser's secret: enough to know it again, and no use to anybody who reads the file. */
export const readerOf = secret => typeof secret === 'string' && secret.length >= 32 ? createHash('sha256').update(secret).digest('hex') : null
const newKey = () => randomBytes(24).toString('base64url')
const sameKey = (given, key) => typeof given === 'string' && typeof key === 'string' && given.length === key.length && timingSafeEqual(Buffer.from(given), Buffer.from(key))

const MEETING_ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}(-\d+)?$/
const TIMES = {
  /** A page that went without saying so may be reloading. */
  returnWithin: 8_000,
  /** An empty call this long is a finished meeting; joining sooner continues it. */
  meetingEndsAfter: 5 * 60_000,
  /** How long to wait for the speech service to finish somebody's last words. */
  lastWords: 3_000,
  /** Sound kept in case the speech service drops before answering for it. */
  keepSound: 20_000,
  /** The most kept while the speech service is down. */
  keepSoundInTrouble: 10 * 60_000,
  /** Silence is sent like any sound, so this long with nothing at all is a gap. */
  gap: 1_000,
  troubleAfter: 4_000,
  stillHere: 30_000,
}

const minute = at => new Date(at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
const plain = text => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const forHowLong = ms => ms < 1_500 ? 'a second' : ms < 90_000 ? `${Math.round(ms / 1000)} seconds` : `${Math.round(ms / 60_000)} minutes`
const isText = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max

export function createCall({ dir, bridgeUrl, titleOf = async name => name, log = console, times: given = {} }) {
  const times = { ...TIMES, ...given }
  const pages = new Set()
  const people = new Map() // identity → person
  let meeting = null
  let starting = null
  let endTimer = null
  let bridge = null
  let bridgeTrouble = null
  let bridgeTroubleTimer = null
  let writeTrouble = null
  let closed = false

  // ---- what everybody sees ----

  function state() {
    const present = [...people.values()]
    const trouble = writeTrouble || bridgeTrouble
    return {
      type: 'call',
      people: present.map(({ identity, name, trouble }) => ({ identity, name, trouble })),
      meeting: present.length ? meeting?.id ?? null : null,
      transcript: !bridgeUrl ? 'off' : meeting?.paused ? 'paused' : trouble ? 'failing' : 'on',
      pausedBy: meeting?.paused?.by ?? null,
      trouble: bridgeUrl ? trouble : 'This tlda has no speech service',
    }
  }
  const tell = page => { if (page.readyState === 1) page.send(JSON.stringify(state())) }
  const tellAll = () => { for (const page of pages) tell(page) }

  // ---- the document ----

  const fileOf = (id, kind) => join(dir, `${id}.${kind}`)
  let unwritten = ''
  let writing = Promise.resolve()

  /** Adds to the open meeting's document, in the order called. Text that can't be saved is kept and tried again. */
  function write(text) {
    unwritten += text
    const { id } = meeting
    const save = async () => {
      if (!unwritten) return
      const saving = unwritten
      try {
        await appendFile(fileOf(id, 'md'), saving, { mode: 0o600 })
        unwritten = unwritten.slice(saving.length)
        if (writeTrouble) { writeTrouble = null; tellAll() }
        for (const page of pages) if (page.readyState === 1) page.send(JSON.stringify({ type: 'transcript', meeting: id }))
      } catch (error) {
        log.error('[call] transcript not saved:', error.message)
        writeTrouble = `The transcript can't be saved: ${error.message}`
        tellAll()
        if (!closed) setTimeout(() => { writing = writing.then(save) }, 5_000).unref()
      }
    }
    writing = writing.then(save)
  }

  const saveMeeting = () => {
    const record = meeting
    writing = writing.then(async () => {
      // Moved into place whole, so nobody reads half a record.
      await writeFile(fileOf(record.id, 'saving'), JSON.stringify(record) + '\n', { mode: 0o600 })
      await rename(fileOf(record.id, 'saving'), fileOf(record.id, 'json'))
    })
      .catch(error => log.error('[call] meeting record not saved:', error.message))
  }

  function note(text, at = Date.now()) {
    meeting.heading = null
    write(`\n*${text} · ${minute(at)}*\n`)
  }

  const placeAt = (person, at) => person.places.findLast(place => place.at <= at) ?? person.places[0]
  const placeText = place => !place.project ? 'the index'
    : `[${literal(place.title)}](/?project=${encodeURIComponent(place.project)})`

  function writeSpeech(person, text, at) {
    const heading = `**${literal(person.name)}** · ${placeText(placeAt(person, at))} · ${minute(at)}`
    write((heading === meeting.heading ? '' : `\n${heading}\n`) + `\n${literal(text)}\n`)
    meeting.heading = heading
  }

  async function startMeeting() {
    const now = Date.now()
    const base = new Date(now).toISOString().slice(0, 16).replace(':', '-')
    const taken = new Set((await readdir(dir).catch(() => [])).map(name => name.replace(/\.\w+$/, '')))
    let id = base
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`
    meeting = { id, startedAt: now, lastHereAt: now, endedAt: null, names: [], present: [], paused: null, heading: null, readers: [], key: newKey() }
    write(`# Meeting, ${minute(now)}\n`)
  }

  function endMeeting() {
    if (!meeting || people.size) return
    meeting.endedAt = meeting.lastHereAt
    saveMeeting()
    meeting = null
    tellAll()
  }

  const stillHere = setInterval(() => {
    if (!meeting || !people.size) return
    meeting.lastHereAt = Date.now()
    saveMeeting()
  }, times.stillHere)
  stillHere.unref()

  // A server that restarts in the middle of a meeting goes on with it.
  const ready = (async () => {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)
    const last = (await meetings())[0]
    if (!last || last.endedAt) return
    // One begun before anybody was kept as its reader opens for those who are in it from here on.
    meeting = { ...last, readers: last.readers ?? [], key: last.key ?? newKey() }
    if (last.present.length) note('tlda restarted, so a few words may be missing')
    if (Date.now() - last.lastHereAt >= times.meetingEndsAfter) endMeeting()
    else endTimer = setTimeout(endMeeting, times.meetingEndsAfter).unref()
  })().catch(error => {
    log.error('[call] could not open the transcripts:', error.message)
    writeTrouble = `The transcript can't be saved: ${error.message}`
  })

  async function meetings() {
    const ids = (await readdir(dir)).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5))
      .filter(id => MEETING_ID.test(id)).sort().reverse()
    const records = await Promise.all(ids.map(async id => {
      try { return JSON.parse(await readFile(fileOf(id, 'json'), 'utf8')) } catch (error) {
        log.error(`[call] meeting record ${id} is unreadable:`, error.message)
        return null
      }
    }))
    return records.filter(Boolean).sort((a, b) => b.startedAt - a.startedAt)
  }

  // ---- the speech service ----

  function setBridgeTrouble(trouble) {
    if (bridgeTrouble === trouble) return
    bridgeTrouble = trouble
    tellAll()
  }
  // A blip that mends itself costs nothing, since the sound is kept. Longer than
  // that, people should know their words aren't being written.
  function troubleSoon(reason) {
    if (bridgeTrouble) return setBridgeTrouble(reason)
    bridgeTroubleTimer ??= setTimeout(() => { bridgeTroubleTimer = null; setBridgeTrouble(reason) }, times.troubleAfter)
  }
  function troubleOver() {
    clearTimeout(bridgeTroubleTimer)
    bridgeTroubleTimer = null
    setBridgeTrouble(null)
  }

  const sendSound = (person, { pcm, endMs }) => bridge?.send({
    type: 'participant_audio', participantId: person.identity, participantName: person.name, endMs, audio: pcm,
  })

  function openBridge() {
    if (bridge || !bridgeUrl) return
    let wellTimer = null
    bridge = new ResilientWS({
      url: () => bridgeUrl, label: 'call-speech', log: () => {}, initialBackoffMs: 500, maxBackoffMs: 15_000,
      connectAttemptTimeoutMs: 10_000, socketOptions: () => ({ rejectUnauthorized: false }),
      onOpen: () => {
        // Everything it never answered for, on this connection or the last one.
        for (const person of people.values()) {
          for (const sound of person.unanswered) sendSound(person, sound)
          if (person.finishing) bridge.send({ type: 'participant_finalize', participantId: person.identity })
        }
        wellTimer = setTimeout(troubleOver, times.troubleAfter)
      },
      onMessage: message => {
        if (message.type === 'participant_transcript') { troubleOver(); hear(message) }
        else if (message.type === 'participant_error') {
          log.error('[call] speech service:', message.error)
          troubleSoon(`The speech service failed: ${message.error}`)
          bridge?.reconnect()
        }
      },
      onClose: () => { clearTimeout(wellTimer); troubleSoon('The speech service can\'t be reached') },
    })
    bridge.connect()
  }
  function closeBridge() {
    bridge?.close()
    bridge = null
    troubleOver()
  }

  function hear({ participantId, text, is_final: final, words }) {
    const person = people.get(participantId)
    if (!person || !isText(text, 100_000)) return
    const ends = words?.at(-1)?.endMs
    const starts = words?.[0]?.startMs
    if (!final) { person.interim = { text, at: starts ?? Date.now() }; return }
    person.interim = null
    // Until the service has settled on words, their sound may be needed again.
    person.unanswered = Number.isFinite(ends) ? person.unanswered.filter(sound => sound.endMs > ends) : []
    const saved = person.savedEarly
    person.savedEarly = null
    const at = starts ?? Date.now()
    // Its guess may already be written, in whole or up to where it had got to.
    let fresh = text.trim()
    if (saved?.includes(plain(text))) fresh = ''
    else if (saved && plain(text).startsWith(saved + ' ')) fresh = fresh.split(/\s+/).slice(saved.split(' ').length).join(' ')
    const save = () => { if (meeting && fresh) { confess(person); writeSpeech(person, fresh, at) } }
    if (at >= notedAt) void notes.then(save)
    else save()
    person.finishing?.heard()
  }

  const speechIsWell = () => !!bridge?.connected && !bridgeTrouble && !bridgeTroubleTimer

  /** Sound the speech service never answered for, and never will. */
  function lose(person, sound) {
    if (sound) person.lostFrom ??= sound.endMs
  }
  function confess(person) {
    if (!person.lostFrom || !meeting) return
    note(`The speech service was down, and some of what ${literal(person.name)} said is missing`, person.lostFrom)
    person.lostFrom = null
  }

  /** Has the service finish what this person was saying. Resolves once it is written. */
  function finish(person) {
    if (person.finishing) return person.finishing.done
    const asked = Date.now()
    let heard
    const done = new Promise(resolve => {
      const over = () => { clearTimeout(quiet); clearTimeout(limit); person.finishing = null; resolve() }
      const limit = setTimeout(() => {
        // Never settled on: better the service's best guess than nothing.
        if (person.interim && person.interim.at < asked) {
          person.savedEarly = plain(person.interim.text)
          writeSpeech(person, person.interim.text.trim(), person.interim.at)
          person.interim = null
        }
        const old = person.unanswered.filter(sound => sound.endMs <= asked)
        if (!speechIsWell()) { lose(person, old[0]); confess(person) }
        person.unanswered = person.unanswered.filter(sound => sound.endMs > asked)
        over()
      }, times.lastWords)
      // Words may come in several pieces, so wait for a quiet moment after one.
      let quiet = null
      heard = () => { clearTimeout(quiet); quiet = setTimeout(over, times.lastWords / 4) }
    })
    person.finishing = { done, heard }
    bridge?.send({ type: 'participant_finalize', participantId: person.identity })
    return done
  }

  // ---- people ----

  async function joinCall(page, { identity, name }) {
    clearTimeout(endTimer)
    openBridge()
    let person = people.get(identity)
    if (person) {
      clearTimeout(person.goneTimer)
      if (person.page && person.page !== page) person.page.person = null
      Object.assign(person, { page, name, trouble: null })
    } else {
      person = { identity, name, page, trouble: null, unanswered: [], interim: null, savedEarly: null, finishing: null, goneTimer: null, heard: null, lostFrom: null, places: [{ at: 0, project: null, title: '' }] }
      people.set(identity, person)
    }
    page.person = person
    // Two people can join in the same moment, and it is one meeting.
    if (!meeting) await (starting ??= startMeeting().finally(() => { starting = null }))
    // A conversation is read by those who were in it. Names here are only what
    // people call themselves, so it goes by the browser that joined.
    if (page.reader && !meeting.readers.includes(page.reader)) meeting.readers.push(page.reader)
    if (!meeting.present.includes(identity)) {
      meeting.present.push(identity)
      if (!meeting.names.includes(name)) meeting.names.push(name)
      note(`${literal(name)} joined`)
    }
    meeting.lastHereAt = Date.now()
    saveMeeting()
    tellAll()
  }

  function gone(person, cutOff = false) {
    clearTimeout(person.goneTimer)
    const words = !cutOff ? 'left' : person.heard ? 'was cut off, so their last words may be missing' : 'was disconnected'
    const at = cutOff && person.heard ? person.heard.at : Date.now()
    if (person.page) person.page.person = null
    person.page = null
    const finished = finish(person)
    person.leaving = finished.then(() => {
      if (person.page || people.get(person.identity) !== person) return
      people.delete(person.identity)
      bridge?.send({ type: 'participant_stop', participantId: person.identity })
      if (meeting) {
        meeting.present = meeting.present.filter(identity => identity !== person.identity)
        meeting.lastHereAt = Date.now()
        note(`${literal(person.name)} ${words}`, at)
        saveMeeting()
      }
      if (!people.size) {
        closeBridge()
        endTimer = setTimeout(endMeeting, times.meetingEndsAfter).unref()
      }
      tellAll()
    })
  }

  // What was said before a pause or a gap belongs above the note of it, so the
  // note waits for that. Whatever was said after `notedAt` waits in turn.
  let notes = Promise.resolve()
  let notedAt = Infinity
  let noting = 0

  function noteAfter(said, text, at, after = at) {
    notedAt = noting++ ? Math.min(notedAt, after) : after
    notes = notes.then(() => said).then(() => { noting--; if (meeting) note(text, at) })
  }

  function setPaused(person, wanted) {
    if (!!meeting.paused === wanted) return
    const at = Date.now()
    meeting.paused = wanted ? { by: person.name, at } : null
    saveMeeting()
    tellAll()
    // What isn't sent on purpose is no gap.
    for (const everybody of people.values()) everybody.heard = null
    const said = wanted ? Promise.all([...people.values()].map(finish)) : null
    noteAfter(said, `${literal(person.name)} ${wanted ? 'paused' : 'resumed'} the transcript`, at)
  }

  /** Marks a stretch in which this person's page sent nothing, not even silence. */
  function noticeGap(person, at, when, ms) {
    const { heard } = person
    person.heard = { at, when }
    if (!heard) return
    const missing = when - ms - heard.when
    if (missing < times.gap) return
    noteAfter(finish(person), `${literal(person.name)}’s sound was cut off for ${forHowLong(missing)}`, heard.at, at - ms)
  }

  async function receive(page, message) {
    const { person } = page
    if (message.type === 'join') {
      if (isText(message.identity, 200) && isText(message.name, 200)) await joinCall(page, message)
      return
    }
    if (!person) return
    const at = Date.now() - (message.ago > 0 ? message.ago : 0)
    if (message.type === 'sound') {
      if (!isText(message.pcm, 1_000_000) || !bridgeUrl) return
      if (meeting?.paused && at >= meeting.paused.at) return
      // By the speaker's own clock, which a slow network doesn't stretch.
      noticeGap(person, at, Number.isFinite(message.when) ? message.when : at, message.pcm.length * 3 / 4 / 32)
      const sound = { pcm: message.pcm, endMs: at }
      person.unanswered.push(sound)
      if (bridge?.connected) sendSound(person, sound)
      const well = speechIsWell()
      while (person.unanswered[0].endMs < at - (well ? times.keepSound : times.keepSoundInTrouble)) {
        const old = person.unanswered.shift()
        if (!well) lose(person, old)
      }
    } else if (message.type === 'place') {
      const project = isText(message.project, 300) ? message.project : null
      const place = { at, project, title: project ?? '' }
      person.places = [...person.places.slice(-20), place]
      if (project) place.title = await titleOf(project).catch(() => project) || project
    } else if (message.type === 'muted') { person.heard = null; void finish(person) }
    else if (message.type === 'trouble') {
      const trouble = isText(message.trouble, 300) ? message.trouble : null
      if (trouble && !person.trouble) note(`${literal(person.name)} can’t be heard by the transcript`)
      // The first sound after this ends a gap, even if none came before it.
      if (trouble) person.heard ??= { at, when: Number.isFinite(message.when) ? message.when : at }
      person.trouble = trouble
      tellAll()
    }
    else if (message.type === 'pause' || message.type === 'resume') setPaused(person, message.type === 'pause')
    else if (message.type === 'leave') gone(person)
  }

  return {
    ready,
    /** One open page, and `readerOf` its browser. */
    connect(page, reader = null) {
      pages.add(page)
      page.reader = reader
      page.person = null
      // One message at a time: a page's sound must not overtake its joining.
      let turn = ready
      page.on('message', raw => {
        let message
        try { message = JSON.parse(String(raw)) } catch { return }
        turn = turn.then(() => receive(page, message)).catch(error => log.error(`[call] ${message.type} failed:`, error))
      })
      page.on('close', () => {
        pages.delete(page)
        turn = turn.then(() => {
          const { person } = page
          if (!person || person.page !== page) return
          person.page = null
          void finish(person)
          person.goneTimer = setTimeout(gone, times.returnWithin, person, true)
        })
      })
      page.on('error', () => {})
      void ready.then(() => tell(page))
    },
    state,
    /** The meetings this browser was in, each with the key that lets somebody else read it. */
    async list(reader) {
      await ready
      return (await meetings()).filter(record => reader && record.readers?.includes(reader))
        .map(({ id, startedAt, endedAt, names, key }) => ({ id, startedAt, endedAt, names, key }))
    },
    /** A transcript, for a browser that was there or whoever one of them gave the key. Otherwise null, as if there were none. */
    async read(id, { reader = null, key = null } = {}) {
      if (!MEETING_ID.test(id)) return null
      const record = meeting?.id === id ? meeting
        : await readFile(fileOf(id, 'json'), 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return null; throw error })
      if (!record || !((reader && record.readers?.includes(reader)) || sameKey(key, record.key))) return null
      return readFile(fileOf(id, 'md'), 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error })
    },
    async close() {
      closed = true
      clearInterval(stillHere)
      clearTimeout(endTimer)
      for (const person of people.values()) clearTimeout(person.goneTimer)
      closeBridge()
      await writing
    },
  }
}
