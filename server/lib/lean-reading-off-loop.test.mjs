// Opening an old version of a paper reads every Lean file under checks/ and
// looks for the passage each quotation came from. In December 2026 that
// stopped the server for up to 8 seconds. It has a thread of its own now.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { collectReadingBlocks, readingBlocksIn } from './lean-reading.mjs'

function paper(t) {
  const root = mkdtempSync(join(tmpdir(), 'lean-off-loop-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'checks', 'Lib'), { recursive: true })
  const words = i => Array.from({ length: 200 }, (_, j) => ['we', 'bound', 'the', 'error', 'of', 'this', `term${(i * j) % 17}`][j % 7]).join(' ')
  writeFileSync(join(root, 'main.tex'), `\\documentclass{article}\\begin{document}\n${Array.from({ length: 12 }, (_, i) => `\\begin{lemma}\\label{l${i}}\n${words(i)} ${words(i + 3)}\n\\end{lemma}`).join('\n')}\n\\end{document}\n`)
  for (let i = 0; i < 12; i++) writeFileSync(join(root, 'checks', `L${i}.lean`), `import Lib.M${i}\n\n-- ----- \\ref{l${i}} statement -----\n-- > ${words(i + 1)} rewritten\ntheorem l${i} : True := trivial\n`)
  for (let i = 0; i < 400; i++) writeFileSync(join(root, 'checks', 'Lib', `M${i}.lean`), `import Lib.M${i + 1}\ntheorem m${i} : True := trivial\n${'-- a remark\n'.repeat(200)}`)
  return root
}
const accepted = async paths => new Set(paths)

test('reading the Lean beside a paper does not stop the server, and answers the same', async t => {
  const root = paper(t), refusals = [], inline = []
  let last = performance.now(), gap = 0
  const tick = () => { const now = performance.now(); gap = Math.max(gap, now - last); last = now }
  const timer = setInterval(tick, 5)
  const blocks = await collectReadingBlocks(root, 'main.tex', ['main.tex'], accepted, refusals)
  clearInterval(timer); tick()
  const before = performance.now(), same = await readingBlocksIn(root, 'main.tex', ['main.tex'], accepted, inline), took = performance.now() - before
  assert.equal(blocks.length, 12)
  assert.deepEqual([blocks, refusals], [same, inline])
  assert.ok(gap < Math.max(60, took / 2), `the loop stopped for ${Math.round(gap)} ms; the work takes ${Math.round(took)} ms`)
})

test('what goes wrong while asking what was accepted reaches the caller', async t => {
  await assert.rejects(collectReadingBlocks(paper(t), 'main.tex', ['main.tex'], async () => { throw new Error('no such revision') }), /no such revision/)
})
