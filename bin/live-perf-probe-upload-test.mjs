import assert from 'node:assert/strict'
import test from 'node:test'

function installBrowserGlobals() {
  const listeners = new Map()
  const location = { protocol: 'http:', search: '', href: 'http://example.test/?project=test' }
  globalThis.location = location
  globalThis.window = {
    __TLDA_CONFIG__: {
      name: 'test',
      database: { http: 'http://example.test', ws: 'ws://example.test' },
      store: { http: 'http://example.test', ws: 'ws://example.test' },
      licenseKey: '',
    },
    location,
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener(type) { listeners.delete(type) },
  }
  globalThis.localStorage = { getItem() { return null } }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      onLine: true,
      sendBeacon() { throw new Error('performance samples require an acknowledged POST') },
      userAgent: 'live-perf-probe-upload-test',
    },
  })
}

installBrowserGlobals()
const { postLivePerf } = await import('../src/livePerfUpload.ts')

async function flush(t, ms = 250) {
  t.mock.timers.tick(ms)
  await new Promise(resolve => setImmediate(resolve))
}

test('postLivePerf contains a rejected fetch and retries the same batch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const bodies = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    bodies.push(init.body)
    if (bodies.length === 1) throw new TypeError('Failed to fetch')
    return new Response('{"ok":true}')
  })
  postLivePerf({ sample: 'retry' })
  await flush(t)
  assert.equal(bodies.length, 1)
  await flush(t, 500)
  assert.equal(bodies.length, 2)
  assert.equal(bodies[1], bodies[0])
  assert.equal(JSON.parse(bodies[1]).entries[0].data.sample, 'retry')
})

test('postLivePerf sanitizes nested URL canaries in the acknowledged batch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const payload = { href: 'https://USER_CANARY:PASS_CANARY@example.test/?token=QUERY_CANARY#HASH_CANARY', trace: { resources: ['/script.js?q=RESOURCE_CANARY'] } }
  let fetchBody
  t.mock.method(globalThis, 'fetch', async (_url, init) => { fetchBody = init.body; return new Response('{"ok":true}') })
  postLivePerf(payload)
  await flush(t)
  assert.doesNotMatch(fetchBody, /USER_CANARY|PASS_CANARY|QUERY_CANARY|HASH_CANARY|RESOURCE_CANARY/)
  const { data } = JSON.parse(fetchBody).entries[0]
  assert.equal(data.href, 'https://example.test/')
  assert.deepEqual(data.trace.resources, ['/script.js'])
})

test('postLivePerf sends a delivery ID and the sample in a log batch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (...args) => {
    calls.push(args)
    return new Response('{"ok":true}', { status: 200 })
  })

  postLivePerf({ sample: 'successful' })
  await flush(t)

  assert.equal(calls.length, 1)
  const [url, init] = calls[0]
  assert.equal(url, '/api/log')
  assert.equal(init.method, 'POST')
  assert.deepEqual(init.headers, { 'Content-Type': 'application/json' })
  assert.equal(init.keepalive, true)

  const { deliveryId, entries } = JSON.parse(init.body)
  assert.match(deliveryId, /.+:\d+$/)
  assert.equal(entries.length, 1)
  const [body] = entries
  assert.equal(body.level, 'info')
  assert.equal(body.ns, 'live-perf')
  assert.equal(body.msg, 'live perf sample')
  assert.equal(body.data.sample, 'successful')
  assert.equal(body.data.logDelivery.pending, 0)
  assert.match(body.ts, /^\d{4}-\d{2}-\d{2}T/)
})
