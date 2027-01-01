import test from 'node:test'
import assert from 'node:assert/strict'
import { answerDrawings, firstDrawingPath, placeDrawings, placedDrawings } from '../src/core/drawings.mjs'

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
