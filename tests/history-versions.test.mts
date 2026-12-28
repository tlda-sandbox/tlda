import assert from 'node:assert/strict'
import test from 'node:test'
import { findVersions, placeAmong, readDate, readVersionIndex, stepFrom, versionStops, withCheckoutTags, type VersionHistory } from '../src/historyVersions'

const hash = (n: number) => n.toString(16).padStart(8, '0').repeat(5)
const day = (d: number, h = 12) => new Date(2026, 11, d, h).getTime()
// Two hundred builds a minute apart on December 5, between quiet days.
const builds = [[1, day(1)], [2, day(3)], ...Array.from({ length: 200 }, (_, i) => [10 + i, day(5) + i * 60_000]), [900, day(20)]].map(([n, timestamp]) => ({ hash: hash(n), timestamp }))
const history: VersionHistory = { builds, names: [{ name: 'pre-submission', hash: hash(50) }, { name: 'submission', hash: hash(2) }, { name: 'elsewhere', hash: hash(5000) }] }
const all = versionStops(history, false), named = versionStops(history, true)

test('the index unpacks into builds, oldest first', () => {
  const read = readVersionIndex({ hashes: hash(3) + hash(2) + hash(1), times: [300, -100, -50], names: [] })
  assert.deepEqual(read.builds, [{ hash: hash(1), timestamp: 150_000 }, { hash: hash(2), timestamp: 200_000 }, { hash: hash(3), timestamp: 300_000 }])
})

test('each build in a burst is one step, and named versions are stops of their own', () => {
  assert.equal(all.length, 203)
  let at = builds.at(-1)!, steps = 0
  for (let next = stepFrom(all, at, history, 'older'); next; next = stepFrom(all, at, history, 'older')) { at = next; steps++ }
  assert.deepEqual([steps, at], [202, builds[0]])
  assert.deepEqual(named.map(stop => stop.hash), [hash(2), hash(50)], 'a name for a version that is not here is not a stop')
})

test('from an unnamed build, the steps go to the named ones on either side', () => {
  const between = builds.find(build => build.hash === hash(30))!
  assert.deepEqual(placeAmong(named, between, history), { at: 0, exact: false })
  assert.equal(stepFrom(named, between, history, 'older')?.hash, hash(2))
  assert.equal(stepFrom(named, between, history, 'newer')?.hash, hash(50))
  assert.equal(stepFrom(named, builds.at(-1)!, history, 'newer'), undefined)
  assert.equal(stepFrom(named, builds[0], history, 'older'), undefined)
  assert.equal(stepFrom(all, { hash: 'a'.repeat(40), timestamp: day(4) }, history, 'older')?.hash, hash(2), 'a source revision, by its time')
})

test('typed text finds a name, a hash or a date', () => {
  const find = (text: string) => findVersions(text, history, day(27)).map(({ version, name }) => name ?? version?.hash)
  assert.deepEqual(find(''), ['pre-submission', 'submission'])
  assert.deepEqual(find('submission'), ['submission', 'pre-submission'], 'the whole name first')
  assert.deepEqual(find('Pre Sub'), ['pre-submission'])
  assert.deepEqual(find(hash(900).slice(0, 8)), [hash(900)])
  assert.deepEqual(find('dec 4'), [hash(2)], 'what was showing that day')
  assert.deepEqual(find('12/5 12:10'), [hash(20)])
  assert.deepEqual(find('nov 3'), [], 'before the first build')
  assert.deepEqual(find('nothing like this'), [])
})

test("the checkout's named tags are stops, and its bookmarks are found by typing", () => {
  const joined = withCheckoutTags(history, [
    { name: 'v1', named: true, hash: hash(3), at: day(1) }, { name: 'v0', named: true, hash: 'f'.repeat(40), at: day(2), source: true },
    { name: 'before-cleanup', named: false, hash: hash(900), at: day(20) }, { name: 'lost', named: true, hash: null, at: day(4) }, { name: 'submission', named: true, hash: hash(2), at: day(3) },
  ])
  assert.deepEqual(versionStops(joined, true).map(stop => stop.hash), ['f'.repeat(40), hash(2), hash(50)], 'an unbuilt revision by its time; v1 is of a build that is not here')
  assert.equal(joined.names.filter(({ name }) => name === 'submission').length, 1, 'named in both places, once')
  assert.equal(stepFrom(versionStops(joined, true), builds[1], joined, 'older')?.hash, 'f'.repeat(40))
  const find = (text: string) => findVersions(text, joined, day(27)).map(({ version, name }) => [name, version?.hash ?? null])
  assert.deepEqual(find('').map(([name]) => name), ['pre-submission', 'submission', 'v0'], 'bookmarks only when asked for')
  assert.deepEqual(find('before'), [['before-cleanup', hash(900)]])
  assert.deepEqual(find('lost'), [['lost', null]], 'of nothing here, and it says so')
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
