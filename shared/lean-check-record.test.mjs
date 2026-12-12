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

test('a record may carry the type of each elaborated term, written one source line to a text line', async () => {
  const { leanCheckRecordText, parseLeanCheckRecord } = await import('./lean-check-record.mjs')
  const base = { version: 1, toolchain: 'v', file: 'f.lean', sha256: 'a'.repeat(64), checkedAt: 't', ok: true, endpoints: [] }
  const terms = { texts: ['row : (n : ℕ) → Row n', '⋯ : Row n', 'n : ℕ'], at: [[3, 4, 3, 9, 1], [3, 4, 3, 7, 0], [3, 8, 3, 9, 2], [4, 2, 6, 1, 1]] }
  // A record without the field is as valid as it was.
  assert.equal(parseLeanCheckRecord(JSON.stringify(base)).error, undefined)
  assert.deepEqual(parseLeanCheckRecord(JSON.stringify({ ...base, terms })).record.terms, terms)
  for (const bad of [
    { texts: ['x'], at: [[3, 4, 3, 4, 0]] }, // an empty range
    { texts: ['x'], at: [[3, 4, 2, 9, 0]] }, // ends before it starts
    { texts: ['x'], at: [[3, 4, 3, 9, 1]] }, // names no text
    { texts: ['x'], at: [[3, 4, 9, 0]] },
    { texts: [1], at: [] },
  ]) assert.equal(parseLeanCheckRecord(JSON.stringify({ ...base, terms: bad })).error, 'malformed terms')
  // The text is the record, and each source line's places share a text line.
  const text = leanCheckRecordText({ ...base, terms, last: true })
  assert.deepEqual(JSON.parse(text), { ...base, terms, last: true })
  assert.ok(text.includes('\n      [3,4,3,9,1],[3,4,3,7,0],[3,8,3,9,2],\n      [4,2,6,1,1]\n    ]'))
  assert.equal(leanCheckRecordText(base), JSON.stringify(base, null, 2) + '\n')
  assert.deepEqual(JSON.parse(leanCheckRecordText({ ...base, terms: { texts: [], at: [] } })).terms, { texts: [], at: [] })
  // A type that happens to hold the writer's stand-in is still written as itself.
  const odd = { texts: ['\u0000terms-at'], at: [[1, 0, 1, 1, 0]] }
  assert.deepEqual(JSON.parse(leanCheckRecordText({ ...base, terms: odd })).terms, odd)
})

test('terms are read from the record or from their own document, and only for the bytes asked about', async () => {
  const { leanTermsOf, leanTermsText } = await import('./lean-check-record.mjs')
  const sha256 = 'a'.repeat(64), other = 'b'.repeat(64)
  const terms = { texts: ['n : ℕ'], at: [[3, 8, 3, 9, 0]] }
  const record = { version: 1, toolchain: 'v', file: 'f.lean', sha256, ok: true, endpoints: [], terms }
  const text = leanTermsText({ file: 'f.lean', sha256, toolchain: 'v', terms })
  assert.deepEqual(JSON.parse(text), { version: 1, file: 'f.lean', sha256, toolchain: 'v', ...terms })
  assert.ok(text.includes('\n  "at": [\n    [3,8,3,9,0]\n  ]\n'))
  const read = asked => asked === sha256 ? text : null
  assert.deepEqual(leanTermsOf({ record, sha256 }), terms)
  assert.deepEqual(leanTermsOf({ sha256, read }), terms)
  assert.deepEqual(leanTermsOf({ record: { ...record, terms: undefined }, sha256, read }), terms)
  // Neither source answers for other bytes, and a document about other bytes is not these bytes'.
  assert.equal(leanTermsOf({ record, sha256: other }), null)
  assert.equal(leanTermsOf({ sha256: other, read }), null)
  assert.equal(leanTermsOf({ sha256: other, read: () => text }), null)
  assert.equal(leanTermsOf({ sha256, read: () => 'not json' }), null)
  assert.equal(leanTermsOf({ sha256 }), null)
})
