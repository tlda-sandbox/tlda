import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import express from 'express'

process.env.LIVEKIT_URL = 'wss://calls.example.test'
process.env.LIVEKIT_API_KEY = 'key'
process.env.LIVEKIT_API_SECRET = 'a-secret-long-enough-to-sign-tokens-with'

let server, origin
before(async () => {
  const { default: livekit } = await import('../server/routes/livekit.mjs')
  const app = express()
  app.use(express.json())
  app.locals.classroomStore = {
    studentForToken: token => token === 'student' ? { id: 'course:robin', courseId: 'course' } : null,
    instructorForToken: token => token === 'instructor' ? { id: 'course:wren', courseId: 'course' } : null,
  }
  app.use('/api/livekit', livekit)
  const { createCallRouter } = await import('../server/routes/call.mjs')
  const { readerOf } = await import('../server/lib/call.mjs')
  const there = readerOf('the-secret-of-a-browser-that-was-there')
  app.use('/api/calls', createCallRouter({
    list: async reader => reader === there ? [{ id: 'one', key: 'the-key' }] : [], state: () => ({ meeting: null }),
    read: async (id, { reader, key }) => id === 'one' && (reader === there || key === 'the-key') ? '# Meeting, today\n\n**Robin** · the index · now\n\nhello\n' : null,
  }))
  server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

const join = (headers = {}, body = {}) => fetch(`${origin}/api/livekit/token`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ identity: 'robin', name: 'Robin', ...body }),
})
const claims = token => JSON.parse(Buffer.from(token.split('.')[1], 'base64url'))

test('everybody joins the same call, whichever project is open', async () => {
  const rooms = await Promise.all([{ doc: 'north-bed' }, { doc: 'south-bed' }, {}].map(async body => {
    const answer = await (await join({}, body)).json()
    assert.equal(claims(answer.token).video.room, answer.room)
    return answer.room
  }))
  assert.equal(new Set(rooms).size, 1)
})

test('a classroom student is refused, and an instructor is not', async () => {
  const student = await join({ 'x-tlda-student-token': 'student' })
  assert.equal(student.status, 403)
  assert.equal((await student.json()).token, undefined)
  assert.equal((await join({ 'x-tlda-student-token': 'instructor' })).status, 200)
})

test('a transcript opens for a browser that was there or with its link, and never for a student', async () => {
  const get = (path, headers = {}) => fetch(`${origin}/api/calls${path}`, { headers })
  const there = { cookie: 'other=1; tlda_call_reader=the-secret-of-a-browser-that-was-there' }
  assert.equal((await (await get('', there)).json()).meetings.length, 1)
  assert.deepEqual((await (await get('')).json()).meetings, [])
  for (const [path, headers, status] of [
    ['/one/transcript.md', there, 200], ['/one/transcript.md?render=1', there, 200], ['/one/transcript.md?key=the-key', {}, 200],
    ['/one/transcript.md', {}, 404], ['/one/transcript.md?key=wrong', {}, 404], ['/two/transcript.md', there, 404],
    ['', { ...there, 'x-tlda-student-token': 'student' }, 403], ['/one/transcript.md?key=the-key', { 'x-tlda-student-token': 'student' }, 403],
  ]) assert.equal((await get(path, headers)).status, status, `${path} ${Object.keys(headers)}`)
  assert.match(await (await get('/one/transcript.md?render=1', there)).text(), /<strong>Robin<\/strong>/)
})

test('a browser is given a secret the page cannot read, and keeps it', async () => {
  const cookie = async headers => (await fetch(`${origin}/api/livekit/config`, { headers })).headers.get('set-cookie')
  const first = await cookie({}), secret = /tlda_call_reader=([\w-]+)/.exec(first)[1]
  assert.match(first, /HttpOnly; SameSite=Lax/)
  assert.ok(secret.length >= 32)
  assert.ok((await cookie({ cookie: `tlda_call_reader=${secret}` })).includes(secret))
  assert.ok(!(await cookie({})).includes(secret))
})
