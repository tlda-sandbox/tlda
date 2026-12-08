import assert from 'node:assert/strict'
import test from 'node:test'

// fetchRoomCapabilities against a fake fetch, in the harness shape
// classroom-api-error.test.mts established: the client refuses to load
// without the injected config, so the test supplies one, and what is under
// test is the ask itself — which rooms, encoded how, with what carried —
// and that the server's map comes back as the caller's map.

const calls: { url: string; init?: RequestInit }[] = []
let responder: () => Response = () => new Response(JSON.stringify({
  capabilities: { 'doc-book': 'read', 'doc-book::student::c:ada': 'write' },
}), { status: 200, headers: { 'content-type': 'application/json' } })

Object.assign(globalThis, {
  window: {
    location: { search: '' },
    localStorage: { getItem: () => 'student-token' },
    __TLDA_CONFIG__: {
      name: 'test', pages: 'files', basePath: '/',
      database: { http: 'https://db.example.test', ws: 'wss://db.example.test' },
      store: { http: 'https://store.example.test', ws: 'wss://store.example.test' },
    },
  },
  fetch: async (url: string, init?: RequestInit) => { calls.push({ url: String(url), init }); return responder() },
})

const { fetchRoomCapabilities } = await import('../src/classroom/api')

test('it asks the capabilities endpoint for the named rooms, each encoded', async () => {
  calls.length = 0
  const found = await fetchRoomCapabilities(['doc-book', 'doc-book::student::c:ada'])
  assert.deepEqual(found, { 'doc-book': 'read', 'doc-book::student::c:ada': 'write' })
  assert.equal(calls.length, 1)
  const url = new URL(calls[0].url)
  assert.equal(url.pathname, '/api/rooms/capabilities')
  // The colons in a room id are data, the commas between rooms are the list:
  // each id is encoded whole so the two never blur.
  assert.equal(url.searchParams.get('rooms'), 'doc-book,doc-book::student::c:ada')
  assert.match(calls[0].url, /doc-book%3A%3Astudent%3A%3Ac%3Aada/)
  const headers = calls[0].init?.headers as Record<string, string>
  assert.equal(headers['x-tlda-student-token'], 'student-token', 'the classroom identity rides as it does on every classroom request')
})

test('duplicate and empty rooms are asked once or not at all', async () => {
  calls.length = 0
  await fetchRoomCapabilities(['doc-book', '', 'doc-book'])
  assert.equal(calls.length, 1)
  assert.equal(new URL(calls[0].url).searchParams.get('rooms'), 'doc-book')

  calls.length = 0
  assert.deepEqual(await fetchRoomCapabilities([]), {})
  assert.equal(calls.length, 0, 'an empty ask makes no request')
})

test('a refusal surfaces as the server stated it, status attached', async () => {
  responder = () => new Response(JSON.stringify({ error: 'Name the rooms to look up' }), {
    status: 400, headers: { 'content-type': 'application/json' },
  })
  await assert.rejects(fetchRoomCapabilities(['doc-book']), { message: 'Name the rooms to look up', status: 400 })
})
