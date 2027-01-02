import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { citedLabels, paperLeanCorrespondence, restatedPairs } from './paper-lean-correspondence.mjs'

const files = {
  'paper/main.tex': String.raw`\documentclass{article}
\externaldocument[sup:]{supplement}
\begin{document}
\input{sections/model}
\section{Results}
\begin{theorem}[Representation]\label{thm:main}
Suppose Assumptions~\ref{as:a}--\ref{as:c} and the conditions of Appendix~\ref{app:conds} hold. Then $X = Y$.
\end{theorem}
\begin{proof}
By Lemma~\ref{lem:local}.
\end{proof}
\begin{lemma}\label{lem:local}
A local fact.
\end{lemma}
\appendix
\section{Conditions}\label{app:conds}
This section refers to Theorem~\ref{thm:main} in passing.
\begin{assumption}\label{as:d}
A fourth condition.
\end{assumption}
\begin{lemma}\label{lem:appendix-only}
Nobody in the body needs this.
\end{lemma}
\end{document}
`,
  'paper/sections/model.tex': String.raw`\section{Model}
\begin{assumption}\label{as:a}
First.
\end{assumption}
\begin{assumption}\label{as:b}
Second.
\end{assumption}
% \begin{assumption}\label{as:commented} Not real. \end{assumption}
\begin{assumption}\label{as:c}
Third.
\end{assumption}
`,
  'paper/supplement.tex': String.raw`\documentclass{article}
\externaldocument[main:]{main}
\begin{document}
\begin{proof}[Proof of Theorem~\ref{main:thm:main}]
By Proposition~\ref{prop:engine}.
\end{proof}
\begin{proposition}\label{prop:engine}
The engine.
\end{proposition}
\end{document}
`,
}
const read = file => files[file] ?? null

const theoremMap = {
  'thm:main': { envName: 'Theorem', number: '3.1', page: 5, title: 'Representation' },
  'lem:local': { envName: 'Lemma', number: '3.2', page: 5 },
  'as:a': { envName: 'Assumption', number: '2.1', page: 2 },
  'as:b': { envName: 'Assumption', number: '2.2', page: 2 },
  'as:c': { envName: 'Assumption', number: '2.3', page: 3 },
  'as:d': { envName: 'Assumption', number: 'A.1', page: 9 },
  'app:conds': { number: 'A', page: 9 },
  'lem:appendix-only': { envName: 'Lemma', number: 'A.2', page: 9 },
}

const lean = `import Mathlib

/-- A published result taken as a hypothesis. -/
def Selection : Prop := ∀ n : ℕ, 0 ≤ n

-- ---- \\ref{as:b} ----
-- > Second.
structure Second : Prop where
  pos : 0 < 1  -- as:b(a)
  wiring : True  -- Lean convention (not printed)

-- ---- \\ref{thm:main} hypotheses ----
-- > Suppose
structure Conditions : Prop where
  fourth : True  -- as:d: the fourth condition

-- ---- \\ref{thm:main} ----
-- > Then $X = Y$.
theorem main (h : Conditions) (s : Second) (sel : Selection) : True := trivial

-- ---- \\ref{lem:local} ----
-- > A local fact.
structure LocalFact : Prop where
  holds : True
`
const companion = { file: 'checks/Main.lean', content: lean }
const sha = createHash('sha256').update(lean).digest('hex')
const record = JSON.stringify({ version: 1, toolchain: 'leanprover/lean4:v4.36.0', file: companion.file, sha256: sha, ok: true, checkedAt: '2026-12-01T00:00:00Z',
  endpoints: [{ label: 'thm:main', name: 'main', statement: 'Conditions → Second → Selection → True', axioms: ['propext'], sorry: false }] })

const run = () => paperLeanCorrespondence({
  targets: [
    { target: 'main', root: 'paper/main.tex', read, theoremMap, body: true },
    { target: 'supplement', root: 'paper/supplement.tex', read, theoremMap: {} },
  ],
  companions: [companion], records: new Map([[companion.file, record]]),
})
const at = (rows, label) => rows.find(row => !row.repeat && row.label === label)

test('a cited range of assumptions includes every assumption between its ends', () => {
  assert.deepEqual(citedLabels(String.raw`Assumptions~\ref{as:a}--\ref{as:c} and~\ref{app:x}`), [{ from: 'as:a', to: 'as:c' }, { label: 'app:x' }])
  const rows = run().rows
  const cited = rows.filter(row => row.parent === 'main\u0000thm:main' && row.via === 'statement').map(row => row.label)
  assert.deepEqual(cited.slice(0, 3), ['as:a', 'as:b', 'as:c'])
  assert.equal(at(rows, 'as:commented'), undefined)
})

test('body results come first; appendix items nobody reaches come after them', () => {
  const { rows, reached } = run()
  assert.equal(rows[0].label, 'thm:main')
  assert.equal(rows[0].via, 'body')
  const unreached = rows.slice(reached).map(row => row.label)
  assert.ok(unreached.includes('lem:appendix-only'))
  assert.ok(!rows.slice(0, reached).some(row => row.label === 'lem:appendix-only'))
})

test('a cited appendix section contributes its assumptions, not what its prose cites', () => {
  const rows = run().rows
  const section = at(rows, 'app:conds')
  assert.equal(section.kind, 'section')
  const members = rows.filter(row => row.parent === section.key)
  assert.deepEqual(members.map(row => [row.label, row.via]), [['as:d', 'section']])
})

test('proof dependencies are marked, including a proof in another document that names the result', () => {
  const rows = run().rows
  const byProof = rows.filter(row => row.parent === 'main\u0000thm:main' && row.via === 'proof').map(row => row.key.split('\u0000')[1])
  assert.deepEqual(byProof.sort(), ['lem:local', 'prop:engine'])
  assert.equal(at(rows, 'lem:local').via, 'body', 'a result of the body has its own place, also when an earlier proof cites it')
})

test('pairing is kind to kind and a gap is named, not filled', () => {
  const rows = run().rows
  assert.equal(at(rows, 'thm:main').lean.pairing, 'paired')
  assert.equal(at(rows, 'thm:main').lean.blocks.find(b => b.kind === 'theorem').check.status, 'checked')
  assert.equal(at(rows, 'as:b').lean.pairing, 'paired')
  assert.deepEqual(at(rows, 'as:b').lean.fields.map(f => [f.structure, f.field, f.part]), [['Second', 'pos', 'a']])
  assert.equal(at(rows, 'as:d').lean.pairing, 'fields')
  assert.equal(at(rows, 'as:a').lean.pairing, 'none')
  assert.equal(at(rows, 'lem:local').lean.pairing, 'kind-mismatch')
})

test('a reading edition sharing the same label attaches bare headers only to the defining paper', () => {
  const pair = (edition, content = lean) => {
    const lookup = file => file === 'paper/reading.tex' ? edition : read(file)
    const { rows } = paperLeanCorrespondence({
      targets: [
        { target: 'reading', root: 'paper/reading.tex', read: lookup, body: true },
        { target: 'main', root: 'paper/main.tex', read: lookup, theoremMap },
      ],
      companions: [{ ...companion, content }], records: new Map([[companion.file, record]]),
    })
    return (target, label) => rows.find(row => row.target === target && row.label === label).lean
  }
  const wrapper = '\\input{main}'
  const shared = pair(wrapper)
  assert.equal(shared('main', 'thm:main').blocks.find(block => block.kind === 'theorem')?.check?.status, 'checked')
  assert.equal(shared('reading', 'thm:main').pairing, 'none')
  // A section included by both roots has no document root of its own.
  assert.equal(shared('main', 'as:b').pairing, 'none')
  assert.equal(shared('reading', 'as:b').pairing, 'none')

  const qualified = pair(wrapper, lean.replaceAll('\\ref{thm:main}', '\\ref{reading/thm:main}'))
  assert.equal(qualified('reading', 'thm:main').pairing, 'paired')
  assert.equal(qualified('main', 'thm:main').pairing, 'none')

  // Even identical text in two independent files gives two definitions.
  const distinct = pair(files['paper/main.tex'])
  assert.equal(distinct('main', 'thm:main').pairing, 'none')
  assert.equal(distinct('reading', 'thm:main').pairing, 'none')
})

test('a hypothesis Lean takes that no paper label heads is listed as assumed in Lean', () => {
  const main = at(run().rows, 'thm:main')
  assert.deepEqual(main.lean.leanOnly.map(item => [item.name, item.role]), [['Selection', 'hypothesis']])
  assert.match(main.lean.leanOnly[0].doc, /published result/)
  const second = at(run().rows, 'as:b')
  assert.deepEqual(second.lean.hiddenFields.map(f => f.field), ['wiring'])
})

test('a hypothesis whose docstring calls it a Lean convention is a convention, not an unproved assumption', () => {
  const marked = { ...companion, content: companion.content.replace('/-- A published result taken as a hypothesis. -/', '/-- Lean convention (not printed): how rows are indexed. -/') }
  const rows = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }, { target: 'supplement', root: 'paper/supplement.tex', read, theoremMap: {} }],
    companions: [marked], records: new Map([[marked.file, record]]),
  }).rows
  assert.deepEqual(at(rows, 'thm:main').lean.leanOnly.map(item => [item.name, item.role]), [['Selection', 'convention']])
})

test('a stale record is reported as stale, not checked', () => {
  const rows = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }],
    companions: [{ ...companion, content: lean + '\n' }], records: new Map([[companion.file, record]]),
  }).rows
  assert.equal(at(rows, 'thm:main').lean.blocks.find(b => b.kind === 'theorem').check.status, 'stale')
})

test('borrowed hypotheses after a /-! section divider and parenthesized premises surface as leanOnly, while paper-labelled bundles and return-type conclusions do not', () => {
  const borrowedLean = `import Mathlib

-- ---- \\ref{as:b} ----
-- > Second.
structure Second : Prop where
  pos : 0 < 1

/-! ## Borrowed results -/

/-- Published selection theorem. -/
def MeasurableSelection (p : ℕ → ℕ) : Prop := ∀ n, 0 ≤ p n

/-- Published VC dimension bound. -/
def HalfspaceVC (p : ℕ → ℕ) : Prop := ∀ n, 0 ≤ p n

/-- Bundle of app:conds conditions. -/
structure CondsBundle : Prop where
  ok : True

/-- Return-type conclusion structure. -/
structure MainConclusions.{u} : Prop where
  done : True

-- ---- \\ref{thm:main} ----
-- > Then $X = Y$.
theorem main (b : CondsBundle) (s : Second) : MainConclusions := ⟨trivial⟩
`
  const comp = { file: 'checks/Borrowed.lean', content: borrowedLean }
  const bSha = createHash('sha256').update(borrowedLean).digest('hex')
  const bRec = JSON.stringify({
    version: 1,
    toolchain: 'leanprover/lean4:v4.36.0',
    file: comp.file,
    sha256: bSha,
    ok: true,
    checkedAt: '2026-12-01T00:00:00Z',
    endpoints: [{
      label: 'thm:main',
      name: 'Demo.Checks.main',
      statement: '∀ (b : Demo.Checks.CondsBundle), (Demo.Checks.MeasurableSelection fun n => n + 1) → (Demo.Checks.HalfspaceVC fun n => n + 1) → Demo.Checks.MainConclusions',
      axioms: ['propext'],
      sorry: false,
    }],
  })
  const rows = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }],
    companions: [comp],
    records: new Map([[comp.file, bRec]]),
  }).rows
  const main = at(rows, 'thm:main')
  assert.deepEqual(
    main.lean.leanOnly.map(item => [item.name, item.role]),
    [['MeasurableSelection', 'hypothesis'], ['HalfspaceVC', 'hypothesis']],
  )
})

test('indented field ref headers inside a structure do not truncate its fields or declaration text', () => {
  const indentedLean = `import Mathlib

-- ---- \\ref{as:b} ----
-- > Second.
structure FullRow where
  a : ℕ
  -- ---- \\ref{as:b} (b) ----
  -- > Second.
  b : ℕ
  c : ℕ
`
  const rows = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }],
    companions: [{ file: 'checks/Indented.lean', content: indentedLean }],
  }).rows
  const second = at(rows, 'as:b')
  const struct = second.lean.blocks.find(b => b.kind === 'structure')
  assert.deepEqual(struct.fields.map(f => f.name), ['a', 'b', 'c'])
  assert.match(struct.declaration.text, /c : ℕ/)
})

test('structures with their own inner ref headers do not inherit an earlier structure trailing indented header, and repeated tags on one field deduplicate', () => {
  const twoStructs = `import Mathlib

-- ---- \\ref{as:a} ----
-- > First.
structure FirstRow where
  -- ---- \\ref{as:b} ----
  -- > Second.
  x : ℕ  -- as:a
         -- as:a (c)

structure ThirdRow where
  -- ---- \\ref{as:c} ----
  -- > Third.
  z : ℕ
`
  const rows = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }],
    companions: [{ file: 'checks/TwoStructs.lean', content: twoStructs }],
  }).rows
  assert.ok(!at(rows, 'as:b').lean.blocks.some(b => b.name === 'ThirdRow'), 'ThirdRow should not leak onto as:b')
  assert.ok(at(rows, 'as:c').lean.blocks.some(b => b.name === 'ThirdRow'), 'ThirdRow should belong to its own inner ref as:c')
  assert.deepEqual(at(rows, 'as:a').lean.fields.map(f => [f.structure, f.field, f.part]), [['FirstRow', 'x', 'c']])
})

test('a field tag qualified by its TeX target names that target\'s label', () => {
  const content = `structure Engine : Prop where
  fast : True  -- supplement/prop:engine (b)
  slow : True  -- elsewhere/prop:engine
`
  const rows = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }, { target: 'supplement', root: 'paper/supplement.tex', read, theoremMap: {} }],
    companions: [{ file: 'checks/Engine.lean', content }],
  }).rows
  const engine = rows.find(r => !r.repeat && r.label === 'prop:engine')
  // A prefix that names no target resolves nothing.
  assert.deepEqual(engine.lean.fields.map(f => [f.structure, f.field, f.part]), [['Engine', 'fast', 'b']])
})

test('an environment the paper declares itself is the range of the theorem the map says it holds', async () => {
  const { paperItems } = await import('./paper-lean-correspondence.mjs')
  const filler = 'Prose that keeps the next label well away from any heading. '.repeat(6)
  const tex = String.raw`\documentclass{article}
\newtheorem{theoremprime}{Theorem}
\newtheorem{setting}{Setting}
\begin{document}
\section{Results}
${filler}
\begin{theoremprime}[Typicality]
\label{theorem:prime}
A statement under \ref{setting:panel}.
\end{theoremprime}
\begin{setting}[Panel model]
\label{setting:panel}
The panel has a fixed design.
\end{setting}
${filler}
\label{orphan}
\end{document}
`
  const theoremMap = {
    'theorem:prime': { label: 'theorem:prime', envName: 'Theorem', number: "1'" },
    'setting:panel': { label: 'setting:panel', envName: 'Setting', number: '1' },
    orphan: { label: 'orphan', envName: 'Theorem', number: '2' },
  }
  const read = path => path === 'paper.tex' ? tex : null
  const target = { target: 'paper', root: 'paper.tex', read, theoremMap, body: true }
  const scanned = paperItems(target)
  const prime = scanned.items.find(item => item.label === 'theorem:prime')
  assert.equal(prime?.kind, 'claim')
  assert.equal(prime.environment, 'theoremprime')
  assert.ok(tex.slice(prime.range.start, prime.range.end).startsWith('\\begin{theoremprime}'))
  // A label with no environment or heading to draw a range from is left out
  // and named; the correspondence for everything else still completes.
  assert.deepEqual(scanned.skipped, ['orphan'])
  const { rows, skipped } = paperLeanCorrespondence({ targets: [target], companions: [{
    file: 'checks/Panel.lean',
    content: '-- ---- \\ref{setting:panel} ----\nstructure Panel where\n  design : Nat',
  }] })
  assert.deepEqual(skipped, ['paper:orphan'])
  const setting = rows.find(row => row.label === 'setting:panel')
  assert.equal(setting?.kind, 'assumption')
  assert.equal(setting?.via, 'statement')
  assert.equal(setting?.lean.blocks[0]?.name, 'Panel')
})

test('edges: what Lean says a statement uses is compared with what the paper cites', () => {
  const withUses = (uses, content = lean) => paperLeanCorrespondence({
    targets: [
      { target: 'main', root: 'paper/main.tex', read, theoremMap, body: true },
      { target: 'supplement', root: 'paper/supplement.tex', read, theoremMap: {} },
    ],
    companions: [{ ...companion, content }],
    records: new Map([[companion.file, JSON.stringify({ ...JSON.parse(record), ...(uses ? { uses: { assumed: true, ...uses } } : {}) })]]),
  }).rows
  // No uses in the record: not measured, never a match.
  assert.deepEqual(at(withUses(null), 'thm:main').lean.edges, { measured: false })
  const edges = at(withUses({ edges: { main: ['Conditions', 'Second', 'Selection'], Conditions: [], Second: [], Selection: [] }, truncated: false }), 'thm:main').lean.edges
  // as:b is mapped and used; as:d is a field of Conditions and a member of
  // the cited section; as:a, as:c and the section itself map to nothing.
  assert.deepEqual(edges.agree.sort(), ['main\u0000as:b', 'main\u0000as:d'])
  assert.deepEqual(edges.paperOnly, [])
  assert.deepEqual(edges.leanOnly, [])
  assert.deepEqual(edges.unmapped.sort(), ['main\u0000app:conds', 'main\u0000as:a', 'main\u0000as:c'])
  // Lean's statement not using Second: the paper cites as:b, Lean does not.
  const dropped = at(withUses({ edges: { main: ['Conditions'], Conditions: [] } }), 'thm:main').lean.edges
  assert.deepEqual(dropped.paperOnly, ['main\u0000as:b'])
  // Lean reaching lem:local through an unmapped helper: an edge the paper's statement does not have.
  const extra = at(withUses({ edges: { main: ['Conditions', 'Second', 'Helper'], Conditions: [], Second: [], Helper: ['LocalFact'], LocalFact: [] } }), 'thm:main').lean.edges
  assert.deepEqual(extra.leanOnly, ['main\u0000lem:local'])
  // A record of other bytes than the companion holds says nothing about edges.
  assert.deepEqual(at(withUses({ edges: { main: [] } }, lean + '\n-- edited\n'), 'thm:main').lean.edges, { measured: false })
  // A cited item Lean's statement concludes rather than assumes is told apart
  // from one it drops.
  const provided = at(withUses({ edges: { main: ['Conditions'], Conditions: [] }, conclusions: { main: ['Second'] } }), 'thm:main').lean.edges
  assert.deepEqual(provided.paperOnly, [])
  assert.deepEqual(provided.concluded, ['main\u0000as:b'])
  // The theorem's block explains a difference: it is told with its reason.
  const why = lean.replace('theorem main', '-- differs: as:b — Lean is more general and does not need it\ntheorem main')
  const whyRows = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }, { target: 'supplement', root: 'paper/supplement.tex', read, theoremMap: {} }],
    companions: [{ ...companion, content: why }],
    records: new Map([[companion.file, JSON.stringify({ ...JSON.parse(record), sha256: createHash('sha256').update(why).digest('hex'), uses: { assumed: true, edges: { main: ['Conditions'], Conditions: [] } } })]]),
  }).rows
  assert.deepEqual(at(whyRows, 'thm:main').lean.edges.paperOnly, [])
  assert.deepEqual(at(whyRows, 'thm:main').lean.edges.explained, { 'main\u0000as:b': 'Lean is more general and does not need it' })
  // A cited item nothing in Lean maps can be explained too.
  const unmappedWhy = why.replace('theorem main', '-- differs: as:a — follows from what the statement takes\ntheorem main')
  const unmappedEdges = at(paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }, { target: 'supplement', root: 'paper/supplement.tex', read, theoremMap: {} }],
    companions: [{ ...companion, content: unmappedWhy }],
    records: new Map([[companion.file, JSON.stringify({ ...JSON.parse(record), sha256: createHash('sha256').update(unmappedWhy).digest('hex'), uses: { assumed: true, edges: { main: ['Conditions'], Conditions: [] } } })]]),
  }).rows, 'thm:main').lean.edges
  assert.equal(unmappedEdges.explained['main\u0000as:a'], 'follows from what the statement takes')
  assert.ok(!unmappedEdges.unmapped.includes('main\u0000as:a'))
  // A record that does not split what a statement assumes from what it
  // concludes measures nothing.
  assert.deepEqual(at(withUses({ assumed: undefined, edges: { main: ['Conditions', 'Second'], Conditions: [], Second: [] } }), 'thm:main').lean.edges, { measured: false })
  // A statement using the proofs' original of a declaration the reader restates
  // uses what the restatement's header maps, when a companion has Lean check the
  // restatement; without that check, it does not.
  const viaOriginal = { edges: { main: ['Conditions', 'Proofs.Second'], Conditions: [], 'Proofs.Second': [] } }
  assert.deepEqual(at(withUses(viaOriginal), 'thm:main').lean.edges.paperOnly, ['main\u0000as:b'])
  const audited = lean + '\nexample : @Second = @Proofs.Second := rfl\n'
  const auditedRows = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }, { target: 'supplement', root: 'paper/supplement.tex', read, theoremMap: {} }],
    companions: [{ ...companion, content: audited }],
    records: new Map([[companion.file, JSON.stringify({ ...JSON.parse(record), sha256: createHash('sha256').update(audited).digest('hex'), uses: { assumed: true, ...viaOriginal } })]]),
  }).rows
  assert.deepEqual(at(auditedRows, 'thm:main').lean.edges.paperOnly, [])
  assert.ok(at(auditedRows, 'thm:main').lean.edges.agree.includes('main\u0000as:b'))
  // A restatement named `X.Restated.y` stands for the proofs' `X.y`.
  const named = lean.replace('structure Second', 'namespace Restated\nstructure Second').replace('wiring : True  -- Lean convention (not printed)\n', 'wiring : True  -- Lean convention (not printed)\nend Restated\n')
  assert.notEqual(named, lean)
  const namedRows = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }, { target: 'supplement', root: 'paper/supplement.tex', read, theoremMap: {} }],
    companions: [{ ...companion, content: named }],
    records: new Map([[companion.file, JSON.stringify({ ...JSON.parse(record), sha256: createHash('sha256').update(named).digest('hex'), uses: { assumed: true, edges: { main: ['Conditions', 'Second'], Conditions: [], Second: [] } } })]]),
  }).rows
  assert.ok(at(namedRows, 'thm:main').lean.edges.agree.includes('main\u0000as:b'))
})

test('restatements a companion has Lean check', () => {
  assert.deepEqual(restatedPairs('#restates A.Restated.C A.C\n#restates_inductive R.I I\n-- #restates X Y\nexample : @P.Restated.f = @P.f := rfl\n'),
    [{ copy: 'A.Restated.C', original: 'A.C' }, { copy: 'R.I', original: 'I' }, { copy: 'P.Restated.f', original: 'P.f' }])
})

test('a cited theorem brings what its statement cites, noted as via it; a cited remark is an item', () => {
  const tex = String.raw`\documentclass{article}
\begin{document}
\begin{assumption}\label{as:x} X. \end{assumption}
\begin{assumption}\label{as:y} Y. \end{assumption}
\begin{remark}\label{rem:conv} Write $a \ll b$ for a convention. \end{remark}
\begin{theorem}\label{thm:a} Under Assumptions~\ref{as:x} and~\ref{as:y}, A. \end{theorem}
\begin{theorem}\label{thm:b} Under the conditions of Theorem~\ref{thm:a}, with $\ll$ as in Remark~\ref{rem:conv}, B. \end{theorem}
\end{document}`
  const content = `-- ---- \\ref{as:x} ----
structure X : Prop where
  holds : True

-- ---- \\ref{as:y} ----
structure Y : Prop where
  holds : True

-- ---- \\ref{rem:conv} ----
def Conv : Prop := True

-- ---- \\ref{thm:b} ----
theorem b (x : X) (c : Conv) : True := trivial
`
  const file = 'checks/B.lean'
  const record = JSON.stringify({ version: 1, toolchain: 'leanprover/lean4:v4.36.0', file, sha256: createHash('sha256').update(content).digest('hex'), ok: true, checkedAt: '2026-12-01T00:00:00Z',
    endpoints: [{ label: 'thm:b', name: 'b', statement: 'X → Conv → True', axioms: [], sorry: false }],
    uses: { assumed: true, edges: { b: ['X', 'Conv'], X: [], Conv: [] }, conclusions: { b: [] } } })
  const rows = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'main.tex', read: f => f === 'main.tex' ? tex : null, theoremMap: {}, body: true }],
    companions: [{ file, content }],
    records: new Map([[file, record]]),
  }).rows
  const b = rows.find(r => !r.repeat && r.label === 'thm:b')
  assert.equal(rows.find(r => !r.repeat && r.label === 'rem:conv')?.kind, 'remark')
  const edges = b.lean.edges
  // as:x comes through thm:a and Lean assumes it; as:y comes through thm:a and
  // Lean does not: quiet, never a difference; the remark is cited and assumed.
  assert.deepEqual(edges.agree.map(k => k.split('\u0000')[1]).sort(), ['as:x', 'rem:conv'])
  assert.deepEqual(edges.viaUnused.map(k => k.split('\u0000')[1]), ['as:y'])
  assert.deepEqual(edges.paperOnly, [])
  assert.deepEqual(edges.leanOnly, [])
  assert.equal(edges.via['main\u0000as:x'], 'main\u0000thm:a')
  // A cited assumption brings what it says holds, as a cited theorem does.
  const viaAssumption = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'main.tex', read: f => f === 'main.tex' ? tex.replace('\\label{as:y} Y.', '\\label{as:y} Assumption~\\ref{as:x} holds, and Y.').replace('Under the conditions of Theorem~\\ref{thm:a}', 'Under Assumption~\\ref{as:y}') : null, theoremMap: {}, body: true }],
    companions: [{ file, content }],
    records: new Map([[file, record]]),
  }).rows.find(r => !r.repeat && r.label === 'thm:b').lean.edges
  assert.equal(viaAssumption.via['main\u0000as:x'], 'main\u0000as:y')
  assert.ok(viaAssumption.agree.includes('main\u0000as:x'))
})

// A claim stated as a proposition-valued def and proved by a named theorem
// is checked by lean-check through that theorem (lean-check-record.mjs). The
// correspondence read the def as a mismatched kind and the column showed no
// Lean for the claim (Corollaries 3.3 and 3.4, 2026-12-09).
test('a def with a `-- proved by:` line is the claim it states, checked through its theorem', () => {
  const content = lean.replace(`-- ---- \\ref{thm:main} ----
-- > Then $X = Y$.
theorem main (h : Conditions) (s : Second) (sel : Selection) : True := trivial`, `theorem mainProof (h : Conditions) (s : Second) (sel : Selection) : True := trivial

-- ---- \\ref{thm:main} ----
-- > Then $X = Y$.
-- proved by: mainProof
def Main : Prop := Conditions → Second → Selection → True`)
  const file = { file: 'checks/Main.lean', content }
  const sha256 = createHash('sha256').update(content).digest('hex')
  const checked = JSON.stringify({ version: 1, toolchain: 'leanprover/lean4:v4.36.0', file: file.file, sha256, ok: true, checkedAt: '2026-12-01T00:00:00Z',
    endpoints: [{ label: 'thm:main', name: 'Main', provedBy: 'mainProof', statement: 'Conditions → Second → Selection → True', axioms: ['propext'], sorry: false }] })
  const { rows } = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }],
    companions: [file], records: new Map([[file.file, checked]]),
  })
  const main = at(rows, 'thm:main')
  assert.equal(main.lean.pairing, 'paired')
  const block = main.lean.blocks.find(b => b.name === 'Main')
  assert.equal(block.kind, 'theorem')
  assert.equal(block.provedBy, true)
  assert.equal(block.check.status, 'checked')
  assert.equal(block.check.provedBy, 'mainProof')
})

// A `-- >` quote introduces the field after it. Read as the previous field's
// comment continuing, it put Assumption 2.2(b)'s quote under the convention
// `measurableη` in "Lean conventions not printed in paper" (2026-12-09).
test("a paper quote between fields belongs to the next field, not the previous field's comment", async () => {
  const { structureFields } = await import('./paper-lean-correspondence.mjs')
  const content = [
    'structure DGP where',
    '  measurableη : Measurable η  -- Lean convention (not printed)',
    '  -- > (b) $D_i \\independent Y_i(0) \\mid \\G_i$; and',
    '  ind : True',
    '    -- continued explanation of ind',
  ].join('\n')
  const [conv, ind] = structureFields(content, { line: 1, endLine: 5 })
  assert.equal(conv.comment, 'Lean convention (not printed)')
  assert.equal(conv.leanOnly, true)
  assert.equal(ind.name, 'ind')
  assert.match(ind.comment, /continued explanation/)
})

// Assumption 2.2's block states part (a) as a def before the structure for
// (b) and (c); its conventions were listed under the def (`sampleLaw.
// measurableD`) rather than the structure that declares them.
test('a Lean convention is listed under the structure that declares it, not the block\'s first declaration', () => {
  const content = lean.replace('-- ---- \\ref{as:b} ----\n-- > Second.\nstructure Second', '-- ---- \\ref{as:b} ----\n-- > Second.\ndef partA : Prop := True\n\nstructure Second')
  const { rows } = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }],
    companions: [{ file: 'checks/Main.lean', content }], records: new Map(),
  })
  assert.deepEqual(at(rows, 'as:b').lean.hiddenFields.map(f => `${f.structure}.${f.field}`), ['Second.wiring'])
})

test("a statement reaches what its notation stands for, and one definition's body further", () => {
  const withNotation = lean
    .replace('def Selection : Prop := ∀ n : ℕ, 0 ≤ n\n', `def Selection : Prop := ∀ n : ℕ, 0 ≤ n

local notation "τ̂" => estimate 0

def estimate (n : ℕ) : ℕ := appendixThing n

-- ---- \\ref{lem:appendix-only} ----
-- > Nobody in the body needs this.
def appendixThing (n : ℕ) : ℕ := n
`)
    .replace('theorem main (h : Conditions) (s : Second) (sel : Selection) : True := trivial', 'theorem main (h : Conditions) (s : Second) (sel : Selection) : τ̂ = τ̂ := rfl')
  const marked = { ...companion, content: withNotation }
  const run2 = content => paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }, { target: 'supplement', root: 'paper/supplement.tex', read, theoremMap: {} }],
    companions: [{ ...companion, content }], records: new Map([[companion.file, record]]),
  })
  const reachedVia = (result, label) => {
    const index = result.rows.findIndex(row => !row.repeat && row.label === label)
    return index >= 0 && index < result.reached ? [result.rows[index].via, result.rows[index].parent] : null
  }
  assert.deepEqual(reachedVia(run2(marked.content), 'lem:appendix-only'), ['lean', 'main\u0000thm:main'])
  // Without the notation in the statement, nothing reaches it.
  assert.equal(reachedVia(run2(withNotation.replace(': τ̂ = τ̂ := rfl', ': True := trivial')), 'lem:appendix-only'), null)
})

test("a name Lean's own split puts among the conclusions is not listed as assumed", () => {
  const split = (assumed) => JSON.stringify({ ...JSON.parse(record), uses: { assumed: true, truncated: false, edges: { main: assumed }, conclusions: { main: [] } } })
  const rows = uses => paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }, { target: 'supplement', root: 'paper/supplement.tex', read, theoremMap: {} }],
    companions: [companion], records: new Map([[companion.file, split(uses)]]),
  }).rows
  const listed = uses => at(rows(uses), 'thm:main').lean.leanOnly.map(item => item.name)
  assert.deepEqual(listed(['Conditions', 'Second', 'Selection']), ['Selection'])
  assert.deepEqual(listed(['Conditions', 'Second']), [])
})

test('a declaration whose docstring names a paper assumption carries it into the edges; a result named in passing does not', () => {
  const run3 = docstring => {
    const content = lean.replace('/-- A published result taken as a hypothesis. -/', docstring)
    const withUses = JSON.stringify({ ...JSON.parse(record), sha256: createHash('sha256').update(content).digest('hex'),
      uses: { assumed: true, truncated: false, edges: { main: ['Selection'] }, conclusions: { main: [] } } })
    return at(paperLeanCorrespondence({
      targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }, { target: 'supplement', root: 'paper/supplement.tex', read, theoremMap: {} }],
      companions: [{ ...companion, content }], records: new Map([[companion.file, withUses]]),
    }).rows, 'thm:main').lean.edges
  }
  assert.ok(run3('/-- Assumption 2.1 (as:a), as printed. -/').agree.includes('main\u0000as:a'))
  assert.ok(!run3('/-- Used in the proof of Lemma 3.2 (lem:local). -/').leanOnly.includes('main\u0000lem:local'))
})

test('an author pairs a declaration with a printed place by `-- printed at:`, and a `-- printed:` quote pairs nothing', async () => {
  const { printedAtAbove } = await import('./paper-lean-correspondence.mjs')
  const lines = [
    'def unrelated : Nat := 0',
    '-- printed: \\finvar \;:=\; \\frac{1}{\\bar\\pi}',
    '-- printed at: \\ref{eq:variance}',
    '-- printed at: revision/sections/estimator.tex:812',
    '-- printed at: the display on p. 50',
    'noncomputable def samplingVariance := 1',
  ]
  assert.deepEqual(printedAtAbove(lines, 6).printedAt, [
    { ref: 'eq:variance', line: 3 },
    { file: 'revision/sections/estimator.tex', sourceLine: 812, line: 4 },
    { unread: 'the display on p. 50', line: 5 },
  ])
  // Only the comments directly above: a code line ends them.
  assert.deepEqual(printedAtAbove(lines, 1), {})
  assert.deepEqual(printedAtAbove(['-- printed: x = y', 'def f := 1'], 2), {})
})

test("each Prop declaration in an assumption's block is that assumption, not only the block's first", () => {
  // as:b's block declares its two cases; the statement uses only the second.
  const twoCases = lean.replace('  wiring : True  -- Lean convention (not printed)\n', '  wiring : True  -- Lean convention (not printed)\n/-- The second case. -/\nstructure SecondGrowing : Prop where\n  big : True\n')
  assert.notEqual(twoCases, lean)
  const rows = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read, theoremMap, body: true }, { target: 'supplement', root: 'paper/supplement.tex', read, theoremMap: {} }],
    companions: [{ ...companion, content: twoCases }],
    records: new Map([[companion.file, JSON.stringify({ ...JSON.parse(record), sha256: createHash('sha256').update(twoCases).digest('hex'), uses: { assumed: true, edges: { main: ['Conditions', 'SecondGrowing'], Conditions: [], SecondGrowing: [] } } })]]),
  }).rows
  const edges = at(rows, 'thm:main').lean.edges
  assert.ok(edges.agree.includes('main\u0000as:b'), JSON.stringify(edges))
  assert.deepEqual(edges.paperOnly, [])
})

test('a hypothesis whose printed words the Lean quotes is no warning, and everything the paper does not say still is', () => {
  const tex = String.raw`Every name is in capitals.
\documentclass{article}
We take every weight to be rational.
\newcommand{\startlemma}{\begin{quote}}
\begin{document}
The draws $X_1, X_2, \ldots$ are independent and
identically distributed.
\begin{lemma}\label{lem:small}
If $\mathcal{F}$ is a small class with a bounded range, $X = Y$.
\end{lemma}
\begin{proof} Suppose that the law is discrete. \end{proof}
\begin{lemma}\label{lem:other} Let the class be countable. Then $Y = Z$. \end{lemma}
\begin{quote} An aside. \end{quote}
\input{supplement}
\end{document}
`
  const supplement = String.raw`\documentclass{article}
A preamble remark.
\begin{document}
Ties are broken at random.
\ifdefined\inside
\expandafter\endinput
\fi
\end{document}
`
  const block = (...said) => String.raw`def IID : Prop := True
def Small : Prop := True
/-- Every f is measurable, and its range is bounded. -/
def Bounded : Prop := True

-- ---- \ref{lem:small} ----
-- > If $\mathcal{F}$ is a small class with a bounded range, $X = Y$.
${said.map(line => `-- hypothesis: ${line}\n`).join('')}theorem small (i : IID) (s : Small) (e : Bounded) : True := trivial
`
  const small = (said, text = tex) => Object.fromEntries(at(paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'main.tex', read: file => ({ 'main.tex': text, 'supplement.tex': supplement })[file] ?? null, theoremMap: {}, body: true }],
    companions: [{ file: 'checks/A.lean', content: block(...said) }],
  }).rows, 'lem:small').lean.leanOnly.map(item => [item.name, item]))
  const roles = (...args) => Object.values(small(...args)).map(item => item.role)
  const both = [String.raw`Small — $\mathcal{F}$ is a small class`, 'IID — independent and identically distributed']

  assert.deepEqual(roles([]), ['hypothesis', 'hypothesis', 'hypothesis'])
  // The lemma's own words take the warning away. Words of the running text are
  // placed and keep one: they may not hold here. Nothing was quoted for Bounded.
  const found = small(both)
  assert.deepEqual(found.Small.printed, [{ words: String.raw`$\mathcal{F}$ is a small class` }])
  assert.deepEqual(found.IID.printed, [{ words: 'independent and identically distributed', elsewhere: { file: 'main.tex', line: 6 } }])
  assert.deepEqual(roles(both), ['elsewhere', 'printed', 'hypothesis'])

  // A whole paper that this one inputs is running text too.
  assert.deepEqual(small(['IID — broken at random']).IID.printed, [{ words: 'broken at random', elsewhere: { file: 'supplement.tex', line: 4 } }])

  // Words the paper doesn't print, prints only in another lemma, in a proof or
  // in the preamble, or only as a piece of a word, take no warning away.
  for (const words of ['every f is measurable', 'the class be countable', 'the law is discrete', 'every weight to be rational', 'name is in capitals', 'A preamble remark', 'An aside', 'bounded ran', '$'])
    assert.deepEqual([small([`Bounded — ${words}`]).Bounded.role, small([`Bounded — ${words}`]).Bounded.notPrinted], ['hypothesis', [words]], words)
  // What Lean adds to the printed words is a warning that says so, and a quote
  // the paper doesn't have is none the better for it.
  const more = small(['Bounded — a bounded range — adds: every f is measurable']).Bounded
  assert.deepEqual([more.role, more.printed, more.adds], ['stronger', [{ words: 'a bounded range' }], ['every f is measurable']])
  assert.equal(small(['Bounded — a bounded range — adds:']).Bounded.role, 'stronger')
  assert.equal(small(['Bounded — a closed range — adds: every f is measurable']).Bounded.role, 'hypothesis')
  // A true quote beside a false one doesn't cover it.
  assert.equal(small(['Bounded — a bounded range', 'Bounded — every f is measurable']).Bounded.role, 'hypothesis')
  // The warning is back when the paper stops saying it.
  assert.deepEqual(roles(both, tex.replace('is a small class', 'is any class')), ['elsewhere', 'hypothesis', 'hypothesis'])

  // Words that stand in the source and aren't sure to be printed count nowhere,
  // also not in the statement itself.
  const hidden = ['\\newcommand{\\unused}{Every f is measurable.}', '\\providecommand{\\unused}{Every f is measurable.}', '\\renewcommand{\\unused}{Every f is measurable.}', '\\newcommand*\\unused[1][x]{Every f is measurable.}', '\\def\\unused#1{Every f is measurable.}', '\\iffalse Every f is measurable. \\fi',
    '\\ifdraft \\ifx a b c \\fi Every f is measurable. \\else d \\fi', '\\begin{comment} Every f is measurable. \\end{comment}', '% Every f is measurable.\n']
  const bounded = text => small(['Bounded — Every f is measurable'], text).Bounded.role
  for (const words of hidden) {
    assert.equal(bounded(tex.replace('The draws', () => `${words} The draws`)), 'hypothesis', words)
    assert.equal(bounded(tex.replace('If $', () => `${words} If $`)), 'hypothesis', `${words} in the lemma`)
  }
  // A switch the paper sets itself says which side is printed.
  const draft = (set, body) => bounded(tex.replace('\\begin{document}', () => `\\newif\\ifdraft ${set}\n\\begin{document}`).replace('If $', () => `${body} If $`))
  const shown = '\\ifdraft Every f is measurable. \\else Nothing. \\fi', other = '\\ifdraft Nothing. \\else Every f is measurable. \\fi'
  assert.deepEqual([draft('\\drafttrue', shown), draft('\\drafttrue', other), draft('\\draftfalse', shown), draft('', other)], ['printed', 'hypothesis', 'hypothesis', 'printed'])
  // A whole paper input on the printed side of a switch is printed up to its end.
  assert.equal(small(['IID — broken at random'], tex.replace('\\begin{document}', '\\newif\\ifdraft \\drafttrue\n\\begin{document}').replace('\\input{supplement}', '\\ifdraft\n\\input{supplement}\n\\fi')).IID.role, 'elsewhere')
  for (const body of [shown, other]) assert.equal(draft('\\ifx a b \\drafttrue \\fi', body), 'hypothesis')
  assert.equal(bounded(`${tex}Every f is measurable.`), 'hypothesis')
  assert.equal(bounded(tex.replace('The draws', '\\endinput Every f is measurable. The draws')), 'hypothesis')
  // Said for some results only, as a reader can tell and the app can't.
  assert.equal(bounded(tex.replace('The draws', 'Only in Lemma 2 we assume the following. Every f is measurable. The draws')), 'elsewhere')
  assert.equal(bounded(tex.replace('If $', 'Every f is measurable, $a \\iff b$. If $')), 'printed')
})

test('one quote speaks for one thing a hypothesis is assumed of', () => {
  const tex = String.raw`\begin{lemma}\label{lem:two} If $f$ is bounded and $g$ is bounded, $X = Y$. \end{lemma}`
  const bounded = (binders, ...said) => at(paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'main.tex', read: file => file === 'main.tex' ? tex : null, theoremMap: {}, body: true }],
    companions: [{ file: 'checks/A.lean', content: `def Bounded (n : ℕ) : Prop := True\n\n-- ---- \\ref{lem:two} ----\n-- > If\nopen Names (Bounded Other) in\n${said.map(words => `-- hypothesis: Bounded — ${words}\n`).join('')}theorem two ${binders} : True := trivial\n` }],
  }).rows, 'lem:two').lean.leanOnly[0]
  const two = '(e : Bounded 1) (f : Bounded (1 + 1))'
  assert.equal(bounded('(e : Bounded 1)', '$f$ is bounded').role, 'printed')
  assert.equal(bounded('(e : Bounded 1) (f : Bounded  1)', '$f$ is bounded').role, 'printed')
  for (const said of [['$f$ is bounded'], ['$f$ is bounded', '$f$ is bounded'], ['$f$ is bounded', '$f$~is  bounded'], ['$f$ is bounded', 'bounded'], ['is bounded', '$f$ is bounded and']])
    assert.deepEqual([bounded(two, ...said).role, bounded(two, ...said).unquoted], ['hypothesis', { uses: 2, quotes: 1 }])
  assert.equal(bounded(two, '$f$ is bounded', '$g$ is bounded').role, 'printed')
})

test('two labels on one statement are one item, found by either, and a label inside it or on another is not', () => {
  const tex = String.raw`\documentclass{article}
\begin{document}
\begin{proposition}\label{prop:round}
\label{prop:feasible}
Rounding works.
\end{proposition}
\begin{proof} By Lemma~\ref{lem:help}. \end{proof}
\begin{lemma}\label{lem:help} Help. \begin{enumerate} \item\label{lem:help-i} First part. \end{enumerate} \end{lemma}
\begin{corollary}\label{cor:next} By Proposition~\ref{prop:feasible}, all is well. \end{corollary}
\begin{align}\label{eq:one} a \\\\ \label{eq:two} b \end{align}
\end{document}
`
  const numbers = { 'prop:round': { envName: 'Proposition', number: '1' }, 'prop:feasible': { envName: 'Proposition', number: '1' }, 'lem:help-i': { envName: 'Lemma', number: '2' },
    'lem:help': { envName: 'Lemma', number: '2' }, 'cor:next': { envName: 'Corollary', number: '3' }, 'eq:one': { number: '1' }, 'eq:two': { number: '2' } }
  const rowsWith = label => paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'main.tex', read: file => file === 'main.tex' ? tex : null, theoremMap: numbers, body: true }],
    companions: [{ file: 'checks/A.lean', content: `-- ---- \\ref{${label}} ----\n-- > Rounding works.\ntheorem rounds : True := trivial\n\n-- ---- \\ref{eq:two} ----\n-- > b\ndef b := 1\n` }],
  }).rows
  // Whichever label the Lean names, the proposition has it, once.
  for (const label of ['prop:round', 'prop:feasible']) {
    const rows = rowsWith(label)
    assert.equal(at(rows, 'prop:feasible'), undefined)
    assert.deepEqual([at(rows, 'prop:round').aliases, at(rows, 'prop:round').lean.pairing], [['prop:feasible'], 'paired'], label)
    assert.ok(at(rows, 'lem:help-i'))
    // What cites the second label cites the proposition, and its proof is the proposition's.
    assert.deepEqual(at(rows, 'cor:next').cites, ['main\u0000prop:round'])
    assert.equal(rows.find(row => row.key === 'main\u0000lem:help' && row.via === 'proof').parent, 'main\u0000prop:round')
    // Rows of one display stay apart.
    assert.equal(at(rows, 'eq:two').aliases, undefined)
  }
})

test('TeX \\input refuses paths escaping the project root while reading in-project inputs', () => {
  const seen = []
  const files = {
    'paper/main.tex': String.raw`\documentclass{article}
\begin{document}
\input{../secret}
\input{/etc/passwd}
\input{~/secret}
\input{sections/inside}
\begin{theorem}\label{thm:ok} Uses Assumption~\ref{as:in}. \end{theorem}
\end{document}`,
    'paper/sections/inside.tex': String.raw`\begin{assumption}\label{as:in} Inside root. \end{assumption}`,
    'secret.tex': String.raw`\begin{assumption}\label{as:leaked} Outside root. \end{assumption}`,
  }
  const { rows } = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'paper/main.tex', read: f => { seen.push(f); return files[f] ?? null }, theoremMap: {}, body: true }],
    companions: [],
  })
  assert.ok(at(rows, 'as:in'))
  assert.equal(at(rows, 'as:leaked'), undefined)
  assert.ok(!seen.some(f => f.startsWith('..') || f.startsWith('/') || f.startsWith('~')), `unexpected escaped read: ${seen.join(', ')}`)
})

test('macro definitions in printedText do not swallow following \\emph prose or \\begin{theorem} environments across blank lines', () => {
  const tex = String.raw`\documentclass{article}
\begin{document}
\newcommand{\R}{\mathbb{R}}
\DeclareMathOperator{\argmin}{arg\,min}

\emph{Assume x is positive.}

\providecommand*{\Id}[1][x]{#1}
\begin{theorem}\label{thm:private}
Assume secret premise.
\end{theorem}

\begin{theorem}\label{thm:public}
Then $x \in \R$.
\end{theorem}
\end{document}
`
  const content = String.raw`def Pos : Prop := True
def Sec : Prop := True

-- ---- \ref{thm:public} ----
-- > Then $x \in \R$.
-- hypothesis: Pos — Assume x is positive
-- hypothesis: Sec — Assume secret premise
theorem pub (p : Pos) (s : Sec) : True := trivial
`
  const { rows } = paperLeanCorrespondence({
    targets: [{ target: 'main', root: 'main.tex', read: f => f === 'main.tex' ? tex : null, theoremMap: {}, body: true }],
    companions: [{ file: 'checks/Macro.lean', content }],
  })
  const byName = Object.fromEntries(at(rows, 'thm:public').lean.leanOnly.map(h => [h.name, h]))
  // Running-text \emph{...} after \newcommand + \DeclareMathOperator remains printed elsewhere.
  assert.equal(byName.Pos.role, 'elsewhere')
  assert.equal(byName.Pos.notPrinted, undefined)
  // \begin{theorem}\label{thm:private} after \providecommand* stays a theorem environment, never leaked into runningText.
  assert.equal(byName.Sec.role, 'hypothesis')
  assert.deepEqual(byName.Sec.notPrinted, ['Assume secret premise'])
})

test('leanUses counts only assumed binders/premises, ignoring conclusions, tactic bodies, provedBy proof bodies, and unrelated .Bounded names', () => {
  const tex = String.raw`\begin{theorem}\label{thm:uses} If $f$ is bounded, $2f$ is bounded. \end{theorem}
\begin{theorem}\label{thm:defclaim} If $g$ is bounded, $3g$ is bounded. \end{theorem}`
  const content = String.raw`namespace OtherNs
def Bounded (n : ℕ) : ℕ := n
end OtherNs

structure Carrier where
  Bounded : Prop

namespace Checks
def Bounded (f : ℕ → ℕ) : Prop := True

-- ---- \ref{thm:uses} ----
-- > If $f$ is bounded, $2f$ is bounded.
-- hypothesis: Bounded — $f$ is bounded
theorem uses_once (f : ℕ → ℕ) (c : Carrier) (_hc : c.Bounded) (_ho : OtherNs.Bounded 0 = 0) (_hm : Metric.Bounded f) (hf : Bounded f) :
    Bounded (fun n => 2 * f n) := by
  have h2 : Bounded (fun n => f n) := hf
  exact hf

theorem defclaim_proof (g : ℕ → ℕ) (hg : Bounded g) : Bounded (fun n => 3 * g n) := by
  have h3 : Bounded (fun n => g (n + 1)) := hg
  exact hg

-- ---- \ref{thm:defclaim} ----
-- > If $g$ is bounded, $3g$ is bounded.
-- proved by: defclaim_proof
-- hypothesis: Bounded — $g$ is bounded
def DefClaim : Prop :=
  ∀ (g : ℕ → ℕ), Bounded g → Bounded (fun n => 3 * g n)
end Checks
`
  const file = 'checks/Uses.lean'
  const sha256 = createHash('sha256').update(content).digest('hex')
  const checkRec = JSON.stringify({
    version: 1,
    toolchain: 'leanprover/lean4:v4.36.0',
    file,
    sha256,
    ok: true,
    checkedAt: '2027-01-02T00:00:00Z',
    endpoints: [
      {
        label: 'thm:uses',
        name: 'Checks.uses_once',
        statement: '∀ (f : ℕ → ℕ) (c : Carrier), c.Bounded → OtherNs.Bounded 0 = 0 → Metric.Bounded f → Checks.Bounded f → Checks.Bounded (fun n => 2 * f n)',
        axioms: [],
        sorry: false,
      },
      {
        label: 'thm:defclaim',
        name: 'Checks.DefClaim',
        provedBy: 'Checks.defclaim_proof',
        statement: 'Checks.DefClaim',
        axioms: [],
        sorry: false,
      },
    ],
  })
  // Both with and without a checked kernel statement, Bounded is assumed once per theorem.
  for (const records of [new Map(), new Map([[file, checkRec]])]) {
    const { rows } = paperLeanCorrespondence({
      targets: [{ target: 'main', root: 'main.tex', read: f => f === 'main.tex' ? tex : null, theoremMap: {}, body: true }],
      companions: [{ file, content }],
      records,
    })
    const u1 = at(rows, 'thm:uses').lean.leanOnly.filter(h => h.name === 'Bounded')
    assert.equal(u1.length, 1)
    assert.equal(u1[0].role, 'printed')
    assert.equal(u1[0].unquoted, undefined)
    const u2 = at(rows, 'thm:defclaim').lean.leanOnly.filter(h => h.name === 'Bounded')
    assert.equal(u2.length, 1)
    assert.equal(u2[0].role, 'printed')
    assert.equal(u2[0].unquoted, undefined)
  }
})

