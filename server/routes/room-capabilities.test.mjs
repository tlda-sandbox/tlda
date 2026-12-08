import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ClassroomStore } from '../lib/classroom-store.mjs'
import { initAuth } from '../lib/auth.mjs'
import { resolveRoomPrincipal, roomAccessFor } from '../lib/room-access.mjs'
import { createRoomCapabilitiesRouter, parseRoomIdList } from './room-capabilities.mjs'
import { classroomPrincipal } from './classroom-api.mjs'
import { studentOverlayRoomId } from '../../shared/classroom-rooms.mjs'

// GET /api/rooms/capabilities against the real store-backed decision, wired
// the way unified-server mounts it. The point is parity, in both
// directions: the endpoint must neither refuse what /sync admits (the
// client would hide working controls) nor promise what /sync refuses
// (it would show a pen that silently cannot write). The explicit table is
// the oracle; the loop underneath then checks the endpoint against
// `roomAccessFor` room by room so the two cannot drift.

const BOOK = 'doc-book'
const ADA_MINE = studentOverlayRoomId(BOOK, 'c:ada')
const BO_MINE = studentOverlayRoomId(BOOK, 'c:bo')
const PROF_MINE = studentOverlayRoomId(BOOK, 'c:prof')
const SUBMISSION = 'doc-submission-hw1-ada'
const DROPPED = `${SUBMISSION}::problem::ans-1::grading-draft::`
const GHOST_MINE = studentOverlayRoomId(BOOK, 'c:ghost')
const ROOMS = [BOOK, ADA_MINE, BO_MINE, PROF_MINE, SUBMISSION, DROPPED, GHOST_MINE]

const OPERATOR_TOKEN = 'capabilities-operator-token'

async function startApp(t, accessFor) {
  const app = express()
  app.use('/api/rooms', createRoomCapabilitiesRouter({ accessFor }))
  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

async function capabilities(base, { rooms = ROOMS, param = 'rooms', headers = {} } = {}) {
  const url = new URL('/api/rooms/capabilities', base)
  url.searchParams.set(param, rooms.join(','))
  const res = await fetch(url, { headers })
  return { status: res.status, body: await res.json(), cacheControl: res.headers.get('cache-control') }
}

test('capabilities answer with the sync decision, for every kind of caller', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-room-capabilities-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new ClassroomStore(join(dir, 'classroom.db'))
  t.after(() => store.close())
  store.upsertCourse({ id: 'c', title: 'C', preferredName: 'Prof' })
  store.upsertStudent({ id: 'c:ada', courseId: 'c', displayName: 'Ada', enrollmentToken: 'tok-ada' })
  store.upsertStudent({ id: 'c:bo', courseId: 'c', displayName: 'Bo', enrollmentToken: 'tok-bo' })
  store.registerInstructor({ courseId: 'c', displayName: 'Prof', universityLogin: 'prof', token: 'tok-prof' })
  store.upsertAssignment({ id: 'hw1', courseId: 'c', title: 'HW 1', dueAt: '2026-09-01T20:00:00Z' })
  store.submit({ assignmentId: 'hw1', studentId: 'c:ada', contentRef: 'submission-hw1-ada' })

  process.env.TLDA_TOKEN_RW = OPERATOR_TOKEN
  initAuth({ tokenGating: true, tokensFromEnvironmentOnly: true })

  // Mounted exactly as unified-server mounts it, memoisation included in
  // spirit: one principal per request, the sync gate's own predicate.
  const base = await startApp(t, (req, roomId) => {
    if (!Object.hasOwn(req, '_roomPrincipal')) {
      req._roomPrincipal = resolveRoomPrincipal(req, {
        classroomStore: store,
        resolveClassroomPrincipal: (r, s) => classroomPrincipal(r, s),
      })
    }
    return roomAccessFor({ roomId, principal: req._roomPrincipal, classroomStore: store })
  })

  const as = token => (token ? { 'x-tlda-student-token': token } : {})
  //        BOOK     ADA_MINE  BO_MINE   PROF_MINE SUBMISSION DROPPED GHOST_MINE
  const table = [
    ['nobody', {}, ['read', 'deny', 'deny', 'deny', 'deny', 'deny', 'deny']],
    ['the operator token alone', { authorization: `Bearer ${OPERATOR_TOKEN}` }, ['read', 'deny', 'deny', 'deny', 'deny', 'deny', 'deny']],
    ['Ada', as('tok-ada'), ['write', 'write', 'deny', 'deny', 'write', 'deny', 'deny']],
    ['Bo', as('tok-bo'), ['write', 'deny', 'write', 'deny', 'deny', 'deny', 'deny']],
    ['the instructor', as('tok-prof'), ['write', 'write', 'write', 'write', 'write', 'deny', 'deny']],
  ]
  const principals = [
    null,
    { kind: 'operator', groups: [] },
    { role: 'student', studentId: 'c:ada', courseId: 'c' },
    { role: 'student', studentId: 'c:bo', courseId: 'c' },
    { role: 'instructor', instructorId: 'c:prof', courseId: 'c' },
  ]

  for (const [i, [who, headers, expected]] of table.entries()) {
    const { status, body, cacheControl } = await capabilities(base, { headers })
    assert.equal(status, 200, who)
    assert.match(cacheControl, /no-store/, `${who}: a per-identity answer is never shared-cached`)
    assert.deepEqual(ROOMS.map(room => body.capabilities[room]), expected, who)
    // Parity with the predicate /sync runs, room by room, same principal.
    for (const roomId of ROOMS) {
      assert.equal(
        body.capabilities[roomId],
        roomAccessFor({ roomId, principal: principals[i], classroomStore: store }),
        `${who} in ${roomId}: endpoint and sync gate agree`,
      )
    }
    // Nothing but capability strings leaves: no owner, course, or reason,
    // and a nonexistent private layer is indistinguishable from Bo's.
    assert.deepEqual(Object.keys(body), ['capabilities'], who)
    assert.ok(Object.values(body.capabilities).every(value => ['write', 'read', 'deny'].includes(value)), who)
  }
  const ghost = await capabilities(base, { rooms: [GHOST_MINE, BO_MINE], headers: as('tok-ada') })
  assert.equal(ghost.body.capabilities[GHOST_MINE], ghost.body.capabilities[BO_MINE], 'a layer nobody owns and a classmate\'s layer deny identically')

  // The other spellings of the same list, and a single-room ask.
  const byRoomIds = await capabilities(base, { rooms: [ADA_MINE], param: 'roomIds', headers: as('tok-ada') })
  assert.deepEqual(byRoomIds.body.capabilities, { [ADA_MINE]: 'write' })
})

test('the request must name rooms, within bounds, and failures say what arrived', async t => {
  const base = await startApp(t, () => 'read')
  const none = await fetch(`${base}/api/rooms/capabilities`)
  assert.equal(none.status, 400)
  assert.match((await none.json()).error, /rooms=/, 'the refusal names the parameter it needed')

  const many = await capabilities(base, { rooms: Array.from({ length: 101 }, (_, i) => `doc-r${i}`) })
  assert.equal(many.status, 400)
  assert.match(many.body.error, /101.*100/, 'the refusal carries both counts')

  const long = await capabilities(base, { rooms: ['x'.repeat(1025)] })
  assert.equal(long.status, 400)
  assert.match(long.body.error, /1025/, 'the refusal carries the length it saw')

  // An answer the decision cannot name fails closed, never open.
  const oddBase = await startApp(t, () => ({ access: 'append', reason: 'should not leak' }))
  const odd = await capabilities(oddBase, { rooms: [BOOK] })
  assert.deepEqual(odd.body.capabilities, { [BOOK]: 'deny' }, 'an unnameable capability is a denial, and its reason stays server-side')
})

test('the room list parses every spelling of the same ask', () => {
  assert.deepEqual(parseRoomIdList({ rooms: 'a,b' }), ['a', 'b'])
  assert.deepEqual(parseRoomIdList({ roomIds: ['a', 'b,c'] }), ['a', 'b', 'c'])
  assert.deepEqual(parseRoomIdList({ roomId: 'a' }), ['a'])
  assert.deepEqual(parseRoomIdList({ rooms: ' a , a,,b ', roomIds: 'b,c' }), ['a', 'b', 'c'], 'trimmed, de-duplicated, in order')
  assert.deepEqual(parseRoomIdList({}), [])
  assert.deepEqual(parseRoomIdList({ rooms: 42 }), [], 'a non-string names no room')
})
