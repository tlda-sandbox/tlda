// Who may see an assignment's solutions.
//
// The solution is served to instructors, and to students of the course once the
// homework is due, whether or not they handed it in. One homework occupies one slot; what renders into it depends on who is asking.
// The predicate below is what the serving path asks, so the refusals here are
// the difference between a student seeing answers they have not earned and not.
//
// Each entitlement is paired with the refusal that sits next to it. A rule that
// admits the instructor is not evidence of anything on its own — the failure
// that matters is a student being handed the answers before the homework is due, and the reader with no classroom identity at all, which is what both
// the static site and the shared class read link look like from here.
//
// These are written against `maySeeSolutionsFor` rather than through HTTP
// deliberately: the existing route tests pass unchanged when the rule is
// inverted, so they are not a gate on it. Measured — replacing the submission
// check with `return true` left all nine of them green.

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { solutionsOpenAt } from './classroom-solution-opening.mjs'
import { ClassroomStore } from './classroom-store.mjs'

const COURSE = 'qtm285'
const OTHER_COURSE = 'qtm220'
const ASSIGNMENT = 'week1-homework'
const OTHER_ASSIGNMENT = 'qtm220-week1'
const HANDED_IN = `${COURSE}:ada`
const NOT_HANDED_IN = `${COURSE}:biko`
const OTHER_COURSE_STUDENT = `${OTHER_COURSE}:cleo`

function withStore(fn) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-solution-entitlement-'))
  const store = new ClassroomStore(join(root, 'classroom.db'))
  store.upsertCourse({ id: COURSE, title: 'QTM 285', preferredName: 'Instructor' })
  store.upsertCourse({ id: OTHER_COURSE, title: 'QTM 220', preferredName: 'Instructor' })
  for (const courseId of [COURSE, OTHER_COURSE]) {
    store.registerInstructor({ courseId, displayName: 'Instructor', universityLogin: 'prof', token: 'prof-' + courseId })
  }
  store.registerStudent({ courseId: COURSE, preferredName: 'Ada', universityLogin: 'ada', enrollmentToken: 'tok-ada' })
  store.registerStudent({ courseId: COURSE, preferredName: 'Biko', universityLogin: 'biko', enrollmentToken: 'tok-biko' })
  store.registerStudent({ courseId: OTHER_COURSE, preferredName: 'Cleo', universityLogin: 'cleo', enrollmentToken: 'tok-cleo' })
  store.upsertAssignment({ id: ASSIGNMENT, courseId: COURSE, title: 'Calibration', dueAt: '2026-09-10T00:00:00.000Z' })
  store.upsertAssignment({ id: OTHER_ASSIGNMENT, courseId: OTHER_COURSE, title: 'Other', dueAt: '2026-09-10T00:00:00.000Z' })
  store.submit({ assignmentId: ASSIGNMENT, studentId: HANDED_IN, contentRef: `submission-${ASSIGNMENT}-${HANDED_IN}` })
  store.submit({ assignmentId: OTHER_ASSIGNMENT, studentId: OTHER_COURSE_STUDENT, contentRef: `submission-${OTHER_ASSIGNMENT}-${OTHER_COURSE_STUDENT}` })
  try { return fn(store) } finally { store.db.close(); rmSync(root, { recursive: true, force: true }) }
}

const assignmentOf = store => store.getAssignment(ASSIGNMENT)
const instructorOf = courseId => ({ role: 'instructor', courseId, instructorId: courseId + ':prof' })

test('an instructor of the course sees the solutions', () => {
  withStore(store => {
    assert.equal(store.maySeeSolutionsFor(assignmentOf(store), instructorOf(COURSE)), true)
    assert.equal(store.maySeeSolutionsFor(assignmentOf(store), { role: 'instructor', courseId: COURSE }), false)
  })
})

test('a student sees the solutions from the moment the homework is due, handed in or not, and not before', () => {
  withStore(store => {
    const due = Date.parse('2026-09-10T00:00:00.000Z')
    for (const studentId of [HANDED_IN, NOT_HANDED_IN]) {
      const at = now => store.maySeeSolutionsFor(assignmentOf(store), { role: 'student', studentId, courseId: COURSE }, now)
      assert.deepEqual([at(due - 1), at(due)], [false, true], studentId)
    }
  })
})

test('a due date that leaves something out never opens the solutions early', () => {
  const opens = dueAt => { const at = solutionsOpenAt({ dueAt }); return at === null ? null : new Date(at).toISOString() }
  assert.equal(opens('2027-01-21T23:59:00-05:00'), '2027-01-22T04:59:00.000Z')
  assert.equal(opens('2027-01-22T04:59:00Z'), '2027-01-22T04:59:00.000Z')
  // No zone: the last place on Earth. No time: the end of that day there.
  assert.equal(opens('2027-01-21T23:59'), '2027-01-22T11:59:00.000Z')
  assert.equal(opens('2027-01-21'), '2027-01-22T11:59:59.000Z')
  for (const unreadable of [undefined, null, '', 'Thursday', '01/21/2027', '2027-13-45']) assert.equal(opens(unreadable), null, String(unreadable))
})

test('a reader with no classroom identity is refused, which is the static site and the class read link', () => {
  withStore(store => {
    const assignment = assignmentOf(store)
    assert.equal(store.maySeeSolutionsFor(assignment, null), false)
    assert.equal(store.maySeeSolutionsFor(assignment, {}), false)
    // A role that is neither instructor nor student must not fall through to
    // shown; the default is withheld.
    assert.equal(store.maySeeSolutionsFor(assignment, { role: 'observer', courseId: COURSE }), false)
  })
})

test('handing in elsewhere earns nothing here', () => {
  withStore(store => {
    // Cleo has a submission, for a different course's assignment. Asking about
    // this one must not find it.
    assert.equal(store.maySeeSolutionsFor(assignmentOf(store), {
      role: 'student', studentId: OTHER_COURSE_STUDENT, courseId: OTHER_COURSE,
    }), false)
    // And an instructor of that other course is not an instructor of this one.
    assert.equal(store.maySeeSolutionsFor(assignmentOf(store), instructorOf(OTHER_COURSE)), false)
  })
})

test('no assignment means no solutions', () => {
  withStore(store => {
    assert.equal(store.maySeeSolutionsFor(null, instructorOf(COURSE)), false)
  })
})
