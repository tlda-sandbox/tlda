import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ClassroomStore } from '../lib/classroom-store.mjs'
import { initAuth } from '../lib/auth.mjs'
import { resolveRoomPrincipal, roomAccessFor } from '../lib/room-access.mjs'
import { closeAllRooms, getRoomRecords, initSyncRooms, putShape } from '../lib/sync-rooms.mjs'
import { createLayerTransferRouter, parseLayerTransferBody } from './layer-transfer.mjs'
import { classroomPrincipal } from './classroom-api.mjs'
import { studentOverlayRoomId } from '../../shared/classroom-rooms.mjs'

// POST /api/layers/transfer against real live room stores, wired the way
// the writing server mounts it. The centre of the file is the refusal
// table: every unauthorized case compares both rooms' full record sets
// before and after, because "touched neither store" is the property the
// endpoint exists to have — the client-side move it replaces lost shapes
// precisely by deleting after a write the destination had dropped.

const BOOK = 'doc-book'
const DOC = 'book'
const ADA = studentOverlayRoomId(BOOK, 'c:ada')
const BO = studentOverlayRoomId(BOOK, 'c:bo')
const EVE = studentOverlayRoomId(BOOK, 'd:eve')

const geoProps = {
  geo: 'rectangle', w: 80, h: 60, dash: 'draw', size: 'm', font: 'draw', align: 'middle',
  verticalAlign: 'middle', growY: 0, color: 'black', labelColor: 'black', fill: 'none',
  richText: { type: 'doc', content: [] }, scale: 1, url: '',
}
const mark = (id, over = {}) => ({
  id: `shape:${id}`, typeName: 'shape', type: 'geo', x: 10, y: 20, rotation: 0,
  index: 'a1', parentId: 'page:page', isLocked: false, opacity: 1, props: { ...geoProps }, meta: {}, ...over,
})
const frame = (id, over = {}) => ({
  id: `shape:${id}`, typeName: 'shape', type: 'frame', x: 100, y: 100, rotation: 0,
  index: 'a1', parentId: 'page:page', isLocked: false, opacity: 1,
  props: { w: 200, h: 150, name: 'Frame', color: 'black' }, meta: {}, ...over,
})
const sticky = (id, recordingId) => ({
  id: `shape:${id}`, typeName: 'shape', type: 'av-sticky', x: 0, y: 0, rotation: 0,
  isLocked: false, opacity: 1, parentId: 'page:page', index: 'a1', meta: {},
  props: { w: 100, h: 100, doc: DOC, recordingId, originX: 0, originY: 0 },
})

async function startHarness(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-layer-transfer-'))
  const projects = join(root, 'projects')
  const projectDir = name => join(projects, String(name))
  const store = new ClassroomStore(join(root, 'classroom.db'))
  store.upsertCourse({ id: 'c', title: 'C', preferredName: 'Prof' })
  store.upsertCourse({ id: 'd', title: 'D', preferredName: 'Prof D' })
  store.upsertStudent({ id: 'c:ada', courseId: 'c', displayName: 'Ada', enrollmentToken: 'tok-ada' })
  store.upsertStudent({ id: 'c:bo', courseId: 'c', displayName: 'Bo', enrollmentToken: 'tok-bo' })
  store.upsertStudent({ id: 'd:eve', courseId: 'd', displayName: 'Eve', enrollmentToken: 'tok-eve' })
  store.registerInstructor({ courseId: 'c', displayName: 'Prof', universityLogin: 'prof', token: 'tok-prof' })

  process.env.TLDA_TOKEN_RW = 'transfer-operator-token'
  initAuth({ tokenGating: true, tokensFromEnvironmentOnly: true })
  initSyncRooms(join(root, 'rooms'), { evictIdleRooms: false })

  const app = express()
  app.use(express.json())
  app.use('/api/layers', createLayerTransferRouter({
    projectDir,
    accessFor: (req, roomId) => {
      if (!Object.hasOwn(req, '_roomPrincipal')) {
        req._roomPrincipal = resolveRoomPrincipal(req, {
          classroomStore: store,
          resolveClassroomPrincipal: (r, s) => classroomPrincipal(r, s),
        })
      }
      return roomAccessFor({ roomId, principal: req._roomPrincipal, classroomStore: store })
    },
  }))
  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    closeAllRooms()
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const as = token => (token ? { 'x-tlda-student-token': token } : {})
  const post = async (body, headers = {}) => {
    const res = await fetch(`${base}/api/layers/transfer`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }
  const seed = async (room, records) => { for (const record of records) await putShape(room, record) }
  const recordsIn = room => getRoomRecords(room, null)
  const snapshot = async room => JSON.stringify((await recordsIn(room)).sort((a, b) => a.id.localeCompare(b.id)))
  const inRoom = async (room, id) => (await recordsIn(room)).find(record => record.id === id) || null
  return { root, projects, projectDir, store, as, post, seed, snapshot, inRoom }
}

test('an authorized move lands transformed on the destination and leaves the source', async t => {
  const h = await startHarness(t)
  await h.seed(BOOK, [
    frame('frame1', { x: 100, y: 50 }),
    mark('child', { parentId: 'shape:frame1', x: 5, y: 6, index: 'a1' }),
    mark('stays'),
    {
      id: 'binding:b1', typeName: 'binding', type: 'arrow', fromId: 'shape:frame1', toId: 'shape:child', meta: {},
      props: { terminal: 'start', normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: false, isPrecise: false, snap: 'none' },
    },
  ])
  await h.seed(ADA, [mark('already', { index: 'a9' })])

  const res = await h.post(
    { fromRoom: BOOK, toRoom: ADA, shapeIds: ['shape:frame1'], op: 'move', transform: { dx: 10, dy: -4, scale: 2 } },
    h.as('tok-ada'),
  )
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.ok, true)
  assert.deepEqual(res.body.transferredIds.sort(), ['shape:child', 'shape:frame1'], 'the frame takes its descendant')
  assert.deepEqual(res.body.createdIds.sort(), ['shape:child', 'shape:frame1'], 'a move keeps ids')

  const movedFrame = await h.inRoom(ADA, 'shape:frame1')
  assert.deepEqual({ x: movedFrame.x, y: movedFrame.y }, { x: 210, y: 96 }, 'top-level position converted through the transform')
  assert.equal(movedFrame.parentId, 'page:page')
  assert.ok(movedFrame.index > 'a9', `fresh index above the destination's own shapes (got ${movedFrame.index})`)
  const movedChild = await h.inRoom(ADA, 'shape:child')
  assert.deepEqual({ x: movedChild.x, y: movedChild.y }, { x: 5, y: 6 }, 'a nested shape keeps its offset from the parent travelling with it')
  assert.equal(movedChild.parentId, 'shape:frame1')

  assert.deepEqual(res.body.bindingIds, ['binding:b1'], 'a binding whose ends both travel travels with them')
  assert.ok(await h.inRoom(ADA, 'binding:b1'))
  assert.equal(await h.inRoom(BOOK, 'shape:frame1'), null, 'gone from the source')
  assert.equal(await h.inRoom(BOOK, 'shape:child'), null, 'descendant gone too')
  assert.equal(await h.inRoom(BOOK, 'binding:b1'), null, 'binding gone from the source too')
  assert.ok(await h.inRoom(BOOK, 'shape:stays'), 'unnamed shapes are untouched')
})

test('an authorized copy preserves the source and mints fresh ids', async t => {
  const h = await startHarness(t)
  // Eve copies off the common layer into her own Mine — copy's shape: read
  // the source, write the destination, source untouched.
  await h.seed(BOOK, [frame('frame1'), mark('child', { parentId: 'shape:frame1', x: 3, y: 4 })])
  const before = await h.snapshot(BOOK)

  const res = await h.post(
    { fromRoom: BOOK, toRoom: EVE, shapeIds: ['shape:frame1'], op: 'copy' },
    h.as('tok-eve'),
  )
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(await h.snapshot(BOOK), before, 'a copy leaves the source byte-for-byte')
  assert.equal(res.body.createdIds.length, 2)
  assert.ok(res.body.createdIds.every(id => !['shape:frame1', 'shape:child'].includes(id)), 'copies never reuse ids')
  const [copiedChild] = await Promise.all(res.body.createdIds.map(id => h.inRoom(EVE, id)))
    .then(records => records.filter(record => record.parentId !== 'page:page'))
  assert.ok(copiedChild, 'the child copy is nested')
  assert.equal(copiedChild.parentId, res.body.idMap['shape:frame1'], 'nested in the copy of its parent, not the original')
  assert.deepEqual({ x: copiedChild.x, y: copiedChild.y }, { x: 3, y: 4 })
})

test('refusals touch neither store — the property the endpoint exists for', async t => {
  const h = await startHarness(t)
  await h.seed(ADA, [mark('adas')])
  await h.seed(BO, [mark('bos')])
  await h.seed(EVE, [mark('eves')])
  await h.seed(BOOK, [mark('common')])
  const rooms = [ADA, BO, BOOK, EVE]
  const before = new Map(await Promise.all(rooms.map(async room => [room, await h.snapshot(room)])))

  const refusals = [
    ['a move into another course\'s private layer', { fromRoom: EVE, toRoom: ADA, shapeIds: ['shape:eves'], op: 'move' }, h.as('tok-eve')],
    ['a move out of someone else\'s layer', { fromRoom: ADA, toRoom: BO, shapeIds: ['shape:adas'], op: 'move' }, h.as('tok-bo')],
    ['a move into someone else\'s layer', { fromRoom: BO, toRoom: ADA, shapeIds: ['shape:bos'], op: 'move' }, h.as('tok-bo')],
    ['a copy from a denied source', { fromRoom: ADA, toRoom: BO, shapeIds: ['shape:adas'], op: 'copy' }, h.as('tok-bo')],
    ['a copy by nobody into a private layer', { fromRoom: BOOK, toRoom: ADA, shapeIds: ['shape:common'], op: 'copy' }, {}],
    ['a move by the operator token alone', { fromRoom: BOOK, toRoom: ADA, shapeIds: ['shape:common'], op: 'move' }, { authorization: 'Bearer transfer-operator-token' }],
  ]
  for (const [name, body, headers] of refusals) {
    const res = await h.post(body, headers)
    assert.equal(res.status, 403, `${name}: ${JSON.stringify(res.body)}`)
    assert.match(res.body.error, /nothing was changed/, name)
  }
  for (const room of rooms) {
    assert.equal(await h.snapshot(room), before.get(room), `${room} changed under a refused transfer`)
  }
})

test('malformed asks are 400 and missing shapes are 404 only to an admitted caller', async t => {
  const h = await startHarness(t)
  await h.seed(BOOK, [mark('common')])
  const before = await h.snapshot(BOOK)

  const malformed = [
    [{ toRoom: ADA, shapeIds: ['shape:common'], op: 'move' }, /fromRoom/],
    [{ fromRoom: BOOK, toRoom: ADA, shapeIds: [], op: 'move' }, /shapeIds/],
    [{ fromRoom: BOOK, toRoom: ADA, shapeIds: ['shape:common'], op: 'append' }, /op must be/],
    [{ fromRoom: BOOK, toRoom: BOOK, shapeIds: ['shape:common'], op: 'copy' }, /same room/],
    [{ fromRoom: BOOK, toRoom: ADA, shapeIds: ['page:page'], op: 'copy' }, /shape ids/],
    [{ fromRoom: BOOK, toRoom: ADA, shapeIds: ['shape:common'], op: 'copy', transform: { dx: 'left' } }, /dx/],
  ]
  for (const [body, pattern] of malformed) {
    const res = await h.post(body, h.as('tok-ada'))
    assert.equal(res.status, 400, JSON.stringify(res.body))
    assert.match(res.body.error, pattern)
  }

  const missing = await h.post({ fromRoom: BOOK, toRoom: ADA, shapeIds: ['shape:ghost'], op: 'copy' }, h.as('tok-ada'))
  assert.equal(missing.status, 404)
  assert.deepEqual(missing.body.missingIds, ['shape:ghost'])
  const deniedMissing = await h.post({ fromRoom: ADA, toRoom: BO, shapeIds: ['shape:ghost'], op: 'copy' }, h.as('tok-bo'))
  assert.equal(deniedMissing.status, 403, 'a caller refused the source learns nothing about what is in it')
  assert.equal(await h.snapshot(BOOK), before, 'no failed ask wrote anything')
})

test('a sticky travels with its recording re-scoped to the destination room', async t => {
  const h = await startHarness(t)
  const recordings = join(h.projectDir(DOC), 'recordings')
  mkdirSync(recordings, { recursive: true })
  writeFileSync(join(recordings, 'rec-1.json'), JSON.stringify({
    id: 'rec-1', doc: DOC, duration_ms: 0, audioMime: '', room: BOOK, events: [],
  }))
  await h.seed(BOOK, [sticky('sticky1', 'rec-1'), sticky('sticky2', 'rec-missing')])

  const res = await h.post({ fromRoom: BOOK, toRoom: ADA, shapeIds: ['shape:sticky1'], op: 'move' }, h.as('tok-ada'))
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const moved = await h.inRoom(ADA, 'shape:sticky1')
  assert.ok(moved, 'the sticky arrived')
  assert.notEqual(moved.props.recordingId, 'rec-1', 'it names a recording of its own layer now')
  const copied = JSON.parse(readFileSync(join(recordings, `${moved.props.recordingId}.json`), 'utf8'))
  assert.equal(copied.room, ADA, 'the copied recording is filed under the destination room')
  assert.equal(JSON.parse(readFileSync(join(recordings, 'rec-1.json'), 'utf8')).room, BOOK, 'the original recording is untouched')

  const beforeBook = await h.snapshot(BOOK)
  const beforeAda = await h.snapshot(ADA)
  const stranded = await h.post({ fromRoom: BOOK, toRoom: ADA, shapeIds: ['shape:sticky2'], op: 'move' }, h.as('tok-ada'))
  assert.equal(stranded.status, 404, JSON.stringify(stranded.body))
  assert.match(stranded.body.error, /rec-missing/)
  assert.equal(await h.snapshot(BOOK), beforeBook, 'a sticky whose recording cannot travel stays put')
  assert.equal(await h.snapshot(ADA), beforeAda)
})

test('assets a shape references travel with it; a second move back is a clean conflict', async t => {
  const h = await startHarness(t)
  const asset = {
    id: 'asset:img1', typeName: 'asset', type: 'image', meta: {},
    props: { name: 'x.png', src: '/uploads/x.png', w: 10, h: 10, fileSize: 3, mimeType: 'image/png', isAnimated: false },
  }
  const image = {
    id: 'shape:img1', typeName: 'shape', type: 'image', x: 5, y: 5, rotation: 0,
    index: 'a1', parentId: 'page:page', isLocked: false, opacity: 1, meta: {},
    props: { assetId: 'asset:img1', w: 10, h: 10, playing: true, url: '', crop: null, flipX: false, flipY: false, altText: '' },
  }
  await h.seed(BOOK, [asset, image])

  const res = await h.post({ fromRoom: BOOK, toRoom: ADA, shapeIds: ['shape:img1'], op: 'move' }, h.as('tok-ada'))
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.deepEqual(res.body.assetIds, ['asset:img1'])
  assert.ok(await h.inRoom(ADA, 'asset:img1'), 'the destination holds the asset the image names')

  // Moving it straight back works; trying to move the same id into a room
  // that already holds it (a copy made in between) refuses instead of
  // overwriting.
  const copy = await h.post({ fromRoom: ADA, toRoom: BOOK, shapeIds: ['shape:img1'], op: 'copy' }, h.as('tok-ada'))
  assert.equal(copy.status, 200, JSON.stringify(copy.body))
  await h.seed(BOOK, [{ ...image }])
  const clash = await h.post({ fromRoom: ADA, toRoom: BOOK, shapeIds: ['shape:img1'], op: 'move' }, h.as('tok-ada'))
  assert.equal(clash.status, 409, JSON.stringify(clash.body))
  assert.deepEqual(clash.body.conflictingIds, ['shape:img1'])
  assert.ok(await h.inRoom(ADA, 'shape:img1'), 'a conflicted move leaves the source holding its shape')
})

test('the body parser states the whole request shape', () => {
  assert.deepEqual(
    parseLayerTransferBody({ fromRoom: ' doc-a ', toRoom: 'doc-b', shapeIds: ['shape:x', 'shape:x'], op: 'copy' }),
    { fromRoom: 'doc-a', toRoom: 'doc-b', shapeIds: ['shape:x'], op: 'copy', transform: {} },
  )
  assert.throws(() => parseLayerTransferBody(null), /JSON body/)
  assert.throws(() => parseLayerTransferBody({ fromRoom: 'a', toRoom: 'b', shapeIds: ['shape:x'], op: 'move', transform: { rotate: 1 } }), /unknown/)
  assert.throws(() => parseLayerTransferBody({ fromRoom: 'a', toRoom: 'b', shapeIds: ['shape:x'], op: 'move', transform: { scale: 0 } }), /positive/)
})

test('recording directory for the doc exists only when a transfer files one', async t => {
  const h = await startHarness(t)
  assert.equal(existsSync(join(h.projectDir(DOC), 'recordings')), false)
  await h.seed(BOOK, [mark('plain')])
  const res = await h.post({ fromRoom: BOOK, toRoom: ADA, shapeIds: ['shape:plain'], op: 'move' }, h.as('tok-ada'))
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(existsSync(join(h.projectDir(DOC), 'recordings')), false, 'a shape with no recording files none')
})
