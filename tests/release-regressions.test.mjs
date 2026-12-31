import test from 'node:test'
import assert from 'node:assert/strict'
import { outcomes, regressions, firstFailure } from '../bin/release-regressions.mjs'

const result = (ok, overrides) => outcomes([{ check: 'a', screen: 'ipad', settings: 'changed',
  steps: [{ name: 'arrival', ok, ...overrides }] }])
const pass = result(true)
const fail = result(false)
const [step] = regressions(pass, fail)

test('only new, previously passing failures in the same case count', () => {
  assert.equal(step.name, 'arrival')
  for (const current of [pass, result(false, { knownFault: true }), result(false, { name: 'other' })]) {
    assert.deepEqual(regressions(pass, current), [])
  }
  assert.deepEqual(regressions(fail, fail), [])
  assert.deepEqual(regressions(result(false, { knownFault: true }), fail), [])
  assert.throws(() => outcomes([{ steps: [], error: 'failed browser' }]), /failed browser/)
  assert.throws(() => outcomes([]), /No steps/)
})
test('attribute the first failure only if both adjacent results reproduce', () => {
  const seen = []
  assert.equal(firstFailure(['a', 'b', 'c', 'd'], step, sha => {
    seen.push(sha)
    return sha === 'b' ? pass : fail
  }), 'first reproduced at c, parent passed at b')
  assert.deepEqual(seen, ['d', 'b', 'c', 'c', 'b'])
  assert.match(firstFailure(['a', 'b'], step, () => fail), /parent did not reproduce/)
  assert.match(firstFailure(['a', 'b'], step, () => pass), /failure did not reproduce/)
  assert.match(firstFailure(['a', 'b', 'c'], step, sha => sha === 'b' ? new Map() : fail), /step absent/)
  assert.match(firstFailure(['a'], step, () => assert.fail()), /unchanged/)
})
