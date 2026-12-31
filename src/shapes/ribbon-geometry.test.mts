// @ts-expect-error node types are not in the app's tsconfig
import assert from 'node:assert/strict'
// @ts-expect-error node types are not in the app's tsconfig
import test from 'node:test'
import { ribbonStripe, ribbonStripesWidth } from './ribbon-geometry.ts'

test('other people’s stripes stay clear of the ribbon and of each other, and of three or more fit where two do', () => {
  for (const count of [1, 2, 3, 6]) {
    let edge = 0
    for (let n = 0; n < count; n++) {
      const { left, width } = ribbonStripe(n, count)
      assert.ok(left + width < edge, `${n} of ${count} touches the one inside it`)
      edge = left
    }
    assert.ok(-edge <= ribbonStripesWidth(count) + 1e-9 && ribbonStripesWidth(count) <= ribbonStripesWidth(2))
  }
})
