import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('')
Object.assign(globalThis, { DOMParser: dom.window.DOMParser, document: dom.window.document, Node: dom.window.Node })
const { findLetters, letterBoxes, lettersOf, lettersUnder, readPaperPage, rememberLetters } = await import('../src/paperLetters')

/** A page as dvisvgm writes one: a <text>, with each word placed on its own. */
const page = (...lines: string[]) => `<svg xmlns='http://www.w3.org/2000/svg' viewBox='-72 -72 612 792'><defs><text>not on the page</text></defs><style>text.f8 {font-family:cmr10;font-size:10px}</style><g><text class='f8' x='0' y='20'>${lines.map((line, i) =>
  line.split(' ').map((word, j) => `<tspan x='${j * 40}'${j ? '' : ` y='${20 + i * 12}'`}>${word}</tspan>`).join('')).join('')}</text></g></svg>`
const read = (...lines: string[]) => readPaperPage(page(...lines), 0)!.letters
const text = (letters: { c: string }[] | null) => letters && letters.map(letter => letter.c).join('')
const nowhere = () => 0
const wanted = (ink: string, before = '', after = '') => ({ before: lettersOf(before), ink: lettersOf(ink), after: lettersOf(after) })

test('letters are read in order, without spaces, hyphens or anything that is not on the page', () => {
  assert.equal(text(read('an eﬀec- tive', 'bound')), 'aneffectivebound')
  assert.equal(lettersOf('an ef-\nfective bound'), 'aneffectivebound')
})

test('of two copies of the same words, the one with the same words around it is found', () => {
  const letters = read('the long ladder leans here', 'bring the long ladder inside')
  const second = wanted('long ladder', 'leans here bring the', 'inside')
  const found = findLetters(letters, second, { inSource: true, distance: letter => letter.run.y })!
  assert.equal(found[0].run.y, 32)
  assert.equal(findLetters(letters, wanted('long ladder'), { inSource: true, distance: letter => Math.abs(letter.run.y - 20) })![0].run.y, 20, 'nothing to tell them apart: the one it is on')
  assert.equal(findLetters(letters, wanted('long ladder'), { inSource: true, distance: letter => Math.abs(letter.run.y - 60) }), null, 'or none')
})

test('words that were deleted are not found in a copy of them somewhere else', () => {
  const letters = read('the long ladder leans here', 'something quite different now')
  const gone = wanted('long ladder', 'when it rains bring the', 'inside before dark')
  assert.equal(findLetters(letters, gone, { inSource: false, distance: () => 300 }), null)
})

test('mathematics is found though the highlighter read it in another order', () => {
  const letters = read('average of x 2 i + αy i over all')
  assert.equal(text(findLetters(letters, wanted('2 of x + αy over i i'), { inSource: true, distance: nowhere })), 'ofx2i+αyiover')
})

test('a highlight over a number TeX changed is found by the words on either side', () => {
  const letters = read('it follows from Lemma 12 that the harvest is finite')
  assert.equal(text(findLetters(letters, wanted('Lemma 9', 'it follows from', 'that the harvest'), { inSource: true, distance: nowhere })), 'Lemma12')
  assert.equal(findLetters(letters, wanted('Lemma 9', 'it follows from', 'that the harvest'), { inSource: false, distance: nowhere }), null)
  assert.equal(findLetters(letters, wanted('sparsity', 'it follows from', 'that the harvest'), { inSource: true, distance: nowhere }), null, 'other words in the same place are not the ones that were marked')
})

test('what is remembered finds the same words again after a rebuild', () => {
  const [kept] = lettersUnder(page('the long ladder leans here', 'bring the long ladder inside'), ['long ladder'], [{ x: 80, y: 23.5, w: 70, h: 11.5 }])!
  assert.deepEqual([kept.before.endsWith('bringthe'), kept.ink, kept.after], [true, 'longladder', 'inside'])
  const letters = read('One more thing to say', 'the long ladder leans here and', 'bring the long ladder inside')
  const found = findLetters(letters, kept, { inSource: true, distance: letter => letter.run.y })!
  assert.equal(found[0].run.y, 44)
  assert.equal(rememberLetters(letters, found).ink, 'longladder')
})

test('there is one box for each baseline', () => {
  const letters = read('ends with a cracked', 'blue bucket')
  const found = findLetters(letters, wanted('cracked blue'), { inSource: true, distance: nowhere })!
  const boxes = letterBoxes(found, found.map(({ run, at }) => [run.x + at * 5, run.x + at * 5 + 5] as [number, number]))
  assert.deepEqual(boxes, [{ x: 120, y: 11.5, w: 35, h: 11.5 }, { x: 0, y: 23.5, w: 20, h: 11.5 }])
})
