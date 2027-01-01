import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { ClassroomStore } from '../server/lib/classroom-store.mjs'
import { createClassroomRouter } from '../server/routes/classroom.mjs'

// The solution opens to the class when the homework is due. Documents are
// fetched by key, so whether that rule holds is exactly whether solutionsDocKey
// appears in the response. A student who can read the solutions before then
// makes the homework pointless, and the leak is invisible from the instructor's
// side -- nothing looks wrong.

const LATER = '2999-01-21T23:59:00-05:00'
const PAST = '2026-01-02T00:00:00Z'

let principal = { role: 'instructor' }

async function serve() {
  const store = new ClassroomStore(':memory:')
  const app = express()
  app.use(express.json())
  app.use('/api/classroom', createClassroomRouter({
    store,
    resolvePrincipal: () => principal,
    resolveTemplateVersion: async () => 'v1',
    resolveSubmissionBuild: async () => ({}),
  }))
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const base = `http://127.0.0.1:${server.address().port}/api/classroom`
  return { store, server, base, get: path => fetch(base + path).then(r => r.json()) }
}

test('the solution is withheld until the homework is due, whoever has handed in, then appears for the class', async t => {
  const { store, server, get } = await serve()
  t.after(() => server.close())
  store.upsertCourse({ id: 'c', title: 'C', preferredName: 'Instructor' })
  store.upsertStudent({ id: 'ada', courseId: 'c', displayName: 'Ada', enrollmentToken: 'tok-a' })
  store.upsertStudent({ id: 'bo', courseId: 'c', displayName: 'Bo', enrollmentToken: 'tok-b' })
  const assign = dueAt => store.upsertAssignment({ id: 'hw', courseId: 'c', title: 'HW', dueAt, solutionsDocKey: 'hw-solutions' })
  assign(LATER)
  store.submit({ assignmentId: 'hw', studentId: 'ada', contentRef: 'submission-hw-ada' })
  const students = [{ role: 'student', studentId: 'ada', courseId: 'c' }, { role: 'student', studentId: 'bo', courseId: 'c' }]

  for (principal of students) {
    const assignment = await get('/assignments/hw')
    assert.equal(assignment.solutionsDocKey, undefined, `solutions leaked to ${principal.studentId} before the due date`)
    assert.equal(assignment.solutionsLocked, true)
    assert.equal(assignment.solutionsOpenAt, new Date(LATER).toISOString())
    assert.equal((await get('/courses/c/assignments')).assignments[0].solutionsDocKey, undefined, 'solutions leaked via the list')
    assert.doesNotMatch(JSON.stringify(await get('/courses/c/status')), /hw-solutions/, 'solutions leaked via the course status')
    assert.equal((await get('/courses/c/status')).assignments[0].solutionsOpenAt, new Date(LATER).toISOString())
  }
  assign(PAST)
  for (principal of students) {
    const assignment = await get('/assignments/hw')
    assert.equal(assignment.solutionsDocKey, 'hw-solutions', `the solution did not open for ${principal.studentId}`)
    assert.equal(assignment.solutionsLocked, undefined)
    assert.equal((await get('/courses/c/assignments')).assignments[0].solutionsDocKey, 'hw-solutions')
    assert.equal((await get('/courses/c/status')).assignments[0].solutionsDocKey, 'hw-solutions')
  }
})

test('the instructor always sees the solution', async t => {
  const { store, server, get } = await serve()
  t.after(() => server.close())
  store.upsertCourse({ id: 'c', title: 'C', preferredName: 'Instructor' })
  store.upsertAssignment({ id: 'hw', courseId: 'c', title: 'HW', dueAt: '2026-09-12', solutionsDocKey: 'hw-solutions' })
  const teacher = store.registerInstructor({ courseId: 'c', displayName: 'Teacher', universityLogin: 'teacher', token: 'teacher-token' })
  principal = { role: 'instructor', instructorId: teacher.id, courseId: 'c' }
  assert.equal((await get('/assignments/hw')).solutionsDocKey, 'hw-solutions')
  assert.equal((await get('/courses/c/status')).assignments[0].solutionsDocKey, 'hw-solutions')
})

test('a student is not promised a solution when none is linked', async t => {
  const { store, server, get } = await serve()
  t.after(() => server.close())
  store.upsertCourse({ id: 'c', title: 'C', preferredName: 'Instructor' })
  store.upsertStudent({ id: 'ada', courseId: 'c', displayName: 'Ada', enrollmentToken: 'tok' })
  for (const [id, solutionsDocKey] of [['none', null], ['empty', ''], ['blank', '   ']]) {
    store.upsertAssignment({ id, courseId: 'c', title: id, dueAt: LATER, solutionsDocKey })
  }
  principal = { role: 'student', studentId: 'ada', courseId: 'c' }
  for (const id of ['none', 'empty', 'blank']) {
    const assignment = await get(`/assignments/${id}`)
    assert.equal(assignment.solutionsDocKey, undefined, `${id}: solution key must stay withheld`)
    assert.equal(assignment.solutionsVersion, undefined, `${id}: solution version must stay withheld`)
    assert.equal(assignment.solutionsLocked, false, `${id}: no official solution is linked`)
  }
  const list = await get('/courses/c/assignments')
  assert.equal(list.assignments.length, 3)
  for (const assignment of list.assignments) {
    assert.equal(assignment.solutionsDocKey, undefined)
    assert.equal(assignment.solutionsVersion, undefined)
    assert.equal(assignment.solutionsLocked, false)
  }
})
