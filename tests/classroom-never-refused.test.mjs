// A signed-in student's hand-in is taken whatever is wrong with it. In the fall
// they were refused for a broken header or a homework nobody had set up.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { unzipSync, zipSync, strToU8, strFromU8 } from 'fflate'
import { createClassroomBackend } from '../server/classroom-app.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'
const page = text => zipSync({ 'hw.html': strToU8(`<div id="ans-beds">${text}</div>`), 'hw.qmd': strToU8(text) })

async function classes(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taken-'))
  const backend = createClassroomBackend({ database: path.join(dir, 'c.db'), filesRoot: dir, roomsRoot: dir, clientLogFile: path.join(dir, 'log') })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await backend.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const { store } = backend
  for (const id of ['fall', 'spring']) {
    store.upsertCourse({ id, title: `Gardening, ${id}`, preferredName: 'Fern' })
    store.registerInstructor({ courseId: id, displayName: 'Fern', universityLogin: 'fern', token: `fern-${id}` })
    store.registerStudent({ courseId: id, preferredName: 'Ana', universityLogin: 'ana@school.example', enrollmentToken: `ana-${id}` })
    store.upsertAssignment({ id: `${id}-beds`, courseId: id, title: 'Beds', dueAt: '2999-01-21T23:59:00-05:00' })
  }
  const base = `http://127.0.0.1:${backend.server.address().port}`
  const ask = async (method, route, token, body, headers = {}) => {
    const response = await fetch(base + (route.startsWith('/docs') ? route : `/api/classroom${route}`), { method, body: body instanceof Uint8Array ? body : body && JSON.stringify(body),
      headers: { 'x-tlda-student-token': token, 'content-type': body instanceof Uint8Array ? 'application/zip' : 'application/json', ...headers } })
    const bytes = new Uint8Array(await response.arrayBuffer())
    let json = null
    try { json = JSON.parse(strFromU8(bytes)) } catch { /* a page or a file */ }
    return { status: response.status, json, bytes, text: strFromU8(bytes) }
  }
  const hand = (name, token, body, headers) => ask('POST', `/assignments/${encodeURIComponent(name)}/mine/upload`, token, body, headers)
  return { store, ask, hand }
}

test('whatever is odd about it, it is handed in, and waits for the instructor with the reason', async t => {
  const { store, ask, hand } = await classes(t)
  const good = await hand('spring-beds', 'ana-spring', page('Seven.'))
  assert.equal(good.json.waiting, undefined)
  const odd = [
    ['week1-homework', 'ana-spring', page('Old name.'), /no homework named week1-homework/],
    ['unnamed', 'ana-spring', page('No header.'), /doesn’t say which homework/],
    ['../../etc', 'ana-spring', page('Strange name.'), /doesn’t say which homework/],
    ['spring-beds', 'ana-fall', page('Wrong sign-in.'), /homework for Gardening, spring, and they’re signed in to Gardening, fall/],
    ['spring-beds', 'ana-spring', strToU8('not a zip at all'), /isn’t a ZIP that opens/],
    ['spring-beds', 'ana-spring', zipSync({ '../outside.txt': strToU8('x') }), /outside its own folder/],
  ]
  for (const [name, token, body, reason] of odd) {
    const answer = await hand(name, token, body)
    assert.equal(answer.status, 200, `${name}: ${answer.text}`)
    assert.ok(Date.parse(answer.json.submittedAt) && answer.json.waiting)
    // The same bytes again are the same hand-in here too.
    assert.equal((await hand(name, token, body)).json.submittedAt, answer.json.submittedAt)
    const waiting = store.needsSorting('spring')
    assert.equal(waiting.filter(row => reason.test(row.problem) && row.submittedAt === answer.json.submittedAt).length, 1, String(reason))
  }
  // None of them replaced the good one, and the student can see each arrived.
  assert.equal(store.getSubmission('spring-beds', 'spring:ana@school.example').submittedAt, good.json.submittedAt)
  assert.deepEqual((await ask('GET', '/assignments/week1-homework/mine', 'ana-spring')).json.waiting, true)
  assert.equal((await ask('GET', '/courses/spring/status', 'ana-spring')).json.needsSorting.length, 5)
  assert.equal((await ask('GET', '/assignments/spring-beds/receipts', 'ana-fall')).json.handIns.length, 1)
  assert.equal((await hand('spring-beds', 'ana-spring', new Uint8Array())).status, 422)
  assert.equal((await hand('spring-beds', 'nobody', page('x'))).status, 401)
})

test('one press puts it in its place, on time if it was, and only an instructor can', async t => {
  const { store, ask, hand } = await classes(t)
  const pressed = new Date(Date.now() - 20 * 60_000).toISOString()
  const sent = await hand('week1-homework', 'ana-fall', page('Seven.'), { 'x-tlda-pressed-at': pressed })
  const late = await hand('spring-beds', 'ana-fall', page('Eight.'))
  const rows = (await ask('GET', '/courses/spring/status', 'fern-spring')).json.needsSorting
  assert.deepEqual(rows.map(row => [row.submittedAt, row.likelyStudentId]), [[late.json.submittedAt, 'spring:ana@school.example']], 'a class sees its own homework, whoever sent it')
  const [row] = (await ask('GET', '/courses/fall/status', 'fern-fall')).json.needsSorting.filter(item => item.assignmentId === 'week1-homework')
  assert.equal(row.pressedAt, pressed)

  const file = `/courses/fall/hand-ins/${row.archiveFile}`
  assert.equal((await ask('GET', file, 'ana-fall')).status, 403)
  assert.match(strFromU8(unzipSync((await ask('GET', file, 'fern-fall')).bytes)['hw.qmd']), /Seven/)
  const where = { assignmentId: 'fall-beds', studentId: 'fall:ana@school.example' }
  assert.equal((await ask('POST', `${file}/place`, 'ana-fall', where)).status, 403)
  assert.equal((await ask('POST', `${file}/place`, 'fern-fall', { ...where, assignmentId: 'spring-beds' })).status, 400)
  assert.equal((await ask('POST', `${file}/place`, 'fern-fall', where)).status, 200)
  assert.equal((await ask('POST', `${file}/place`, 'fern-fall', where)).status, 404, 'placed once')

  const placed = store.getSubmission('fall-beds', where.studentId)
  assert.equal(placed.submittedAt, sent.json.submittedAt)
  assert.equal(placed.handIns[0].pressedAt, pressed)
  assert.match((await ask('GET', `/docs/${placed.contentRef}/${placed.pagePath}`, 'fern-fall')).text, /Seven/)

  // Work they handed in later stays the one to mark; the placed one is beside it.
  const [other] = store.needsSorting('spring')
  const newer = await hand('spring-beds', 'ana-spring', page('Nine.'))
  await ask('POST', `/courses/spring/hand-ins/${other.archiveFile}/place`, 'fern-spring', { assignmentId: 'spring-beds', studentId: other.likelyStudentId })
  const current = store.getSubmission('spring-beds', 'spring:ana@school.example')
  assert.equal(current.submittedAt, newer.json.submittedAt)
  assert.deepEqual(current.handIns.map(handIn => handIn.submittedAt), [newer.json.submittedAt, late.json.submittedAt])
})

test('work without a built page goes in its place, and the grader reads its own text', async t => {
  const { store, hand, ask } = await classes(t)
  const sent = await hand('spring-beds', 'ana-spring', zipSync({ 'beds.qmd': strToU8('---\ntitle: Beds\n---\n::: {#ans-beds .callout-answer}\nSeven <b>\n:::\n'), 'shared.qmd': strToU8('nothing'), 'my photo.png': new Uint8Array(9) }))
  assert.equal(sent.json.waiting, undefined)
  assert.deepEqual(sent.json.answerIds, ['ans-beds'])
  const { text } = await ask('GET', sent.json.pageUrl, 'fern-spring')
  assert.match(text, /<div id="ans-beds"[^>]*><pre>\s*Seven &lt;b&gt;/)
  assert.match(text, /my%20photo\.png/)
  assert.equal(store.status('spring').rows[0].assignments[0].buildFailed, true)
  assert.match(strFromU8(unzipSync((await ask('GET', '/courses/spring/export', 'fern-spring')).bytes)['spring-beds/spring_ana@school.example/beds.qmd']), /Seven/)
})

test('somebody in both classes is handed in where the homework belongs, whichever one they are signed in to', async t => {
  const { store, hand } = await classes(t)
  const { personId } = store.personOf('fall:ana@school.example')
  store.db.prepare('UPDATE students SET person_id=? WHERE id=?').run(personId, 'spring:ana@school.example')
  const sent = await hand('spring-beds', 'ana-fall', page('Seven.'))
  assert.equal(sent.json.waiting, undefined)
  assert.equal(store.getSubmission('spring-beds', 'spring:ana@school.example').submittedAt, sent.json.submittedAt)
  assert.deepEqual(store.needsSorting('spring'), [])
})

test('somebody made up to try a homework is in no list, count or export', async t => {
  const { store, ask, hand } = await classes(t)
  const joined = await ask('POST', '/courses/spring/register', 'fern-spring', { preferredName: 'Try', universityLogin: 'try', madeUp: true })
  await hand('spring-beds', joined.json.enrollmentToken, page('Seven.'))
  await hand('wrong-name', joined.json.enrollmentToken, page('Seven.'))
  const status = (await ask('GET', '/courses/spring/status', 'fern-spring')).json
  assert.deepEqual([status.rows.length, status.needsSorting.length, status.assignments.length], [1, 0, 1])
  assert.equal(store.problems('spring-beds', 'spring').problems.length, 0)
  const sneaky = await ask('POST', '/courses/spring/register', 'ana-spring', { preferredName: 'Hidden', universityLogin: 'hidden', madeUp: true })
  assert.equal(sneaky.status, 201)
  assert.ok(store.listStudents('spring').some(student => student.displayName === 'Hidden'), 'a student cannot hide')
})
