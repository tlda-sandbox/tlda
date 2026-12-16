import assert from 'node:assert/strict'
import test from 'node:test'
import { feedbackPage, paperFeedback, type PaperSticky } from '../src/classroom/paperFeedbackApi'

const origin = 'https://feedback.example.org'
const doc = 'paper-example'
const base = `${origin}/api/projects/${doc}`
const sticky: PaperSticky = {
  type: 'av-sticky', id: 'shape:test', meta: {}, x: 200, y: 920,
  props: { doc, recordingId: 'rec-1', originX: 200, originY: 920, w: 180, h: 100 },
}

test('the inbox uses the wrapped position across a gap in the joined paper', () => {
  const pages = [{ bounds: { y: 0, h: 850 } }, { bounds: { y: 900, h: 600 } }]
  assert.equal(feedbackPage(sticky, pages), 2)
  assert.equal(feedbackPage({ ...sticky, y: 810 }, pages), 1)
  assert.equal(feedbackPage({ ...sticky, y: 830 }, pages), 2)
})

test('paper requests omit cookies, redirects, URL credentials and other rooms even on failure', async t => {
  const requests: Request[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(new Request(url, init))
    throw new Error('offline')
  })
  const signal = new AbortController().signal
  const visitor = paperFeedback(origin, doc)
  const writer = paperFeedback(origin, doc, 'paper-code')
  await assert.rejects(visitor.inbox(signal), /offline/)
  await assert.rejects(writer.inbox(signal), /offline/)
  await assert.rejects(writer.upload(base + '/recording', { method: 'POST', credentials: 'include' }), /offline/)
  await assert.rejects(writer.upload(base + '/recording/rec-1/audio', { method: 'POST' }), /offline/)
  await assert.rejects(writer.load(doc, 'rec-1', signal), /offline/)
  await assert.rejects(writer.post(sticky, 2, 'private', 'parent', signal), /offline/)
  await assert.rejects(writer.withdraw('message', signal), /offline/)
  assert.throws(() => writer.upload(base + '-other/recording', { method: 'POST' }), /does not belong/)
  assert.throws(() => writer.upload(base + '/recording/../audio', { method: 'POST' }), /does not belong/)
  await assert.rejects(writer.load('other', 'rec-1', signal), /different paper/)
  assert.deepEqual(requests.map(r => r.url), [
    '/feedback', '/feedback', '/recording', '/recording/rec-1/audio', '/recording-draft/rec-1', '/feedback', '/feedback/message',
  ].map(path => base + path))
  for (const [i, request] of requests.entries()) {
    assert.equal(request.headers.get('x-tlda-student-token'), i ? 'paper-code' : null)
    assert.equal(request.headers.has('authorization'), false)
    assert.equal(request.credentials, 'omit')
    assert.equal(request.redirect, 'error')
    assert.equal(request.cache, 'no-store')
  }
  assert.deepEqual(await requests[5].json(), { sticky, page: 2, visibility: 'private', replyTo: 'parent' })
})
