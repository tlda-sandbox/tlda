// What an instructor sees: who was late, who handed in before, who was
// expected, and every file, one homework at a time.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { unzipSync, zipSync, strToU8, strFromU8 } from 'fflate'
import { createClassroomBackend } from '../server/classroom-app.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'

test('late work, earlier hand-ins, the class list and the files of one homework', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grader-'))
  const backend = createClassroomBackend({ database: path.join(dir, 'c.db'), filesRoot: dir, roomsRoot: dir, clientLogFile: path.join(dir, 'log') })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await backend.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const { store } = backend
  for (const id of ['garden', 'pond']) {
    store.upsertCourse({ id, title: id, preferredName: 'Fern' })
    store.registerInstructor({ courseId: id, displayName: 'Fern', universityLogin: 'fern', token: `fern-${id}` })
  }
  for (const name of ['ana', 'bo']) store.registerStudent({ courseId: 'garden', preferredName: name, universityLogin: `${name}@school.example`, enrollmentToken: name })
  const ask = (method, route, token, body) => fetch(`http://127.0.0.1:${backend.server.address().port}/api/classroom${route}`, { method,
    headers: { 'x-tlda-student-token': token, 'content-type': body instanceof Uint8Array ? 'application/zip' : 'application/json' }, body: body instanceof Uint8Array ? body : body && JSON.stringify(body) })
  const homework = (course, id, dueAt) => ask('POST', `/courses/${course}/assignments`, `fern-${course}`, { id, title: id, dueAt })

  for (const dueAt of ['2027-01-21', '2027-01-21T23:59', '2027-13-41T23:59:00Z', 'Thursday']) assert.equal((await homework('garden', 'beds', dueAt)).status, 400, dueAt)
  assert.equal((await homework('garden', 'beds', '2020-01-21T23:59:00-05:00')).status, 201)
  assert.equal((await homework('garden', 'rows', '2999-01-21T23:59:00-05:00')).status, 201)
  assert.equal((await homework('pond', 'beds', '2999-01-21T23:59:00-05:00')).status, 409)
  assert.equal(store.getAssignment('beds').courseId, 'garden')

  const page = text => zipSync({ 'hw.html': strToU8(`<div id="ans-beds">${text}</div>`) })
  for (const [id, text] of [['beds', 'six'], ['beds', 'seven'], ['rows', 'eight']]) assert.equal((await ask('POST', `/assignments/${id}/mine/upload`, 'ana', page(text))).status, 200)
  const list = await (await ask('PUT', '/courses/garden/class-list', 'fern-garden', { text: 'Ana Alder\tANA@school.example\n"Cole, Cy" <cy@school.example>;\nno email here' })).json()
  assert.deepEqual(list, { people: [{ email: 'ana@school.example', name: 'Ana Alder' }, { email: 'cy@school.example', name: 'Cole, Cy' }], unread: ['no email here'] })
  assert.equal((await ask('PUT', '/courses/garden/class-list', 'ana', { text: '' })).status, 403)

  const status = await (await ask('GET', '/courses/garden/status', 'fern-garden')).json()
  const [ana, bo] = status.rows
  assert.deepEqual(ana.assignments.map(cell => [cell.assignmentId, cell.late]), [['beds', true], ['rows', false]])
  assert.deepEqual([ana.onClassList, bo.onClassList], [true, false])
  assert.deepEqual(status.notJoined, [{ email: 'cy@school.example', name: 'Cole, Cy' }])
  const own = await (await ask('GET', '/courses/garden/status', 'ana')).json()
  assert.equal(own.rows.length, 1)
  assert.equal(own.notJoined, undefined, 'a student is not told who else is expected')

  const exported = unzipSync(new Uint8Array(await (await ask('GET', '/courses/garden/export?assignment=beds', 'fern-garden')).arrayBuffer()))
  const names = Object.keys(exported)
  assert.ok(names.every(name => !/[:<>"|?*\\]/.test(name)), 'Windows can unpack every name')
  assert.match(strFromU8(exported['beds/garden_ana@school.example/hw.html']), /seven/)
  const earlier = names.filter(name => name.includes('/earlier/'))
  assert.equal(earlier.length, 1)
  assert.match(strFromU8(unzipSync(exported[earlier[0]])['hw.html']), /six/)
  assert.ok(!names.some(name => name.startsWith('rows/')))
})

test('a homework on the schedule with no place here is named from a week before it goes out, to graders only', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-'))
  const backend = createClassroomBackend({ database: path.join(dir, 'c.db'), filesRoot: dir, roomsRoot: dir, clientLogFile: path.join(dir, 'log') })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await backend.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const { store } = backend
  for (const id of ['garden', 'pond']) store.upsertCourse({ id, title: id, preferredName: 'Fern' })
  store.registerInstructor({ courseId: 'garden', displayName: 'Fern', universityLogin: 'fern', token: 'fern' })
  store.registerStudent({ courseId: 'garden', preferredName: 'Ana', universityLogin: 'ana@school.example', enrollmentToken: 'ana' })
  const ask = async (method, route, token, body) => {
    const response = await fetch(`http://127.0.0.1:${backend.server.address().port}/api/classroom${route}`, { method, headers: { 'x-tlda-student-token': token, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
    return { status: response.status, ...await response.json() }
  }
  const inDays = days => new Date(Date.now() + days * 86_400_000).toISOString()
  const item = (id, out) => ({ id, title: id, outAt: inDays(out), dueAt: inDays(out + 7) })
  const schedule = [item('late', -8), item('soon', 6), item('placed', 5), item('later', 8), item('elsewhere', 1)]
  store.upsertAssignment({ ...item('placed', 5), courseId: 'garden' })
  store.upsertAssignment({ ...item('elsewhere', 1), courseId: 'pond' })
  assert.equal((await ask('PUT', '/courses/garden/schedule', 'ana', { homeworks: schedule })).status, 403)
  assert.equal((await ask('PUT', '/courses/garden/schedule', 'fern', { homeworks: [{ id: 'x', title: 'x', outAt: '2027-01-14', dueAt: inDays(1) }] })).status, 400)
  assert.deepEqual((await ask('PUT', '/courses/garden/schedule', 'fern', { homeworks: schedule })).withoutPlace.map(row => row.id), ['late', 'elsewhere', 'soon'])
  store.upsertAssignment({ ...item('soon', 6), courseId: 'garden' })
  assert.deepEqual((await ask('GET', '/courses/garden/status', 'fern')).withoutPlace.map(row => row.id), ['late', 'elsewhere'])
  assert.ok(!('withoutPlace' in await ask('GET', '/courses/garden/status', 'ana')))
  assert.deepEqual(store.withoutPlace('garden', Date.now() + 2 * 86_400_000).map(row => row.id), ['late', 'elsewhere', 'later'])
})

test('an instructor moves a due date, adds a homework and takes an unused one away, and nothing else about them changes', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homeworks-'))
  const backend = createClassroomBackend({ database: path.join(dir, 'c.db'), filesRoot: dir, roomsRoot: dir, clientLogFile: path.join(dir, 'log') })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await backend.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const { store } = backend
  for (const id of ['garden', 'pond']) {
    store.upsertCourse({ id, title: id, preferredName: 'Fern' })
    store.registerInstructor({ courseId: id, displayName: 'Fern', universityLogin: 'fern', token: `fern-${id}` })
  }
  store.registerStudent({ courseId: 'garden', preferredName: 'Ana', universityLogin: 'ana@school.example', enrollmentToken: 'ana' })
  const ask = (method, route, token, body) => fetch(`http://127.0.0.1:${backend.server.address().port}/api/classroom${route}`, { method,
    headers: { 'x-tlda-student-token': token, 'content-type': body instanceof Uint8Array ? 'application/zip' : 'application/json' }, body: body instanceof Uint8Array ? body : body && JSON.stringify(body) })
  const late = async () => (await (await ask('GET', '/courses/garden/status', 'fern-garden')).json()).rows[0].assignments.find(cell => cell.assignmentId === 'beds').late

  store.upsertAssignment({ id: 'beds', courseId: 'garden', title: 'Beds', dueAt: '2020-01-21T23:59:00-05:00', solutionsDocKey: 'beds-solutions', handoutDocKey: 'beds-handout', solutionFilter: 'x', bookPageFile: 'homework/beds.html' })
  const before = store.getAssignment('beds'), due = '/courses/garden/assignments/beds/due', dueAt = '2999-01-28T23:59:00-05:00'
  assert.equal((await ask('POST', '/assignments/beds/mine/upload', 'ana', zipSync({ 'hw.html': strToU8('<div id="ans-beds">six</div>') }))).status, 200)
  assert.equal(await late(), true)
  for (const [token, body, status] of [['ana', { dueAt }, 403], ['fern-pond', { dueAt }, 403], ['fern-garden', { dueAt: '2999-01-28' }, 400]]) assert.equal((await ask('PUT', due, token, body)).status, status)
  assert.equal((await ask('PUT', '/courses/pond/assignments/beds/due', 'fern-pond', { dueAt })).status, 404)
  assert.deepEqual(store.getAssignment('beds'), before)
  assert.equal((await ask('PUT', due, 'fern-garden', { dueAt })).status, 200)
  assert.deepEqual(store.getAssignment('beds'), { ...before, dueAt }, 'its solutions and handout are still there')
  assert.equal(await late(), false)

  const add = id => ask('POST', '/courses/garden/assignments', 'fern-garden', { id, title: 'New', dueAt, isNew: true })
  assert.equal((await add('beds')).status, 409)
  assert.equal(store.getAssignment('beds').title, 'Beds')
  assert.equal((await add('rows')).status, 201)
  const remove = (id, token) => ask('DELETE', `/courses/garden/assignments/${id}`, token).then(({ status }) => status)
  assert.deepEqual([await remove('rows', 'ana'), await remove('beds', 'fern-garden'), await remove('rows', 'fern-garden'), await remove('rows', 'fern-garden')], [403, 409, 200, 404])
  assert.ok(store.getAssignment('beds') && !store.getAssignment('rows'))
})

test('a homework given only its name and due date has the posted page that carries the name, also when it is posted later', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'posted-')), book = path.join(dir, 'pub/static/book/homework')
  fs.mkdirSync(path.join(book, 'handouts'), { recursive: true })
  for (const name of ['files', 'rooms']) fs.mkdirSync(path.join(dir, name))
  fs.writeFileSync(path.join(dir, 'pub/manifest.json'), '{}')
  const qmd = (name, title) => `---\ntitle: ${title}\ntlda-classroom-assignment: "${name}"\n---\n\n::: {#exr-one .callout-exercise}\n${title}\n:::\n\n::: {#ans-exr-one .callout-answer}\n\n:::\n`
  const post = (stem, name, title) => {
    fs.writeFileSync(path.join(book, `${stem}.html`), `<html><body><div id="exr-one" class="callout callout-exercise">${title}</div><script type="application/x-quarto-qmd">\n${qmd(name, title)}</script></body></html>`)
    fs.writeFileSync(path.join(book, `handouts/${stem}-handout.zip`), zipSync({ [`${stem}/${stem}.qmd`]: strToU8(qmd(name, title)) }))
  }
  const backend = createClassroomBackend({ database: path.join(dir, 'c.db'), filesRoot: path.join(dir, 'files'), roomsRoot: path.join(dir, 'rooms'), clientLogFile: path.join(dir, 'log'),
    publicationManifestPath: path.join(dir, 'pub/manifest.json'), readerUrls: ['https://class.example/'] })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await backend.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const { store } = backend, origin = `http://127.0.0.1:${backend.server.address().port}`
  store.upsertCourse({ id: 'garden', title: 'Garden', preferredName: 'Fern' })
  store.upsertAssignment({ id: 'spring-beds', courseId: 'garden', title: 'Beds', dueAt: '2999-01-21T23:59:00-05:00' })
  for (const name of ['ana', 'bo']) store.registerStudent({ courseId: 'garden', preferredName: name, universityLogin: name, enrollmentToken: name })
  const get = (route, token, redirect = 'follow') => fetch(`${origin}${route}`, { redirect, headers: token ? { 'x-tlda-student-token': token } : {} })
  const page = async token => { const response = await get('/classroom/assignments/spring-beds/draft/page', token); return [response.status, await response.text()] }
  const draft = async token => (await (await get('/api/classroom/assignments/spring-beds/draft/source', token)).json()).document

  post('another', 'spring-rows', 'Rows')
  assert.equal((await page('ana'))[0], 404, 'another homework is not shown in its place')
  post('beds', 'spring-beds', 'Count the beds')
  const [status, html] = await page('ana')
  assert.equal(status, 200)
  assert.match(html, /Count the beds/)
  assert.match(await draft('ana'), /Count the beds/)
  const join = (await get('/classroom/assignments/spring-beds/draft', null, 'manual')).headers.get('location')
  assert.equal(new URL(join).searchParams.get('location'), 'static/book/homework/beds.html', 'somebody who joins comes back to it')
  post('beds', 'spring-beds', 'Count all the beds')
  assert.match((await page('bo'))[1], /Count all the beds/)
  assert.match(await draft('bo'), /Count all the beds/)
  assert.doesNotMatch(await draft('ana'), /Count all/, 'work already begun keeps the homework it began from')
})

test('the commands that set a term up make the class, its homeworks and its schedule', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'term-'))
  const backend = createClassroomBackend({ database: path.join(dir, 'c.db'), filesRoot: dir, roomsRoot: dir, clientLogFile: path.join(dir, 'log'), readerUrls: ['https://class.example/'] })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await backend.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const env = { ...process.env, TLDA_CONFIG_DIR: path.join(dir, 'config'), TLDA_TOKEN: process.env.TLDA_TOKEN_RW }
  const cli = path.resolve(import.meta.dirname, '../cli/tlda.mjs')
  const tlda = async (...args) => (await promisify(execFile)(process.execPath, [cli, ...args], { env })).stdout
  await tlda('config', 'init')
  const server = ['--server', `http://127.0.0.1:${backend.server.address().port}`], credential = path.join(dir, 'credential'), list = path.join(dir, 'term.json')
  const term = [{ id: 'spring-beds', title: 'Homework 0', outAt: '2027-01-14T00:00:00-05:00', dueAt: '2027-01-21T23:59:00-05:00' }, { id: 'spring-rows', title: 'Homework 1', outAt: '2027-03-25T00:00:00-04:00', dueAt: '2027-04-01T23:59:00-04:00' }]
  fs.writeFileSync(list, JSON.stringify(term))
  await tlda('classroom', 'open', '--course', 'spring', '--course-title', 'Beds, Rows, and Soil', '--instructor-login', 'fern', '--instructor-preferred-name', 'Fern', '--instructor-token-out', credential, ...server)
  await tlda('classroom', 'homework', '--course', 'spring', '--assignment', term[0].id, '--assignment-title', term[0].title, '--due', term[0].dueAt, '--instructor-token-file', credential, ...server)
  assert.match(await tlda('classroom', 'schedule', '--course', 'spring', '--file', list, '--instructor-token-file', credential, ...server), /^2 homeworks on the schedule of spring\.$/m)
  assert.deepEqual(backend.store.listAssignments('spring').map(({ id, title, dueAt }) => ({ id, title, dueAt })), [term[0]].map(({ id, title, dueAt }) => ({ id, title, dueAt })))
  assert.deepEqual(backend.store.withoutPlace('spring', Date.parse('2027-03-20T00:00:00Z')).map(({ id }) => id), ['spring-rows'])
})
