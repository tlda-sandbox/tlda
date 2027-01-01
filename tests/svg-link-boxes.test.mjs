import assert from 'node:assert/strict'
import test from 'node:test'
import { linkBoxes } from '../src/shapes/svgPageLinks.ts'

// Letters 5 wide and 10 high on their baselines, and the box around all of them.
const link = (...letters) => ({
  getBBox: () => ({ x: 0, y: 90, width: 400, height: 24 }),
  querySelectorAll: selector => selector === 'text'
    ? [{ getNumberOfChars: () => letters.length, getStartPositionOfChar: i => ({ y: letters[i][1] }), getExtentOfChar: i => ({ x: letters[i][0], y: letters[i][1] - 8, width: 5, height: 10 }) }]
    : letters.map(([, y]) => ({ getAttribute: () => String(y) })),
})

test('a link that runs onto the next line has a box on each, and none over what is between', () => {
  assert.deepEqual(linkBoxes(link([390, 100], [395, 100], [0, 112], [5, 112])), [{ x: 390, y: 92, width: 10, height: 10 }, { x: 0, y: 104, width: 10, height: 10 }])
  assert.deepEqual(linkBoxes(link([390, 100], [395, 96])), [{ x: 390, y: 88, width: 10, height: 14 }], 'a superscript is on its line')
  assert.deepEqual(linkBoxes(link([390, 100], [395, 100])), [{ x: 0, y: 90, width: 400, height: 24 }], 'on one line, as it was')
})
