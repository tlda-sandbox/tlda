import assert from 'node:assert/strict'
import test from 'node:test'
import { parts, combineParts } from './release-checks/marks-stay-on-text.mjs'

function results() {
  return parts.map(({ id, steps }, i) => ({
    check: 'marks', screen: 'laptop', settings: 'standard', run: 1,
    durationMs: 10, startedAt: new Date(i).toISOString(), notes: [id], pageErrors: [],
    steps: Array.from({ length: steps }, (_, n) => ({ name: id + n, ok: true })),
  }))
}
test('all 37 steps, outcomes and timings remain visible under one screen', () => {
  const rows = results()
  rows[2].steps[1].ok = false
  rows[4].pageErrors.push('error')
  const result = combineParts(rows)
  assert.equal(result.error, undefined)
  assert.equal(result.steps.length, 37)
  assert.deepEqual(result.steps, rows.flatMap(row => row.steps))
  assert.equal(result.steps.filter(s => !s.ok).length, 1)
  assert.equal(result.durationMs, 14)
  assert.equal(Object.values(result.partDurationsMs).reduce((sum, ms) => sum + ms, 0), 50)
  assert.deepEqual(result.pageErrors, ['error'])
  assert.deepEqual(result.notes, parts.map(p => p.id))
  assert.deepEqual(Object.keys(result.partDurationsMs), parts.map(p => p.id))
})
test('screen duration spans the first start to the last finish in any order', () => {
  const rows = results()
  rows[2].startedAt = new Date(-20).toISOString()
  rows[1].durationMs = 30
  const result = combineParts(rows)
  assert.equal(result.startedAt, rows[2].startedAt)
  assert.equal(result.durationMs, 51)
  assert.deepEqual(result.steps, rows.flatMap(row => row.steps))
})

test('a missing document, missing step, duplicate or aborted browser blocks the run', () => {
  const rows = results()
  delete rows[0]
  rows[1].steps.pop()
  rows[2].steps[0] = rows[3].steps[0]
  rows[4].error = 'could not open deck'
  const { error } = combineParts(rows)
  assert.match(error, /Missing stroke/)
  assert.match(error, /long ran 1 of 2/)
  assert.match(error, /Repeated notes0/)
  assert.match(error, /could not open deck/)
})
