import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ClassroomStore } from './classroom-store.mjs'
import { getAnonymousGrant, initAuth } from './auth.mjs'
import { resolveRoomPrincipal, roomAccessFor } from './room-access.mjs'
import { studentOverlayRoomId } from '../../shared/classroom-rooms.mjs'

// The server-side gatherer against a real store: submission ownership,
// overlay kind, instructor membership, and the deployment's anonymous
// grant. The pure predicate is pinned in tests/room-access-unix.test.mjs;
// this proves the facts fed to it are the store's, including across
// courses — the direction a single-course fixture cannot see.

const BOOK = 'doc-book'
const SUBMISSION_ROOM = 'doc-submission-hw1-ada'

function seededStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-room-access-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new ClassroomStore(join(dir, 'classroom.db'))
  t.after(() => store.close())
  store.upsertCourse({ id: 'c', title: 'C', preferredName: 'Prof C' })
  store.upsertCourse({ id: 'd', title: 'D', preferredName: 'Prof D' })
  store.upsertStudent({ id: 'c:ada', courseId: 'c', displayName: 'Ada', enrollmentToken: 'tok-ada' })
  store.upsertStudent({ id: 'c:bo', courseId: 'c', displayName: 'Bo', enrollmentToken: 'tok-bo' })
  store.upsertStudent({ id: 'd:eve', courseId: 'd', displayName: 'Eve', enrollmentToken: 'tok-eve' })
  store.registerInstructor({ courseId: 'c', displayName: 'Prof', universityLogin: 'prof', token: 'tok-prof' })
  store.registerInstructor({ courseId: 'd', displayName: 'Prof D', universityLogin: 'prof', token: 'tok-profd' })
  store.upsertAssignment({ id: 'hw1', courseId: 'c', title: 'HW 1', dueAt: '2026-09-01T20:00:00Z' })
  store.submit({ assignmentId: 'hw1', studentId: 'c:ada', contentRef: 'submission-hw1-ada' })
  return store
}

const ada = { role: 'student', studentId: 'c:ada', courseId: 'c' }
const bo = { role: 'student', studentId: 'c:bo', courseId: 'c' }
const eve = { role: 'student', studentId: 'd:eve', courseId: 'd' }
const prof = { role: 'instructor', instructorId: 'c:prof', courseId: 'c' }
const profD = { role: 'instructor', instructorId: 'd:prof', courseId: 'd' }
const operator = { kind: 'operator', groups: [] }

test('roomAccessFor reads ownership and membership off the store', t => {
  const store = seededStore(t)
  const at = (roomId, principal, anonymousGrant = 'read') =>
    roomAccessFor({ roomId, principal, classroomStore: store, anonymousGrant })
  const adaMine = studentOverlayRoomId(BOOK, 'c:ada')
  const profMine = studentOverlayRoomId(BOOK, 'c:prof')

  // The open layer and each private kind, in both directions.
  assert.equal(at(BOOK, null), 'read')
  assert.equal(at(BOOK, ada), 'write')
  assert.equal(at(BOOK, prof), 'write')
  assert.equal(at(adaMine, ada), 'write', 'her own layer')
  assert.equal(at(adaMine, bo), 'deny', 'a classmate')
  assert.equal(at(adaMine, prof), 'write', 'her instructor, through the group')
  assert.equal(at(adaMine, profD), 'deny', 'another course\'s instructor is not in the group')
  assert.equal(at(adaMine, eve), 'deny', 'another course\'s student')
  assert.equal(at(adaMine, null), 'deny')
  assert.equal(at(adaMine, operator), 'deny', 'the bearer token is the shareable link: it grants nothing here')
  assert.equal(at(BOOK, operator), 'read', '…and still reads the book')

  // An instructor's Mine resolves its kind from the instructors table.
  assert.equal(at(profMine, prof), 'write', 'its owner')
  assert.equal(at(profMine, ada), 'deny', 'a student')
  assert.equal(at(profMine, profD), 'deny', 'another course\'s instructor')

  // Handed-in work, found through the submissions record under both room
  // spellings (with and without the doc- prefix), intact for grading:
  // hers to write, her instructor's to write, nobody else's at all.
  for (const roomId of [SUBMISSION_ROOM, 'submission-hw1-ada']) {
    assert.equal(at(roomId, ada), 'write', `${roomId}: the student who handed it in`)
    assert.equal(at(roomId, prof), 'write', `${roomId}: the grading instructor`)
    assert.equal(at(roomId, bo), 'deny', `${roomId}: a classmate`)
    assert.equal(at(roomId, profD), 'deny', `${roomId}: another course's instructor`)
    assert.equal(at(roomId, null), 'deny', `${roomId}: nobody`)
  }
})

test('the configured anonymous grant reaches roomAccessFor by default', t => {
  const store = seededStore(t)
  const adaMine = studentOverlayRoomId(BOOK, 'c:ada')
  const at = (roomId, principal = null) => roomAccessFor({ roomId, principal, classroomStore: store })

  initAuth({ tokenGating: false, anonymousGrant: 'none' })
  assert.equal(at(BOOK), 'deny', 'none refuses even the open book')
  assert.equal(at(adaMine), 'deny')
  assert.equal(at(adaMine, ada), 'write', 'identified owners are untouched by it')

  initAuth({ tokenGating: false, anonymousGrant: 'write' })
  assert.equal(at(adaMine), 'write', 'the dev-box grant')
  assert.equal(at(adaMine, bo), 'deny', '…which a named classmate still does not share')

  initAuth({ tokenGating: false })
  assert.equal(at(adaMine), 'write', 'absent on a gate-off box derives write, as before this key existed')
})

test('getAnonymousGrant states the deployment, or derives it from the gate', () => {
  process.env.TLDA_TOKEN_RW = 'room-access-test-token'
  initAuth({ tokenGating: false })
  assert.equal(getAnonymousGrant(), 'write', 'gate off, unstated')
  initAuth({ tokenGating: false, anonymousGrant: 'read' })
  assert.equal(getAnonymousGrant(), 'read', 'gate off, stated read — the funnelled preview with a class on it')
  initAuth({ tokenGating: true, tokensFromEnvironmentOnly: true })
  assert.equal(getAnonymousGrant(), 'read', 'gate on, unstated')
  initAuth({ tokenGating: true, tokensFromEnvironmentOnly: true, anonymousGrant: 'none' })
  assert.equal(getAnonymousGrant(), 'none', 'gate on, stated none wins')
  assert.throws(() => initAuth({ tokenGating: false, anonymousGrant: 'append' }), /anonymousGrant/, 'a typo fails at startup, not silently at the gate')
  initAuth({ tokenGating: false })
})

test('resolveRoomPrincipal prefers classroom identity, then the gated bearer', t => {
  const store = seededStore(t)
  process.env.TLDA_TOKEN_RW = 'room-access-test-token'
  const resolveClassroomPrincipal = (req, s) => {
    const student = s.studentForToken(req.headers?.['x-tlda-student-token'])
    return student ? { role: 'student', studentId: student.id, courseId: student.courseId } : null
  }
  const req = (headers, url = '/sync/doc-book') => ({ headers: { host: '127.0.0.1', ...headers }, url, query: {} })

  initAuth({ tokenGating: true, tokensFromEnvironmentOnly: true })
  assert.deepEqual(
    resolveRoomPrincipal(req({ 'x-tlda-student-token': 'tok-ada', authorization: 'Bearer room-access-test-token' }), { classroomStore: store, resolveClassroomPrincipal }),
    ada,
    'a per-person identity stands even beside a valid bearer',
  )
  assert.deepEqual(
    resolveRoomPrincipal(req({ authorization: 'Bearer room-access-test-token' }), { classroomStore: store, resolveClassroomPrincipal }),
    { kind: 'operator', groups: [] },
    'gated, bearer only: the operator',
  )
  assert.equal(
    resolveRoomPrincipal(req({ authorization: 'Bearer not-ours' }), { classroomStore: store, resolveClassroomPrincipal }),
    null,
    'gated, foreign bearer: nobody',
  )

  initAuth({ tokenGating: false })
  assert.equal(
    resolveRoomPrincipal(req({}), { classroomStore: store, resolveClassroomPrincipal }),
    null,
    'gate off: nobody, not the everyone-is-operator shortcut — the anonymous grant decides',
  )
  assert.deepEqual(
    resolveRoomPrincipal(req({ 'x-tlda-student-token': 'tok-ada' }), { classroomStore: store, resolveClassroomPrincipal }),
    ada,
    'gate off: a classroom identity still resolves as itself',
  )
})
