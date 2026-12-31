import assert from 'node:assert/strict'
import test from 'node:test'
import { stretched } from '../src/overlays/stretch.ts'

const WIDTH = 360

test('around the handle every version of six hundred is apart from the next, and the ends stay', () => {
  for (const [at, where] of [[300, 0.5], [40, 0.4], [599, 1], [0, 0], [580, 0.4]]) {
    const { across, version } = stretched({ at, where }, 599, WIDTH)
    assert.equal(across(at), where)
    if (at > 0) assert.ok(Math.abs(across(0)) < 1e-9)
    if (at < 599) assert.ok(Math.abs(across(599) - 1) < 1e-9)
    for (let i = 1; i < 600; i++) assert.ok(across(i) >= across(i - 1), `${i} is before ${i - 1}`)
    for (let i = 0; i < 600; i++) assert.equal(Math.round(version(across(i))), i)
    for (const next of [at - 1, at + 1]) if (next >= 0 && next < 600) assert.ok(Math.abs(across(next) - where) * WIDTH > 6, `${next} is ${Math.abs(across(next) - where) * WIDTH} px from ${at}`)
  }
})

test('away from the handle they are nearly as easy to tell apart as they were', () => {
  const { across } = stretched({ at: 300, where: 0.5 }, 599, WIDTH)
  for (let i = 1; i < 600; i++) assert.ok(across(i) - across(i - 1) > 0.55 / 599)
})

test('few versions are as far apart as they were', () => {
  const { across } = stretched({ at: 2, where: 0.5 }, 4, WIDTH)
  assert.deepEqual([0, 1, 2, 3, 4].map(across), [0, 0.25, 0.5, 0.75, 1])
})

test('one version is at the end', () => {
  const { across, version } = stretched({ at: 0, where: 1 }, 0, WIDTH)
  assert.equal(across(0), 1)
  assert.equal(version(0.3), 0)
})
