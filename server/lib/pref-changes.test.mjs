import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FleetStore } from './fleet-store.mjs'
import { arePrefChanges, prefChanges, withPrefChanges } from '../../shared/pref-changes.mjs'

test('a window open for hours changes only what was changed in it', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-prefs-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const key = 'readability-profiles'
  const saved = () => store.getFleetPref('skip', key)
  store.setFleetPref('skip', key, { default: { fontSize: 14, focus: 'everything' }, ipad: { lineHeight: 1.4 } })
  const open = saved() // what the other window has had since it connected

  const bigger = saved(); bigger.default.fontSize = 21; bigger.ipad.focus = 'discussion'
  store.changeFleetPref('skip', key, prefChanges(saved(), bigger, 2))
  store.changeFleetPref('skip', key, prefChanges(open, { default: { ...open.default, focus: 'discussion' }, ipad: {} }, 2))
  assert.deepEqual(saved(), { default: { fontSize: 21, focus: 'discussion' }, ipad: { focus: 'discussion' } })

  store.changeFleetPref('skip', key, prefChanges(saved(), { default: saved().default }, 2))
  assert.deepEqual(Object.keys(saved()), ['default'], 'resetting a device takes all of it away')
  store.changeFleetPref('new', 'reading-positions', [[['deck\0main.md'], 12]])
  assert.deepEqual(store.getFleetPref('new', 'reading-positions'), { 'deck\0main.md': 12 }, 'nothing saved yet')
})

test('changes are the parts that differ, as deep as they change on their own', () => {
  assert.deepEqual(prefChanges({ a: 1, b: 2 }, { a: 1, c: 3 }, 1), [[['b']], [['c'], 3]])
  assert.deepEqual(prefChanges({ deck: { depth: 1 } }, { deck: { depth: 2 } }, 1), [[['deck'], { depth: 2 }]])
  assert.deepEqual(prefChanges({}, { ipad: { 1: ['chat'], 2: [] } }, 2), [[['ipad', '1'], ['chat']], [['ipad', '2'], []]])
  assert.deepEqual(prefChanges({ a: { x: 1 } }, { a: { x: 1 } }, 2), [])
})

test('sending the changes and putting them in gives what the window has, when nothing else changed', () => {
  let seed = 11
  const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return Math.floor(seed / 0x7fffffff * n) }
  const value = () => [1, 0, null, false, 'x', [1, 2], { depth: 1 }][rnd(7)]
  const map = depth => Object.fromEntries(Array.from({ length: rnd(4) }, () => ['abcd'[rnd(4)], depth > 1 && rnd(5) ? map(depth - 1) : value()]))
  const full = item => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).filter(([, part]) => JSON.stringify(part) !== '{}')) : item
  for (let i = 0; i < 5000; i++) {
    const depth = 1 + rnd(2), [before, after] = [map(depth), map(depth)]
    const changes = JSON.parse(JSON.stringify(prefChanges(before, after, depth)))
    assert.ok(arePrefChanges(changes))
    assert.deepEqual(full(withPrefChanges(before, changes)), full(after), JSON.stringify({ before, after, changes }))
  }
})

test('anything that is not a list of changes is refused', () => {
  for (const bad of [null, {}, [1], [[]], [[[], 1]], [['a', 1]], [[['a'], 1, 2]], [[[1], 1]], [[['__proto__', 'x'], 1]]]) assert.equal(arePrefChanges(bad), false, JSON.stringify(bad))
})
