import assert from 'node:assert/strict'
import test from 'node:test'
import { placeDays, placeNames } from '../src/overlays/historyNames'
import { findVersions, namedVersions, placeAmong, readDate, readVersionIndex, stepFrom, versionCalled, versionHistory } from '../src/historyVersions'

const hash = (n: number) => n.toString(16).padStart(8, '0').repeat(5)
const day = (d: number, h = 12) => new Date(2026, 11, d, h).getTime()
// Two hundred builds a minute apart on December 5, between quiet days.
const builds = [[1, day(1)], [2, day(3)], ...Array.from({ length: 200 }, (_, i) => [10 + i, day(5) + i * 60_000]), [900, day(20)]].map(([n, timestamp]) => ({ hash: hash(n), timestamp }))
const tag = (name: string, n: number, named = true) => ({ name, named, hash: hash(n), at: day(1) })
const history = versionHistory(builds, [tag('pre-submission', 50), tag('submission', 2), tag('elsewhere', 5000)])
const all = history.builds
const tagged = [2, 50].map(n => builds.find(build => build.hash === hash(n))!)

test('the index unpacks into builds, oldest first', () => {
  const read = readVersionIndex({ hashes: hash(3) + hash(2) + hash(1), times: [300, -100, -50] })
  assert.deepEqual(read, [{ hash: hash(1), timestamp: 150_000 }, { hash: hash(2), timestamp: 200_000 }, { hash: hash(3), timestamp: 300_000 }])
})

test('each build in a burst is one step', () => {
  assert.equal(all.length, 203)
  let at = builds.at(-1)!, steps = 0
  for (let next = stepFrom(all, at, history, 'older'); next; next = stepFrom(all, at, history, 'older')) { at = next; steps++ }
  assert.deepEqual([steps, at], [202, builds[0]])
})

test('from a version that is no stop, the steps go to the ones on either side', () => {
  const between = builds.find(build => build.hash === hash(30))!
  assert.deepEqual(placeAmong(tagged, between, history), { at: 0, exact: false })
  assert.equal(stepFrom(tagged, between, history, 'older')?.hash, hash(2))
  assert.equal(stepFrom(tagged, between, history, 'newer')?.hash, hash(50))
  assert.equal(stepFrom(tagged, builds.at(-1)!, history, 'newer'), undefined)
  assert.equal(stepFrom(tagged, builds[0], history, 'older'), undefined)
  assert.equal(stepFrom(all, { hash: 'a'.repeat(40), timestamp: day(4) }, history, 'older')?.hash, hash(2), 'a source revision, by its time')
})

test('typed text finds a tag, a hash or a date', () => {
  const find = (text: string) => findVersions(text, history, day(27)).map(({ version, name }) => name ?? version?.hash)
  assert.deepEqual(find(''), ['pre-submission', 'submission'])
  assert.deepEqual(find('submission'), ['submission', 'pre-submission'], 'the whole tag first')
  assert.deepEqual(find('Pre Sub'), ['pre-submission'])
  assert.deepEqual(find(hash(900).slice(0, 8)), [hash(900)])
  assert.deepEqual(find('dec 4'), [hash(2)], 'what was showing that day')
  assert.deepEqual(find('12/5 12:10'), [hash(20)])
  assert.deepEqual(find('nov 3'), [], 'before the first build')
  assert.deepEqual(find('nothing like this'), [])
})

test('every tag of a version is a name at its place, whichever kind of tag it is', () => {
  const joined = versionHistory(builds, [
    tag('pre-submission', 50), tag('v1', 3), { name: 'v0', named: true, hash: 'f'.repeat(40), at: day(2), source: true },
    tag('before-cleanup', 900, false), { name: 'lost', named: true, hash: null, at: day(4) }, tag('submission', 2),
  ])
  assert.deepEqual(namedVersions(joined).map(({ name, at }) => [name, at]), [['v0', 0.5], ['submission', 1], ['pre-submission', 42], ['before-cleanup', 202]], 'an unbuilt revision by its time; v1 is of a build that is not here')
  const find = (text: string) => findVersions(text, joined, day(27)).map(({ version, name }) => [name, version?.hash ?? null])
  assert.deepEqual(find('').map(([name]) => name), ['before-cleanup', 'pre-submission', 'submission', 'v0'], 'the newest first')
  assert.deepEqual(find('before'), [['before-cleanup', hash(900)]])
  assert.deepEqual(find('lost'), [['lost', null]], 'of nothing here, and it says so')
})

test('a link names a version by the start of its hash or by any tag, exactly', () => {
  const joined = versionHistory(builds, [tag('pre-submission', 50), tag('before-cleanup', 900, false), { name: 'v0', named: true, hash: 'f'.repeat(40), at: day(2), source: true }, { name: 'lost', named: true, hash: null, at: day(4) }])
  const called = (name: string) => versionCalled(name, joined)?.hash
  assert.equal(called(hash(30).slice(0, 8)), hash(30))
  assert.equal(called(hash(30)), hash(30))
  assert.equal(called('pre-submission'), hash(50))
  assert.equal(called('before-cleanup'), hash(900))
  assert.equal(called('v0'), 'f'.repeat(40), 'a source revision that was never built')
  for (const name of ['0000000', 'pre-sub', 'lost', 'nothing', '']) assert.equal(called(name), undefined, name)
})

test('dates read the ways people type them', () => {
  const now = new Date(2026, 11, 27, 15, 30).getTime()
  const read = (text: string) => { const at = readDate(text, now); return at === null ? null : new Date(at).toString().slice(4, 21) }
  for (const text of ['2026-12-15', '12/15', '12/15/26', 'Dec 15', 'december 15, 2026', '15 Dec', 'Dec 15th']) assert.equal(read(text), 'Dec 15 2026 23:59', text)
  for (const text of ['Dec 15 3pm', '2026-12-15T15:00', '12/15 at 3 pm']) assert.equal(read(text), 'Dec 15 2026 15:00', text)
  assert.equal(read('dec 30'), 'Dec 30 2025 23:59', 'the last one there was')
  assert.equal(read('dec 27'), 'Dec 27 2026 23:59')
  assert.equal(read('yesterday 9am'), 'Dec 26 2026 09:00')
  assert.equal(read('3 days ago'), 'Dec 24 2026 15:30')
  assert.equal(read('12am'), 'Dec 27 2026 00:00')
  for (const text of ['feb 30', '13/40', 'pre-submission', '15', 'smarch 3', '']) assert.equal(read(text), null, text)
})

test('names are written out nearest the pointer first, and never touch', () => {
  const names = Array.from({ length: 60 }, (_, i) => ({ name: `tag-${i}`, hash: hash(i), x: 100 + i * 5 }))
  for (const near of [0, 200, 395, 700]) {
    const placed = placeNames(names, { width: 700, near, rows: 3, measure: name => name.length * 10 })
    const nearest = [...names].sort((a, b) => Math.abs(a.x - near) - Math.abs(b.x - near))[0]
    assert.ok(placed.some(({ name }) => name === nearest.name))
    assert.ok(placed.length >= 9 && placed.length < names.length)
    for (const a of placed) {
      assert.ok(a.left >= 0 && a.left + a.width <= 700)
      for (const b of placed) if (a !== b && a.row === b.row) assert.ok(a.left >= b.left + b.width + 10 || b.left >= a.left + a.width + 10, `${a.name} and ${b.name}`)
    }
  }
})

test('the days are each where its first version is, where there is room', () => {
  const across = (i: number) => i, label = (timestamp: number) => String(new Date(timestamp).getDate())
  assert.deepEqual(placeDays(builds, across, { apart: 2, label }), [{ x: 0, label: '1' }, { x: 2, label: '5' }, { x: 202, label: '20' }])
})
