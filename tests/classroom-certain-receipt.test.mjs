// A student can tell for certain whether homework was handed in, whatever
// happens to the server's answer on its way back.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { zipSync, strToU8 } from 'fflate'
import { createClassroomBackend } from '../server/classroom-app.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'
const require = createRequire(import.meta.url)
const { handIn } = require('../extensions/tlda-classroom-positron/src/hand-in.js')
const { submitSubmissionArchive } = require('../extensions/tlda-classroom-positron/src/classroom-upload.js')
const zip = text => Buffer.from(zipSync({ 'beds.html': strToU8(`<div id="ans-beds">${text}</div>`) }))
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)))

async function classroom(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-'))
  const backend = createClassroomBackend({ database: path.join(dir, 'c.db'), filesRoot: dir, roomsRoot: dir, clientLogFile: path.join(dir, 'log') })
  const server = await listen(backend.server)
  t.after(async () => { await backend.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  backend.store.upsertCourse({ id: 'garden', title: 'Gardening', preferredName: 'Fern' })
  backend.store.registerStudent({ courseId: 'garden', preferredName: 'Bea', universityLogin: 'bea', enrollmentToken: 'bea' })
  return { store: backend.store, server, dir }
}
/** The way to the server, with `spoil(request, response, forward)` deciding what happens to each hand-in. */
async function road(t, server, spoil) {
  const relay = http.createServer((asked, answer) => {
    const forward = done => {
      const onward = http.request(server + asked.url, { method: asked.method, headers: asked.headers }, reply => {
        if (done) { reply.resume(); reply.on('end', done) } else { answer.writeHead(reply.statusCode, reply.headers); reply.pipe(answer) }
      })
      asked.pipe(onward)
    }
    if (asked.method === 'POST') spoil(asked, answer, forward)
    else forward()
  })
  const url = await listen(relay)
  t.after(() => { relay.closeAllConnections(); relay.close() })
  return url
}
const homework = server => ({ server, assignmentId: 'beds', classroomToken: 'bea', archiveBytes: zip('Seven.'), pagePath: 'beds.html', pause: async () => {} })

test('saved, but the answer is lost: the student is told when it was handed in, and it is there once', async t => {
  const { store, server, dir } = await classroom(t)
  const result = await handIn(homework(await road(t, server, (asked, _answer, forward) => forward(() => asked.socket.destroy()))))
  const held = store.getSubmission('beds', 'garden:bea')
  assert.deepEqual(result, { state: 'handed-in', submittedAt: held.submittedAt })
  assert.equal(held.handIns.length, 1)
  assert.equal(fs.readdirSync(path.join(dir, held.contentRef, 'received')).length, 1)
})

test('dropped halfway: the same work is sent again', async t => {
  const { store, server } = await classroom(t)
  let first = true
  const result = await handIn(homework(await road(t, server, (asked, _answer, forward) => {
    if (!first) return forward()
    first = false
    asked.once('data', () => asked.socket.destroy())
  })))
  assert.equal(result.state, 'handed-in')
  assert.equal(store.getSubmission('beds', 'garden:bea').handIns.length, 1)
})

test('a server that is down means not handed in, and one that goes silent does not leave the student waiting', async t => {
  const closed = http.createServer(); const down = await listen(closed); await new Promise(resolve => closed.close(resolve))
  assert.equal((await handIn(homework(down))).state, 'not-handed-in')
  const { server } = await classroom(t)
  const silent = await road(t, server, asked => asked.resume())
  await assert.rejects(submitSubmissionArchive({ ...homework(silent), fetchImpl: undefined, silence: 200 }), { code: 'ETIMEDOUT' })
  const send = options => submitSubmissionArchive({ ...options, silence: 200 })
  assert.equal((await handIn({ ...homework(silent), send })).state, 'not-handed-in')
  // The answer is lost and the server cannot be asked either: that is not known.
  assert.equal((await handIn({ ...homework(silent), send, list: async () => { throw new Error('unreachable') } })).state, 'unknown')
})

test('a server that answers with a fault is quoted, not called unreachable', async t => {
  const { server } = await classroom(t)
  const faulty = await road(t, server, (asked, answer) => { asked.resume(); asked.on('end', () => { answer.writeHead(500); answer.end('{"error":"The disk is full."}') }) })
  const result = await handIn(homework(faulty))
  assert.equal(result.state, 'not-handed-in')
  assert.equal(result.problem, 'The disk is full.')
})

test('the same work twice keeps its first receipt and its mark; different work is a new hand-in beside the old one', async t => {
  const { store, server } = await classroom(t)
  // Made once: a ZIP has the time in it, in steps of two seconds.
  const same = homework(server)
  const first = await handIn(same)
  store.setStatus('beds', 'garden:bea', 'graded')
  assert.deepEqual(await handIn(same), first)
  assert.equal(store.getSubmission('beds', 'garden:bea').gradingStatus, 'graded')
  await handIn({ ...homework(server), archiveBytes: zip('Eight.') })
  const { handIns } = store.getSubmission('beds', 'garden:bea')
  assert.equal(handIns.length, 2)
  assert.equal(handIns[1].submittedAt, first.submittedAt)
})

test('an old hand-in sent again after its answer was lost never comes back over a newer one', async t => {
  const { store, server } = await classroom(t)
  const older = { ...homework(server), archiveBytes: zip('Six.'), press: 'press-older' }
  const first = await handIn(older)
  const newer = await handIn({ ...homework(server), archiveBytes: zip('Seven.'), press: 'press-newer' })
  store.setStatus('beds', 'garden:bea', 'graded')
  assert.deepEqual(await handIn(older), first, 'it is told its own receipt')
  const mine = store.getSubmission('beds', 'garden:bea')
  assert.deepEqual([mine.submittedAt, mine.gradingStatus, mine.handIns.length], [newer.submittedAt, 'graded', 2])
  // Handing the older work in on purpose is another press, and is the newest.
  await handIn({ ...older, press: 'press-on-purpose' })
  const again = store.getSubmission('beds', 'garden:bea')
  assert.deepEqual([again.gradingStatus, again.handIns.length, again.handIns[0].presses], ['ungraded', 3, ['press-on-purpose']])
})

/** A hand-in that begins to arrive now, and ends when it is told to. */
function slowly(server, bytes, press) {
  const { hostname, port } = new URL(server)
  const arriving = http.request({ hostname, port, method: 'POST', path: `/api/classroom/assignments/beds/mine/upload?press=${press}`, headers: { 'content-type': 'application/zip', 'content-length': bytes.length, 'x-tlda-student-token': homework(server).classroomToken } })
  const answered = new Promise((resolve, reject) => arriving.on('response', response => { let text = ''; response.on('data', chunk => { text += chunk }); response.on('end', () => resolve(JSON.parse(text))) }).on('error', reject))
  arriving.write(bytes.subarray(0, 20))
  return { finish() { arriving.end(bytes.subarray(20)); return answered } }
}
const moment = () => new Promise(resolve => setTimeout(resolve, 200))

test('one that began to arrive first and took longer is kept, and is not the newest; its receipt says when it began', async t => {
  const { store, server } = await classroom(t)
  const began = Date.now(), slow = slowly(server, zip('Six.'), 'press-slow')
  await moment()
  const quick = await handIn({ ...homework(server), archiveBytes: zip('Seven.') })
  store.setStatus('beds', 'garden:bea', 'graded')
  const receipt = await slow.finish()
  assert.ok(Date.parse(receipt.submittedAt) - began < 150, 'the time it began')
  const mine = store.getSubmission('beds', 'garden:bea')
  assert.deepEqual([mine.submittedAt, mine.gradingStatus, mine.handIns.length], [quick.submittedAt, 'graded', 2])
})

test('the same work handed in again while other work was still arriving stays the newest, with its receipt and its mark', async t => {
  const { store, server } = await classroom(t)
  const same = { ...homework(server), archiveBytes: zip('Six.') }
  const first = await handIn({ ...same, press: 'press-first' })
  store.setStatus('beds', 'garden:bea', 'graded')
  await moment()
  const slow = slowly(server, zip('Seven.'), 'press-slow')
  await moment()
  assert.deepEqual(await handIn({ ...same, press: 'press-again' }), first)
  await slow.finish()
  const mine = store.getSubmission('beds', 'garden:bea')
  assert.deepEqual([mine.submittedAt, mine.gradingStatus, mine.handIns.length], [first.submittedAt, 'graded', 2])
  // And what comes after all of it is newer than all of it.
  const last = await handIn({ ...homework(server), archiveBytes: zip('Eight.') })
  assert.equal(store.getSubmission('beds', 'garden:bea').submittedAt, last.submittedAt)
})

test('the first press sent again by itself is not handing in again: other work that came after it stays', async t => {
  const { store, server } = await classroom(t)
  const same = { ...homework(server), archiveBytes: zip('Six.'), press: 'press-first' }
  await handIn(same)
  await moment()
  const slow = slowly(server, zip('Seven.'), 'press-slow')
  await moment()
  await handIn(same)
  const receipt = await slow.finish()
  assert.equal(store.getSubmission('beds', 'garden:bea').submittedAt, receipt.submittedAt)
})

test('a second press of the same work is remembered too: sent again after something newer, it changes nothing', async t => {
  const { store, server } = await classroom(t)
  const older = { ...homework(server), archiveBytes: zip('Six.') }
  const first = await handIn({ ...older, press: 'press-first' })
  store.setStatus('beds', 'garden:bea', 'graded')
  assert.deepEqual(await handIn({ ...older, press: 'press-second' }), first, 'unchanged work keeps its receipt')
  assert.equal(store.getSubmission('beds', 'garden:bea').gradingStatus, 'graded', 'and its mark')
  const newer = await handIn({ ...homework(server), archiveBytes: zip('Seven.'), press: 'press-newer' })
  assert.deepEqual(await handIn({ ...older, press: 'press-second' }), first)
  const mine = store.getSubmission('beds', 'garden:bea')
  assert.deepEqual([mine.submittedAt, mine.handIns.length], [newer.submittedAt, 2])
})

test('older work handed in again on purpose, and lost on the way, is not said to be in because it once was', async t => {
  const { store, server } = await classroom(t)
  const older = { ...homework(server), archiveBytes: zip('Six.') }
  await handIn({ ...older, press: 'press-first' })
  const newer = await handIn({ ...homework(server), archiveBytes: zip('Seven.'), press: 'press-newer' })
  const nothingArrives = await road(t, server, asked => asked.socket.destroy())
  const lost = await handIn({ ...older, server: nothingArrives, press: 'press-on-purpose' })
  assert.equal(lost.state, 'not-handed-in')
  assert.equal(store.getSubmission('beds', 'garden:bea').submittedAt, newer.submittedAt)
  // It goes in when it can, as the newest.
  const sent = await handIn({ ...older, press: 'press-on-purpose' })
  const mine = store.getSubmission('beds', 'garden:bea')
  assert.deepEqual([sent.state, mine.submittedAt, mine.handIns.length], ['handed-in', sent.submittedAt, 3])
})

test('a press is known by its bytes as well: the same name on other work is other work', async t => {
  const { store, server } = await classroom(t)
  for (const text of ['Six.', 'Seven.']) await handIn({ ...homework(server), archiveBytes: zip(text), press: 'press-same' })
  assert.equal(store.getSubmission('beds', 'garden:bea').handIns.length, 2)
})
