import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

test('label regions use the compiled page when a closing line maps to the preceding page', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proof-label-page-'))
  try {
    const source = join(dir, 'paper.tex')
    const lookup = join(dir, 'lookup.json')
    const output = join(dir, 'proof-info.json')
    const aux = join(dir, 'paper.aux')
    writeFileSync(source, String.raw`\begin{equation}\label{eq:target}
x = y
\end{equation}
`)
    writeFileSync(lookup, JSON.stringify({ lines: {
      1: { page: 2, y: 45.8 },
      2: { page: 2, y: 73.1 },
      3: { page: 1, y: -6.1 },
    } }))
    writeFileSync(aux, String.raw`\newlabel{eq:target}{{1}{2}{}{equation.1}{}}`)
    const run = spawnSync(process.execPath, [
      new URL('../scripts/compute-proof-pairing.mjs', import.meta.url).pathname,
      source, lookup, output, aux,
    ], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    const region = JSON.parse(readFileSync(output, 'utf8')).labelRegions['eq:target']
    assert.equal(region.page, 2)
    assert.equal(region.yTop, 35.8)
    assert.equal(region.yBottom, 93.1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an equation written on one line ends there, not at the next equation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proof-one-line-equation-'))
  try {
    const source = join(dir, 'paper.tex')
    const lookup = join(dir, 'lookup.json')
    const output = join(dir, 'proof-info.json')
    writeFileSync(source, String.raw`\begin{equation}\label{eq:first} x = y \end{equation}
A long paragraph comes between the two.
\begin{equation}\label{eq:second}
y = z
\end{equation}
`)
    writeFileSync(lookup, JSON.stringify({ lines: {
      1: { page: 1, y: 100 }, 2: { page: 1, y: 300 }, 3: { page: 1, y: 500 }, 4: { page: 1, y: 510 }, 5: { page: 1, y: 520 },
    } }))
    const run = spawnSync(process.execPath, [
      new URL('../scripts/compute-proof-pairing.mjs', import.meta.url).pathname, source, lookup, output,
    ], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    const regions = JSON.parse(readFileSync(output, 'utf8')).labelRegions
    assert.deepEqual([regions['eq:first'].yTop, regions['eq:first'].yBottom], [90, 120])
    assert.deepEqual([regions['eq:second'].yTop, regions['eq:second'].yBottom], [490, 540])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a label on its own line is where its heading, caption or table is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proof-label-own-line-'))
  try {
    const [source, lookup, output, aux] = ['paper.tex', 'lookup.json', 'proof-info.json', 'paper.aux'].map(name => join(dir, name))
    writeFileSync(source, String.raw`The page begins with a paragraph.
\section{Beds}
\label{sec:beds}
A paragraph under the heading.
\begin{table}
\caption{Depths}
\label{tab:depths}
\begin{tabular}{l}
\end{tabular}
\end{table}
\begin{figure}
\caption{A bed}
\label{fig:bed}
\end{figure}
\label{sec:after}
\begin{table}
\label{tab:open}
`)
    writeFileSync(lookup, JSON.stringify({ lines: {
      1: { page: 1, y: 11 }, 2: { page: 1, y: 300 }, 4: { page: 1, y: 320 }, 9: { page: 1, y: 60 }, 12: { page: 1, y: 500 },
    } }))
    writeFileSync(aux, String.raw`\newlabel{sec:beds}{{1}{1}{Beds}{section.1}{}}
\newlabel{tab:depths}{{1}{1}{Depths}{table.1}{}}
\newlabel{fig:bed}{{1}{1}{A bed}{figure.1}{}}
\newlabel{sec:after}{{1}{1}{}{section.1}{}}
\newlabel{tab:open}{{2}{1}{}{table.2}{}}
`)
    const run = spawnSync(process.execPath, [
      new URL('../scripts/compute-proof-pairing.mjs', import.meta.url).pathname, source, lookup, output, aux,
    ], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    const regions = JSON.parse(readFileSync(output, 'utf8')).labelRegions
    assert.deepEqual(['sec:beds', 'tab:depths', 'fig:bed'].map(label => regions[label].yTop + 10), [300, 60, 500])
    // Neither climbs into the figure above it: they fall back to the page's first line.
    assert.deepEqual(['sec:after', 'tab:open'].map(label => regions[label].yTop + 10), [11, 11])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a label is found in a file read by a file the paper reads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proof-nested-input-'))
  try {
    const [source, body, beds, lookup, output, aux] = ['paper.tex', 'body.tex', 'beds.tex', 'lookup.json', 'proof-info.json', 'paper.aux'].map(name => join(dir, name))
    writeFileSync(source, '\\input{body}\n')
    writeFileSync(body, '% \\input{beds}\nThe first paragraph.\n\\input{beds}\n')
    writeFileSync(beds, '\\begin{equation}\\label{eq:beds}\nx = y\n\\end{equation}\n')
    writeFileSync(lookup, JSON.stringify({ lines: { 'body.tex:2': { page: 1, y: 50 }, 'beds.tex:1': { page: 1, y: 400 }, 'beds.tex:2': { page: 1, y: 410 } } }))
    writeFileSync(aux, '\\newlabel{eq:beds}{{{1}}{1}{}{equation.{0}.{1}}{}}\n')
    const run = spawnSync(process.execPath, [
      new URL('../scripts/compute-proof-pairing.mjs', import.meta.url).pathname, source, lookup, output, aux,
    ], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    const region = JSON.parse(readFileSync(output, 'utf8')).labelRegions['eq:beds']
    assert.deepEqual([region?.page, region?.yTop, region?.displayLabel], [1, 390, '(1)'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
