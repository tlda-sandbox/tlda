import test from 'node:test'
import assert from 'node:assert/strict'
import { LayerMoveFailed, moveShapesToLayer, sameFrame } from '../src/classroom/moveBetweenLayers.ts'
import { markingLayerCaptures } from '../src/classroom/markingCapture.ts'

// The Return transition, at the composition boundary the browser cannot make
// deterministic: what happens when the server half records the return and
// the transfer half does not complete.
//
// The two halves cannot commit together — one is a row in the classroom
// store, the other is shapes in a sync room. Server first fails CLOSED: the
// record runs ahead of itself, and nothing the student should not see has
// been published. The transfer itself is server-mediated now, so the client
// half can neither half-publish nor lose the marks: it makes one ask, and a
// refusal or a dead network comes back as a failure with the marks still
// private, which is what makes the retry able to finish the job. These are
// the controls for that claim.

const request = ids => ({
  fromRoom: 'doc-book::student::c:prof',
  toRoom: 'doc-submission-hw1-ada',
  ids,
  toDestinationFrame: sameFrame,
})

function refusingTransport() {
  const calls = []
  return {
    calls,
    transport: async body => {
      calls.push(body)
      throw Object.assign(new Error('A move needs write access to both layers; this one was refused and nothing was changed'), { status: 403 })
    },
  }
}

function acceptingTransport() {
  const calls = []
  return {
    calls,
    transport: async body => {
      calls.push(body)
      return { ok: true, op: body.op, fromRoom: body.fromRoom, toRoom: body.toRoom, transferredIds: body.shapeIds, createdIds: body.shapeIds }
    },
  }
}

test('a transfer that fails after the server recorded the return leaves the marks private', async () => {
  const { transport, calls } = refusingTransport()
  await assert.rejects(moveShapesToLayer(transport, request(['shape:m1', 'shape:m2'])), LayerMoveFailed)
  // One ask, refused whole. There is no local create or delete in the client
  // half for a refusal to strand: nothing published, nothing lost.
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].shapeIds, ['shape:m1', 'shape:m2'])
})

test('retrying after that failure publishes exactly once', async () => {
  const refusing = refusingTransport()
  await assert.rejects(moveShapesToLayer(refusing.transport, request(['shape:m1', 'shape:m2'])), LayerMoveFailed)

  const accepting = acceptingTransport()
  const moved = await moveShapesToLayer(accepting.transport, request(['shape:m1', 'shape:m2']))
  assert.deepEqual(moved.sort(), ['shape:m1', 'shape:m2'])
  assert.equal(accepting.calls.length, 1, 'the retry is one transfer, not a replay of both halves')
})

test('pressing Return twice does not duplicate', async () => {
  const accepting = acceptingTransport()
  await moveShapesToLayer(accepting.transport, request(['shape:m1']))
  // Second press: the draft layer no longer holds the mark, so the selection
  // is empty and no ask is made at all. This is what makes the preserved
  // retry path safe.
  const again = await moveShapesToLayer(accepting.transport, request([]))
  assert.deepEqual(again, [])
  assert.equal(accepting.calls.length, 1)
})

test('a transfer the network never answered also bounces, and can be retried', async () => {
  const dead = async () => { throw new Error('fetch failed') }
  await assert.rejects(moveShapesToLayer(dead, request(['shape:m1'])), LayerMoveFailed)
  const accepting = acceptingTransport()
  assert.deepEqual(await moveShapesToLayer(accepting.transport, request(['shape:m1'])), ['shape:m1'])
})

// Positive control: the instrument can tell success from failure. Without
// this the refusals above would pass on a helper that refuses every move,
// which "fixes" Return by making it never publish.
test('control — an accepting server does publish', async () => {
  const accepting = acceptingTransport()
  assert.deepEqual(await moveShapesToLayer(accepting.transport, request(['shape:m1'])), ['shape:m1'])
  assert.equal(accepting.calls[0].op, 'move')
})

// --- what the marking layer takes the pointer for ---
//
// Skip: capture only while drawing; otherwise pointer, selection and scroll
// reach the surface underneath. The direction of this rule is the whole point —
// an exception-list captured every non-drawing tool in the app, which is the
// opposite of what he asked for.

test('the marking layer captures for mark-making tools', () => {
  for (const tool of ['draw', 'highlight', 'eraser', 'math-note', 'voice-note']) {
    assert.equal(markingLayerCaptures(tool), true, `${tool} should reach the marking layer`)
  }
})

test('every other tool reaches the surface underneath', () => {
  // These are real tools in this app, not hypotheticals: the pane would be
  // frozen under the layer for each one of them.
  for (const tool of ['select', 'hand', 'text-select', 'browse', 'terminal', 'cluster',
                      'playback-frame', 'fleet-chat', 'fleet-agents', 'fleet-search', 'fleet-inbox']) {
    assert.equal(markingLayerCaptures(tool), false, `${tool} must pass through to the pane`)
  }
})

test('a tool nobody has written yet passes through rather than capturing', () => {
  // The failure this ordering prevents: a tool added later silently swallowing
  // the pane's pointer because it was not on an exception list.
  assert.equal(markingLayerCaptures('some-tool-added-next-year'), false)
})
