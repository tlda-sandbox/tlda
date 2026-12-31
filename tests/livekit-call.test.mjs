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
