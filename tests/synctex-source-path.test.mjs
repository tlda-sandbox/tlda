/**
 * A synctex records the absolute path of each input at build time. Builds run
 * in an instance directory that is gone afterwards, so a recorded path has to
 * be mapped back to the project's source.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { synctexInputToRel } from '../server/routes/history.mjs'

const srcDir = '/data/projects/paper/source'

test('a recorded path maps to its place in the project, from the source folder or a finished build', () => {
  assert.equal(synctexInputToRel(`${srcDir}/chapters/one.tex`, srcDir), 'chapters/one.tex')
  assert.equal(synctexInputToRel('/tmp/tlda-build-instance-QMhD52/paper/source/chapters/one.tex', srcDir), 'chapters/one.tex')
})

test('a path from anywhere else maps to nothing', () => {
  for (const path of ['/data/projects/paper/source-old/one.tex', '/usr/share/texlive/article.cls', '/tmp/tlda-build-instance-Q/paper/source/../secret', null]) {
    assert.equal(synctexInputToRel(path, srcDir), null)
  }
})
