// An old version of a paper prints the numbers of the supplement it refers to,
// and the supplement the paper's, as a current build does.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { compileHistoricalDvi } from './shadow-repo.mjs'

const skip = ['latexmk', 'dvitype'].some(tool => spawnSync(tool, ['--version']).status !== 0) && 'no latexmk or dvitype'

const paper = says => `\\documentclass{article}\n\\usepackage{xr}\n\\externaldocument{supplement}\n\\begin{document}\n\\section{One}\n\\section{Two}\\label{two}\n${says}\n\\end{document}\n`
const supplement = `\\documentclass{article}\n\\usepackage{xr}\n\\externaldocument{main}\n\\begin{document}\n\\section{A}\\newpage\\section{B}\\newpage\\section{C}\\label{third}\nSee section \\ref{two}.\n\\end{document}\n`

function tree(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-historical-references-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  return dir
}
/** The words printed, without the spaces. */
const printed = async (srcDir, mainFile) => execFileSync('dvitype', [(await compileHistoricalDvi({ srcDir, mainFile })).dviPath], { encoding: 'latin1', maxBuffer: 1 << 26 })
  .split('\n').filter(line => line.startsWith('[')).map(line => line.slice(1, -1)).join('').replaceAll(' ', '')

for (const [what, folder] of [['beside it', ''], ['in a folder', 'revision/']]) {
  test(`a paper and its supplement ${what} print each other's numbers`, { skip }, async t => {
    const files = { [`${folder}main.tex`]: paper('Appendix \\ref{third}.'), [`${folder}supplement.tex`]: supplement }
    assert.match(await printed(tree(t, files), `${folder}main.tex`), /Appendix3\./)
    assert.match(await printed(tree(t, files), `${folder}supplement.tex`), /Seesection2\./)
  })
}

test('a page of the supplement is the page it ends up on', { skip }, async t => {
  assert.match(await printed(tree(t, { 'main.tex': paper('Page \\pageref{third}.'), 'supplement.tex': supplement }), 'main.tex'), /Page3\./)
})

test('a supplement that does not compile leaves the paper readable', { skip }, async t => {
  assert.match(await printed(tree(t, { 'main.tex': paper('Appendix \\ref{third}.'), 'supplement.tex': '\\documentclass{nosuchclass}\n' }), 'main.tex'), /Appendix\?\?\./)
})
