// No start, update, set-up, export or end of a class may leave fewer hand-ins
// or marks than there were. The class server's list was once found empty while
// its students and files were still there.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { zipSync, strToU8 } from 'fflate'
import { createClassroomBackend } from '../server/classroom-app.mjs'
import { ClassroomStore } from '../server/lib/classroom-store.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'

// The tables as they were until October 2026, when a hand-in still belonged to
// a row in `assignments` and went with it.
const OLD = `
  CREATE TABLE courses (id TEXT PRIMARY KEY, title TEXT NOT NULL);
  CREATE TABLE students (id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    display_name TEXT NOT NULL, enrollment_token_hash TEXT UNIQUE NOT NULL, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE assignments (id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    title TEXT NOT NULL, due_at TEXT NOT NULL, solutions_doc_key TEXT, solutions_version TEXT, template_doc_key TEXT,
    template_version TEXT, source_doc_key TEXT, handout_filter TEXT, solution_filter TEXT, book_page_file TEXT);
  CREATE TABLE submissions (assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
    student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE, content_ref TEXT NOT NULL, submitted_at TEXT NOT NULL,
    grading_status TEXT NOT NULL DEFAULT 'ungraded' CHECK (grading_status IN ('ungraded','graded','returned')),
    graded_at TEXT, returned_at TEXT, PRIMARY KEY (assignment_id, student_id));
  CREATE TABLE feedback_marks (id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL, student_id TEXT NOT NULL, title TEXT NOT NULL,
    text TEXT NOT NULL, attached INTEGER NOT NULL DEFAULT 1, visibility TEXT NOT NULL DEFAULT 'instructor-draft' CHECK (visibility IN ('instructor-draft','returned')),
    created_at TEXT NOT NULL, returned_at TEXT,
    FOREIGN KEY (assignment_id, student_id) REFERENCES submissions(assignment_id, student_id) ON DELETE CASCADE);
  INSERT INTO courses VALUES ('garden', 'Gardening');
  INSERT INTO assignments(id, course_id, title, due_at) VALUES ('beds', 'garden', 'Beds', '2026-09-01T00:00:00Z'), ('rows', 'garden', 'Rows', '2026-09-08T00:00:00Z');
  INSERT INTO students VALUES ('garden:ana', 'garden', 'Ana', 'a', 1), ('garden:bo', 'garden', 'Bo', 'b', 1);
  INSERT INTO submissions SELECT a.id, s.id, a.id || s.id, '2026-09-01T00:00:00Z', 'returned', NULL, NULL FROM assignments a, students s;
  INSERT INTO feedback_marks SELECT assignment_id || student_id, assignment_id, student_id, 'Q1', 'nice', 1, 'returned', 'x', 'x' FROM submissions;`

test('starting, updating, setting up again, exporting and ending a class keep every hand-in and mark', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kept-'))
  const file = path.join(dir, 'c.db')
  const old = new Database(file); old.exec(OLD); old.close()
  const held = db => ['submissions', 'feedback_marks', 'hand_ins'].map(table => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n)

  for (let start = 0; start < 3; start++) {
    const store = new ClassroomStore(file)
    assert.deepEqual(held(store.db), [4, 4, 0], `start ${start + 1}`)
    store.upsertCourse({ id: 'garden', title: 'Gardening again', preferredName: 'Fern' })
    store.upsertAssignment({ id: 'beds', courseId: 'garden', title: 'Beds again', dueAt: '2026-10-01T00:00:00Z' })
    assert.deepEqual(held(store.db), [4, 4, 0], `set-up ${start + 1}`)
    store.close()
  }

  const backend = createClassroomBackend({ database: file, filesRoot: dir, roomsRoot: dir, clientLogFile: path.join(dir, 'log') })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await backend.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const { store } = backend
  store.registerInstructor({ courseId: 'garden', displayName: 'Fern', universityLogin: 'fern', token: 'fern' })
  store.registerStudent({ courseId: 'garden', preferredName: 'Cy', universityLogin: 'cy', enrollmentToken: 'cy' })
  const ask = (route, token, options) => fetch(`http://127.0.0.1:${backend.server.address().port}/api/classroom${route}`, { ...options, headers: { 'x-tlda-student-token': token } })
  for (const text of ['six', 'seven']) assert.equal((await ask('/assignments/beds/mine/upload', 'cy', { method: 'POST', body: zipSync({ 'a.html': strToU8(text) }) })).status, 200)
  assert.deepEqual(held(store.db), [5, 4, 2])
  await (await ask('/courses/garden/export', 'fern')).arrayBuffer()
  store.setClassList('garden', [])
  store.endStudentSignIns('garden')
  assert.deepEqual(held(store.db), [5, 4, 2])

  // Nor can anybody take one away by hand, whatever they delete it through.
  for (const table of ['submissions', 'hand_ins', 'students', 'courses']) assert.throws(() => store.db.exec(`DELETE FROM ${table}`), /never deleted/, table)
  store.db.exec('DELETE FROM assignments')
  assert.deepEqual(held(store.db), [5, 4, 2])
})
