// A refused Lean block's document warning names what to do about it.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { scanTexDependencyClosure } from '../../shared/tex-deps.mjs'
import { leanReadingRefusalWarnings, readingBlocksFor } from './lean-reading.mjs'

function refusalsOf(t, files, root, documentRoots) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lean-refusal-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  let refusals = []
  scanTexDependencyClosure(root, dir, { documentRoots, onCompanions: found => { refusals = found.refusals } })
  return leanReadingRefusalWarnings(refusals).map(warning => warning.message)
}

test('two targets defining a label: the warning says how to choose one', t => {
  assert.deepEqual(refusalsOf(t, {
    'paperA.tex': String.raw`\label{thm:x}`, 'paperB.tex': String.raw`\label{thm:x}`, 'checks/R.lean': String.raw`-- ---- \ref{thm:x} ----`,
  }, 'paperA.tex', ['paperA.tex', 'paperB.tex']), [
    String.raw`checks/R.lean:1: WARN: \ref{thm:x} is refused: it is defined in more than one TeX target (paperA, paperB); write \ref{<target>/thm:x}, e.g. \ref{paperA/thm:x}, to choose one`,
  ])
})

test('two roots sharing a file name: the warning names both and says to rename one, suggesting no qualifier', t => {
  const files = { 'a/main.tex': String.raw`\label{thm:x}`, 'b/main.tex': String.raw`\label{thm:x}`, 'checks/R.lean': String.raw`-- ---- \ref{thm:x} ----` }
  const [message] = refusalsOf(t, files, 'a/main.tex', ['a/main.tex', 'b/main.tex'])
  assert.equal(message, String.raw`checks/R.lean:1: WARN: \ref{thm:x} is refused: a/main.tex and b/main.tex share the target name main, so no \ref{<target>/...} can choose between them; rename one of those roots`)
  assert.doesNotMatch(message, /main\/main/)
  // The qualified form is refused the same way.
  files['checks/R.lean'] = String.raw`-- ---- \ref{main/thm:x} ----`
  const [qualified] = refusalsOf(t, files, 'a/main.tex', ['a/main.tex', 'b/main.tex'])
  assert.match(qualified, /^checks\/R\.lean:1: WARN: \\ref\{main\/thm:x\} is refused: a\/main\.tex and b\/main\.tex share the target name main/)
})

test('a header no target defines: the warning says it reads nothing', t => {
  assert.deepEqual(refusalsOf(t, {
    'main.tex': String.raw`\label{thm:x}`, 'checks/R.lean': String.raw`-- ---- \ref{thm:x} ----
-- ---- \ref{thm:renamed} ----`,
  }, 'main.tex', ['main.tex']), [
    String.raw`checks/R.lean:2: WARN: \ref{thm:renamed} reads nothing: no TeX target of this project (main) defines \label{thm:renamed}`,
  ])
})

test('a header another root defines is that root\'s, not a warning for this one', t => {
  assert.deepEqual(refusalsOf(t, {
    'paperA.tex': String.raw`\label{thm:a}`, 'paperB.tex': String.raw`\label{thm:b}`, 'checks/R.lean': String.raw`-- ---- \ref{thm:b} ----`,
  }, 'paperA.tex', ['paperA.tex', 'paperB.tex']), [])
})

test('a block declaring two theorems: the warning names both', () => {
  const content = [String.raw`-- ---- \ref{thm:x} ----`, 'theorem first : True := trivial', 'theorem second : True := trivial', ''].join('\n')
  const warnings = []
  readingBlocksFor({
    sources: [{ file: 'main.tex', content: String.raw`\begin{theorem}\label{thm:x}A.\end{theorem}` }],
    companions: [{ file: 'checks/R.lean', content }],
    associations: [{ file: 'main.tex', label: 'thm:x', written: 'thm:x', path: 'checks/R.lean' }],
    warnings,
  })
  assert.deepEqual(leanReadingRefusalWarnings(warnings).map(warning => warning.message), [
    String.raw`checks/R.lean:1: WARN: \ref{thm:x} declares 2 theorems (first, second); a Lean check records one theorem per header, so none of them can show as checked`,
  ])
})
