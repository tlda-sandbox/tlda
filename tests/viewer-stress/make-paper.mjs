#!/usr/bin/env node
// Writes the synthetic stress paper (fixture-based; it is not a real paper):
// a 50+ page manuscript (main.tex) and a supplement (supplement.tex), two
// targets, with a Lean companion checks/main/claims.lean whose 28 body items
// give the Paper ⇄ Lean column 25+ sections, some tall enough to grow after
// they are measured. The Lean is written to carry the mechanics the real paper
// uses: structures with fields reached through a `variable` (model.fit.Δ),
// `local notation` Δ and a scoped `D` that means different things in two
// sections, composite symbols (μ̃, a postfix (X)), and nested aliases
// (historyValues f := common f, common f := fun _ => f).
// node tests/viewer-stress/make-paper.mjs <dir> [--bump N]
// --bump N adds one line to claim N's Lean so a rebuild changes one section.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [dir, flag, value] = process.argv.slice(2)
if (!dir) { console.error('usage: make-paper.mjs <dir> [--bump N]'); process.exit(2) }
const bump = flag === '--bump' ? Number(value) : 0
const CLAIMS = 28
const words = 'the estimator remains consistent under randomization when every period contributes a bounded share of the variance and the design keeps its margins away from zero so that each unit is observed in both arms with positive probability'.split(' ')
const filler = (seed, n) => Array.from({ length: n }, (_, i) => words[(seed * 7 + i * 3) % words.length]).join(' ')
const preamble = title => String.raw`\documentclass[11pt]{article}
\usepackage{amsmath,amsthm,amssymb}
\usepackage{hyperref}
\usepackage{cleveref}
\newtheorem{theorem}{Theorem}[section]
\newtheorem{lemma}[theorem]{Lemma}
\newtheorem{proposition}[theorem]{Proposition}
\title{${title}}
\author{Sample Author}
\begin{document}
\maketitle
`
let tex = preamble('A Synthetic Stress Paper on Balanced Designs')
const ENV = ['theorem', 'lemma', 'proposition', 'theorem']
for (let k = 1; k <= CLAIMS; k++) {
  if (k % 2 === 1) tex += `\\section{Part ${(k + 1) / 2}}\n`
  for (let p = 0; p < 3; p++) tex += `${filler(k * 10 + p, 110)}.\n\n`
  const env = ENV[k % 4]
  tex += `\\begin{${env}}\\label{thm:c${k}}\nFor every unit $x$, $\\Delta(x) = \\Delta(x)$, $\\tilde\\mu$ is the minimizer, and the history value $h(X)$ at step ${k} is bounded.\n\\end{${env}}\n\n`
  tex += `${filler(k, 70)}; see \\Cref{thm:c${k}}.\n\n\\newpage\n`
}
tex += '\\end{document}\n'

let supplement = preamble('Supplement to the Synthetic Stress Paper')
for (let k = 1; k <= 8; k++) {
  supplement += `\\section{Supplement ${k}}\n${filler(k + 50, 160)}.\n\n\\begin{lemma}\\label{lem:s${k}}\nThe supplement's bound ${k} holds.\n\\end{lemma}\n${filler(k + 60, 160)}.\n\n\\newpage\n`
}
supplement += '\\end{document}\n'

let lean = `-- Lean companion for the synthetic stress paper. Lean core only.
namespace Stress

structure Fits where
  Δ : Nat → Int
  πtilde : Nat → Nat
  Vi : Nat → Int
  μtilde : Nat → Nat

structure Model where
  fit : Fits
  n : Nat

/-- The common part of a path. -/
abbrev common (f : Nat → Nat) : Nat → Nat := fun _ => f 0

/-- The history value of a path: its common part, read at zero. -/
abbrev historyValues (f : Nat → Nat) : Nat := common f 0

postfix:max "(X)" => historyValues

/-- The outcome under the design. -/
def designOutcome (z : Nat) : Nat := z + 1

/-- The outcome under the model. -/
def modelOutcome (z : Nat) : Nat := z * 2

`
const sectionHead = k => k === 1 || k === 15
for (let k = 1; k <= CLAIMS; k++) {
  if (sectionHead(k)) {
    if (k > 1) lean += 'end\n\n'
    lean += `section\nvariable (model : Model)\nlocal notation "Δ" => model.fit.Δ\nlocal notation "μ̃" => model.fit.μtilde\nlocal notation "D" => ${k === 1 ? 'designOutcome' : 'modelOutcome'}\n\n`
  }
  const tall = k % 3 === 0 ? 16 : k % 3 === 1 ? 2 : 7
  lean += `/-- Helper for part ${k}. -/\ndef helper${k} (x : Nat) : Nat := x + ${k}\n\n`
  lean += `-- ---- \\ref{thm:c${k}} ----\n-- > For every unit x, Δ x = Δ x, μ̃ is the minimizer, and the history value at step ${k} is bounded.\n`
  lean += `theorem claim${k} (f : Nat → Nat) (x : Nat) :\n    Δ x = Δ x ∧ μ̃ x = μ̃ x ∧ D x = D x ∧ helper${k} x = x + ${k} ∧ f(X) = historyValues f`
  for (let j = 0; j < tall + (bump === k ? 1 : 0); j++) lean += ` ∧\n    helper${k} (x + ${j}) = x + ${j} + ${k}`
  lean += ` := by\n  sorry\n\n`
}
lean += 'end\n\nend Stress\n'

mkdirSync(join(dir, 'checks', 'main'), { recursive: true })
writeFileSync(join(dir, 'main.tex'), tex)
writeFileSync(join(dir, 'supplement.tex'), supplement)
writeFileSync(join(dir, 'checks', 'main', 'claims.lean'), lean)
console.log(`wrote ${dir}: ${CLAIMS} claims${bump ? `, claim${bump} bumped` : ''}`)
