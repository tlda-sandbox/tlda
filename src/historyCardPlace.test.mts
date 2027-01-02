// @ts-expect-error node types are not in the app's tsconfig
import test from 'node:test'
// @ts-expect-error node types are not in the app's tsconfig
import assert from 'node:assert/strict'
import { cardRect, cardWidth, openingPlace, placeOf, readPlace, resized } from './historyCardPlace.ts'

const room = { w: 1000, h: 800 }
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.01, `${a} is not ${b}`)

test('a longer card grows away from the edge it is near', () => {
  const low = placeOf({ left: 600, top: 600, w: 300, h: 100 }, room)
  assert.deepEqual(low.from, { x: 'right', y: 'bottom' })
  const taller = cardRect(low, 260, room)
  near(taller.top + taller.h, 700)
  const high = cardRect(placeOf({ left: 20, top: 40, w: 300, h: 100 }, room), 260, room)
  near(high.top, 40)
  near(high.left, 20)
})

test('a card stays in the window, whatever its height or the window\'s', () => {
  const place = placeOf({ left: 690, top: 350, w: 300, h: 100 }, room)
  for (const window of [room, { w: 500, h: 400 }, { w: 320, h: 900 }]) for (const h of [60, 200, 320]) {
    const rect = cardRect(place, h, window)
    assert.ok(rect.left >= 8 && rect.top >= 8 && rect.left + rect.w <= window.w - 8 && rect.top + h <= window.h - 64, JSON.stringify({ window, rect }))
  }
  const dragged = cardRect(placeOf({ left: 2000, top: -500, w: 300, h: 100 }, room), 100, room)
  assert.deepEqual([dragged.left, dragged.top], [692, 8])
  // Put down on the clock, it stops above it, and a longer one still does.
  const low = placeOf({ left: 20, top: 790, w: 300, h: 100 }, room)
  for (const h of [100, 400]) near(cardRect(low, h, room).top + h, 736)
})

test('a corner resizes from the opposite one and stops at the window', () => {
  const start = { left: 400, top: 300, w: 300, h: 100 }
  const grown = cardRect(resized(start, { x: 'left', y: 'top' }, -150, 0, room), 150, room)
  near(grown.w, 450)
  near(grown.left + grown.w, 700)
  near(grown.top + 150, 400)
  near(cardRect(resized(start, { x: 'right', y: 'bottom' }, 5000, 5000, room), 197, room).w, 592)
  near(resized({ left: 20, top: 536, w: 300, h: 100 }, { x: 'right', y: 'bottom' }, 5000, 5000, room).w * room.w, 600)
  near(cardWidth(resized(start, { x: 'right', y: 'bottom' }, -5000, -5000, room), room), 180)
})

test('only a whole place is read back', () => {
  const place = openingPlace(room)
  assert.deepEqual(readPlace(JSON.stringify(place)), place)
  for (const bad of [null, '', '{', '{}', '{"x":1,"y":1,"w":1}', JSON.stringify({ ...place, w: null })]) assert.equal(readPlace(bad), null)
})
