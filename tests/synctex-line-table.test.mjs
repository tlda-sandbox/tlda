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
