import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { generateTheoremMap } from '../server/lib/build-runner.mjs'
import { paperLeanSections } from '../server/lib/paper-lean.mjs'
import { paperItems, paperLeanCorrespondence } from '../shared/paper-lean-correspondence.mjs'

// A paper without cleveref whose propositions share the theorem counter: the
// map records each label's printed environment name, so a reader can name
// "Proposition 5.1" without guessing from the counter or the label.
test('the theorem map records each label\'s own printed environment name', async t => {
  const root = mkdtempSync(join(tmpdir(), 'theorem-map-names-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const srcDir = join(root, 'source'), buildDir = join(root, 'build'), outDir = join(root, 'out')
  for (const dir of [srcDir, buildDir, outDir]) mkdirSync(dir)
  writeFileSync(join(srcDir, 'main.tex'), String.raw`\documentclass{article}
\usepackage{amsthm}
\newtheorem{theorem}{Theorem}[section]
\newtheorem{proposition}[theorem]{Proposition}
\begin{document}
\section{Results}\label{sec:results}
\begin{proposition}\label{proposition:clt}
\begin{equation}\label{eq:clt}x=1\end{equation}
\end{proposition}
\begin{proof} [After \cite[Theorem~1.4]{example}; proof of \ref{proposition:clt}]
Use equation~\eqref{eq:clt}.
\end{proof}
\begin{theorem}[Hoffmann--J{\o}rgensen]\label{thm:main}\end{theorem}
\end{document}
`)
  writeFileSync(join(buildDir, 'main.aux'), String.raw`\relax
\newlabel{sec:results}{{5}{13}{}{}}
\newlabel{proposition:clt}{{5.1}{13}{Matrix Bernstein; {\cite [Theorem~1.4]{example}} and $\sqrt{n}$}{}}
\newlabel{eq:clt}{{5.1}{13}{}{}}
\newlabel{thm:main}{{5.2}{14}{Hoffmann--J{\o }rgensen}{}}
`)
  await generateTheoremMap({ texBase: 'main', texDir: srcDir, srcDir, buildDir, outDir, texPath: join(srcDir, 'main.tex'), addLog: () => {} })
  const map = JSON.parse(readFileSync(join(outDir, 'main-theorem-map.json'), 'utf8'))
  assert.equal(map['proposition:clt'].envName, 'Proposition')
  assert.equal(map['proposition:clt'].number, '5.1')
  assert.equal(map['proposition:clt'].title, String.raw`Matrix Bernstein; {\cite [Theorem~1.4]{example}} and $\sqrt{n}$`)
  assert.equal(map['thm:main'].envName, 'Theorem')
  assert.equal('envName' in map['eq:clt'], false, 'an equation inside the proposition is not the proposition')
  assert.equal('envName' in map['sec:results'], false)
  assert.equal('cref' in map['proposition:clt'], false, 'no cleveref data is invented')

  const target = { target: 'main', root: 'main.tex', theoremMap: map, body: true,
    read: file => readFileSync(join(srcDir, file), 'utf8') }
  const { items } = paperItems(target)
  const item = label => items.find(row => row.label === label)
  assert.equal(item('proposition:clt').title, String.raw`Matrix Bernstein; [example, Theorem 1.4] and $\sqrt{n}$`)
  assert.deepEqual(item('proposition:clt').proofs[0].cites, [{ label: 'eq:clt' }])
  assert.equal(item('thm:main').title, 'Hoffmann--Jørgensen')
  assert.equal(item('thm:main').page, 14)

  const { rows, reached } = paperLeanCorrespondence({ targets: [target], companions: [] })
  const sections = paperLeanSections({ revision: 'a'.repeat(40), targets: [target], rows, reached })
  const headings = sections.flatMap(section => section.markdown.split('\n').filter(line => line.startsWith('### ')))
  assert.ok(headings.some(line => line.includes('data-lean-label="proposition:clt" data-lean-target="main"')
    && line.includes(String.raw`Proposition 5.1 · Matrix Bernstein; [example, Theorem 1.4] and $\sqrt{n}$`)))
  assert.ok(headings.some(line => line.includes('data-lean-label="thm:main" data-lean-target="main"')
    && line.includes('Theorem 5.2 · Hoffmann--Jørgensen')))
})
