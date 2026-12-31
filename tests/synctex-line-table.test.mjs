import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'

const script = name => new URL(`../scripts/${name}`, import.meta.url).pathname
const pt = 65536

test('an equation right under a paragraph is placed at the equation, and every line keeps an entry', context => {
  const dir = mkdtempSync(join(tmpdir(), 'synctex-line-table-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const tex = join(dir, 'main.tex')
  writeFileSync(tex, ['\\documentclass{article}', '\\begin{document}', 'Some words before it.', '\\begin{equation}\\label{eq:one}', '  a = b', '\\end{equation}', '\\end{document}'].join('\n'))
  const row = (y, words) => [`(1,4:0,${y * pt}:1,1,1`, ...words.map(([line, x]) => `x1,${line}:${x * pt},${y * pt}`), ')']
  writeFileSync(join(dir, 'main.synctex.gz'), gzipSync(['SyncTeX Version:1', `Input:1:${tex}`, 'Magnification:1000', 'Unit:1', 'Content:', '{1',
    `[1,7:0,${680 * pt}:1,1,1`, `[1,7:0,${650 * pt}:1,1,1`, ...row(300, [[4, 0], [3, 50]]), ...row(312, [[4, 0], [3, 50]]), ...row(340, [[5, 200], [5, 230]]), ']', ']', '}1'].join('\n')))
  const [lookup, info] = ['lookup.json', 'info.json'].map(name => join(dir, name))
  execFileSync(process.execPath, [script('extract-synctex-lookup.mjs'), tex, lookup])
  const { lines } = JSON.parse(readFileSync(lookup))
  assert.deepEqual([lines[4].y, lines[4].borrowed, lines[5].y, lines[5].borrowed], [300, true, 340, undefined])
  execFileSync(process.execPath, [script('compute-proof-pairing.mjs'), tex, lookup, info])
  assert.equal(JSON.parse(readFileSync(info)).labelRegions['eq:one'].yTop, 330)
})

test('a line placed in the middle of the paragraph before it says so', context => {
  const dir = mkdtempSync(join(tmpdir(), 'synctex-loose-line-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const tex = join(dir, 'main.tex')
  writeFileSync(tex, ['\\documentclass{article}', '\\begin{document}', 'A paragraph of three printed lines.', '\\begin{equation}', '  a = b', '\\end{equation}', '\\end{document}'].join('\n'))
  // The second printed line has no record of its own words, and its number is printed beside it.
  const number = y => [`(9,40:500,${y * pt}:1,1,1`, `x9,40:${500 * pt},${y * pt}`, ')']
  const row = (y, words) => [`(1,4:0,${y * pt}:1,1,1`, ...words.map(([line, x]) => `x1,${line}:${x * pt},${y * pt}`), ')']
  writeFileSync(join(dir, 'main.synctex.gz'), gzipSync(['SyncTeX Version:1', `Input:1:${tex}`, 'Magnification:1000', 'Unit:1', 'Content:', '{1',
    `[1,7:0,${680 * pt}:1,1,1`, `[1,7:0,${650 * pt}:1,1,1`, ...row(300, [[4, 0], [3, 50]]), ...row(312, [[4, 0]]), ...number(312), ...row(324, [[4, 0], [3, 50]]), ...row(340, [[5, 200]]), ']', ']', '}1'].join('\n')))
  const lookup = join(dir, 'lookup.json')
  execFileSync(process.execPath, [script('extract-synctex-lookup.mjs'), tex, lookup])
  const { lines } = JSON.parse(readFileSync(lookup))
  assert.deepEqual([lines[3].y, lines[3].loose, lines[4].y, lines[4].loose, lines[5].loose], [300, undefined, 312, true, undefined])
})

test('each reference is placed where it is printed', context => {
  const dir = mkdtempSync(join(tmpdir(), 'synctex-references-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const [tex, bbl, lookup] = ['main.tex', 'main.bbl', 'lookup.json'].map(name => join(dir, name))
  writeFileSync(tex, ['\\documentclass{article}', '\\begin{document}', 'Words.', '\\bibliography{refs}', '\\end{document}'].join('\n'))
  writeFileSync(bbl, ['\\begin{thebibliography}{2}', '', '\\bibitem[{Ash et~al.[a](2020)Ash \\&', '  Birch}]{ash2020}', '{Ash, A.} Of trees.', '', '\\bibitem{birch2021}', '{Birch, B.} Of', '  more trees.', '', '\\end{thebibliography}'].join('\n'))
  const row = (y, line) => [`(2,${line}:0,${y * pt}:1,1,1`, `x2,${line}:0,${y * pt}`, ')']
  // The head of the second page is stamped with the line TeX was reading by then.
  const page = (number, shipped, rows) => [`{${number}`, `[2,${shipped}:0,${680 * pt}:1,1,1`, `x2,${shipped}:0,${-40 * pt}`, `[2,${shipped}:0,${650 * pt}:1,1,1`, ...rows, ']', ']', `}${number}`]
  writeFileSync(join(dir, 'main.synctex.gz'), gzipSync(['SyncTeX Version:1', `Input:1:${tex}`, `Input:2:${bbl}`, 'Magnification:1000', 'Unit:1', 'Content:',
    ...page(1, 9, [...row(600, 5), ...row(612, 5)]), ...page(2, 11, [...row(40, 9), ...row(52, 9)])].join('\n')))
  execFileSync(process.execPath, [script('extract-synctex-lookup.mjs'), tex, lookup])
  assert.deepEqual(JSON.parse(readFileSync(lookup)).references, { ash2020: { page: 1, yTop: 590, yBottom: 616 }, birch2021: { page: 2, yTop: 30, yBottom: 56 } })
})
