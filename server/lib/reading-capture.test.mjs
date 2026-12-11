import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { paperLeanSections } from './paper-lean.mjs'
import { readingCapture, sectionVersion } from './reading-capture.mjs'

// Skip: "what I'm looking at should be materialized as a file for my
// collaborator." The capture joins what one build wrote. The section here is
// made by the build's own writer (paperLeanSections); the builds are the two
// source states of tests/fixtures/lean-interface-paper (a `sorry`, then none).

const SOURCE_SHA = 'c'.repeat(64)
const lean = {
  before: '-- ---- \\ref{thm:partial} ----\ntheorem partial_claim (n : Nat) : n ≤ n + 1 := by\n  sorry\n',
  after: '-- ---- \\ref{thm:partial} ----\ntheorem partial_claim (n : Nat) : n ≤ n + 1 := by\n  omega\n',
}
const tex = ['\\documentclass{article}', '\\begin{document}', '\\begin{theorem}\\label{thm:partial}', 'Every natural number is at most its successor.', '\\end{theorem}', '\\end{document}', ''].join('\n')
const record = {
  project: 'fixture', revision: '2'.repeat(40), input: '3'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 1,
  rows: [{
    key: 'main\u0000thm:partial', target: 'main', label: 'thm:partial', kind: 'claim', envName: 'Theorem', number: '1', title: null,
    page: 1, body: true, file: 'main.tex', line: 3, endLine: 5, via: 'body', depth: 0, parent: null, cites: [], clip: { page: 1, yTop: 0, yBottom: 10 },
    lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [{
      path: 'checks/main/claims.lean', startLine: 1, endLine: 3, part: null, kind: 'theorem', name: 'partial_claim', qualified: 'Claims.partial_claim',
      declarations: ['partial_claim'], source: lean.after, declaration: { line: 2, text: lean.after.split('\n').slice(1).join('\n').trimEnd() },
      check: { status: 'checked', label: 'thm:partial', name: 'partial_claim', checkedSha256: SOURCE_SHA, currentSha256: SOURCE_SHA,
        checkedRevision: '2'.repeat(40), toolchain: 'leanprover/lean4:v4.36.0', admitted: false, error: null, assumes: [], statement: '∀ n, n ≤ n + 1' },
    }] },
  }],
}

const dir = mkdtempSync(join(tmpdir(), 'reading-capture-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))
const outDir = join(dir, 'output')
mkdirSync(join(outDir, 'main-paper-lean'), { recursive: true })
const [section] = paperLeanSections(record)
writeFileSync(join(outDir, 'main-paper-lean.json'), JSON.stringify(record))
writeFileSync(join(outDir, 'main-paper-lean-sections.json'), JSON.stringify([{ file: 'main-paper-lean/main-p1.md', target: 'main', page: 1 }]))
writeFileSync(join(outDir, 'main-paper-lean/main-p1.md'), section.markdown)
writeFileSync(join(outDir, 'main-source-map.json'), JSON.stringify({ pages: { 1: [{ file: 'main.tex', line: 4, y: 10 }, { file: 'main.tex', line: 3, y: 9 }] }, publication: { sourceRevision: '2'.repeat(40) } }))
const current = sectionVersion(section.markdown)

const builds = {
  ['a'.repeat(40)]: { hash: 'a'.repeat(40), sourceRevision: '1'.repeat(40), input: 'i1', timestamp: 0, files: { 'main.tex': tex, 'checks/main/claims.lean': lean.before } },
  ['b'.repeat(40)]: { hash: 'b'.repeat(40), sourceRevision: '2'.repeat(40), input: 'i2', timestamp: 1000, files: { 'main.tex': tex, 'checks/main/claims.lean': lean.after } },
}
const capture = (extra = {}) => readingCapture({
  name: 'fixture', project: { documentRoots: [{ path: 'main.tex', format: 'svg' }] }, page: 1, outDir,
  resolveBuild: async ref => (ref ? Object.values(builds).find(b => b.hash.startsWith(ref)) : builds['b'.repeat(40)]) || null,
  readBuildFile: async (build, file) => build.files[file] ?? null,
  now: new Date('2026-12-11T00:00:00Z'), ...extra,
})
const shape = v => ({ id: 'shape:col', type: 'html-page', props: { url: `http://host/docs/fixture/main-paper-lean/main-p1.html?v=${v}` } })

test('the capture carries build identity, each block\'s check with record sha against source sha, the served section, the TeX passage and links back', async () => {
  const md = await capture({ shapes: [shape(current)] })
  assert.match(md, /Build: version bbbbbbbbbbbb .*source revision 2{40}, build input i2/)
  assert.match(md, new RegExp(`\\[\`main-paper-lean/main-p1\\.html\` at v=${current}\\]\\(/docs/fixture/main-paper-lean/main-p1\\.html\\?v=${current}\\)`))
  assert.match(md, /canvas holds the column \(shape:col\) at v=\w{12}, the section this build serves/)
  assert.match(md, /Lean: `checks\/main\/claims\.lean:1-3` · theorem Claims\.partial_claim/)
  assert.match(md, /check: \*\*checked\*\* · record sha cccccccccccc = source sha · checked at revision 222222222222 · leanprover\/lean4:v4\.36\.0/)
  assert.match(md, /## The column section as served \(p\. 1, v=\w{12}\)\n\n```text\n[\s\S]*Theorem 1[\s\S]*partial_claim[\s\S]*```/)
  assert.ok(!/<span|<style|<pre/.test(md), 'the section is text, not its markup')
  assert.match(md, /```tex\n {4}3 {2}\\begin\{theorem\}\\label\{thm:partial\}\n {4}4 {2}Every natural number/)
  assert.match(md, /\[p\. 1 in the reader\]\(\/\?project=fixture&page=1\)/)
  assert.match(md, /\[its place in the paper\]\(\/docs\/fixture\/main\.html#L3@main\.tex\)/)
})

test('a canvas holding another section version says so at the top, without claiming the reader\'s bytes', async () => {
  const md = await capture({ shapes: [shape('0123456789ab')] })
  const top = md.slice(0, md.indexOf('## Items'))
  assert.match(top, new RegExp(`\\*\\*Reader's copy differs:\\*\\* the project's canvas holds p\\. 1 at v=0123456789ab, the current build has v=${current}\\.`))
  assert.match(top, /keeps no earlier one/)
})

test('the reader\'s build hash lists what changed on this page since that build', async () => {
  const md = await capture({ version: 'a'.repeat(12) })
  assert.match(md, /\*\*Reader's copy differs:\*\* the reader has p\. 1 from build aaaaaaaaaaaa \(source revision 1{40}\); the current build is bbbbbbbbbbbb/)
  const changes = md.slice(md.indexOf("## What changed since the reader's build"))
  assert.match(changes, /- `checks\/main\/claims\.lean`: changed/)
  assert.match(changes, /- Lean block `checks\/main\/claims\.lean:1-3` \(Claims\.partial_claim\) reads differently at the reader's build\./)
  assert.ok(!changes.includes('`main.tex`'), 'the unchanged TeX file is not listed')
})

test('a record that checked other bytes than the source is shown as differing', async () => {
  const stale = structuredClone(record)
  stale.rows[0].lean.blocks[0].check = { ...stale.rows[0].lean.blocks[0].check, status: 'stale', checkedSha256: 'd'.repeat(64) }
  writeFileSync(join(outDir, 'main-paper-lean.json'), JSON.stringify(stale))
  try {
    assert.match(await capture(), /check: \*\*stale\*\* · record sha dddddddddddd ≠ source sha cccccccccccc/)
  } finally { writeFileSync(join(outDir, 'main-paper-lean.json'), JSON.stringify(record)) }
})

test('a later target\'s page links to the reader\'s page across every target', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reading-capture-targets-'))
  writeFileSync(join(dir, 'main-lookup.json'), JSON.stringify({ lines: { 1: { page: 1 }, 40: { page: 54 } } }))
  writeFileSync(join(dir, 'main-paper-lean-sections.json'), '[]')
  const md = await readingCapture({
    name: 'fixture',
    project: { documentRoots: [{ path: 'main.tex', format: 'svg' }, { path: 'supp.tex', format: 'svg' }], targets: [{ texBase: 'main', mainFile: 'main.tex' }, { texBase: 'supp', mainFile: 'supp.tex' }] },
    page: 80, target: 'supp', outDir: dir,
    resolveBuild: async () => null, readBuildFile: async () => null,
  })
  assert.match(md, /\[p\. 80 of supp \(the reader's p\. 134\) in the reader\]\(\/\?project=fixture&page=134\)/)
})
