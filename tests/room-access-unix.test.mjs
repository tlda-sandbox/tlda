import test from 'node:test'
import assert from 'node:assert/strict'
import {
  evaluateRoomAccess,
  unifiedPrincipalFor,
  NOBODY,
  OPERATOR_PRINCIPAL,
} from '../shared/room-access.mjs'
import {
  answerThreadAccess,
  classroomRoomAccess,
  roomMetadataFor,
  studentOverlayRoomId,
} from '../shared/classroom-rooms.mjs'
import { validateServerConfigTopLevel } from '../shared/daemon-config-schema.mjs'

// The unix model itself: principals, triples, and their evaluation.
// `classroom-room-access.test.mjs` pins the pre-existing behaviour this
// model must preserve; this file pins the model — every principal kind
// against every room kind, and the anonymous grant against both. Each
// refusal sits next to the access it must not catch, for the usual reason:
// a predicate that denied everything would pass half of this file.

const COURSE = 'qtm285'
const BOOK = 'doc-qtm285-book'
const ada = { role: 'student', studentId: `${COURSE}:ada`, courseId: COURSE }
const bo = { role: 'student', studentId: `${COURSE}:bo`, courseId: COURSE }
const eve = { role: 'student', studentId: 'other:eve', courseId: 'other' }
const prof = { role: 'instructor', instructorId: `${COURSE}:prof`, courseId: COURSE }
const profOther = { role: 'instructor', instructorId: 'other:prof', courseId: 'other' }
const operator = { kind: 'operator', groups: [] }

const ADA_MINE = studentOverlayRoomId(BOOK, `${COURSE}:ada`)
const PROF_MINE = studentOverlayRoomId(BOOK, `${COURSE}:prof`)
const SUBMISSION = 'doc-submission-hw1-ada'
const DROPPED = `${SUBMISSION}::problem::ans-1::grading-draft::`

test('a caller resolves to one principal shape, whatever carried them', () => {
  assert.deepEqual(unifiedPrincipalFor(null), NOBODY)
  assert.deepEqual(unifiedPrincipalFor(ada), {
    id: `student:${COURSE}:ada`, kind: 'student', groups: ['enrolled', `enrolled:${COURSE}`],
  })
  assert.deepEqual(unifiedPrincipalFor(prof, { isInstructorMember: true }), {
    id: `instructor:${COURSE}:prof`, kind: 'instructor',
    groups: ['instructors', `instructors:${COURSE}`, 'enrolled', `enrolled:${COURSE}`],
  })
  // Membership withheld is membership denied: no instructor group at all.
  assert.deepEqual(unifiedPrincipalFor(prof, { isInstructorMember: false }).groups, [])
  assert.deepEqual(unifiedPrincipalFor(operator), OPERATOR_PRINCIPAL)
  // A unified principal passes through untouched, groups included.
  const unified = { id: 'student:x:y', kind: 'student', groups: ['enrolled:x'] }
  assert.deepEqual(unifiedPrincipalFor(unified), unified)
  // A named identity of no room-relevant kind is not nobody: the anonymous
  // grant must never decide for someone who identified themselves.
  assert.equal(unifiedPrincipalFor({ role: 'guest' }).kind, 'unknown')
})

test('each room kind is one (owner, group, mode) triple', () => {
  assert.deepEqual(roomMetadataFor({ roomId: BOOK, courseId: COURSE }), {
    kind: 'common', owner: `course:${COURSE}`, group: `enrolled:${COURSE}`,
    ownerMode: 'rw', groupMode: 'rw', otherMode: 'r',
  })
  assert.deepEqual(roomMetadataFor({ roomId: BOOK, courseId: COURSE, roomKind: 'instructor-only' }), {
    kind: 'instructor-only', owner: `course:${COURSE}`, group: `instructors:${COURSE}`,
    ownerMode: 'rw', groupMode: 'rw', otherMode: 'r',
  })
  assert.deepEqual(roomMetadataFor({ roomId: ADA_MINE }), {
    kind: 'private', owner: `student:${COURSE}:ada`, group: `instructors:${COURSE}`,
    ownerMode: 'rw', groupMode: 'rw', otherMode: '-',
  })
  assert.deepEqual(roomMetadataFor({ roomId: PROF_MINE, overlayOwnerKind: 'instructor', overlayCourseId: COURSE }), {
    kind: 'private', owner: `instructor:${COURSE}:prof`, group: `instructors:${COURSE}`,
    ownerMode: 'rw', groupMode: 'rw', otherMode: '-',
  })
  assert.deepEqual(roomMetadataFor({ roomId: SUBMISSION, submissionOwnerId: `${COURSE}:ada`, submissionCourseId: COURSE }), {
    kind: 'submission', owner: `student:${COURSE}:ada`, group: `instructors:${COURSE}`,
    ownerMode: 'rw', groupMode: 'rw', otherMode: '-',
  })
  assert.equal(roomMetadataFor({ roomId: DROPPED }).kind, 'dropped-marking')
})

test('the evaluation is owner, then group, then other — and nothing else', () => {
  const metadata = { kind: 'common', owner: 'student:a', group: 'enrolled:c', ownerMode: 'rw', groupMode: 'r', otherMode: '-' }
  assert.equal(evaluateRoomAccess({ id: 'student:a', kind: 'student', groups: [] }, metadata), 'write', 'owner')
  assert.equal(evaluateRoomAccess({ id: 'student:b', kind: 'student', groups: ['enrolled:c'] }, metadata), 'read', 'group')
  assert.equal(evaluateRoomAccess({ id: 'student:b', kind: 'student', groups: [] }, metadata), 'deny', 'other')
  assert.equal(evaluateRoomAccess(NOBODY, { ...metadata, otherMode: 'r' }), 'read', 'nobody at other')
  assert.throws(() => evaluateRoomAccess(NOBODY, { ...metadata, otherMode: 'w' }), /ownerMode|otherMode/, 'a mode outside -|r|rw is refused, not guessed')
  assert.throws(() => evaluateRoomAccess(NOBODY, metadata, { anonymousGrant: 'append' }), /anonymousGrant/, 'there is no append grant to guess at')
})

// The principal × room matrix, at the default anonymous grant ('read').
// Columns: open class layer, instructor-only layer, Ada's Mine, Ada's
// submission, the dropped marking rooms.
const MATRIX = [
  // [who, call, common, instructor-only, mine, submission, dropped]
  ['nobody', {}, 'read', 'read', 'deny', 'deny', 'deny'],
  ['the operator token (the shareable class link)', { principal: operator }, 'read', 'read', 'deny', 'deny', 'deny'],
  ['Ada, enrolled', { principal: ada }, 'write', 'read', 'write', 'write', 'deny'],
  ['Bo, enrolled classmate', { principal: bo }, 'write', 'read', 'deny', 'deny', 'deny'],
  ['Eve, enrolled elsewhere', { principal: eve }, 'read', 'read', 'deny', 'deny', 'deny'],
  ['the course instructor', { principal: prof, isInstructorMember: true }, 'write', 'write', 'write', 'write', 'deny'],
  ['an instructor of another course', { principal: profOther, isInstructorMember: false }, 'read', 'read', 'deny', 'deny', 'deny'],
]

test('every principal against every room kind', () => {
  const rooms = [
    { roomId: BOOK, courseId: COURSE },
    { roomId: BOOK, courseId: COURSE, roomKind: 'instructor-only' },
    { roomId: ADA_MINE },
    { roomId: SUBMISSION, submissionOwnerId: `${COURSE}:ada`, submissionCourseId: COURSE },
    { roomId: DROPPED, submissionOwnerId: `${COURSE}:ada`, submissionCourseId: COURSE },
  ]
  for (const [who, call, ...expected] of MATRIX) {
    rooms.forEach((room, i) => {
      assert.equal(classroomRoomAccess({ ...room, ...call }), expected[i], `${who} in ${room.roomId}${room.roomKind ? ` (${room.roomKind})` : ''}`)
    })
  }
})

test("an instructor's Mine is the instructors', whichever of them asks", () => {
  const room = { roomId: PROF_MINE, overlayOwnerKind: 'instructor', overlayCourseId: COURSE }
  assert.equal(classroomRoomAccess({ ...room, principal: prof, isInstructorMember: true }), 'write', 'its owner')
  assert.equal(classroomRoomAccess({
    ...room,
    principal: { role: 'instructor', instructorId: `${COURSE}:ta`, courseId: COURSE },
    isInstructorMember: true,
  }), 'write', 'a fellow instructor, through the group')
  assert.equal(classroomRoomAccess({ ...room, principal: ada }), 'deny', 'a student')
  assert.equal(classroomRoomAccess({ ...room, principal: profOther, isInstructorMember: false }), 'deny', 'another course\'s instructor')
  assert.equal(classroomRoomAccess({ ...room, principal: null }), 'deny', 'nobody')
})

test("anonymousGrant decides for nobody alone", () => {
  for (const [grant, common, mine] of [['write', 'write', 'write'], ['read', 'read', 'deny'], ['none', 'deny', 'deny']]) {
    assert.equal(classroomRoomAccess({ roomId: BOOK, principal: null, anonymousGrant: grant }), common, `nobody, grant ${grant}, common`)
    assert.equal(classroomRoomAccess({ roomId: ADA_MINE, principal: null, anonymousGrant: grant }), mine, `nobody, grant ${grant}, private`)
    assert.equal(classroomRoomAccess({ roomId: DROPPED, principal: null, anonymousGrant: grant }), 'deny', `grant ${grant} never reopens dropped rooms`)
  }
  // The other direction is the point of naming the grant *anonymous*: a
  // dev box's 'write' must not become a classmate's key, and 'none' must
  // not lock out people who did identify themselves.
  assert.equal(classroomRoomAccess({ roomId: ADA_MINE, principal: bo, anonymousGrant: 'write' }), 'deny', 'Bo gains nothing from the anonymous grant')
  assert.equal(classroomRoomAccess({ roomId: BOOK, principal: operator, anonymousGrant: 'none' }), 'read', 'a token holder still reads under none')
  assert.equal(classroomRoomAccess({ roomId: ADA_MINE, principal: ada, anonymousGrant: 'none' }), 'write', 'Ada keeps her layer under none')
})

test('the answer thread is the submission triple, write-or-nothing', () => {
  const owner = `${COURSE}:ada`
  assert.equal(answerThreadAccess({ principal: ada, submissionOwnerId: owner }), 'write', 'the student replying')
  assert.equal(answerThreadAccess({ principal: prof, submissionOwnerId: owner, isInstructorMember: true }), 'write', 'her instructor')
  assert.equal(answerThreadAccess({ principal: profOther, submissionOwnerId: owner, isInstructorMember: false }), 'deny', 'another course\'s instructor, membership checked')
  assert.equal(answerThreadAccess({ principal: bo, submissionOwnerId: owner }), 'deny', 'a classmate')
  assert.equal(answerThreadAccess({ principal: operator, submissionOwnerId: owner }), 'deny', 'the bearer alone never files a thread layer')
  assert.equal(answerThreadAccess({ principal: null, submissionOwnerId: owner }), 'deny', 'nobody')
  assert.equal(answerThreadAccess({ principal: prof, submissionOwnerId: null, isInstructorMember: true }), 'deny', 'an unresolvable answer has no group to belong to')
})

test('anonymousGrant is a stated config value, validated at load', () => {
  for (const grant of ['write', 'read', 'none']) {
    assert.equal(validateServerConfigTopLevel({ anonymousGrant: grant }, 'server.yaml').anonymousGrant, grant)
  }
  assert.equal(validateServerConfigTopLevel({}, 'server.yaml').anonymousGrant, undefined, 'absent stays absent: the default is derived, not written in')
  for (const bad of ['append', 'rw', true, 1]) {
    assert.throws(() => validateServerConfigTopLevel({ anonymousGrant: bad }, 'server.yaml'), /anonymousGrant/, `${JSON.stringify(bad)} refused`)
  }
})
