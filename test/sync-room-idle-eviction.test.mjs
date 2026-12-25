// `rooms` was unbounded for the life of the process. An entry was removed only by
// replaceRoomSnapshot or closeAllRooms, so server RSS tracked every document ever
// *opened* rather than the ones in use. On 2026-08-17 that server sat at a ~1.9GB
// floor on a 3.9GB machine with no swap — 97% anonymous, with 5,914 projects on the
// box — and only a restart brought it down.
//
// Each resident document costs twice: the Yjs room, and `prevSnapshots`, which keeps
// a full copy of every record as the changelog diff baseline.
//
// What these tests are really defending is the claim that eviction loses nothing:
// the disk copy is current and reopening rebuilds the baseline. So the last test
// reopens an evicted document and reads its records back.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  initSyncRooms,
  allowCreatedProjectRoom,
  closeAllRooms,
  getOrCreateRoom,
  listActiveRooms,
  evictIdleRooms,
  roomResidency,
  putShape,
  getRoomRecords,
  updateShape,
  replaceRoomSnapshot,
  withRoomDisposed,
} from '../server/lib/sync-rooms.mjs'

const DOC = 'doc-evictme'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'tlda-evict-'))
  // Sweep off: these tests drive evictIdleRooms directly rather than waiting.
  initSyncRooms(root, { evictIdleRooms: false })
  allowCreatedProjectRoom(DOC)
  return root
}

async function seedDoc() {
  await getOrCreateRoom(DOC)
  await putShape(DOC, {
    id: 'shape:evict-test',
    typeName: 'shape',
    type: 'geo',
    x: 1,
    y: 2,
    rotation: 0,
    index: 'a1',
    parentId: 'page:page',
    isLocked: false,
    opacity: 1,
    props: {},
    meta: {},
  })
}

async function reopenStoredRoom(t, archived = true) {
  const root = setup()
  t.after(() => { closeAllRooms(); rmSync(root, { recursive: true, force: true }) })
  await seedDoc()
  // Install this room's own changelog baseline before reusing DOC in a new root.
  replaceRoomSnapshot(DOC, (await getOrCreateRoom(DOC)).getCurrentSnapshot())
  closeAllRooms()
  const dir = join(root, 'evictme')
  const path = join(dir, 'sync-snapshot.json')
  writeFileSync(join(dir, 'project.json'), JSON.stringify({ name: 'evictme', archived }))
  // A replacement must be visible even on a coarse timestamp filesystem.
  for (const file of [path, dir]) utimesSync(file, 1, 1)
  const stamp = () => [path, dir].map(file => statSync(file, { bigint: true }).mtimeNs)
  return { dir, path, stamp, room: await getOrCreateRoom(DOC) }
}

test('read-only eviction preserves an archived snapshot and directory, and still releases the room', async t => {
  const { path, stamp, room } = await reopenStoredRoom(t)
  const before = stamp()
  const data = readFileSync(path)
  assert.equal((await getRoomRecords(DOC, 'geo'))[0].x, 1)
  assert.deepEqual(await evictIdleRooms({ idleMs: 0 }), [DOC])
  assert.equal(room.isClosed(), true)
  assert.deepEqual(roomResidency(), { resident: 0, idle: 0 })
  assert.deepEqual(stamp(), before)
  assert.deepEqual(readFileSync(path), data)
  assert.equal((await getRoomRecords(DOC, 'geo'))[0].x, 1)
})

test('the same read in an unarchived room still flushes at eviction', async t => {
  const { stamp } = await reopenStoredRoom(t, false)
  const before = stamp()
  assert.deepEqual(await evictIdleRooms({ idleMs: 0 }), [DOC])
  assert.notEqual(stamp()[0], before[0])
  assert.notEqual(stamp()[1], before[1])
})

test('a missing archived snapshot is written even without a pending edit', async t => {
  const { path } = await reopenStoredRoom(t)
  rmSync(path)
  assert.deepEqual(await evictIdleRooms({ idleMs: 0 }), [DOC])
  assert.equal((await getRoomRecords(DOC, 'geo'))[0].x, 1)
})

test('an equal document clock alone does not skip a byte-different archived save', async t => {
  const { path } = await reopenStoredRoom(t)
  const original = readFileSync(path, 'utf8')
  writeFileSync(path, original + '\n')
  assert.deepEqual(await evictIdleRooms({ idleMs: 0 }), [DOC])
  assert.equal(readFileSync(path, 'utf8'), original)
})

test('a pending presence push keeps the existing flush even with identical archived bytes', async t => {
  const { room, stamp } = await reopenStoredRoom(t)
  const before = stamp()
  room.opts.onAfterReceiveMessage({ message: { type: 'push', presence: {} } })
  assert.deepEqual(await evictIdleRooms({ idleMs: 0 }), [DOC])
  assert.notEqual(stamp()[0], before[0])
})

test('an edit during an idle check stays pending for synchronous shutdown', async t => {
  const { room } = await reopenStoredRoom(t)
  const checking = evictIdleRooms({ idleMs: 0 })
  room.storage.transaction(txn => {
    const shape = txn.get('shape:evict-test')
    txn.set(shape.id, { ...shape, x: 42 })
  })
  assert.deepEqual(await checking, [])
  assert.equal(room.isClosed(), false)
  closeAllRooms()
  assert.equal((await getRoomRecords(DOC, 'geo'))[0].x, 42)
})

test('drawing that starts while an ordinary idle room is being saved is not lost', async t => {
  const { path, room } = await reopenStoredRoom(t, false)
  const checking = evictIdleRooms({ idleMs: 0 })
  // The save has copied the canvas once its temporary file appears.
  while (!existsSync(path + '.tmp')) await new Promise(resolve => setImmediate(resolve))
  room.storage.transaction(txn => {
    const shape = txn.get('shape:evict-test')
    txn.set(shape.id, { ...shape, x: 42 })
  })
  assert.deepEqual(await checking, [])
  assert.equal(room.isClosed(), false)
  assert.deepEqual(await evictIdleRooms({ idleMs: 0 }), [DOC])
  assert.equal((await getRoomRecords(DOC, 'geo'))[0].x, 42)
})

test('a failed archived save stays resident and retries the edit after the debounce is gone', async t => {
  const { path, room } = await reopenStoredRoom(t)
  await updateShape(DOC, 'shape:evict-test', shape => ({ ...shape, x: 27 }))
  mkdirSync(path + '.tmp')
  assert.deepEqual(await evictIdleRooms({ idleMs: 0 }), [])
  assert.equal(room.isClosed(), false)
  rmSync(path + '.tmp', { recursive: true })
  assert.deepEqual(await evictIdleRooms({ idleMs: 0 }), [DOC])
  assert.equal((await getRoomRecords(DOC, 'geo'))[0].x, 27)
})

test('a touch or a live session during an archived idle check keeps the room open', async t => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { room } = await reopenStoredRoom(t)
  const checking = evictIdleRooms({ idleMs: 0 })
  assert.equal(await getOrCreateRoom(DOC), room)
  assert.deepEqual(await checking, [])
  const reconnecting = evictIdleRooms({ idleMs: 0 })
  t.mock.method(room, 'getSessions', () => [{ sessionId: 'reader' }])
  assert.deepEqual(await reconnecting, [])
  assert.equal(room.isClosed(), false)
})

test('an old sweep cannot evict a replacement or recreate a disposed archive', async t => {
  const { room, dir } = await reopenStoredRoom(t)
  const checking = evictIdleRooms({ idleMs: 0 })
  replaceRoomSnapshot(DOC, room.getCurrentSnapshot())
  const replacement = await getOrCreateRoom(DOC)
  assert.deepEqual(await checking, [])
  assert.equal(await getOrCreateRoom(DOC), replacement)
  const deleting = evictIdleRooms({ idleMs: 0 })
  await withRoomDisposed(DOC, () => rmSync(dir, { recursive: true }))
  assert.deepEqual(await deleting, [])
  assert.equal(existsSync(dir), false)
})

test('an idle room is evicted and its snapshot survives on disk', async () => {
  const root = setup()
  try {
    await seedDoc()
    assert.ok(listActiveRooms().includes(DOC), 'room should be resident after open')

    const evicted = await evictIdleRooms({ idleMs: 0 })

    assert.deepEqual(evicted, [DOC], 'the idle room should be evicted')
    assert.ok(!listActiveRooms().includes(DOC), 'room should no longer be resident')
    assert.ok(
      existsSync(join(root, 'evictme', 'sync-snapshot.json')),
      'the document should have been flushed to disk before close',
    )
  } finally {
    closeAllRooms()
    rmSync(root, { recursive: true, force: true })
  }
})

// The counterfactual: without the idle threshold being met, nothing is evicted.
// This is what stops the sweep from closing rooms out from under live work.
test('a room inside the idle threshold is left alone', async () => {
  const root = setup()
  try {
    await seedDoc()

    const evicted = await evictIdleRooms({ idleMs: 10 * 60 * 1000 })

    assert.deepEqual(evicted, [], 'nothing should be evicted before the threshold')
    assert.ok(listActiveRooms().includes(DOC), 'room should still be resident')
  } finally {
    closeAllRooms()
    rmSync(root, { recursive: true, force: true })
  }
})

// The safety claim itself. Eviction is only acceptable because the document comes
// back intact — if this fails, eviction is data loss, not memory management.
test('an evicted document rehydrates with its records intact', async () => {
  const root = setup()
  try {
    await seedDoc()
    const before = await getRoomRecords(DOC, 'geo')
    assert.ok(before.some(r => r.id === 'shape:evict-test'), 'seeded shape should be present')

    await evictIdleRooms({ idleMs: 0 })
    assert.ok(!listActiveRooms().includes(DOC), 'precondition: room was evicted')

    // Reopens from disk and re-establishes the changelog baseline.
    const after = await getRoomRecords(DOC, 'geo')
    assert.ok(
      after.some(r => r.id === 'shape:evict-test'),
      'the shape must survive eviction and come back on reopen',
    )
    assert.ok(listActiveRooms().includes(DOC), 'reopening should make it resident again')
  } finally {
    closeAllRooms()
    rmSync(root, { recursive: true, force: true })
  }
})

// Observability, tied to the behaviour it observes. On 2026-08-17 nobody could
// answer "how many rooms are resident" about a server whose memory was dominated
// by rooms, so the question got answered from a two-minute log window — which says
// "no rooms created" for a process holding hundreds. A count that does not follow
// an eviction would be the same trap with a nicer surface, so assert it moves.
test('roomResidency follows what the process is actually holding', async () => {
  const root = setup()
  try {
    assert.deepEqual(roomResidency(), { resident: 0, idle: 0 }, 'nothing resident before any open')

    await seedDoc()
    const open = roomResidency()
    assert.equal(open.resident, 1, 'an open document is resident')
    assert.equal(open.idle, 1, 'with no sessions it is an eviction candidate')

    await evictIdleRooms({ idleMs: 0 })
    assert.deepEqual(
      roomResidency(),
      { resident: 0, idle: 0 },
      'the count must drop when the room is evicted, not just the Map',
    )
  } finally {
    closeAllRooms()
    rmSync(root, { recursive: true, force: true })
  }
})
