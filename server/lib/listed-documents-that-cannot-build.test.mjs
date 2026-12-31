/** One listed file that cannot be a document must not stop the paper building. */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { texRenderRoots } from './build-runner.mjs'
import { closeProjectStore, createProject, initProjectStore, removeProjectDocumentRoot, sourceDir } from './project-store.mjs'

const roots = (...paths) => paths.map(path => ({ path, format: 'svg' }))
function tree(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-listed-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  return root
}

test('parts and missing files are left out, and every real document stays', t => {
  const dir = tree(t, {
    'paper.tex': '\\input{preamble}\\begin{document}\\input{part}\\end{document}', 'preamble.tex': '\\documentclass{article}',
    'part.tex': '% \\documentclass{article}\n\\section{Part}', 'supplement.tex': '\\documentclass{article}',
  })
  const render = (...paths) => texRenderRoots({ documentRoots: roots(...paths) }, dir)
  assert.deepEqual(render('paper.tex', 'part.tex', 'gone.tex', 'supplement.tex'), ['paper.tex', 'supplement.tex'])
  assert.deepEqual(render('part.tex', 'paper.tex'), ['paper.tex'])
  assert.deepEqual(render('gone.tex', 'supplement.tex'), ['gone.tex', 'supplement.tex'], 'the paper itself missing still fails the build by name')
  assert.deepEqual(render('part.tex'), ['part.tex'], 'with nothing else to build, the build says what is wrong')
})

test('a document comes off the list, and the last one stays', async t => {
  const dir = tree(t, {})
  await initProjectStore(dir)
  t.after(() => closeProjectStore())
  createProject({ name: 'paper', documentRoots: roots('paper.tex', 'a.tex', 'b.tex') })
  writeFileSync(join(sourceDir('paper'), 'a.tex'), 'a')
  assert.deepEqual((await removeProjectDocumentRoot('paper', './a.tex')).documentRoots, roots('paper.tex', 'b.tex'))
  await assert.rejects(removeProjectDocumentRoot('paper', 'a.tex'), /a\.tex is not a document of paper\. Its documents are paper\.tex, b\.tex/)
  await removeProjectDocumentRoot('paper', 'b.tex')
  await assert.rejects(removeProjectDocumentRoot('paper', 'paper.tex'), /only document/)
})
