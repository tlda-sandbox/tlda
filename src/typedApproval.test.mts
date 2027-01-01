// @ts-expect-error node types are not in the app's tsconfig
import assert from 'node:assert/strict'
// @ts-expect-error node types are not in the app's tsconfig
import test from 'node:test'
import { approvedAfter, followTyping, replacing, typedSentences, type Step } from './typedApproval.ts'

const START = 'One is dry. Two is wet. Three is new.'
const sentencesOf = (text: string) => [...text.matchAll(/[^.\s][^.]*\./g)].map(m => [m.index, m.index + m[0].length] as [number, number])
const run = (approved: string[], edits: Array<[mine: boolean, find: string, put: string]>) => {
  let text = START
  const ranges = sentencesOf(START).filter(([a, b]) => approved.includes(START.slice(a, b)))
  const steps: Step[] = edits.map(([mine, find, put]) => {
    const from = text.indexOf(find)
    assert.ok(from >= 0, find)
    text = text.slice(0, from) + put + text.slice(from + find.length)
    return { mine, edits: [{ from, to: from + find.length, insert: put.length }] }
  })
  return typedSentences(text, sentencesOf(text), followTyping(ranges, steps)).map(([a, b]) => text.slice(a, b))
}

test('a word typed into an approved sentence', () => assert.deepEqual(run(['One is dry.'], [[true, 'dry', 'damp']]), ['One is damp.']))
test('a word typed into one nobody approved does not approve the rest of it', () => assert.deepEqual(run([], [[true, 'dry', 'damp']]), []))
test('a whole sentence typed', () => assert.deepEqual(run([], [[true, 'Three', 'It is mine. Three']]), ['It is mine.']))
test('somebody else in the same sentence', () => {
  assert.deepEqual(run(['One is dry.'], [[true, 'dry', 'damp'], [false, 'One', 'Seven']]), [])
  assert.deepEqual(run(['One is dry.'], [[false, ' is', ''], [true, 'dry', 'damp']]), [])
})
test('somebody else elsewhere', () => assert.deepEqual(run(['One is dry.'], [[false, '', 'New. '], [true, 'dry', 'damp'], [false, 'Two', 'Six']]), ['One is damp.']))
test('a sentence taken out: its approved neighbours are read together', () => assert.deepEqual(run(['One is dry.', 'Three is new.'], [[true, 'Two is wet. ', '']]), ['One is dry.', 'Three is new.']))
test('typed, then typed over by somebody else', () => assert.deepEqual(run([], [[true, 'Three', 'It is mine. Three'], [false, 'mine', 'ours']]), []))

test('the ribbon runs on through an approved change, but not where something else is gone', () => {
  const at = (text: string, broken = -1) => ({ text, sentences: sentencesOf(text).map(([a, b], n) => [a, b, true, n === broken] as [number, number, boolean, boolean]) })
  const after = START.replace('wet', 'soaked'), from = START.indexOf('wet')
  const steps: Step[] = [{ mine: true, edits: [{ from, to: from + 3, insert: 6 }] }]
  const said = (broken?: number) => approvedAfter(at(START, broken), at(after), steps).map(([a, b]) => after.slice(a, b))
  assert.deepEqual(said(), ['One is dry.', 'Two is soaked.', 'Three is new.'])
  assert.deepEqual(said(1), ['Two is soaked.', 'Three is new.'])
})

test('a word typed beside an equation approves all of its sentence, and nothing of one that was not', () => {
  const text = 'One is dry. The level is \\[ L \\] where L is low. Three is new.', after = text.replace('low', 'high')
  const pieces = ['One is dry.', 'The level is', '\\[ L \\]', 'where L is low.', 'Three is new.']
  const at = (text: string, approved: (n: number) => boolean) => ({ text, sentences: pieces.map((piece, n) => { const says = text === after ? piece.replace('low', 'high') : piece; return [text.indexOf(says), text.indexOf(says) + says.length, approved(n), false, false, n === 2 || n === 3] as [number, number, boolean, boolean, boolean, boolean] }) })
  const from = text.indexOf('low'), steps: Step[] = [{ mine: true, edits: [{ from, to: from + 3, insert: 4 }] }]
  const said = (approved: (n: number) => boolean) => approvedAfter(at(text, approved), at(after, () => false), steps).map(([a, b]) => after.slice(a, b))
  assert.deepEqual(said(() => true), ['One is dry.', 'The level is \\[ L \\] where L is high.', 'Three is new.'])
  assert.deepEqual(said(n => n === 2), [])
  assert.deepEqual(said(n => n !== 2), [])
})

test('typing in a sentence somebody else approved approves that one, and not the ones beside it', () => {
  const after = START.replace('wet', 'soaked')
  const from = START.indexOf('wet'), steps: Step[] = [{ mine: true, edits: [{ from, to: from + 3, insert: 6 }] }]
  const at = (text: string, own: number[]) => ({ text, sentences: sentencesOf(text).map(([a, b], n) => [a, b, own.includes(n), false, true] as [number, number, boolean, boolean, boolean]) })
  const said = (own: number[]) => approvedAfter(at(START, own), at(after, []), steps).map(([a, b]) => after.slice(a, b))
  assert.deepEqual(said([]), ['Two is soaked.'])
  assert.deepEqual(said([2]), ['Two is soaked.', 'Three is new.'])
})

test('an edit is approved where another was saved before it in the same file', () => {
  const before = 'Aa is one. Bb is two. Cc is three. Dd is four. Ee is five and rather long, so that it says where it is. Ff is six. Gg is seven.'
  const at = before.indexOf('Ff is six.'), place = { from: at, to: at + 'Ff is six.'.length }
  const known = (text: string, approved: boolean) => ({ text, sentences: sentencesOf(text).map(([a, b]) => [a, b, approved, false] as [number, number, boolean, boolean]) })
  const said = (after: string) => { const steps = replacing(before, place, 'Ff is 6.', after); return steps && approvedAfter(known(before, true), known(after, false), steps).map(([a, b]) => after.slice(a, b)) }
  const alone = before.replace('Ff is six.', 'Ff is 6.')
  assert.ok(said(alone)?.includes('Ff is 6.'))
  // Somebody else's change is not approved with it.
  const both = said(alone.replace('Bb is two.', 'Bb is a pair of things.'))
  assert.ok(both?.includes('Ff is 6.'))
  assert.ok(!both?.some(text => text.startsWith('Bb')))
  assert.equal(replacing(before, place, 'Ff is 6.', before), null)
})
