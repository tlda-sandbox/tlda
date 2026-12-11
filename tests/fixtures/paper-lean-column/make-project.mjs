#!/usr/bin/env node
// A disposable TeX + Lean project for tests/paper-lean-column-browser.mjs:
// two targets (main, 22 parts over ~45 pages; supplement, 8 parts over ~17
// pages), each part a theorem and a lemma on their own pages, and a Lean
// companion per target that gives the Paper ⇄ Lean column one section per
// page with items (61 in all, some tall). The Lean uses a scoped `D` that
// means different things in alternate sections, composite notation (`μ̃`, a
// postfix `(X)`), nested abbreviations (historyValues → common → constant,
// a chain of three definitions, the first long enough to scroll) and a
// field path through a `variable`
// (`model.fit.Δ`). The notation `μ̃` stands for `tilde`, whose definition is
// long, so a card showing it overflows. Supplement Theorem 3 alone uses the
// long `sThreeOnly`, which the column shows in a local preamble above it.
// Lean 4.36 checks it; run scripts/lean-check.mjs on each companion for the
// notation uses the column links.
//
// node tests/fixtures/paper-lean-column/make-project.mjs <dir>
// then, from <dir>: tlda project link <name> main.tex supplement.tex
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.argv[2]
if (!dir) {
  console.error('usage: node tests/fixtures/paper-lean-column/make-project.mjs <dir>')
  process.exit(2)
}
const preamble = String.raw`\documentclass{article}
\usepackage{amsmath,amsthm}
\usepackage{hyperref}
\usepackage{cleveref}
\newtheorem{theorem}{Theorem}
\newtheorem{lemma}{Lemma}
`
const filler = Array(12).fill('Natural numbers are closed under addition and the order is total.').join(' ')
const idioms = `structure Fit where
  Δ : Nat
  scale : Nat

structure Model where
  fit : Fit
  name : String

variable (model : Model)

abbrev constant (f : Nat) : Nat → Nat := fun _ => f
abbrev common (f : Nat) : Nat → Nat := constant f
${'abbrev historyValues (f : Nat) : Nat → Nat :=\n' + Array.from({ length: 30 }, (_, k) => `  let _h${k} := f + ${k}\n`).join('') + '  common f\n'}
${'def tilde (μ : Nat) : Nat :=\n' + Array.from({ length: 40 }, (_, k) => `  let _a${k} := μ + ${k}\n`).join('') + '  μ + 1\n'}local notation "μ̃" => tilde 3
def bracketed (n : Nat) : Nat := n * 2
local postfix:max "(X)" => bracketed

`
// The sampling variance: defined in an equation item early in the main
// paper, its Lean a block declaring two definitions, and printed again, with
// no label, near the end. A reader's note on the late display links the
// definition (`[->lean:Main.samplingVariance]`).
const VARIANCE_DEFINED = 8
const VARIANCE_REPRINTED = 21
function variance(prefix, i) {
  if (prefix !== 'm') return ''
  if (i === VARIANCE_DEFINED) return `The sampling variance is\n\\begin{equation}\\label{eq:sampling-variance}\nV_n = \\frac{1}{n} \\sum_{i=1}^n (Y_i - \\bar Y)^2 .\n\\end{equation}\n${filler}\n\n`
  if (i === VARIANCE_REPRINTED) return `Its sampling variance, printed again here,\n% unlabelled sampling variance display\n\\[ V_n = \\frac{1}{n} \\sum_{i=1}^n (Y_i - \\bar Y)^2 \\]\nis what the interval is built from.\n${filler}\n\n`
  return ''
}
// The author pairs each definition with a printed place (`-- printed at:`):
// treatedMean with the labelled equation, samplingVariance with the
// unlabelled reprint by its source line, filled in once main.tex is written.
// The third line is not a pairing the column can read, and says so.
const varianceLean = `-- ---- \\ref{eq:sampling-variance} ----
-- > The sampling variance.
-- printed at: \\ref{eq:sampling-variance}
def treatedMean (ys : List Nat) : Nat := ys.sum / ys.length
-- printed: V_n = \\frac{1}{n} \\sum_{i=1}^n (Y_i - \\bar Y)^2
-- printed at: main.tex:REPRINT_LINE
-- printed at: the reprint near the end
def samplingVariance (ys : List Nat) : Nat :=
  (ys.map (fun y => (y - treatedMean ys) ^ 2)).sum / ys.length

`
function target(name, title, parts, prefix) {
  const space = prefix.toUpperCase() + prefix.slice(1)
  const tex = [preamble, `\\title{${title}}\n\\author{Sample Author}\n\\begin{document}\n\\maketitle\n`]
  const lean = [`namespace ${space}\n\n`, idioms]
  for (let i = 1; i <= parts; i++) {
    const label = `${prefix}${i}`
    tex.push(`\\section{Part ${i}}\n${filler}\n\n\\begin{theorem}\\label{thm:${label}}\nAdding zero to ${i} leaves it unchanged.\n\\end{theorem}\n${filler}\n\n${filler}\n\n\\newpage\n${filler}\n\n\\begin{lemma}\\label{lem:${label}}\nA model's fitted gap with ${i} added is at least ${i}.\n\\end{lemma}\n${filler}\n\n${variance(prefix, i)}\\newpage\n`)
    const scope = i % 2 ? 'Left' : 'Right'
    const D = i % 2 ? '(2 : Nat)' : 'model.fit.Δ'
    // Supplement Theorem 3 alone uses `sThreeOnly`, so the column shows that
    // long definition in a local preamble just above the result.
    const own = prefix === 's' && i === 3
    if (own) lean.push('def sThreeOnly (n : Nat) : Nat :=\n' + Array.from({ length: 30 }, (_, k) => `  let _b${k} := n + ${k}\n`).join('') + '  n + 1\n\n')
    lean.push(`section ${scope}${i}\nlocal notation "D" => ${D}\n-- ---- \\ref{thm:${label}} ----\n-- > Adding zero to ${i} leaves it unchanged.\ntheorem t${i} : D + 0 + ${i} = D + ${i}${own ? ' ∧ sThreeOnly 0 = 1' : ''} := by\n  ${own ? 'exact ⟨by simp, rfl⟩' : 'simp'}\nend ${scope}${i}\n\n`)
    // Every fifth lemma is long, so its section is tall.
    const steps = i % 5 === 0 ? 30 : 3 + i % 6
    const body = Array.from({ length: steps - 1 }, (_, k) => `  have h${k + 1} : model.fit.Δ + ${k + 1} ≥ ${k + 1} := Nat.le_add_left ${k + 1} model.fit.Δ\n`).join('')
    if (prefix === 'm' && i === VARIANCE_DEFINED) lean.push(varianceLean)
    lean.push(`-- ---- \\ref{lem:${label}} ----\n-- > A model's fitted gap with ${i} added is at least ${i}.\ntheorem l${i} : model.fit.Δ + ${i} ≥ ${i} ∧ μ̃ = 4 ∧ (3 : Nat)(X) = 6 ∧ historyValues ${i} 0 = ${i} := by\n${body}  exact ⟨by omega, rfl, rfl, rfl⟩\n\n`)
  }
  tex.push('\\end{document}\n')
  lean.push(`end ${space}\n`)
  const texText = tex.join('')
  const reprint = texText.split('\n').findIndex(line => line.includes('% unlabelled sampling variance display')) + 2
  writeFileSync(join(dir, `${name}.tex`), texText)
  mkdirSync(join(dir, 'checks', name), { recursive: true })
  writeFileSync(join(dir, 'checks', name, 'claims.lean'), lean.join('').replace('REPRINT_LINE', String(reprint)))
}
mkdirSync(dir, { recursive: true })
target('main', 'Column Test Paper', 22, 'm')
target('supplement', 'Column Test Supplement', 8, 's')
execFileSync('git', ['init', '-q'], { cwd: dir })
execFileSync('git', ['add', '-A'], { cwd: dir })
execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'Paper ⇄ Lean column fixture'], { cwd: dir })
console.log(`wrote ${dir}: main.tex, supplement.tex, checks/main/claims.lean, checks/supplement/claims.lean`)
