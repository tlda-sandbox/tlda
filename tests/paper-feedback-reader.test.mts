import assert from 'node:assert/strict'
import test from 'node:test'
import { paperRoom } from '../src/classroom/paperFeedbackApi'

const origin = 'https://feedback.example.org'
const doc = 'paper-example'
const base = `${origin}/api/projects/${doc}`
test('room uploads and playback stay on this paper without invitation tokens or redirects', async t => {
  const requests: Request[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(new Request(url, init))
    throw new Error('offline')
  })
  const signal = new AbortController().signal
  const room = paperRoom(origin, doc)
  assert.equal(room.uri, 'wss://feedback.example.org/sync/doc-paper-example')
  await assert.rejects(room.access(), /offline/)
  await assert.rejects(room.upload(base + '/recording', { method: 'POST' }), /offline/)
  await assert.rejects(room.upload(base + '/recording/rec-1/audio', { method: 'POST' }), /offline/)
  await assert.rejects(room.load(doc, 'rec-1', signal), /offline/)
  assert.throws(() => room.upload(base + '-other/recording', { method: 'POST' }), /does not belong/)
  assert.throws(() => room.upload(base + '/recording/../audio', { method: 'POST' }), /does not belong/)
  await assert.rejects(room.load('other', 'rec-1', signal), /different paper/)
  assert.deepEqual(requests.map(r => r.url), [
    '/access', '/recording', '/recording/rec-1/audio', '/recording-draft/rec-1',
  ].map(path => base + path))
  for (const request of requests) {
    assert.equal(request.headers.has('x-tlda-student-token'), false)
    assert.equal(request.headers.has('authorization'), false)
    assert.equal(request.credentials, 'include')
    assert.equal(request.redirect, 'error')
    assert.equal(request.cache, 'no-store')
  }
})
