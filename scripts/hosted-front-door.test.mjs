import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { test } from 'node:test'
import { createFrontDoor } from './hosted-front-door.mjs'

const token = 'a1'.repeat(32), auth = { authorization: `Bearer ${token}` }
const listen = server => new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)))

async function setup(t, options = {}, answer = (req, res) => res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'x=1' }).end('{"ok":true}')) {
  const seen = [], logs = []
  const upstream = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk }).on('end', () => { seen.push({ method: req.method, url: req.url, headers: req.headers, body }); answer(req, res) })
  })
  const upstreamPort = await listen(upstream)
  const door = createFrontDoor({ token, upstream: `http://127.0.0.1:${upstreamPort}`, log: line => logs.push(line), ...options })
  const port = await listen(door)
  t.after(() => { for (const server of [door, upstream]) { server.closeAllConnections(); server.close() } })
  const send = (path = '/mcp/hosted', { method = 'POST', headers = auth, body } = {}) => new Promise((done, fail) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, res => { let text = ''; res.on('data', chunk => { text += chunk }).on('end', () => done({ status: res.statusCode, headers: res.headers, text })) })
    req.on('error', fail); req.end(body)
  })
  return { seen, logs, port, send, upstream }
}

test('an authorized call reaches tlda with only its allowed headers', async t => {
  const f = await setup(t)
  const reply = await f.send('/mcp/hosted', { headers: { ...auth, 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25', 'x-tlda-hosted-thread': 'claude-ai', 'x-forwarded-for': '1.2.3.4', cookie: 'a=b' }, body: '{"a":1}' })
  assert.deepEqual([reply.status, reply.text, reply.headers['set-cookie']], [200, '{"ok":true}', undefined])
  const [{ method, url, body, headers }] = f.seen
  assert.deepEqual([method, url, body], ['POST', '/mcp/hosted', '{"a":1}'])
  const { host: _host, connection: _connection, ...rest } = headers
  assert.deepEqual(rest, { ...auth, 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25', 'content-length': '7' })
})

test('nothing else reaches tlda', async t => {
  const f = await setup(t)
  for (const path of ['/', '/mcp/hosted/', '/mcp/hosted/app-surface', '/mcp/hosted?x=1', '//mcp/hosted', '/mcp/../mcp/hosted', '/mcp%2fhosted', '/MCP/hosted', '/api/health', 'http://127.0.0.1/mcp/hosted']) {
    assert.equal((await f.send(path)).status, 404, path)
  }
  for (const headers of [{}, { authorization: token }, { authorization: `bearer ${token}` }, { authorization: `Bearer ${'b2'.repeat(32)}` }, { authorization: `Bearer ${token} ` + 'x' }]) assert.equal((await f.send(undefined, { headers })).status, 401)
  for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS']) assert.equal((await f.send(undefined, { method })).status, 405)
  assert.equal((await f.send(undefined, { headers: { ...auth, origin: 'https://claude.ai' } })).status, 403)
  assert.equal((await f.send(undefined, { headers: { ...auth, 'content-encoding': 'gzip' } })).status, 403)
  // A WebSocket upgrade and a CONNECT never become a pipe to tlda.
  for (const first of ['GET /mcp/hosted HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade', 'CONNECT 127.0.0.1:5176 HTTP/1.1']) {
    const text = await new Promise(done => { const socket = net.connect(f.port, '127.0.0.1', () => socket.write(`${first}\r\nHost: x\r\n\r\n`)); let all = ''; socket.on('data', chunk => { all += chunk }).on('error', () => {}).on('close', () => done(all)) })
    assert.doesNotMatch(text, /^HTTP\/1\.1 (1|2)/)
  }
  assert.deepEqual(f.seen, [])
})

test('body size, request rate and concurrency are bounded', async t => {
  let release; const held = new Promise(done => { release = done })
  const f = await setup(t, { perMinute: 4, maxInFlight: 1, now: () => 100_000 }, async (req, res) => { await held; res.end('{}') })
  assert.equal(await f.send(undefined, { body: Buffer.alloc(300 * 1024) }).then(reply => reply.status, error => error.code).then(result => [413, 'EPIPE', 'ECONNRESET'].includes(result)), true)
  assert.equal(f.seen.length, 0)
  const first = f.send(undefined, { body: '{}' })
  while (!f.seen.length) await new Promise(done => setTimeout(done, 5))
  assert.equal((await f.send(undefined, { body: '{}' })).status, 429)
  release(); assert.equal((await first).status, 200)
  const statuses = []
  for (let i = 0; i < 4; i++) statuses.push((await f.send(undefined, { body: '{}' })).status)
  assert.deepEqual(statuses, [200, 200, 429, 429])
  assert.equal((await f.send(undefined, { headers: {} })).status, 401, 'strangers do not use up the allowance')
})

test('tlda being down is a 502 that logs no request content', async t => {
  const f = await setup(t)
  f.upstream.closeAllConnections(); await new Promise(done => f.upstream.close(done))
  assert.equal((await f.send(undefined, { body: '{"secret":"body"}' })).status, 502)
  assert.match(f.logs.join(), /did not answer: ECONNREFUSED/)
  assert.ok(!f.logs.join().includes(token) && !f.logs.join().includes('secret'))
})

test('a weak token or an upstream off this machine is refused at start', () => {
  assert.throws(() => createFrontDoor({ token: 'short', upstream: 'http://127.0.0.1:1' }), /64 lowercase hex/)
  assert.throws(() => createFrontDoor({ tokens: [], upstream: 'http://127.0.0.1:1' }), /at least one token/)
  assert.throws(() => createFrontDoor({ tokens: [token, 'short'], upstream: 'http://127.0.0.1:1' }), /64 lowercase hex/)
  assert.throws(() => createFrontDoor({ tokens: [token, token], upstream: 'http://127.0.0.1:1' }), /distinct/)
  assert.throws(() => createFrontDoor({ token, upstream: 'http://example.com' }), /on this machine/)
})

test('multiple tokens are each accepted and forwarded as whichever came in', async t => {
  const second = 'b2'.repeat(32)
  const f = await setup(t, { token: undefined, tokens: [token, second] })
  const r1 = await f.send('/mcp/hosted', { headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{"v":1}' })
  const r2 = await f.send('/mcp/hosted', { headers: { authorization: `Bearer ${second}`, 'content-type': 'application/json' }, body: '{"v":2}' })
  const r3 = await f.send('/mcp/hosted', { headers: { authorization: `Bearer ${'c3'.repeat(32)}`, 'content-type': 'application/json' }, body: '{"v":3}' })
  assert.deepEqual([r1.status, r2.status, r3.status], [200, 200, 401])
  assert.equal(f.seen.length, 2)
  assert.equal(f.seen[0].headers.authorization, `Bearer ${token}`)
  assert.equal(f.seen[1].headers.authorization, `Bearer ${second}`)
})
