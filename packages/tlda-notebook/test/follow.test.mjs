import assert from 'node:assert/strict'
import { test } from 'node:test'
import { followLines } from '../src/core/follow.mjs'

const lines = text => text.split('\n')

test('a stretch is found again after lines come in above and below it', () => {
  const found = followLines(lines('::: a\n\nmine\n\n:::'), lines('::: a\n\ntheirs\n\nmine\n\nmore\n\n:::'), 2, 3)
  assert.deepEqual(found, { start: 4, end: 5, kept: true })
})

test('a stretch that was itself changed is what stands in its place', () => {
  const found = followLines(lines('one\n\nmine\n\ntwo'), lines('one\n\nmine, changed\n\ntwo'), 2, 3)
  assert.deepEqual(found, { start: 2, end: 3, kept: false })
})

test('a place where nothing is written yet stays after what was above it', () => {
  assert.deepEqual(followLines(lines('one\n\n:::'), lines('one\n\ntheirs\n:::'), 2, 2), { start: 2, end: 2, kept: true })
})
