import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keepOthersMarks, marksOf, withMarks } from './ribbon-marks.mjs'

const mark = (id, at) => ({ id, at })
test('each person’s marks are their own, and come out in the order they were made', () => {
  let meta = withMarks({ createdAt: 1 }, 'ada', marks => [...marks, mark('a', 1)])
  meta = withMarks(meta, 'ben', marks => [...marks, mark('b', 2)])
  meta = withMarks(meta, 'ada', marks => [...marks, mark('c', 3)])
  assert.deepEqual(marksOf(meta).map(({ id }) => id), ['a', 'b', 'c'])
})
test('an undo gives back the undoer’s marks and nobody else’s', () => {
  const before = withMarks({}, 'ada', () => [mark('a', 1)])
  const now = withMarks(withMarks(before, 'ada', marks => [...marks, mark('a2', 2)]), 'ben', () => [mark('b', 3)])
  assert.deepEqual(marksOf(keepOthersMarks(now, before, 'ada')).map(({ id }) => id), ['a', 'b'])
  assert.deepEqual(marksOf(keepOthersMarks(before, now, 'ada')).map(({ id }) => id), ['a', 'a2'], 'a redo does not bring back what ben has since taken off')
})
