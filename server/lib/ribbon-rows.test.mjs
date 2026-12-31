import assert from 'node:assert/strict'
import test from 'node:test'
import { paperVersion } from './approved-text.mjs'
import { printedRows } from './ribbon-rows.mjs'

test('a blank last line set down where its block began puts no doubt on the block’s first line', () => {
  const text = 'One here.\nTwo here.\nThree here.\n\n'
  const version = paperVersion({ commit: 'c1', files: new Map(), texts: new Map([['main.tex', text]]), roots: ['main.tex'] })
  // Each word is a generated line, as the word index has it; "here." of the last sentence leaves no trace.
  const lineMap = []
  text.split('\n').slice(0, 4).forEach((line, i) => {
    const words = line ? [...line.matchAll(/\S+/g)].map(m => [m.index, m.index + m[0].length]) : [[0, 0]]
    for (const [startCol, endCol] of words) lineMap.push({ file: 'main.tex', generatedLine: lineMap.length + 1, line: i + 1, startCol, endCol, text: line.slice(startCol, endCol) })
  })
  const at = [100, 100, 112, 112, 124, null, 100]
  const records = at.flatMap((y, i) => y === null ? [] : [{ page: 1, y, inputId: 1, line: i + 1 }])
  const rows = printedRows({ records, fileOf: () => 'main.tex', lineMap, version })
  const says = index => version.sentences[index] && text.slice(version.sentences[index].from, version.sentences[index].to)
  assert.deepEqual(rows.map(row => [row.sentences.map(says), row.maybe.map(says)]), [[['One here.'], []], [['Two here.'], []], [['Three here.'], []]])
})
