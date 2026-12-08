import test from 'node:test'
import assert from 'node:assert/strict'
import { applyLayerCapabilities, memberLayers, readerLayers, setLayerVisible, setWriteTarget, transferAvailability } from '../src/classroom/bookLayers.ts'

// The two cardinalities, from Skip 02:08 EDT: "you select any number of layers
// to be visible and one to be the current write target."
//
// These are the rules that rot quietly. A write target that is hidden, or two
// layers that both take marks, does not throw — it puts someone's work
// somewhere they are not looking.

test('the default write target is the book layer, so an untouched control writes where it already did', () => {
  const state = memberLayers()
  assert.equal(state.target, 'common')
  assert.ok(state.layers.every(l => l.visible), 'a layer started hidden')
})

test('visibility is many and independent of the write target', () => {
  let state = memberLayers()
  state = setWriteTarget(state, 'mine')
  state = setLayerVisible(state, 'common', false)

  assert.equal(state.target, 'mine', 'hiding a layer moved the write target')
  assert.equal(state.layers.find(l => l.id === 'common').visible, false)
  // Hiding hides. It does not remove the layer or change what it holds.
  assert.equal(state.layers.length, 2, 'hiding a layer removed it')
})

test('the write target cannot be hidden — it is what you are writing', () => {
  let state = memberLayers()
  const hidden = setLayerVisible(state, 'common', false)
  assert.equal(hidden.layers.find(l => l.id === 'common').visible, true, 'the write target was hidden')

  // And the same layer hides freely once it is no longer the target.
  state = setWriteTarget(state, 'mine')
  state = setLayerVisible(state, 'common', false)
  assert.equal(state.layers.find(l => l.id === 'common').visible, false)
})

test('targeting a hidden layer shows it rather than being refused', () => {
  let state = memberLayers()
  state = setWriteTarget(state, 'mine')
  state = setLayerVisible(state, 'common', false)
  state = setWriteTarget(state, 'common')

  assert.equal(state.target, 'common')
  assert.equal(state.layers.find(l => l.id === 'common').visible, true, 'the write target ended up invisible')
})

test('exactly one layer is the write target, always', () => {
  let state = memberLayers()
  for (const id of ['mine', 'common', 'mine']) {
    state = setWriteTarget(state, id)
    assert.equal(state.target, id)
  }
  // The target is a single field rather than a flag per layer, so two targets
  // are unrepresentable — this asserts the shape stayed that way.
  assert.equal(typeof state.target, 'string')
  assert.ok(!('isTarget' in state.layers[0]), 'a per-layer target flag reappeared and can disagree with state.target')
})

test("anyone with an identity has the book's layer and their own, and nobody else's", () => {
  // Skip, 2026-10-14, on an instructor page that mounted a layer per student
  // on the roll: "i frankly dont need to have student layers at all for this;
  // it's just packaging shit on a layer of mine and sending it".
  const state = memberLayers()
  assert.equal(state.target, 'common')
  assert.deepEqual(state.layers.map(layer => layer.id), ['common', 'mine'])
  assert.ok(state.layers.every(layer => layer.targetable), 'a layer of their own is not writable')
  assert.equal(setWriteTarget(state, 'mine').target, 'mine')
})

// --- server capabilities folded into the rows ---
//
// The seed states the default (every layer writable, enrolled students rw on
// the Class layer included); what a deployment grants this reader is the
// server's verdict per room. These pin the fold: which rows survive, which
// stay targetable, and where writing falls back — the states a control
// renders from, so a wrong fold here is a wrong control everywhere.

test('write keeps a layer targetable; a layer with no verdict yet is untouched', () => {
  const state = memberLayers()
  const applied = applyLayerCapabilities(state, { common: 'write' })
  assert.equal(applied, state, 'nothing changed, so the same state comes back')
  assert.equal(applied.layers.find(l => l.id === 'mine').targetable, true, 'unknown is not read-only')
})

test('read keeps the layer listed and showable, but it cannot be the write target', () => {
  let state = memberLayers()
  state = setWriteTarget(state, 'mine')
  state = applyLayerCapabilities(state, { common: 'read', mine: 'write' })
  const common = state.layers.find(l => l.id === 'common')
  assert.equal(common.targetable, false)
  assert.equal(common.visible, true, 'a read layer is still shown')
  state = setLayerVisible(state, 'common', false)
  assert.equal(state.layers.find(l => l.id === 'common').visible, false, 'and can still be hidden')
  assert.equal(setWriteTarget(state, 'common').target, 'mine', 'and cannot be targeted')
})

test('when the common layer is read, writing falls back to Mine', () => {
  const state = applyLayerCapabilities(memberLayers(), { common: 'read', mine: 'write' })
  assert.equal(state.target, 'mine', 'the default target was common, which just stopped being writable')
  assert.equal(state.layers.find(l => l.id === 'mine').visible, true, 'the fallback target is shown')
})

test('deny omits the layer instead of offering a room that will refuse it', () => {
  const state = applyLayerCapabilities(memberLayers(), { common: 'write', mine: 'deny' })
  assert.deepEqual(state.layers.map(l => l.id), ['common'])
  assert.equal(state.target, 'common')
})

test('no writable layer leaves nothing targetable, without inventing one', () => {
  const state = applyLayerCapabilities(readerLayers(), { common: 'read' })
  assert.equal(state.layers[0].targetable, false)
  assert.equal(state.target, 'common', 'the target names the read layer rather than a writable fiction')
  assert.deepEqual(transferAvailability(state, 'mine'), { move: false, copy: false })
})

// --- Move vs. Copy availability, the matrix the control disables from ---

const withCaps = (common, mine, over = {}) => {
  const state = applyLayerCapabilities(memberLayers(), { common, mine })
  return {
    ...state,
    layers: state.layers.map(l => ({ ...l, ...(over[l.id] || {}) })),
    target: over.target ?? state.target,
  }
}

test('write to write: both Move and Copy are offered', () => {
  const state = withCaps('write', 'write', { target: 'mine' })
  assert.deepEqual(transferAvailability(state, 'common'), { move: true, copy: true })
})

test('read to write: Copy is offered, Move is not — a move deletes from a read-only source', () => {
  // Source is the write target field even while read-only (the no-writable-
  // layer fallback above), which is exactly when the verbs must split.
  const state = withCaps('write', 'read', { target: 'mine' })
  assert.deepEqual(transferAvailability(state, 'common'), { move: false, copy: true })
})

test('write to read: neither verb is offered into a read-only destination', () => {
  const state = withCaps('read', 'write', { target: 'mine' })
  assert.deepEqual(transferAvailability(state, 'common'), { move: false, copy: false })
})

test('a layer that cannot receive moved ink blocks both verbs regardless of writability', () => {
  const state = withCaps('write', 'write', { target: 'mine', common: { movable: false } })
  assert.deepEqual(transferAvailability(state, 'common'), { move: false, copy: false })
})

test('the layer a selection is already on receives neither verb', () => {
  const state = withCaps('write', 'write', { target: 'mine' })
  assert.deepEqual(transferAvailability(state, 'mine'), { move: false, copy: false })
})
