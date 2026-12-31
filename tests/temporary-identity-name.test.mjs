import assert from 'node:assert/strict'
import test from 'node:test'
import { isTemporaryIdentityName, temporaryIdentityName } from '../src/fleet/identity-persistence.mjs'

test('a name made up for a visitor can be told from one somebody chose', () => {
  for (let i = 0; i < 50; i++) assert.ok(isTemporaryIdentityName(temporaryIdentityName()))
  for (const name of ['cookie', 'grover', 'big-bird', 'count-olaf-2', 'bertrand-1', 'someone-w8kg']) assert.ok(!isTemporaryIdentityName(name), name)
})
