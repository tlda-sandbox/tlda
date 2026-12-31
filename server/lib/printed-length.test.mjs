import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { missingBibtexBibliography, pdfExportCommands } from './ensure.mjs'
import { documentHeadings, measurePrintedLength, sourceReader } from './printed-length.mjs'

const hasTex = (() => { try { execFileSync('pdflatex', ['--version'], { stdio: 'ignore' }); return true } catch { return false } })()

test('headings come in reading order, through \\input, without comments', () => {
  const files = {
    'main.tex': '\\section{One}\\label{sec:one}\n% \\section{Commented}\n\\input{parts/two}\n\\appendix\n\\section[Short]{\\texorpdfstring{Proof of $x$}{Proof of x}}\n\\bibliography{b}\n\\end{document}\n\\section{After}',
    'parts/two.tex': 'text\n\\subsection*{Two}',
  }
  assert.deepEqual(documentHeadings('main.tex', file => files[file] ?? null).map(h => [h.kind, h.title, h.file, h.line]), [
    ['heading', 'One', 'main.tex', 1], ['heading', 'Two', 'parts/two.tex', 2], ['appendix', undefined, undefined, undefined],
    ['heading', 'Proof of $x$', 'main.tex', 5], ['bibliography', undefined, 'main.tex', 6],
  ])
})

test('sections are measured where they print, in one column and in two', { skip: !hasTex && 'pdflatex unavailable' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'printed-length-'))
  try {
    const half = '\\noindent\\rule{1pt}{0.45\\textheight}\\par\n'
    writeFileSync(join(dir, 'main.tex'), `\\documentclass{article}\\begin{document}\n\\twocolumn\n\\section{First}\n${half}\\newpage\n\\section{Second}\n${half}\\newpage\n\\section{Third}\n${half}\\iffalse\n\\section{Never}\n\\fi\n\\onecolumn\\appendix\n\\section{Fourth}\n${half}\\section{Fifth}\nend\n\\end{document}\n`)
    execFileSync('pdflatex', pdfExportCommands('main', dir).pdflatex, { cwd: dir, stdio: 'ignore' })
    const { sections, columns, bodyLength } = measurePrintedLength({
      synctexPath: join(dir, 'main.synctex.gz'), log: readFileSync(join(dir, 'main.log'), 'utf8'),
      srcDir: dir, mainFile: 'main.tex', pages: 3, readSource: sourceReader(dir),
    })
    assert.equal(columns, 2)
    assert.equal(bodyLength, 2)
    assert.deepEqual(sections.map(s => [s.title, s.page, s.kind]), [['First', 1, 'body'], ['Second', 1, 'body'], ['Third', 2, 'body'], ['Fourth', 3, 'appendix'], ['Fifth', 3, 'appendix']])
    assert.ok(Math.abs(sections[0].length - 0.5) < 0.05, `a column is half a page, not ${sections[0].length}`)
    assert.ok(Math.abs(sections[3].length - 0.5) < 0.1, `half a page in one column, not ${sections[3].length}`)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a BibTeX document that came out with no entries is refused, one missing citation is not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'printed-bib-'))
  try {
    writeFileSync(join(dir, 'main.aux'), '\\citation{a}\n\\bibdata{refs}\n')
    assert.match(missingBibtexBibliography(dir, 'main'), /no entries/)
    writeFileSync(join(dir, 'main.bbl'), '\\begin{thebibliography}{1}\n\\bibitem{b} B.\n\\end{thebibliography}')
    assert.equal(missingBibtexBibliography(dir, 'main'), null)
    writeFileSync(join(dir, 'main.aux'), '\\relax\n')
    rmSync(join(dir, 'main.bbl'))
    assert.equal(missingBibtexBibliography(dir, 'main'), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
