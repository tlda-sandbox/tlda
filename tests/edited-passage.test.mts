import assert from 'node:assert/strict'
import test from 'node:test'
import { editedPassage, likeness } from '../src/editedPassage'

const LADDER = 'The long ladder leans on the shed, and when it rains somebody has to bring the ladder inside again before it gets dark.'
const HOSE = 'The north bed dried out faster than the south one, so I moved the hose and checked it again after lunch.'

test('an edited passage is known by its words, and an unrelated one is not', () => {
  for (const now of [`After a good deal of thought about the garden, I looked again. ${LADDER}`, LADDER.replace('long ladder leans on', 'ladder is behind'), LADDER.slice(0, 80)]) assert.ok(likeness(LADDER, now) >= 0.5, now)
  assert.ok(likeness(LADDER, HOSE) < 0.35)
  assert.ok(likeness('The bucket', LADDER) < 0.5, 'a couple of words found along a paragraph')
  assert.equal(likeness('', HOSE), 0)
  assert.equal(likeness('$$', '%%'), 0)
})

test('of several, the likest is taken, then the nearest', () => {
  const passage = (words: string, away: number) => ({ words, away })
  assert.equal(editedPassage(LADDER, [passage(HOSE, 0), passage(LADDER.replace('dark', 'late'), 9)])?.away, 9)
  assert.equal(editedPassage('Slide number 3', [passage('Slide number 1', 4), passage('Slide number 2', 2)])?.away, 2)
  assert.equal(editedPassage(LADDER, [passage(HOSE, 0)]), null)
})
