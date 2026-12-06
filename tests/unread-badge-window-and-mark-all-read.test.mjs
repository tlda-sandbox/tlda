/**
 * Tests for the 14-day unread badge window and Inbox `Mark all read` path:
 *   1. FleetStore.getInboxDeliveryCount(agentId, { since }) excludes pre-window
 *      unread mail while preserving pre-window rows intact and unread on disk
 *      and keeping unbounded getInboxDeliveryCount(agentId) unchanged.
 *   2. FleetStore.markRead(agentId) clears both recent and older unread mail.
 *   3. markAllHeldEventsReadForAgent updates buffered Inbox & unread-rail events
 *      for the target recipient without touching unrelated messages.
 *   4. Server `unread-count` / `mark-all-read`, client `installUnreadAppBadge` /
 *      `markAllUnreadRead`, and Inbox `mark all read` button wiring contracts.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FleetStore } from '../server/lib/fleet-store.mjs'

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-unread-window-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  return {
    store,
    cleanup: () => {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('getInboxDeliveryCount honors 14-day since window while keeping pre-window mail intact and unread', async () => {
  const { store, cleanup } = makeTempStore()
  try {
    const now = Date.now()
    const isoDaysAgo = (days) => new Date(now - days * 86_400_000).toISOString()

    // Two pre-window messages (30 days and 15 days old) and two recent messages (13 days and 1 hour old).
    const old1 = await store.insertEventRecord({
      type: 'chat',
      from: 'fleet:sender-old',
      to: 'fleet:viewer',
      text: 'ancient unread message 1',
      timestamp: isoDaysAgo(30),
      unread: true,
    }, { notify: false })
    const old2 = await store.insertEventRecord({
      type: 'chat',
      from: 'fleet:sender-old',
      to: 'fleet:viewer',
      text: 'ancient unread message 2',
      timestamp: isoDaysAgo(15),
      unread: true,
    }, { notify: false })
    const recent1 = await store.insertEventRecord({
      type: 'chat',
      from: 'fleet:sender-recent',
      to: 'fleet:viewer',
      text: 'recent unread message 1',
      timestamp: isoDaysAgo(13),
      unread: true,
    }, { notify: false })
    const recent2 = await store.insertEventRecord({
      type: 'chat',
      from: 'fleet:sender-recent',
      to: 'fleet:viewer',
      text: 'recent unread message 2',
      timestamp: new Date(now - 3600_000).toISOString(),
      unread: true,
    }, { notify: false })

    assert.ok(old1 && old2 && recent1 && recent2)

    // Unbounded count (used by agent inbox / my-task / hosted-events) sees all 4.
    assert.equal(store.getInboxDeliveryCount('fleet:viewer'), 4)

    // 14-day badge window sees only the 2 recent unread messages.
    const cutoff14d = isoDaysAgo(14)
    assert.equal(store.getInboxDeliveryCount('fleet:viewer', { since: cutoff14d }), 2)

    // Pre-window rows stay intact and still unread in recipients / inbox deliveries.
    const deliveries = store.getInboxDeliveriesLimited('fleet:viewer', 10)
    assert.equal(deliveries.length, 4, 'pre-window rows remain intact and unread on disk')
    assert.ok(deliveries.some((row) => row.id === Number(old1.id) && row.text === 'ancient unread message 1'))

    // Marking all read clears both in-window and pre-window unreads and drops both counts to 0.
    const marked = store.markRead('fleet:viewer')
    assert.equal(marked.length, 4)
    assert.equal(store.getInboxDeliveryCount('fleet:viewer'), 0)
    assert.equal(store.getInboxDeliveryCount('fleet:viewer', { since: cutoff14d }), 0)
  } finally {
    cleanup()
  }
})

test('markAllHeldEventsReadForAgent clears held unread events for viewer without touching unrelated recipients', async () => {
  if (typeof globalThis.window === 'undefined') {
    const storage = { getItem: () => null, setItem() {}, removeItem() {} }
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true },
      localStorage: storage,
      __TLDA_CONFIG__: {
        name: 'testing',
        database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
        store: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
        licenseKey: '',
      },
      location: { search: '', hostname: 'tlda.test', protocol: 'https:', host: 'tlda.test' },
    }
  }
  const {
    viewFleetEvents,
    applyFilterEvents,
    markAllHeldEventsReadForAgent,
  } = await import('../src/fleet/fleet-data.ts')
  const { isUnreadForMe } = await import('../src/fleet/inbox-threads.ts')

  const bufferKey = 'chat:unread-rail:test-viewer'
  const view = viewFleetEvents(null, {
    key: 'test-mark-all-read',
    matchesFilter: () => true,
    bufferKey,
  })
  try {
    applyFilterEvents(bufferKey, [
      {
        id: '101',
        _dbId: 101,
        type: 'chat',
        from: 'fleet:alpha',
        recipients: ['fleet:viewer'],
        read: false,
        readers: [],
        readBy: 0,
        timestamp: '2026-12-06T20:00:00.000Z',
        text: 'hello viewer',
      },
      {
        id: '102',
        _dbId: 102,
        type: 'chat',
        from: 'fleet:beta',
        recipients: ['fleet:viewer', 'fleet:other'],
        read: false,
        readers: ['fleet:other'],
        readBy: 1,
        timestamp: '2026-12-06T20:01:00.000Z',
        text: 'group hello',
      },
      {
        id: '103',
        _dbId: 103,
        type: 'chat',
        from: 'fleet:gamma',
        recipients: ['fleet:other'],
        read: false,
        readers: [],
        readBy: 0,
        timestamp: '2026-12-06T20:02:00.000Z',
        text: 'unrelated message',
      },
    ])

    let latest = view.get()
    assert.equal(latest.length, 3)
    assert.equal(isUnreadForMe(latest.find((e) => e._dbId === 101), 'fleet:viewer'), true)
    assert.equal(isUnreadForMe(latest.find((e) => e._dbId === 102), 'fleet:viewer'), true)

    const updated = markAllHeldEventsReadForAgent('fleet:viewer', 'fleet:viewer')
    assert.equal(updated, 2, 'only events addressed to viewer are updated')

    latest = view.get()
    const ev101 = latest.find((e) => e._dbId === 101)
    const ev102 = latest.find((e) => e._dbId === 102)
    const ev103 = latest.find((e) => e._dbId === 103)

    assert.equal(ev101.read, true)
    assert.deepEqual(ev101.readers, ['fleet:viewer'])
    assert.equal(ev101.readBy, 1)
    assert.equal(isUnreadForMe(ev101, 'fleet:viewer'), false)

    assert.equal(ev102.read, true)
    assert.deepEqual(ev102.readers, ['fleet:other', 'fleet:viewer'])
    assert.equal(ev102.readBy, 2)
    assert.equal(isUnreadForMe(ev102, 'fleet:viewer'), false)

    // Unrelated event stays untouched.
    assert.equal(ev103.read, false)
    assert.deepEqual(ev103.readers, [])
    assert.equal(ev103.readBy, 0)

    // Idempotent on second call.
    assert.equal(markAllHeldEventsReadForAgent('fleet:viewer', 'fleet:viewer'), 0)
  } finally {
    view.dispose()
  }
})

test('server unread-count (14d), mark-all-read endpoint, badge adapter, and Inbox UI wiring contracts', () => {
  const serverSource = readFileSync(new URL('../server/unified-server.mjs', import.meta.url), 'utf8')
  const routeSource = readFileSync(new URL('../server/routes/fleet.mjs', import.meta.url), 'utf8')
  const adapterSource = readFileSync(new URL('../src/fleet-data-adapter.ts', import.meta.url), 'utf8')
  const inboxSource = readFileSync(new URL('../src/shapes/FleetInboxShape.tsx', import.meta.url), 'utf8')

  // Server unread-count defaults to 14-day window and forwards { since } to fleetStore
  const unreadBlock = serverSource.slice(serverSource.indexOf("if (type === 'unread-count')"), serverSource.indexOf("if (type === 'raised-unread')"))
  assert.match(unreadBlock, /UNREAD_BADGE_WINDOW_DAYS\s*=\s*14/)
  assert.match(unreadBlock, /getInboxDeliveryCount\?\.\(agentId,\s*since \? \{ since \} : undefined\)/)

  // Server mark-all-read calls fleetStore.markRead and broadcasts all:true read-receipt without per-event loop
  const markAllBlock = serverSource.slice(serverSource.indexOf("if (type === 'mark-all-read')"), serverSource.indexOf("if (type === 'prompt-respond')"))
  assert.match(markAllBlock, /fleetStore\.markRead\?\.\(agentId\)/)
  assert.match(markAllBlock, /broadcastEvent\('read-receipt',\s*\{\s*agent:\s*agentId,\s*all:\s*true,\s*count:\s*readIds\.length\s*\}\)/)
  assert.match(serverSource, /if \(type === 'read-receipt' && !data\?\.all && Array\.isArray\(data\?\.event_ids\)\)/)

  // HTTP twin exists on /api/mark-all-read
  assert.match(routeSource, /router\.post\('\/api\/mark-all-read'/)

  // Adapter passes window_days: UNREAD_BADGE_WINDOW_DAYS, subscribes to read-receipt, and confirms server ok before local clear
  assert.match(adapterSource, /export const UNREAD_BADGE_WINDOW_DAYS = 14/)
  assert.match(adapterSource, /_fleetEphemeral\('unread-count',\s*\{\s*agent,\s*window_days:\s*UNREAD_BADGE_WINDOW_DAYS\s*\}\)/)
  assert.match(adapterSource, /subscribe\('read-receipt'/)
  const markFn = adapterSource.slice(adapterSource.indexOf('export async function markAllUnreadRead'), adapterSource.indexOf('export function installUnreadAppBadge'))
  assert.match(markFn, /_fleetDurable\('mark-all-read',\s*\{\s*agent:\s*agentId\s*\}\)/)
  assert.match(markFn, /if \(!res \|\| res\.ok !== true\)/)
  assert.match(markFn, /_applyMarkAllReadLocally\(agentId\)/)

  // Inbox renders mark-all-read button wired to markAllUnreadRead with honest error toast
  assert.match(inboxSource, /markAllUnreadRead\(myId\)/)
  assert.match(inboxSource, /fleet-inbox-mark-all-read/)
  assert.match(inboxSource, /showError\('Could not mark all messages read'\)/)
})
