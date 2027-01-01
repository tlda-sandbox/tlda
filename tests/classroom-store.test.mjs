import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ClassroomStore } from '../server/lib/classroom-store.mjs'
import { classroomFiles } from '../server/lib/classroom-files.mjs'

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-classroom-'))
  const store = new ClassroomStore(path.join(dir, 'classroom.db'))
  store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'Instructor' })
  store.upsertStudent({ id: 'ada', courseId: 'qtm285', displayName: 'Ada', enrollmentToken: 'ada-secret' })
  store.upsertStudent({ id: 'grace', courseId: 'qtm285', displayName: 'Grace', enrollmentToken: 'grace-secret' })
  store.upsertAssignment({ id: 'hw1', courseId: 'qtm285', title: 'Homework 1', dueAt: '2026-09-01T20:00:00Z', sourceDocKey: 'hw1-source', bookPageFile: 'homework/hw1.html', handoutFilter: 'homework/assignment-callout.lua', solutionFilter: 'homework/solution-callout.lua', solutionsDocKey: 'hw1-solutions', solutionsVersion: 'abc' })
  const files = classroomFiles({ filesRoot: dir, roomsRoot: dir, store })
  return { store, files, close() { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

test('gradebook derives missing and ungraded states from roster and submissions', () => {
  const f = fixture()
  try {
    f.store.submit({ assignmentId: 'hw1', studentId: 'ada', contentRef: 'hw1-ada', submittedAt: '2026-08-31T12:00:00Z' })
    const status = f.store.status('qtm285')
    assert.deepEqual(status.counts, { missing: 1, ungraded: 1, graded: 0, returned: 0 })
    assert.equal(status.rows.find(r => r.id === 'ada').assignments[0].state, 'ungraded')
    assert.equal(status.rows.find(r => r.id === 'grace').assignments[0].state, 'not-submitted')
  } finally { f.close() }
})

test('explicit enrollment IDs allow edits only within their original course', () => {
  const f = fixture()
  try {
    f.store.upsertCourse({ id: 'music', title: 'Music', preferredName: 'Instructor' })
    const edit = { id: 'ada', courseId: 'qtm285', displayName: 'Ada', enrollmentToken: 'new-token' }
    const original = f.store.upsertStudent({ ...edit, active: false, pronouns: 'she/her' })
    assert.throws(() => f.store.upsertStudent({ ...edit, courseId: 'music' }), { code: 'STUDENT_ID_UNAVAILABLE' })
    assert.deepEqual(f.store.getStudent('ada'), original)
    const updated = f.store.upsertStudent({ ...edit, displayName: 'Ada Reed' })
    assert.equal(updated.displayName, 'Ada Reed')
    assert.equal(updated.pronouns, 'she/her')
    assert.equal(f.store.studentForToken('new-token').id, 'ada')
    assert.equal(f.store.upsertStudent({ ...edit, pronouns: '' }).pronouns, null)
  } finally { f.close() }
})

test('assignment keeps the book page that links a returned student to their work', () => {
  const f = fixture()
  try {
    assert.equal(f.store.getAssignment('hw1').bookPageFile, 'homework/hw1.html')
    f.store.upsertAssignment({ id: 'hw1', courseId: 'qtm285', title: 'Homework 1', dueAt: '2026-09-01T20:00:00Z' })
    assert.equal(f.store.getAssignment('hw1').bookPageFile, 'homework/hw1.html')
  } finally { f.close() }
})

test('course pronouns can be cleared without losing the preferred name', () => {
  const f = fixture()
  try {
    f.store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'skip', pronouns: 'he/him' })
    const cleared = f.store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'skip', pronouns: '' })
    assert.equal(cleared.preferred_name, 'skip')
    assert.equal(cleared.pronouns, null)
  } finally { f.close() }
})

test('a common-layer student is an ordinary roster member through missing, submission, and marking', () => {
  const f = fixture()
  try {
    const demo = f.store.upsertStudent({
      id: 'demo', courseId: 'qtm285', displayName: 'Demo Student', enrollmentToken: 'demo-secret', layerScope: 'common',
    })
    assert.equal(demo.layerScope, 'common')
    assert.equal(f.store.studentForToken('demo-secret').layerScope, 'common')
    assert.equal(f.store.status('qtm285').rows.find(row => row.id === 'demo').assignments[0].state, 'not-submitted')

    f.store.submit({ assignmentId: 'hw1', studentId: 'demo', contentRef: 'hw1-demo', answerIds: ['ans-p1'] })
    assert.equal(f.store.status('qtm285').rows.find(row => row.id === 'demo').assignments[0].state, 'ungraded')
    const answer = f.store.problems('hw1').problems[0].answers.find(row => row.studentId === 'demo')
    assert.equal(answer.layerScope, 'common')
    f.store.setStatus('hw1', 'demo', 'graded')
    assert.equal(f.store.getSubmission('hw1', 'demo').gradingStatus, 'graded')
  } finally { f.close() }
})

test('generated handout reference freezes once per assignment', () => {
  const f = fixture()
  try {
    const frozen = f.store.freezeTemplate('hw1', { templateDocKey: 'hw1-handout', templateVersion: 'handout-build-abc' })
    assert.equal(frozen.templateDocKey, 'hw1-handout')
    assert.equal(frozen.templateVersion, 'handout-build-abc')
    assert.deepEqual(f.store.freezeTemplate('hw1', { templateDocKey: 'hw1-handout', templateVersion: 'handout-build-abc' }), frozen)
    assert.throws(() => f.store.freezeTemplate('hw1', { templateDocKey: 'changed', templateVersion: 'changed' }), /already frozen/)
  } finally { f.close() }
})

test('return transaction exposes attached feedback and advances lifecycle', () => {
  const f = fixture()
  try {
    f.store.submit({ assignmentId: 'hw1', studentId: 'ada', contentRef: 'hw1-ada' })
    f.store.addFeedback({ id: 'attached', assignmentId: 'hw1', studentId: 'ada', title: 'Sign', text: 'Check the sign.', attached: true })
    f.store.addFeedback({ id: 'loose', assignmentId: 'hw1', studentId: 'ada', title: 'Later', text: 'Private note.', attached: false })
    f.store.returnFeedback('hw1', 'ada', '2026-09-02T12:00:00Z')
    const student = f.store.getSubmission('hw1', 'ada')
    const instructor = f.store.getSubmission('hw1', 'ada', { includeDrafts: true })
    assert.equal(student.gradingStatus, 'returned')
    assert.deepEqual(student.feedback.map(x => x.id), ['attached'])
    assert.deepEqual(instructor.feedback.map(x => x.id), ['attached', 'loose'])
    assert.equal(instructor.feedback.find(x => x.id === 'loose').visibility, 'instructor-draft')
  } finally { f.close() }
})

test('enrollment tokens resolve server-side and are stored only as hashes', () => {
  const f = fixture()
  try {
    assert.equal(f.store.studentForToken('ada-secret').id, 'ada')
    assert.equal(f.store.studentForToken('wrong'), null)
    const raw = f.store.db.prepare('SELECT enrollment_token_hash FROM students WHERE id=?').get('ada')
    assert.notEqual(raw.enrollment_token_hash, 'ada-secret')
  } finally { f.close() }
})

test('Classroom serves the handout and checks the course instructor for solutions, without publishing the master', () => {
  const f = fixture()
  try {
    const assignment = f.store.upsertAssignment({ ...f.store.getAssignment('hw1'), handoutDocKey: 'hw1-handout' })
    const teacher = f.store.registerInstructor({ courseId: 'qtm285', displayName: 'Instructor', universityLogin: 'teacher', token: 'teacher-token' })
    const instructor = { role: 'instructor', courseId: teacher.courseId, instructorId: teacher.id }
    const student = { role: 'student', courseId: 'qtm285', studentId: 'ada' }

    // A project may include ordinary chapters. Classroom separately selects
    // which documents it serves and who may read each assignment's solutions.
    assert.equal(assignment.sourceDocKey, 'hw1-source')
    assert.equal(f.store.documentAccess(assignment.sourceDocKey, student).restricted, false)
    assert.equal(f.files.knownDocument(assignment.sourceDocKey), false)
    assert.equal(f.files.knownDocument(assignment.handoutDocKey), true)
    assert.equal(f.files.knownDocument(assignment.solutionsDocKey), true)
    const before = Date.parse(assignment.dueAt) - 1
    assert.equal(f.store.maySeeSolutionsFor(assignment, null), false)
    assert.equal(f.store.maySeeSolutionsFor(assignment, student, before), false)
    assert.equal(f.store.maySeeSolutionsFor(assignment, { role: 'instructor' }), false)
    assert.equal(f.store.maySeeSolutionsFor(assignment, instructor, before), true)
  } finally { f.close() }
})

test('a solution opens for the whole class when the homework is due, handed in or not, while the master stays outside Classroom', () => {
  const f = fixture()
  try {
    const assignment = f.store.getAssignment('hw1')
    const student = { role: 'student', courseId: 'qtm285', studentId: 'ada' }
    const peer = { ...student, studentId: 'grace' }
    const due = Date.parse(assignment.dueAt)
    const open = now => [student, peer].map(who => f.store.maySeeSolutionsFor(assignment, who, now))
    assert.deepEqual(open(due - 1), [false, false])
    assert.equal(f.files.knownDocument(assignment.sourceDocKey), false)
    f.store.submit({ assignmentId: 'hw1', studentId: 'ada', contentRef: 'hw1-ada' })
    assert.deepEqual(open(due - 1), [false, false])
    assert.deepEqual(open(due), [true, true])
    assert.equal(f.files.knownDocument(assignment.sourceDocKey), false)
    assert.equal(f.store.documentAccess('hw1-ada', peer).allowed, false)
    assert.equal(f.store.documentAccess('hw1-ada', student).allowed, true)
  } finally { f.close() }
})

test('the frozen template names a file, so it can be the handout QMD rather than the master', () => {
  // classroomTemplateSource could only read the project's mainFile. The handout
  // project's is the rendered HTML, so the only QMD reachable was the master --
  // and the master carries no answer blocks, so missingAnswers extracted zero
  // ids from it and could never fire. Naming the file reaches the generated
  // handout QMD in the frozen source revision's named build tree.
  const f = fixture()
  try {
    f.store.freezeTemplate('hw1', {
      templateDocKey: 'hw1-source', templateVersion: 'v1', templateFile: 'handouts/hw1.qmd', templateSourceFile: 'homework/hw1.qmd',
    })
    const a = f.store.getAssignment('hw1')
    assert.equal(a.templateDocKey, 'hw1-source')
    assert.equal(a.templateFile, 'handouts/hw1.qmd')
    assert.equal(a.templateSourceFile, 'homework/hw1.qmd')
    assert.equal(a.templateVersion, 'v1')
    assert.equal(f.store.listAssignments('qtm285')[0].templateFile, 'handouts/hw1.qmd')
    assert.equal(f.store.listAssignments('qtm285')[0].templateSourceFile, 'homework/hw1.qmd')
    for (const change of [{ templateFile: 'other.qmd' }, { templateSourceFile: 'other-master.qmd' }]) {
      assert.throws(() => f.store.freezeTemplate('hw1', { ...a, ...change }), /already frozen/)
    }
  } finally { f.close() }
})

test('an issued archive freeze retains every source coordinate and refuses replacement', () => {
  const f = fixture()
  try {
    const tuple = { templateDocKey: 'course-index', templateVersion: 'a'.repeat(40), templateFile: 'master/master.qmd',
      templateSourceEnvironment: 'source', templateArchiveFile: 'handouts/master.zip',
      templateSha256: 'b'.repeat(64), templateBuildTree: 'c'.repeat(40) }
    const frozen = f.store.freezeTemplate('hw1', tuple)
    for (const [key, value] of Object.entries(tuple)) {
      assert.equal(frozen[key], value)
      assert.equal(f.store.listAssignments('qtm285')[0][key], value)
    }
    assert.deepEqual(f.store.freezeTemplate('hw1', tuple), frozen)
    for (const key of ['templateSourceEnvironment', 'templateArchiveFile', 'templateSha256', 'templateBuildTree']) {
      assert.throws(() => f.store.freezeTemplate('hw1', { ...tuple, [key]: 'changed' }), /already frozen/)
    }
  } finally { f.close() }
})

test('an older frozen assignment keeps its absent file coordinates without refreezing', () => {
  const f = fixture()
  try {
    f.store.freezeTemplate('hw1', { templateDocKey: 'hw1-source', templateVersion: 'v0' })
    assert.equal(f.store.getAssignment('hw1').templateFile, null)
    assert.equal(f.store.getAssignment('hw1').templateSourceFile, null)
    assert.throws(() => f.store.freezeTemplate('hw1', {
      templateDocKey: 'hw1-source', templateVersion: 'v0', templateSourceFile: 'homework/hw1.qmd',
    }), /already frozen/)
    assert.equal(f.store.getAssignment('hw1').templateSourceFile, null)
  } finally { f.close() }
})
