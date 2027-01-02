import test from 'node:test'
import assert from 'node:assert/strict'
import { answerDrawings } from '../../../shared/answer-drawings.mjs'
import { firstDrawingPath, placeDrawings, placedDrawings } from '../src/core/drawings.mjs'
import { findWords, wordKeys } from '../src/core/drawing-words.mjs'

const stroke = (id, answer, [dx, dy] = [0, 0], more = {}) => ({ typeName: 'shape', type: 'draw', id: `shape:${id}`, index: `a${id}`, parentId: 'page:page', x: 900, y: 900, rotation: 0, opacity: 1, isLocked: false,
  props: { color: 'black', size: 'm', dash: 'draw', fill: 'none', isClosed: false, isComplete: true, isPen: true, scale: 1, scaleX: 1, scaleY: 1, segments: [{ type: 'free', points: [{ x: 0, y: 0, z: 0.5 }, { x: 30, y: 20, z: 0.5 }] }] },
  meta: answer ? { answer: { id: answer, dx, dy } } : {}, ...more })
const homework = body => `---\ntitle: T\n---\n\n::: {#exr-a .callout-exercise}\nQ\n:::\n\n::: {#ans-exr-a .callout-answer}\n${body}\n:::\n\n::: {#ans-exr-b .callout-answer}\n:::\n`

test('strokes are one picture for each answer, and scratch work is in none', () => {
  const drawings = answerDrawings([stroke(1, 'exr-a'), stroke(2, 'exr-a', [40, 0]), stroke(3, 'exr-b'), stroke(4, null)])
  assert.deepEqual([...drawings].map(([question, { shapes }]) => [question, shapes]), [['exr-a', ['shape:1', 'shape:2']], ['exr-b', ['shape:3']]])
  assert.equal(drawings.get('exr-a').svg.match(/<path d="M/g).length, 2)
})

test('the same strokes are the same picture wherever a screen has put them, in any order', () => {
  const here = [stroke(1, 'exr-a'), stroke(2, 'exr-a', [40, 0])]
  const there = [stroke(2, 'exr-a', [40, 0], { x: 5, y: 7 }), stroke(1, 'exr-a', [0, 0], { x: -3 })]
  assert.equal(answerDrawings(here).get('exr-a').path, answerDrawings(there).get('exr-a').path)
  assert.notEqual(answerDrawings(here).get('exr-a').path, answerDrawings([here[0]]).get('exr-a').path)
})

test('a picture goes after what is written, is changed where it is, and comes out with its last stroke', () => {
  const one = placeDrawings(homework('Some words.'), new Map([['exr-a', 'photos/exr-a-drawing-1.svg'], ['exr-b', firstDrawingPath('exr-b')]]))
  assert.match(one, /Some words\.\n\n!\[\]\(photos\/exr-a-drawing-1\.svg\)\n\n:::/)
  assert.deepEqual([...placedDrawings(one)], [['exr-a', 'photos/exr-a-drawing-1.svg'], ['exr-b', 'photos/exr-b-drawing-new.svg']])
  const moved = one.replace('Some words.', 'Some words.\n\nAnd after:').replace('\n\n:::\n\n::: {#ans-exr-b', '\n\nMore below.\n:::\n\n::: {#ans-exr-b')
  const two = placeDrawings(moved, new Map([['exr-a', 'photos/exr-a-drawing-2.svg']]))
  assert.equal(two, moved.replace('exr-a-drawing-1', 'exr-a-drawing-2'))
  const none = placeDrawings(two, new Map([['exr-a', null], ['exr-b', null]]))
  assert.doesNotMatch(none, /drawing/)
  assert.match(none, /Some words\.[^]*And after:[^]*More below\./)
})

test('two devices that each put a picture in leave one', () => {
  const twice = homework('![](photos/exr-a-drawing-new.svg){width=40%}\n\n![](photos/exr-a-drawing-7.svg)')
  const once = placeDrawings(twice, new Map([['exr-a', 'photos/exr-a-drawing-9.svg']]))
  assert.equal(once.match(/-drawing-/g).length, 1)
  assert.match(once, /-9\.svg\)\{width=40%\}/)
  assert.equal(placedDrawings(once).get('exr-a'), 'photos/exr-a-drawing-9.svg')
})

const words = (keys, text, more = {}) => ({ w: 300, h: 24 * keys.length, keys: keys.map((key, index) => [key, index * 24]), runs: [{ t: text, x: 0, y: 17, w: 120, s: 17, f: 'Roboto' }, ...(more.runs || [])] })
const over = (id, key, text, more = {}) => stroke(id, 'exr-a', [0, -200], { meta: { answer: { id: 'exr-a', dx: 0, dy: -200, on: { key, n: more.n ?? 0, all: ['k1', 'k2'], x: 10, y: 8, at: more.at ?? 1, words: words(more.keys || [key], text, more) } } } })
const top = (svg, text) => Number(new RegExp(`<g transform="translate\\(0 ([\\d.]+)\\)"[^>]*>(?:(?!</g>).)*${text}`).exec(svg)[1])

test('ink on typed words comes with the words, in their order, and other ink below', () => {
  const { svg } = answerDrawings([stroke(3, 'exr-a', [0, 5]), over(2, 'k2', 'Second line', { n: 1 }), over(1, 'k1', 'First <line>')]).get('exr-a')
  assert.match(svg, />With handwriting:<.*>First &lt;line&gt;<\/text>/)
  assert.doesNotMatch(answerDrawings([stroke(3, 'exr-a', [0, 5])]).get('exr-a').svg, /With handwriting/)
  assert.ok(top(svg, 'Second') > top(svg, 'First'))
  assert.equal(svg.match(/<path d="M/g).length, 3)
  const long = answerDrawings([over(1, 'k1', 'Long', { runs: [{ t: 'end', x: 480, y: 17, w: 40, s: 17, f: 'KaTeX_Main' }] })]).get('exr-a').svg
  assert.ok(Number(/width="(\d+)"/.exec(long)[1]) >= 520, 'the end of a long formula is cut off')
  // All of it is inside the picture.
  const [, , width, height] = /viewBox="(\S+) (\S+) (\S+) (\S+)"/.exec(svg).slice(1).map(Number)
  assert.ok(width >= 300 && height > 24 * 2 + 20, `${width} by ${height}`)
})

test('words that several strokes are on are there once, as they read last', () => {
  const { svg } = answerDrawings([over(1, 'k1', 'Earlier'), over(2, 'k1', 'Later', { at: 9 })]).get('exr-a')
  assert.match(svg, />Later</)
  assert.doesNotMatch(svg, />Earlier</)
  const ring = answerDrawings([over(1, 'k2', 'Alone', { n: 1 }), over(2, 'k1', 'Together', { keys: ['k1', 'k2'] })]).get('exr-a').svg
  assert.doesNotMatch(ring, />Alone</)
})

test('what a stroke says it is on cannot put anything else in a picture', () => {
  const runs = [{ t: '"><script>x</script>', x: 0, y: 0, w: 1, s: 9, f: 'a\' onload="x' }, { m: [1, 0, 0, 1, 0, 0], k: [0, 0, 9, 9], p: 'M0 0"/><script/>' }, { r: [0, 0, '9"', 1] }]
  const { svg } = answerDrawings([over(1, 'k1', '<script>', { runs })]).get('exr-a')
  assert.doesNotMatch(svg, /<script|onload/)
  // Nonsense is no words: the stroke is still drawn.
  const bad = over(1, 'k1', 'x')
  bad.meta.answer.on.words = { keys: 7 }
  assert.match(answerDrawings([bad]).get('exr-a').svg, /<path d="M/)
})

test('a paragraph is found again after words are changed, or others are put before it', () => {
  const was = wordKeys(['One.', 'Two.', 'Two.', 'Three.'])
  assert.equal(new Set(was).size, 4)
  assert.equal(findWords(was, 1, wordKeys(['Before.', 'One.', 'Two.', 'Two.', 'Three.'])), 2)
  const changed = ['One.', 'Two.', 'Two.', 'Three, changed.']
  assert.equal(findWords(was, 3, wordKeys(changed), 'Three.', changed), 3)
  // Written over by something else, it is gone.
  const other = ['One.', 'Two.', 'Two.', 'Another thing.']
  assert.equal(findWords(was, 3, wordKeys(other), 'Three.', other), -1)
  // A plot says nothing, and is the one in the same place when its code is changed.
  assert.equal(findWords(was, 3, wordKeys(['One.', 'Two.', 'Two.', 'plot(2)']), '', ['One.', 'Two.', 'Two.', '']), 3)
  assert.equal(findWords(was, 3, wordKeys(['One.', 'Two.', 'Two.'])), -1)
  const now = ['Something above.', 'Surely one.', 'Two.', 'Two.', 'Three.']
  assert.equal(findWords(was, 0, wordKeys(now), 'One.', now), 1)
})
