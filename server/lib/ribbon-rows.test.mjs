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

test('a displayed equation has its lines to itself: words beside it that leave no trace are on none of them', () => {
  const text = 'The level is now\n\\[\na = b\n\\]\nwhere\n\\[\nc = d\n\\]\nso it is high\n'
  const version = paperVersion({ commit: 'c2', files: new Map(), texts: new Map([['main.tex', text]]), roots: ['main.tex'] })
  const lineMap = []
  text.split('\n').slice(0, -1).forEach((line, i) => {
    for (const { index, 0: word } of i && i < 8 ? [{ index: 0, 0: line }] : line.matchAll(/\S+/g)) lineMap.push({ file: 'main.tex', generatedLine: lineMap.length + 1, line: i + 1, startCol: index, endCol: index + word.length, text: word })
  })
  const line = word => lineMap.find(({ text }) => text === word).generatedLine, closes = lineMap.filter(({ text }) => text === '\\]').map(({ generatedLine }) => generatedLine)
  // TeX sets all three lines of the first equation under the line it ends on, finishes the line before them there, and starts the line after the second where that one ends. "now" and "where" leave no trace, and the line "where" is on only names what ended it.
  const records = [[100, line('The')], [100, line('is')], [100, closes[0]], [120, closes[0]], [132, closes[0]], [144, closes[0]], [164, line('c = d'), true], [184, line('c = d')], [204, closes[1]], [204, line('so')], [204, line('it')]]
    .map(([y, generated, only]) => ({ page: 1, y, inputId: 1, line: generated, ...(only && { only }) }))
  const rows = printedRows({ records, fileOf: () => 'main.tex', lineMap, version })
  const says = index => text.slice(version.sentences[index].from, version.sentences[index].to).replace(/\s+/g, ' ')
  const first = '\\[ a = b \\]', second = '\\[ c = d \\]'
  assert.deepEqual(rows.slice(0, 4).map(row => [row.sentences.map(says), row.maybe.map(says)]), [[['The level is now'], []], [[first], []], [[first], []], [[first], []]])
  // So if "where" changes, its own line can't be green, and the equations' can.
  assert.ok(rows[4].maybe.map(says).includes('where'))
  assert.deepEqual([rows[5].sentences.map(says), rows[5].maybe], [[second], []])
  assert.deepEqual([rows[6].sentences.map(says), rows[6].maybe], [['so it is high'], []])
})
