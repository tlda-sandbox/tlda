import assert from 'node:assert/strict'
import test from 'node:test'
import { besideWords, couldBeLine, inkMeets, moveLine, moveRing, ringHolds, sameInk, strokesOf, wordsMarked, wordsRinged, type Box, type Ink } from '../src/penLines'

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

const ring = (x0: number, x1: number, y0: number, y1: number, turns = 1): Ink[] => Array.from({ length: 41 }, (_, i) => {
  const at = Math.PI + turns * i * Math.PI / 20
  return { x: (x0 + x1) / 2 + (x1 - x0) / 2 * Math.cos(at), y: (y0 + y1) / 2 + (y1 - y0) / 2 * Math.sin(at), z: 0.5 }
})
const height = (ink: Ink[]) => [Math.min(...ink.map(p => p.y)), Math.max(...ink.map(p => p.y))].map(Math.round)

test('a ring marks the words inside it, and no others', () => {
  assert.deepEqual(wordsRinged(ring(56, 268, 20, 56), words), [[7, 8, 9]], 'three words')
  assert.deepEqual(wordsRinged(ring(56, 268, 20, 56, 1.3), words)?.flat(), [7, 8, 9], 'closed with a flourish')
  assert.deepEqual(wordsRinged(ring(56, 268, 20, 56, 2), words)?.flat(), [7, 8, 9], 'drawn round twice')
  assert.deepEqual(wordsRinged(ring(60, 190, 20, 56, 0.92), words)?.flat(), [7, 8], 'not quite closed')
  assert.deepEqual(wordsRinged(ring(40, 290, -12, 60), words), [[1, 2, 3], [7, 8, 9]], 'on two lines')
  assert.deepEqual(wordsRinged(ring(56, 268, 20, 56), [...words, { x: 160, y: 40, w: 6, h: 12 }]), [[7, 8, 18, 9]], 'with a subscript')
  assert.deepEqual(wordsRinged(ring(56, 268, 20, 72), [words[7], words[8], words[9], { x: 160, y: 52, w: 6, h: 12 }]), [[0, 1, 2]], 'not a superscript of the next line')
  assert.equal(wordsRinged(ring(56, 268, 20, 56, 0.6), words), null, 'half a ring')
  assert.equal(wordsRinged(ring(60, 72, 30, 42), words), null, 'a letter o written over the text')
  assert.equal(wordsRinged(ring(410, 500, 20, 56), words), null, 'a ring in the margin')
  assert.equal(wordsRinged(line(66, 192, 22), words), null, 'a line')
})

test('a ring moves whole with its words, across and down', () => {
  const ink = ring(56, 268, 20, 56), was = [{ x: 66, y: 28, w: 192, h: 20 }]
  assert.deepEqual(round(moveRing([ink], was, [{ x: 166, y: 56, w: 192, h: 20 }])[0]), round(ink.map(p => ({ x: p.x + 100, y: p.y + 28 }))))
  assert.deepEqual(extent(moveRing([ink], was, [{ x: 66, y: 28, w: 202, h: 20 }])[0]), [61, 273], 'not stretched when the spaces between them are')
  const two = ring(40, 290, -12, 60), [moved, ...rest] = moveRing([two], [{ x: 66, y: 0, w: 192, h: 20 }, { x: 66, y: 28, w: 192, h: 20 }], [{ x: 66, y: 28, w: 192, h: 20 }, { x: 66, y: 56, w: 192, h: 20 }])
  assert.deepEqual([rest.length, round(moved)], [0, round(two.map(p => ({ x: p.x, y: p.y + 28 })))], 'one around words on two lines')
})

test('a ring opens where its words break onto another line, and closes when they come back', () => {
  const ink = ring(56, 268, 20, 56), was = [{ x: 66, y: 28, w: 192, h: 20 }], now = [{ x: 264, y: 28, w: 126, h: 20 }, { x: 0, y: 56, w: 60, h: 20 }]
  const pieces = moveRing([ink], was, now)
  const [first, second] = [pieces.filter(p => p.every(({ x }) => x > 200)), pieces.filter(p => p.every(({ x }) => x < 100))].map(part => part.flat())
  assert.equal(first.length + second.length, pieces.flat().length)
  assert.deepEqual([extent(first), extent(second)], [[254, 390], [0, 70]], 'each part around its own words, past their outer ends as far as before')
  assert.ok(height(first)[0] < 28 && height(first)[1] > 48 && height(second)[0] < 56 && height(second)[1] > 76)
  assert.equal(ringHolds(pieces, now), true)
  const [whole, ...rest] = moveRing(pieces, now, was)
  assert.equal(rest.length, 0)
  assert.deepEqual([extent(whole), height(whole)], [extent(ink), height(ink)])
  assert.ok(whole.every((p, i) => !i || Math.hypot(p.x - whole[i - 1].x, p.y - whole[i - 1].y) < 20), 'one ring again, with no jump in it')
})

test('a ring that was dragged off its words is known by where it is', () => {
  assert.equal(ringHolds([ring(56, 268, 20, 56)], [{ x: 66, y: 28, w: 192, h: 20 }]), true)
  assert.equal(ringHolds([ring(56, 268, 60, 96)], [{ x: 66, y: 28, w: 192, h: 20 }]), false)
})

test('the same ink handed back by a save has not changed', () => {
  const mark = (x: number, path: string) => ({ x, y: 1, rotation: 0, props: { segments: [{ path }] } })
  assert.equal(sameInk(mark(0, 'AAAA'), mark(0, 'AAAA')), true)
  assert.equal(sameInk(mark(0, 'AAAA'), mark(0, 'AAAB')), false, 'the stroke went on')
  assert.equal(sameInk(mark(0, 'AAAA'), mark(5, 'AAAA')), false, 'it moved')
})
