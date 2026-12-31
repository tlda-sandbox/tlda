import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findCamera } from '../src/livekit/cameraChoice.ts'

const here = [{ id: 'a', label: 'Built-in' }, { id: 'b', label: 'Virtual' }, { id: 'c', label: '' }]
test('the chosen camera is found by its id, or by name when the browser gave it a new one', () => {
  assert.equal(findCamera({ id: 'b', label: 'Virtual' }, here), here[1])
  assert.equal(findCamera({ id: 'new', label: 'Built-in' }, here), here[0])
})
test('one that is gone is not replaced by a camera without a name, and no choice finds none', () => {
  assert.equal(findCamera({ id: 'gone', label: '' }, here), null)
  assert.equal(findCamera({ id: 'gone', label: 'Webcam' }, here), null)
  assert.equal(findCamera(null, here), null)
})
