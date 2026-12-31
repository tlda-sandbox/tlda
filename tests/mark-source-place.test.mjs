/** What a mark on a printed page says about the source it was made on. */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { closeProjectStore, createProject, initProjectStore, projectSourcePath, sourceDir, updateProject } from '../server/lib/project-store.mjs'
import { getSourceFromPath } from '../server/lib/synctex-query.mjs'

test('a mark names its file by its place in the project, and only the line its words are in', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'tlda-mark-source-'))
  t.after(async () => { await closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
  await initProjectStore(join(root, 'projects'))
  await createProject({ name: 'garden', documentRoots: [{ path: 'paper.tex', format: 'svg' }] })
  await updateProject('garden', { targets: [{ texBase: 'paper', mainFile: 'paper.tex', pages: 1 }] })
  const src = sourceDir('garden')
  mkdirSync(join(src, 'sections'), { recursive: true })
  mkdirSync(join(src, 'old'), { recursive: true })
  writeFileSync(join(src, 'paper.tex'), '\\input{sections/beds}\n')
  writeFileSync(join(src, 'sections/beds.tex'), 'The north bed dried out before the south one did.\n\\begin{equation}\nx = y\n\\end{equation}\n')
  writeFileSync(join(src, 'sections/pots.tex'), 'one\n')
  writeFileSync(join(src, 'old/pots.tex'), 'other\n')

  assert.equal(await projectSourcePath('garden', './beds.tex'), 'sections/beds.tex')
  assert.equal(await projectSourcePath('garden', './paper.tex'), 'paper.tex')
  assert.equal(await projectSourcePath('garden', './pots.tex'), 'pots.tex')

  // The equation's first line owns a box at the end of the paragraph above it.
  const at = (line, x) => `x1,${line}:${x * 65536},${100 * 65536}`
  writeFileSync(join(src, 'paper.synctex.gz'), gzipSync(['SyncTeX Version:1', `Input:1:${join(src, 'sections/beds.tex')}`, 'Unit:1', 'Magnification:1000', '{1',
    at(1, 10), at(1, 60), at(1, 110), at(2, 150), '}1', ''].join('\n')))
  const found = await getSourceFromPath('garden', 1, [{ x: 100, y: 100 }, { x: 160, y: 100 }], 'south one did.', [], 'paper')
  assert.deepEqual(found.lines.filter(line => line.highlighted).map(line => line.line), [1])
})
