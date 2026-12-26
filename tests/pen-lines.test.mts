import assert from 'node:assert/strict'
import test from 'node:test'
import { besideWords, couldBeLine, inkMeets, moveLine, strokesOf, wordsMarked, type Box, type Ink } from '../src/penLines'

// Three lines of 20-high text, 28 apart, words 60 wide with 6 between them.
const words: Box[] = [0, 28, 56].flatMap(y => Array.from({ length: 6 }, (_, i) => ({ x: i * 66, y, w: 60, h: 20 })))
const line = (x0: number, x1: number, y: number, wave = 1): Ink[] => Array.from({ length: 13 }, (_, i) => ({ x: x0 + (x1 - x0) * i / 12, y: y + (i % 2 ? wave : -wave), z: 0.3 + i / 40 }))
const round = (ink: Ink[]) => ink.map(({ x, y }) => [Math.round(x), Math.round(y)])
const extent = (ink: Ink[]) => [Math.min(...ink.map(p => p.x)), Math.max(...ink.map(p => p.x))].map(Math.round)

test('a line under or through words marks them, and no others', () => {
  assert.deepEqual(wordsMarked(line(66, 192, 22), words), [1, 2], 'under two words of the first line')
  assert.deepEqual(wordsMarked(line(66, 126, 38), words), [7], 'through a word of the second')
  assert.deepEqual(wordsMarked(line(60, 134, 22), words), [1], 'running a little past it at both ends')
  assert.deepEqual(wordsMarked(line(70, 100, 78), words), [13], 'under part of a word')
  assert.deepEqual(wordsMarked(line(66, 126, 26), words), [1], 'low, close to the line below')
  assert.deepEqual(wordsMarked(line(192, 66, 22), words), [1, 2], 'drawn from right to left')
})

test('other ink marks no words', () => {
  const circle: Ink[] = Array.from({ length: 25 }, (_, i) => ({ x: 96 + 40 * Math.cos(i * Math.PI / 12), y: 38 + 16 * Math.sin(i * Math.PI / 12) }))
  assert.equal(wordsMarked(circle, words), null, 'a circle around a word')
  assert.equal(wordsMarked(line(66, 126, 110), words), null, 'a line in the space below the text')
  assert.equal(wordsMarked(line(330, 600, 22), words), null, 'a line that mostly runs beside the text')
  assert.equal(wordsMarked(line(66, 72, 38, 0), words), null, 'a dash')
  assert.equal(couldBeLine(line(66, 80, 38, 9)), false, 'a letter')
  assert.equal(wordsMarked([], words), null)
})

test('a line keeps its shape and its place beside words that have moved or stretched', () => {
  const ink = line(60, 134, 22)
  assert.deepEqual(round(moveLine([ink], [words[1]], [{ ...words[1], x: 200, y: 56 }])[0]), round(ink.map(p => ({ x: p.x + 134, y: p.y + 56 }))))
  const [wider] = moveLine([ink], [words[1]], [{ x: 0, y: 0, w: 90, h: 20 }])
  assert.deepEqual(extent(wider), [-6, 98], 'the ends run past the words as far as they did')
  assert.equal(wider[3].z, ink[3].z, 'with the same pressure')
})

test('a line is cut where its words break onto another line, and joined when they come back', () => {
  const was = [{ x: 66, y: 0, w: 126, h: 20 }], now = [{ x: 330, y: 0, w: 60, h: 20 }, { x: 0, y: 28, w: 66, h: 20 }]
  const ink = line(66, 192, 22), split = moveLine([ink], was, now)
  assert.equal(split.length, 2)
  assert.deepEqual([extent(split[0]), extent(split[1])], [[330, 390], [0, 66]])
  assert.ok(split[0].every(p => p.y < 25) && split[1].every(p => p.y > 45), 'each under its own words')
  const [whole, ...rest] = moveLine(split, now, was)
  assert.equal(rest.length, 0)
  assert.deepEqual([extent(whole), Math.max(...whole.map((p, i) => i ? Math.hypot(p.x - whole[i - 1].x, p.y - whole[i - 1].y) : 0)) < 13], [[66, 192], true], 'one line again, with no jump in it')
  const back = moveLine(moveLine([line(192, 66, 22)], was, now), now, was)[0]
  assert.ok(back.every((p, i) => !i || p.x <= back[i - 1].x + 0.01), 'one drawn from right to left still runs that way')
  const twice = moveLine([[...ink, ...line(192, 66, 25)]], was, now)
  assert.deepEqual(twice.map(extent), [[330, 390], [0, 66]], 'a line drawn there and back')
})

test('a line that was dragged off its words is known by where it is', () => {
  assert.equal(besideWords([line(66, 126, 22)], [words[1]]), true)
  assert.equal(besideWords([line(66, 126, 32)], [words[1]]), true, 'a little low')
  assert.equal(besideWords([line(66, 126, 52)], [words[1]]), false)
  assert.equal(besideWords([line(266, 326, 22)], [words[1]]), false)
})

test('a mark is painted in pieces only when its words are on several lines', () => {
  const shape = (pieces: number, rects?: number) => ({ props: { segments: Array(pieces).fill({}) }, meta: rects ? { anchoredRects: Array(rects).fill({}) } : {} })
  assert.equal(strokesOf(shape(2)).length, 1, 'a hand can make several segments in one stroke')
  assert.equal(strokesOf(shape(2, 1)).length, 1)
  assert.deepEqual(strokesOf(shape(2, 2)).map(stroke => stroke.props.segments.length), [1, 1])
})

test('strokes meet where they cross or nearly touch, however far apart their points are', () => {
  const bottom = [{ x: 0, y: 100 }, { x: 200, y: 100 }], through = [{ x: 100, y: 0 }, { x: 100, y: 180 }]
  assert.equal(inkMeets(bottom, [{ x: 205, y: 0 }, { x: 205, y: 96 }], 8), true, 'the corner of a box')
  assert.equal(inkMeets(bottom, [{ x: 60, y: 130 }, { x: 90, y: 112 }], 8), false, 'a note beneath it')
  assert.equal(inkMeets(bottom, through, 8), true, 'a crossing far from any point')
})
