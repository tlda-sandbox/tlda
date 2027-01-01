import assert from 'node:assert/strict'
import test from 'node:test'

test('temp-to-db reconciliation preserves the sender panel row', async () => {
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = () => ({})
  globalThis.window = {
    __TLDA_CONFIG__: {
      name: 'test',
      database: { http: 'http://test.invalid', ws: 'ws://test.invalid' },
      store: { http: 'http://test.invalid', ws: 'ws://test.invalid' },
      licenseKey: '',
    },
    location: { search: '' },
    addEventListener: () => {},
  }
  globalThis.location = window.location
  globalThis.localStorage = { getItem: () => null }
  const {
    clearFleetEventBuffer,
    getFilteredFleetEvents,
    upsertFleetEvent,
    upsertLocalEventIntoBuffer,
    applyFilterEvents,
    viewFleetEvents,
  } = await import('../src/fleet/fleet-data.ts')
  globalThis.setInterval = realSetInterval
  const bufferKey = 'chat:test-optimistic-rekey'
  const event = {
    _tempId: 'temp-test-optimistic-rekey',
    type: 'chat',
    from: 'fleet:skip',
    to: 'fleet:chief',
    text: 'persist through reconciliation',
    timestamp: new Date().toISOString(),
  }
  const opts = { bufferKey, matchesFilter: () => true }

  try {
    getFilteredFleetEvents(null, opts)
    upsertFleetEvent(event)
    upsertLocalEventIntoBuffer(bufferKey, event)
    assert.equal(getFilteredFleetEvents(null, opts).length, 1)

    // The accepted echo can reach the subscription before the durable reply
    // binds the optimistic row to that same database id.
    applyFilterEvents(bufferKey, [{
      _dbId: 2005058,
      type: 'chat',
      from: 'fleet:skip',
      text: 'persist through reconciliation',
      timestamp: new Date(Date.now() - 1000).toISOString(),
    }])

    event._dbId = 2005058
    delete event._tempId
    upsertFleetEvent(event)

    const rows = getFilteredFleetEvents(null, opts)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]._dbId, 2005058)
    assert.equal(rows[0].text, 'persist through reconciliation')

    // A correct final list can still flash a gap or a duplicate while the
    // sender's receipt and the panel's filtered message arrive separately.
    const view = viewFleetEvents(null, { ...opts, key: 'sender' })
    const seen = []
    const stop = view.subscribe(list => {
      seen.push(list.filter(row => row.text === 'yes').map(row => row.id).sort())
    })
    try {
      const send = id => {
        const pending = { type: 'chat', from: event.from, text: 'yes', _tempId: id, timestamp: event.timestamp }
        upsertFleetEvent(pending)
        upsertLocalEventIntoBuffer(bufferKey, pending)
        return pending
      }
      const first = send('first')
      const second = send('second')
      seen.length = 0
      const acknowledge = (pending, id) => {
        pending._dbId = id
        delete pending._tempId
        upsertFleetEvent(pending)
      }
      acknowledge(first, 41)
      assert.deepEqual(seen, [['db:41', 'tmp:second']])
      applyFilterEvents(bufferKey, [{ ...first, _tempId: 'first' }])
      applyFilterEvents(bufferKey, [{ ...second, _dbId: 42 }])
      assert.deepEqual(seen.at(-1), ['db:41', 'db:42'])
      acknowledge(second, 42)
      assert.ok(seen.every(keys => keys.length === 2))
      assert.deepEqual(seen.at(-1), ['db:41', 'db:42'])
    } finally {
      stop()
      view.dispose()
    }
  } finally {
    clearFleetEventBuffer(bufferKey)
  }
})
