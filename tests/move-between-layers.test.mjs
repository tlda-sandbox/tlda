import test from 'node:test'
import assert from 'node:assert/strict'
import {
  moveShapesToLayer,
  copyShapesToLayer,
  frameTransformForConversion,
  sameFrame,
  LayerMoveFailed,
  LayerCopyFailed,
} from '../src/classroom/moveBetweenLayers.ts'

// A transfer between layers is performed by the server against the
// authoritative room stores. The client's half — what this file tests — is
// the ask it makes and the bounce on refusal: the right rooms, ids, and
// frame go out; a refusal comes back as a typed failure carrying the
// server's reason; and no local create or delete exists in the API for a
// refusal to strand. That last point is structural, and it is the fix: the
// previous client-side create → verify → delete lost annotations moved to
// a read-only layer, because the verify read the client's own optimistic
// store after the room had dropped the write.

function fakeTransport({ result = null, error = null } = {}) {
  const calls = []
  const transport = async body => {
    calls.push(body)
    if (error) throw error
    return result ?? {
      ok: true, op: body.op, fromRoom: body.fromRoom, toRoom: body.toRoom,
      transferredIds: body.shapeIds,
      createdIds: body.op === 'copy' ? body.shapeIds.map(id => `${id}-copy`) : body.shapeIds,
    }
  }
  return { transport, calls }
}

const args = over => ({
  fromRoom: 'doc-book::student::c:ada',
  toRoom: 'doc-book',
  ids: ['shape:one'],
  toDestinationFrame: sameFrame,
  ...over,
})

test('a move asks the server to move, and returns where the shapes now are', async () => {
  const { transport, calls } = fakeTransport()
  const moved = await moveShapesToLayer(transport, args())
  assert.deepEqual(moved, ['shape:one'], 'a move keeps the shape id')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {
    fromRoom: 'doc-book::student::c:ada',
    toRoom: 'doc-book',
    shapeIds: ['shape:one'],
    op: 'move',
    transform: { scale: 1, dx: 0, dy: 0 },
  })
})

test('a refused move bounces: the server reason, and nothing to undo', async () => {
  const refused = Object.assign(new Error('A move needs write access to both layers; this one was refused and nothing was changed'), { status: 403 })
  const { transport, calls } = fakeTransport({ error: refused })
  await assert.rejects(moveShapesToLayer(transport, args()), error => {
    assert.ok(error instanceof LayerMoveFailed)
    assert.equal(error.message, refused.message, 'the server’s own words reach the reader')
    assert.equal(error.status, 403)
    return true
  })
  assert.equal(calls.length, 1, 'one ask, refused once — no local write preceded it and none follows it')
})

test('a copy returns the fresh ids the server minted', async () => {
  const { transport, calls } = fakeTransport()
  const copied = await copyShapesToLayer(transport, args({ ids: ['shape:one', 'shape:two'] }))
  assert.deepEqual(copied, ['shape:one-copy', 'shape:two-copy'])
  assert.equal(calls[0].op, 'copy')
})

test('a refused copy is a copy failure, not a move failure', async () => {
  const { transport } = fakeTransport({ error: new Error('refused') })
  await assert.rejects(copyShapesToLayer(transport, args()), LayerCopyFailed)
})

test('transferring nothing asks nothing', async () => {
  const { transport, calls } = fakeTransport()
  assert.deepEqual(await moveShapesToLayer(transport, args({ ids: [] })), [])
  assert.deepEqual(await copyShapesToLayer(transport, args({ ids: [] })), [])
  assert.equal(calls.length, 0)
})

test('a transfer within one room is refused before any ask', async () => {
  const { transport, calls } = fakeTransport()
  await assert.rejects(moveShapesToLayer(transport, args({ toRoom: 'doc-book::student::c:ada' })), LayerMoveFailed)
  assert.equal(calls.length, 0)
})

test('the relative frame is stated as offset and scale, from the conversion itself', async () => {
  const { transport, calls } = fakeTransport()
  await moveShapesToLayer(transport, args({ toDestinationFrame: p => ({ x: p.x * 2 + 30, y: p.y * 2 - 12 }), toPageId: 'page:dest' }))
  assert.deepEqual(calls[0].transform, { scale: 2, dx: 30, dy: -12, toPageId: 'page:dest' })
  // The counterfactual: stating source-frame coordinates (scale 1, no
  // offset) would put the annotation wherever those numbers land in the
  // other layer. Against same-origin layers that is indistinguishable,
  // which is why this uses a non-identity frame.
  assert.deepEqual(frameTransformForConversion(p => ({ x: p.x + 7, y: p.y + 9 })), { scale: 1, dx: 7, dy: 9 })
})

test('a frame that is not a plain offset and uniform scale is refused, not approximated', async () => {
  const { transport, calls } = fakeTransport()
  const sheared = p => ({ x: p.x + p.y, y: p.y })
  await assert.rejects(moveShapesToLayer(transport, args({ toDestinationFrame: sheared })), LayerMoveFailed)
  assert.equal(calls.length, 0, 'no ask was made with an approximated frame')
})
