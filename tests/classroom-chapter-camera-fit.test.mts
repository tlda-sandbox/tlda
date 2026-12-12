import assert from 'node:assert/strict'
import test from 'node:test'
import { chapterCameraFor, mayFitChapter } from '../src/classroom/chapterCameraFit'

// A chapter opens with its text column across the reader. The column is
// measured from the loaded page, and it moves when the page takes its measured
// width, so the fit is made again for as long as the reader has not moved.

test('the fit shows the whole text column, on a wide screen and on a phone', () => {
  // A column 799 wide starting 121 px into a page at x = 16, in a reader 1400 px wide: full size, centred.
  const wide = chapterCameraFor(1400, 16 + 121, 799, 16)
  assert.equal(wide.z, 1)
  assert.equal(Math.round(-wide.x), Math.round(16 + 121 - (1400 - 799) / 2), 'the column is centred')
  // On a phone 390 px wide the column is scaled to fit, 8 px clear each side.
  const phone = chapterCameraFor(390, 16 + 121, 799, 16)
  assert.equal(+phone.z.toFixed(4), +((390 - 16) / 799).toFixed(4))
  const leftOnScreen = (16 + 121 + phone.x) * phone.z
  const rightOnScreen = (16 + 121 + 799 + phone.x) * phone.z
  assert.equal(Math.round(leftOnScreen), 8)
  assert.equal(Math.round(rightOnScreen), 382)
})

test('a chapter is fitted again only while the reader has not moved the camera', () => {
  const fitted = chapterCameraFor(390, 137, 650, 16)
  // A page just created is fitted.
  assert.equal(mayFitChapter({ fresh: true, fitted: null, seen: { x: 0, y: 0, z: 1 }, placed: false }), true)
  // The page took its measured width and the camera is still where the fit put it: fitted again.
  assert.equal(mayFitChapter({ fresh: false, fitted, seen: { ...fitted }, placed: false }), true)
  // The reader has scrolled, or zoomed: their camera is kept.
  assert.equal(mayFitChapter({ fresh: false, fitted, seen: { ...fitted, y: fitted.y - 400 }, placed: false }), false)
  assert.equal(mayFitChapter({ fresh: false, fitted, seen: { ...fitted, z: fitted.z * 1.5 }, placed: false }), false)
  // The page itself moved the camera, to the heading it was opened at: that is not the reader moving.
  assert.equal(mayFitChapter({ fresh: false, fitted, seen: { ...fitted, y: fitted.y - 4000 }, placed: true }), true)
  // A reader back on a page they have read was never fitted on this visit, so is not fitted later either.
  assert.equal(mayFitChapter({ fresh: false, fitted: null, seen: { x: -40, y: -3000, z: 0.8 }, placed: true }), false)
})
