import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { paperDocumentKey } from '../shared/paper-feedback.mjs'
import { createClassroomBackend } from '../server/classroom-app.mjs'

test('paper identity includes project, full revision and ordered roots', () => {
  const paper = { project: 'example', revision: 'a'.repeat(40), targets: [{ texBase: 'main' }, { texBase: 'appendix' }] }
  const key = paperDocumentKey(paper)
  for (const change of [{ project: 'other' }, { revision: 'a'.repeat(39) + 'b' },
    { targets: paper.targets.slice(0, 1) }, { targets: [...paper.targets].reverse() }, { targets: [{ texBase: 'main+appendix' }] }]) {
    assert.notEqual(key, paperDocumentKey({ ...paper, ...change }))
  }
  assert.throws(() => paperDocumentKey({ ...paper, revision: 'abcdef0' }))
})

const manifestPath = process.env.TLDA_TEST_PAPER_MANIFEST
test('standalone paper feedback checks each delivery, reply, draft and media request', {
  skip: !manifestPath && 'Requires an installed paper manifest via TLDA_TEST_PAPER_MANIFEST',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'paper-feedback-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [[project, { sourceRevision, targets }]] = Object.entries(JSON.parse(readFileSync(manifestPath)).documents)
  const doc = paperDocumentKey({ project, revision: sourceRevision, targets })
  const page = targets.reduce((sum, target) => sum + target.pages, 0)
  const origin = 'http://127.0.0.1:18261'
  const options = { database: join(root, 'paper.db'), filesRoot: root, readerUrls: [origin + '/'],
    papers: [{ manifestPath, ownerId: 'owner' }] }
  assert.throws(() => createClassroomBackend({ ...options, papers: [] }), /publication/)
  assert.throws(() => createClassroomBackend({ ...options, readerUrls: ['http://reader.example/'] }), /HTTPS/)
  const { server, store, close } = createClassroomBackend(options)
  t.after(close)
  const codes = {}
  for (const id of [doc, 'unrelated']) store.upsertCourse({ id, title: id, preferredName: 'Owner' })
  for (const id of ['owner', 'writer', 'peer', 'other']) {
    codes[id] = randomUUID()
    store.upsertStudent({ id, courseId: id === 'other' ? 'unrelated' : doc, displayName: id, enrollmentToken: codes[id] })
  }
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const path = '/api/projects/' + doc
  const call = (suffix, who, body, headers = {}, method = body ? 'POST' : 'GET') => fetch(base + path + suffix, {
    method, headers: { Origin: origin, ...(who && { 'x-tlda-student-token': codes[who] }),
      ...(body && { 'Content-Type': Buffer.isBuffer(body) ? 'audio/webm' : 'application/json' }), ...headers },
    body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
  })
  const status = async (request, expected = 200) => {
    const response = await request
    assert.equal(response.status, expected, response.url)
    return response
  }
  const json = async request => (await status(request)).json()
  const feed = who => json(call('/feedback', who))
  const take = (id, voiced = false) => ({ id, doc, author: 'owner', events: [], duration_ms: voiced ? 20 : 0,
    audioMime: voiced ? 'audio/webm;codecs=opus' : '' })
  const post = (id, visibility, replyTo = null) => ({ page, visibility, replyTo, authorId: 'owner',
    sticky: { typeName: 'shape', type: 'av-sticky', id: 'shape:' + id, parentId: 'page:page', index: 'a1',
      x: 10, y: 20, opacity: 1, rotation: 0, isLocked: false, meta: { author: 'owner' },
      props: { doc, recordingId: id, w: 180, h: 112, originX: 10, originY: 20 } } })
  const bytes = Buffer.from('0123456789')
  const audio = '/recording/a/audio'
  const draft = '/recording-draft/a'
  const media = draft + '/audio'
  const send = (who, payload) => call('/feedback', who, payload)
  const remove = (who, id) => call('/feedback/' + id, who, undefined, {}, 'DELETE')

  assert.equal(server.listenerCount('upgrade'), 0)
  for (const url of ['/api/classroom', '/api/rooms', '/api/projects', '/sync/doc-test', '/api/fleet',
    path + '/recording-drafts', path + '/recordings', path + '/shapes', path + '/recording/a', path + '-unknown/feedback']) {
    await status(fetch(base + url), 404)
  }
  await status(call('/feedback', 'writer', undefined, { Origin: 'https://untrusted.example' }), 403)
  const preflight = await status(call('/feedback', null, undefined, {}, 'OPTIONS'), 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin)
  assert.deepEqual(await feed(), { viewer: null, messages: [] })
  assert.equal((await feed('owner')).viewer.owner, true)
  await status(call('/recording?classroomToken=' + codes.writer, null, take('a'), {
    Cookie: 'tlda_classroom_token=' + codes.writer, Authorization: 'Bearer ' + codes.writer }), 403)
  await status(call('/recording', 'other', take('a')), 403)
  await status(call('/recording', 'writer', { ...take('a'), doc: 'other' }), 400)
  await status(call('/recording', 'writer', { ...take('a'), prelude: { recordingId: 'x' } }), 400)
  await status(call('/recording', 'writer', { ...take('a'), events: [{ put: [post('x').sticky] }] }), 400)
  await status(call('/recording', 'writer', { ...take('a'), audioMime: 'text/html' }), 400)
  await status(call('/recording', 'writer', take('a', true)))
  await status(call('/recording', 'peer', take('a', true)), 409)
  await status(call(draft, 'owner'), 404)
  assert.equal((await json(call(draft, 'writer'))).author, undefined)
  const payload = post('a', 'private')
  await status(send('writer', payload), 409)
  await status(call(audio, 'peer', bytes), 404)
  await status(call(audio, 'writer', bytes))
  await status(call(media, 'owner'), 404)
  await status(send('owner', post('a', 'public')), 404)
  await status(send('writer', { ...payload, page: page + 1 }), 400)
  const { message: rootMessage } = await json(send('writer', payload))
  assert.equal(rootMessage.authorId, 'writer')
  assert.deepEqual(rootMessage.sticky.meta, {})
  assert.deepEqual((await json(send('writer', payload))).message, rootMessage)
  await status(send('writer', post('a', 'public')), 409)
  for (const who of [null, 'peer', 'other']) {
    assert.deepEqual((await feed(who)).messages, [])
    await status(call(draft, who), 404)
    await status(call(media, who), 404)
  }
  const range = await status(call(media, 'owner', undefined, { Range: 'bytes=2-4' }), 206)
  assert.match(range.headers.get('cache-control'), /no-store/)
  assert.equal(await range.text(), '234')
  await status(call('/recording', 'peer', take('b')))
  await status(send('peer', post('b', 'public', rootMessage.id)), 404)
  const { message: visible } = await json(send('peer', post('b', 'public')))
  assert.deepEqual((await feed()).messages, [visible])
  await status(call('/recording-draft/b'))
  await status(call('/recording', 'owner', take('c')))
  await status(send('owner', post('c', 'private', visible.id)), 409)
  await status(send('owner', post('c', 'public', rootMessage.id)), 409)
  assert.deepEqual((await feed()).messages, [visible])
  await status(call('/recording-draft/c', 'writer'), 404)
  const { message: reply } = await json(send('owner', post('c', 'private', rootMessage.id)))
  assert.equal(reply.visibility, 'private')
  assert.equal((await feed('writer')).messages.length, 3)
  assert.deepEqual((await feed('peer')).messages, [visible])
  await status(call('/recording-draft/c', 'writer'))
  await status(call('/recording-draft/c', 'peer'), 404)
  await status(remove('writer', rootMessage.id), 403)
  store.upsertStudent({ id: 'writer', courseId: doc, displayName: 'writer', enrollmentToken: codes.writer, active: false })
  await status(call('/recording', 'writer', take('d')), 403)
  await status(send('writer', payload), 403)
  await status(call(media, 'writer'), 404)
  await status(call(audio, 'writer', bytes), 404)
  assert.deepEqual((await feed('writer')).messages, [visible])
  const { removed } = await json(remove('owner', rootMessage.id))
  assert.deepEqual(removed.sort(), [rootMessage.id, reply.id].sort())
  await status(call(media, 'owner'), 404)
  await status(call('/recording-draft/c', 'owner'), 404)
  assert.deepEqual((await feed('owner')).messages, [visible])
  await status(remove('owner', visible.id))
  await status(call('/recording-draft/b'), 404)
  assert.deepEqual((await feed()).messages, [])
})
