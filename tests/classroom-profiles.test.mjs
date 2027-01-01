import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { createClassroomBackend } from '../server/classroom-app.mjs'

test('classroom portraits and pronouns follow current membership and the student’s choice', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'classroom-pictures-'))
  const files = join(root, 'files')
  const pictures = join(files, '.pictures')
  const clientLogFile = join(root, 'client.log')
  fs.mkdirSync(files)
  const previous = process.env.TLDA_TOKEN_AGENT
  process.env.TLDA_TOKEN_AGENT = randomUUID()
  t.after(() => {
    if (previous === undefined) delete process.env.TLDA_TOKEN_AGENT
    else process.env.TLDA_TOKEN_AGENT = previous
    fs.rmSync(root, { recursive: true, force: true })
  })
  const backend = createClassroomBackend({ database: join(root, 'classroom.db'), filesRoot: files, roomsRoot: files,
    clientLogFile, buildInfoPath: join(root, 'none.json') })
  t.after(() => backend.close())
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  const { store } = backend
  for (const id of ['art', 'music']) {
    store.upsertCourse({ id, title: id, preferredName: 'Example' })
    store.registerInstructor({ courseId: id, displayName: 'Dana Lake', universityLogin: 'faculty', token: id })
    store.registerStudent({ courseId: id, preferredName: 'Kai', universityLogin: 'peer', enrollmentToken: id + '-peer' })
  }
  const base = `http://127.0.0.1:${backend.server.address().port}/api/classroom`
  const register = await fetch(base + '/courses/art/register', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ preferredName: 'Ari', universityLogin: 'privateid' }) })
  assert.equal(register.status, 201)
  const { enrollmentToken: owner, student } = await register.json()
  const call = async (token, path, method = 'GET', body, type = 'application/json') => {
    const response = await fetch(base + '/profiles/art/' + path, { method, body,
      headers: { 'Content-Type': type, 'x-tlda-student-token': token } })
    assert.match(response.headers.get('cache-control'), /no-store/)
    return response
  }
  const set = async changes => call(owner, 'me', 'PATCH', JSON.stringify(changes))
  const put = async (body, type = 'image/jpeg') => call(owner, 'me/picture', 'PUT', body, type)
  assert.deepEqual(await (await call('', 'instructors')).json(), { names: ['Dana Lake'] })
  const { profileId, shared } = await (await call(owner, 'me')).json()
  assert.equal(shared, false)
  assert.ok(profileId && !profileId.includes('privateid'))
  const person = 'people/' + profileId
  const picture = person + '/picture'
  const peerView = async () => (await call('art-peer', person)).json()
  const baseline = await peerView()
  assert.deepEqual(baseline, { profileId, name: 'Ari' })
  assert.equal((await call('art-peer', picture)).status, 404)
  assert.equal((await call('art-peer', 'faces')).status, 404)
  assert.equal((await call('art', 'me/picture', 'DELETE')).status, 404)
  assert.equal((await set({ name: ' ' })).status, 400)
  assert.equal((await put(Buffer.from('PRIVATE-FILENAME.jpg'))).status, 415)
  assert.equal((await put(Buffer.from([255, 216, 255, 217]))).status, 415)
  assert.equal((await put(Buffer.alloc(4 * 1024 ** 2 + 1))).status, 413)
  const large = await createCanvas(4001, 4000).encode('png')
  assert.equal((await put(large, 'image/png')).status, 415)
  assert.equal(fs.existsSync(pictures), false)

  // Stored sideways. After a clockwise turn the red half must be on top.
  const drawing = createCanvas(300, 150)
  const brush = drawing.getContext('2d')
  brush.fillStyle = 'red'
  brush.fillRect(0, 0, 150, 150)
  brush.fillStyle = 'blue'
  brush.fillRect(150, 0, 150, 150)
  // The green margins are outside the square and must disappear entirely.
  brush.fillStyle = '#00ff00'
  brush.fillRect(0, 0, 60, 150)
  brush.fillRect(240, 0, 60, 150)
  const jpeg = await drawing.encode('jpeg', 94)
  // APP1 contains an EXIF orientation tag of 6. The comment represents
  // private input metadata that must not be present in the new encoding.
  const exif = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000', 'hex')
  const comment = Buffer.concat([Buffer.from('fffe0010', 'hex'), Buffer.from('PRIVATE-CAMERA')])
  const source = Buffer.concat([jpeg.subarray(0, 2), exif, comment, jpeg.subarray(2)])
  assert.equal((await put(source)).status, 200)
  assert.equal((await set({ pronouns: 'they/them' })).status, 200)
  assert.deepEqual(await peerView(), baseline)
  assert.equal((await call('', picture)).status, 401)
  for (const token of ['music', 'music-peer', 'art-peer']) assert.equal((await call(token, picture)).status, 404)
  const faces = (await (await call('art', 'faces')).json()).students
  assert.deepEqual(faces.map(row => row.name), ['Ari', 'Kai'])
  assert.equal(faces[0].pronouns, 'they/them')
  assert.ok(!JSON.stringify(faces).includes('privateid'))
  const output = await call('art', picture)
  assert.equal(output.headers.get('content-type'), 'image/jpeg')
  const bytes = Buffer.from(await output.arrayBuffer())
  const decoded = await loadImage(bytes)
  assert.deepEqual([decoded.width, decoded.height], [384, 384])
  assert.ok(!bytes.includes('Exif'))
  assert.ok(!bytes.includes('PRIVATE-CAMERA'))
  brush.drawImage(decoded, 0, 0, 150, 150)
  const pixels = brush.getImageData(0, 0, 150, 150).data
  assert.equal(pixels.some((value, index) => index % 4 === 1 && value > 150), false)
  assert.ok(brush.getImageData(75, 10, 1, 1).data[0] > 240)
  assert.ok(brush.getImageData(75, 140, 1, 1).data[2] > 240)
  const file = join(pictures, fs.readdirSync(pictures)[0])
  assert.deepEqual(fs.readFileSync(file), bytes)
  assert.deepEqual(Buffer.from(await (await call(owner, picture)).arrayBuffer()), bytes)
  await set({ shared: true })
  assert.deepEqual(await peerView(), faces[0])
  assert.equal((await call('art-peer', picture)).status, 200)
  assert.equal((await call('music-peer', picture)).status, 404)
  await t.test('an enrollment ID conflict leaves both rosters and the original profile unchanged', async () => {
    const before = await (await call(owner, 'me')).json()
    const otherRoster = store.listStudents('music')
    const response = await fetch(base + '/courses/music/students', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-tlda-student-token': 'music' },
      body: JSON.stringify({ id: student.id, displayName: 'Pat', enrollmentToken: 'unused' }),
    })
    assert.equal(response.status, 409)
    assert.deepEqual(await response.json(), { error: 'Student ID unavailable' })
    assert.deepEqual(store.listStudents('music'), otherRoster)
    assert.equal(store.studentForToken('unused'), null)
    assert.deepEqual(await (await call(owner, 'me')).json(), before)
    assert.deepEqual((await (await call('art', 'faces')).json()).students, faces)
    assert.deepEqual(Buffer.from(await (await call(owner, picture)).arrayBuffer()), bytes)
  })
  await t.test('the same university login can register independently in two courses', async () => {
    const second = await fetch(base + '/courses/music/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preferredName: 'Ari', universityLogin: 'PRIVATEID' }),
    })
    assert.equal(second.status, 201)
    const other = await second.json()
    assert.equal(student.id, 'art:privateid')
    assert.equal(other.student.id, 'music:privateid')
    const profile = await fetch(base + '/profiles/music/me', { headers: { 'x-tlda-student-token': other.enrollmentToken } })
    assert.equal(profile.status, 200)
    const row = await profile.json()
    assert.notEqual(row.profileId, profileId)
    assert.deepEqual([row.pronouns, row.picture, row.shared], [null, null, false])
    assert.equal((await call(other.enrollmentToken, picture)).status, 404)
    assert.deepEqual(await peerView(), faces[0])
  })
  store.db.prepare("UPDATE students SET active=0 WHERE id='art:peer'").run()
  assert.equal((await call('art-peer', picture)).status, 401)
  store.db.prepare("UPDATE students SET active=1 WHERE id='art:peer'").run()
  await set({ shared: false })
  assert.deepEqual(await peerView(), baseline)
  assert.equal((await call('art-peer', picture)).status, 404)
  await t.test('instructor membership is checked again after reading the file', async t => {
    const read = fsp.readFile
    t.mock.method(fsp, 'readFile', async (...args) => {
      const result = await read(...args)
      if (args[0] === file) store.db.prepare("UPDATE instructors SET active=0 WHERE course_id='art'").run()
      return result
    })
    assert.equal((await call('art', picture)).status, 404)
  })
  assert.deepEqual(await (await call('', 'instructors')).json(), { names: [] })
  assert.equal((await call('art', picture)).status, 401)
  assert.equal((await put(bytes)).status, 200)
  assert.equal(fs.existsSync(file), false)
  assert.equal(fs.readdirSync(pictures).length, 1)
  await set({ name: 'Ari Moss', pronouns: '' })
  assert.equal(store.listStudents('art')[0].displayName, 'Ari Moss')
  assert.equal(store.studentForToken(owner).pronouns, null)
  await t.test('a failed removal retains the file and its reference for retry', async t => {
    const before = await (await call(owner, 'me')).json()
    const saved = join(pictures, before.picture + '.jpg')
    const unlink = fsp.unlink
    t.mock.method(fsp, 'unlink', async path => {
      if (path === saved) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return unlink(path)
    }, { times: 1 })
    const failure = await call(owner, 'me/picture', 'DELETE')
    assert.equal(failure.status, 500)
    assert.match((await failure.json()).error, /still there.*try again/)
    assert.deepEqual(await (await call(owner, 'me')).json(), before)
    assert.deepEqual(fs.readdirSync(pictures), [before.picture + '.jpg'])
    assert.equal((await call(owner, 'me/picture', 'DELETE')).status, 200)
    assert.deepEqual(fs.readdirSync(pictures), [])
  })
  await t.test('a removal finishing after a replacement leaves the replacement intact', async t => {
    assert.equal((await put(bytes)).status, 200)
    const unlink = fsp.unlink
    let replacement
    t.mock.method(fsp, 'unlink', async path => {
      await unlink(path)
      const response = await put(source)
      assert.equal(response.status, 200)
      replacement = (await response.json()).picture
    }, { times: 1 })
    assert.equal((await call(owner, 'me/picture', 'DELETE')).status, 409)
    assert.ok(replacement)
    assert.deepEqual(fs.readdirSync(pictures), [replacement + '.jpg'])
    assert.equal((await (await call(owner, 'me')).json()).picture, replacement)
    assert.equal((await call(owner, picture)).status, 200)
  })
  assert.equal((await call(owner, 'me/picture', 'DELETE')).status, 200)
  assert.equal((await call(owner, picture)).status, 404)
  assert.deepEqual(fs.readdirSync(pictures), [])
  assert.equal(fs.existsSync(clientLogFile), false)
})
