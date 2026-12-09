// A companion's Lean check record reaches the paper's reading metadata: each
// block carries its endpoint's status under `check`, from the accepted record.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { collectReadingBlocks } from './lean-reading.mjs'

const paper = ['\\documentclass{article}', '\\begin{document}',
  '\\begin{theorem}\\label{thm:exact}', 'Adding zero preserves the value.', '\\end{theorem}',
  '\\begin{theorem}\\label{thm:partial}', 'Zero added on the left preserves the value.', '\\end{theorem}',
  '\\end{document}', ''].join('\n')
const companion = ['-- ---- \\ref{thm:exact} ----', '-- > Adding zero preserves the value.',
  'theorem exact (n : Nat) : n + 0 = n := borrowed_lemma n', '',
  '-- ---- \\ref{thm:partial} ----', '-- > Zero added on the left preserves the value.',
  'theorem partial_claim (n : Nat) : 0 + n = n := by sorry', ''].join('\n')
const file = 'checks/main/claims.lean'
const sha = createHash('sha256').update(companion).digest('hex')
const record = sha256 => JSON.stringify({ version: 1, toolchain: 'leanprover/lean4:v4.36.0', file, sha256,
  revision: 'c'.repeat(40), checkedAt: '2026-11-26T00:00:00.000Z', ok: true, endpoints: [
    { label: 'thm:exact', name: 'exact', statement: '∀ (n : Nat), n + 0 = n', axioms: ['borrowed_lemma'], sorry: false },
    { label: 'thm:partial', name: 'partial_claim', statement: '∀ (n : Nat), 0 + n = n', axioms: ['sorryAx'], sorry: true },
  ] })

function project(t, recordText) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lean-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'checks/main'), { recursive: true })
  writeFileSync(join(dir, 'main.tex'), paper)
  writeFileSync(join(dir, file), companion)
  if (recordText !== undefined) writeFileSync(join(dir, `${file}.lean-check.json`), recordText)
  return dir
}
const byLabel = blocks => Object.fromEntries(blocks.map(block => [block.label, block.check]))
const all = async paths => new Set(paths)

test('an accepted record gives each block its endpoint status', async t => {
  const checks = byLabel(await collectReadingBlocks(project(t, record(sha)), 'main.tex', ['main.tex'], all))
  assert.equal(checks['thm:exact'].status, 'checked')
  assert.deepEqual(checks['thm:exact'].assumes, ['borrowed_lemma'])
  assert.equal(checks['thm:exact'].name, 'exact')
  assert.equal(checks['thm:partial'].status, 'partial')
  assert.equal(checks['thm:partial'].toolchain, 'leanprover/lean4:v4.36.0')
})

test('a record of other bytes is stale; no record, or one outside the accepted tree, is not checked', async t => {
  const stale = byLabel(await collectReadingBlocks(project(t, record('f'.repeat(64))), 'main.tex', ['main.tex'], all))
  assert.equal(stale['thm:exact'].status, 'stale')
  assert.equal(stale['thm:exact'].currentSha256, sha)
  const none = byLabel(await collectReadingBlocks(project(t), 'main.tex', ['main.tex'], all))
  assert.equal(none['thm:exact'].status, 'not-checked')
  const unaccepted = byLabel(await collectReadingBlocks(project(t, record(sha)), 'main.tex', ['main.tex'],
    async paths => new Set(paths.filter(path => !path.endsWith('.lean-check.json')))))
  assert.equal(unaccepted['thm:exact'].status, 'not-checked')
})

test('a malformed record checks nothing and says why', async t => {
  const checks = byLabel(await collectReadingBlocks(project(t, '{"version": 9}'), 'main.tex', ['main.tex'], all))
  assert.equal(checks['thm:exact'].status, 'not-checked')
  assert.match(checks['thm:exact'].error, /claims\.lean\.lean-check\.json: unsupported version/)
})

// A claim stated as a paper-notation def and proved by a theorem in another
// module: the block's endpoint is the def, and its record names the proof.
const defPaper = ['\\documentclass{article}', '\\begin{document}',
  '\\begin{theorem}\\label{th:main_result}', 'Adding zero preserves the value.', '\\end{theorem}',
  '\\begin{theorem}\\label{th:bare}', 'Zero added on the left preserves the value.', '\\end{theorem}',
  '\\end{document}', ''].join('\n')
const defCompanion = ['namespace Paper', '-- ---- \\ref{th:main_result} ----', '-- > Adding zero preserves the value.',
  '-- proved by: TheoremsProof.theorem31 from TheoremsProof', 'def Theorem31 (n : Nat) : Prop := n + 0 = n', '',
  '-- ---- \\ref{th:bare} ----', '-- > Zero added on the left preserves the value.', 'def Bare (n : Nat) : Prop := 0 + n = n',
  'end Paper', ''].join('\n')
const defFile = 'checks/Theorems.lean'
const defSha = createHash('sha256').update(defCompanion).digest('hex')
const defRecord = endpoint => JSON.stringify({ version: 1, toolchain: 'leanprover/lean4:v4.36.0', file: 'Theorems.lean', sha256: defSha,
  revision: 'c'.repeat(40), checkedAt: '2026-12-09T00:00:00.000Z', ok: true, endpoints: [endpoint] })
const proved = { label: 'th:main_result', name: 'Paper.Theorem31', provedBy: 'Paper.TheoremsProof.theorem31',
  statement: '∀ (n : Nat), Paper.Theorem31 n', axioms: ['propext', 'Quot.sound'], sorry: false }

function defProject(t, recordText) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lean-def-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'checks'), { recursive: true })
  writeFileSync(join(dir, 'main.tex'), defPaper)
  writeFileSync(join(dir, defFile), defCompanion)
  if (recordText !== undefined) writeFileSync(join(dir, `${defFile}.lean-check.json`), recordText)
  return dir
}

test('a def proved by a named theorem reads as checked, naming the def and its proof', async t => {
  const checks = byLabel(await collectReadingBlocks(defProject(t, defRecord(proved)), 'main.tex', ['main.tex'], all))
  const main = checks['th:main_result']
  assert.equal(main.status, 'checked')
  assert.equal(main.name, 'Paper.Theorem31')
  assert.equal(main.provedBy, 'Paper.TheoremsProof.theorem31')
  assert.equal(main.statement, '∀ (n : Nat), Paper.Theorem31 n')
  assert.deepEqual(main.assumes, [])
  // A def with no proved-by line is source: no endpoint, never a pending check of a named declaration.
  assert.equal(checks['th:bare'].status, 'not-checked')
  assert.equal(checks['th:bare'].name, null)
})

test('a def whose named theorem failed the check reads as check failed; before any record it is not checked but named', async t => {
  const failed = { label: 'th:main_result', name: 'Paper.Theorem31', axioms: [], sorry: false,
    error: 'Paper.Theorem31 is not proved by TheoremsProof.theorem31: tlda-proved-by: Paper.TheoremsProof.theorem31 does not prove Paper.Theorem31: it needs 1 hypothesis(es) Paper.Theorem31 does not state: [n = 1]' }
  const checks = byLabel(await collectReadingBlocks(defProject(t, defRecord(failed)), 'main.tex', ['main.tex'], all))
  assert.equal(checks['th:main_result'].status, 'check-failed')
  assert.match(checks['th:main_result'].error, /does not state: \[n = 1\]/)
  const none = byLabel(await collectReadingBlocks(defProject(t), 'main.tex', ['main.tex'], all))
  assert.equal(none['th:main_result'].status, 'not-checked')
  assert.equal(none['th:main_result'].name, 'Paper.Theorem31')
  const stale = byLabel(await collectReadingBlocks(defProject(t, defRecord(proved).replace(defSha, 'f'.repeat(64))), 'main.tex', ['main.tex'], all))
  assert.equal(stale['th:main_result'].status, 'stale')
})
