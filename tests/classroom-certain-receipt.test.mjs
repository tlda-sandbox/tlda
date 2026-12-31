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
  const first = await handIn(homework(server))
  store.setStatus('beds', 'garden:bea', 'graded')
  assert.deepEqual(await handIn(homework(server)), first)
  assert.equal(store.getSubmission('beds', 'garden:bea').gradingStatus, 'graded')
  await handIn({ ...homework(server), archiveBytes: zip('Eight.') })
  const { handIns } = store.getSubmission('beds', 'garden:bea')
  assert.equal(handIns.length, 2)
  assert.equal(handIns[1].submittedAt, first.submittedAt)
})
