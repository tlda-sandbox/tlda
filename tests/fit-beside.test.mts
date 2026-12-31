import assert from 'node:assert/strict'
import test from 'node:test'
import { fittingCamera, OUTER_MARGIN } from '../src/columns/fitBeside'

const both = { left: OUTER_MARGIN, right: 1648 - OUTER_MARGIN }, laptop = { w: 1440, h: 900 }
const middle = ({ y, z }: { y: number; z: number }, h: number) => h / 2 / z - y

test('the paper and a column beside it fit on a laptop, on the same line', () => {
  const was = { x: 320, y: -6471, z: 1 }, now = fittingCamera(was, laptop, both)!
  assert.ok(now.z > 0.95 && now.z < 1)
  const clear = fittingCamera(was, laptop, both, 56)!
  assert.ok(clear.z > 0.93 && Math.abs((both.left + clear.x) * clear.z - 56) < 1e-6, 'the words start clear of the tools')
  assert.ok(Math.abs(-now.x - both.left) < 1e-6 && Math.abs(-now.x + laptop.w / now.z - both.right) < 1e-6)
  assert.ok(Math.abs(middle(now, 900) - middle(was, 900)) < 1e-6)
})

test('it never zooms in, only slides where both fit already, and leaves alone what shows both or would be too small', () => {
  const out = { x: 600, y: 0, z: 0.8 }
  assert.equal(fittingCamera(out, laptop, both)!.z, 0.8)
  assert.equal(fittingCamera({ x: 50, y: 0, z: 0.8 }, laptop, both), null)
  assert.equal(fittingCamera({ x: 0, y: 0, z: 1 }, { w: 834, h: 1194 }, both), null, 'an iPad held upright')
  assert.equal(fittingCamera({ x: 0, y: 0, z: 1 }, { w: 1194, h: 834 }, both), null, 'an iPad held sideways')
  assert.equal(fittingCamera({ x: 0, y: 0, z: 0.45 }, { w: 390, h: 844 }, both), null, 'a phone')
})
