import test from 'node:test'
import assert from 'node:assert/strict'
import { outlineLinkTarget } from './outline-link.mjs'

const page = 'https://tlda.example.test/?project=paper'

test('an outline link names its project, file, section and depth', () => {
  const href = '/?project=paper&outline=revision/sections/introduction.tex&section=Related+work&depth=4'
  assert.deepEqual(outlineLinkTarget(href, page), { project: 'paper', file: 'revision/sections/introduction.tex', section: 'Related work', depth: 4 })
  assert.deepEqual(outlineLinkTarget('/?project=notes&outline=note.md', page), { project: 'notes', file: 'note.md' })
})

test('a link that is not an outline link of this server opens as an ordinary link', () => {
  assert.equal(outlineLinkTarget('/?project=paper', page), null)
  assert.equal(outlineLinkTarget('/?outline=note.md', page), null)
  assert.equal(outlineLinkTarget('/docs/paper/app/index.html?project=paper&outline=note.md', page), null)
  assert.equal(outlineLinkTarget('https://elsewhere.example.test/?project=paper&outline=note.md', page), null)
  assert.equal(outlineLinkTarget('http://[', page), null)
  assert.deepEqual(outlineLinkTarget('/?project=paper&outline=a.tex&depth=9', page), { project: 'paper', file: 'a.tex' })
})
