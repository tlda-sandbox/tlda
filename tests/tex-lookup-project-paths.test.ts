import assert from 'node:assert/strict'
import test from 'node:test'
import { filesShareTexDocument, withProjectPaths } from '../src/lookupLine'

const entry = (page: number) => ({ page, x: 0, y: 100, content: '' })
const lookup = {
  meta: { texFile: 'main.tex', generated: '', totalLines: 9, inputFiles: ['intro.tex', 'notes.tex'], documentFileGroups: [['main.tex', 'intro.tex', 'notes.tex']] },
  lines: { 'main.tex:4': entry(1), 'intro.tex:3': entry(2), 'notes.tex:1': entry(3) },
}

test('a file kept in a folder is found by its path in the project', () => {
  const placed = withProjectPaths(lookup, ['main.tex', 'sections/intro.tex', 'a/notes.tex', 'b/notes.tex'])
  assert.deepEqual(Object.keys(placed.lines), ['main.tex:4', 'sections/intro.tex:3', 'notes.tex:1'])
  assert.ok(filesShareTexDocument(placed, 'sections/intro.tex', 'main.tex'))
  assert.equal(filesShareTexDocument(lookup, 'sections/intro.tex', 'other/intro.tex'), false)
})

test('nothing changes when the project files are not known', () => {
  assert.deepEqual(withProjectPaths(lookup, []).lines, lookup.lines)
})
