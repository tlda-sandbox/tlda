import test from 'node:test'
import assert from 'node:assert/strict'

test('library references keep the Mathlib and Lean uses the project references leave out, with their modules', async () => {
  const { leanLibraryReferencesFromIlean, leanReferencesFromIlean, parseLeanCheckRecord } = await import('./lean-check-record.mjs')
  const key = (n, m) => JSON.stringify({ c: { n, m } })
  const ilean = { references: {
    [key('MeasureTheory.ProbabilityMeasure', 'Mathlib.MeasureTheory.Measure.ProbabilityMeasure')]: { usages: [[3, 10, 3, 28]] },
    [key('P.Law', 'Model')]: { usages: [[5, 2, 5, 5]] },
  } }
  assert.deepEqual(leanLibraryReferencesFromIlean(ilean), { names: ['MeasureTheory.ProbabilityMeasure'], modules: ['Mathlib.MeasureTheory.Measure.ProbabilityMeasure'], at: [[4, 10, 28, 0]] })
  assert.deepEqual(leanReferencesFromIlean(ilean).names, ['P.Law'])
  const base = { version: 1, toolchain: 'v', file: 'f.lean', sha256: 'a'.repeat(64), checkedAt: 't', ok: true, endpoints: [] }
  const library = { 'MeasureTheory.ProbabilityMeasure': { module: 'Mathlib.X', path: 'mathlib/X.lean', line: 1, keyword: 'def', signature: 'def ProbabilityMeasure', doc: null } }
  assert.equal(parseLeanCheckRecord(JSON.stringify({ ...base, libraryReferences: leanLibraryReferencesFromIlean(ilean), library })).error, undefined)
  assert.equal(parseLeanCheckRecord(JSON.stringify({ ...base, library: { X: { module: 'M' } } })).error, 'malformed library')
  assert.equal(parseLeanCheckRecord(JSON.stringify({ ...base, libraryReferences: { names: ['X'], modules: [], at: [] } })).error, 'malformed library references')
})
