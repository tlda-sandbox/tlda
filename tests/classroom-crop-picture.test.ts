import assert from 'node:assert/strict'
import test from 'node:test'
import { centeredCrop, fitCrop } from '../src/classroom/cropPicture'

function crop(naturalWidth: number, naturalHeight: number) {
  return centeredCrop({ naturalWidth, naturalHeight } as HTMLImageElement)
}

test('dragging moves a square in upright source pixels and stops at either edge', () => {
  const tall = crop(800, 1600)
  const wide = crop(1600, 800)
  assert.deepEqual([tall.x, tall.y, tall.side], [0, 400, 800])
  assert.deepEqual([wide.x, wide.y, wide.side], [400, 0, 800])
  const from = { x: 0.5, y: 0.5 }
  const to = { x: 2, y: -1 }
  assert.equal(fitCrop(tall, 1, from, to).y, 800)
  assert.equal(fitCrop(wide, 1, from, to).x, 0)
  assert.equal(fitCrop(tall, 1, to, from).y, 0)
  assert.equal(fitCrop(wide, 1, to, from).x, 800)
})

test('zoom keeps the pinch point still and never crops below the output resolution', () => {
  const full = crop(1600, 800)
  const point = { x: 0.25, y: 0.75 }
  const half = fitCrop(full, 2, point, point)
  assert.deepEqual([half.x, half.y, half.side], [500, 300, 400])
  assert.equal(fitCrop(half, 2).side, 384)
  assert.deepEqual(fitCrop(half, 0.5, point, point), full)
  const small = crop(300, 200)
  assert.deepEqual(fitCrop(small, 2), small)
})
