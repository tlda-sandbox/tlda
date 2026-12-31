// The door for the owner's claude.ai chats, end to end: the official MCP client
// signs in the way Claude does, a real browser with a virtual fingerprint
// reader approves it on the private page, and calls reach the front door.
//
// Usage: node tests/claude-door.browser.mjs
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { CLAUDE_CLIENT, createDoor, createPrivateServer, createPublicServer } from '../claude-door/door.mjs'
import { openDoorStore } from '../claude-door/store.mjs'
import { createFrontDoor } from '../scripts/hosted-front-door.mjs'
import { createKnock, createSignIn } from './claude-door-sign-in.mjs'

const PUBLIC = 'https://door.example.org', PRIVATE = 'https://signin.example-tailnet.ts.net', RESOURCE = `${PUBLIC}/mcp`, LOGIN = 'owner@example.org'
const listen = (server, host = '127.0.0.1') => new Promise(done => server.listen(0, host, () => done(server.address().port)))

test('Claude signs in through the door, uses tlda, and is cut off', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-door-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const seen = [], logs = [], log = line => logs.push(line)
  const tlda = http.createServer((req, res) => { let body = ''; req.on('data', c => { body += c }).on('end', () => { seen.push({ url: req.url, headers: req.headers, body }); res.writeHead(200, { 'content-type': 'application/json' }).end('{"jsonrpc":"2.0","id":1,"result":{}}') }) })
  const upstreamToken = randomBytes(32).toString('hex')
  const front = createFrontDoor({ token: upstreamToken, upstream: `http://127.0.0.1:${await listen(tlda)}`, log })
  let clock = 0
  const file = join(dir, 'door.db'), store = openDoorStore(file, () => Date.now() + clock)
  const door = createDoor({ publicUrl: PUBLIC, privateUrl: PRIVATE, upstream: `http://127.0.0.1:${await listen(front)}`, upstreamToken, ownerLogin: LOGIN, cookieKeys: ['test-key'], store, log })
  const publicServer = createPublicServer(door), privateServer = createPrivateServer(door)
  const publicPort = await listen(publicServer), privatePort = await listen(privateServer)
  const browser = await chromium.launch()
  t.after(async () => { await browser.close(); for (const s of [publicServer, privateServer, front, tlda]) { s.closeAllConnections?.(); s.close() } store.close() })

  const knock = createKnock(publicPort)
  const { page, seen: sight, claude, begin, approve, renew, press, save, setVerified } = await createSignIn({ expect: () => store.expectConnection(), browser, knock, publicOrigin: PUBLIC, privateOrigin: PRIVATE, privatePort, login: LOGIN })
  const call = token => knock('POST', '/mcp', { headers: { 'content-type': 'application/json', cookie: 'a=b', 'x-tlda-hosted-thread': 'x', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' })

  await t.test('without a sign-in, Claude is told where to sign in and nothing reaches tlda', async () => {
    const reply = await call()
    assert.equal(reply.status, 401)
    assert.match(reply.headers['www-authenticate'], /^Bearer resource_metadata="https:\/\/door\.example\.org\/\.well-known\/oauth-protected-resource\/mcp"/)
    assert.equal((await call(upstreamToken)).status, 401)
    assert.equal(seen.length, 0)
  })
  await t.test('saving a passkey needs the code from the office, once', async () => {
    const provider = claude()
    await page.goto(await begin(provider)); await page.waitForSelector('#go')
    assert.match(await press(), /not expecting a connection/)
    store.expectConnection(); assert.match(await press(), /No passkey is saved yet/)
    const code = store.newCode()
    await page.goto(`${PRIVATE}/save-passkey`)
    await page.fill('#code', 'AAAAA-AAAAA'); assert.match(await press(), /not valid/)
    await page.fill('#code', code.toLowerCase()); assert.match(await press(), /Saved/)
    assert.equal(store.passkeys().length, 1)
    assert.match(await save(code), /not valid/)
    store.newCode()
    for (let i = 0; i < 5; i++) assert.equal(store.checkCode('BBBBB-BBBBB'), false)
    for (const end of [() => store.cancelSignIns(), () => { const kept = store.passkeys(); store.forgetPasskeys(); for (const { createdAt: _at, ...passkey } of kept) store.savePasskey(passkey) }]) { const unused = store.newCode(); end(); assert.equal(store.checkCode(unused), false, 'cut and lost-passkey cancel a code') }
    const late = store.newCode(); clock = 11 * 60_000; assert.equal(store.checkCode(late), false); clock = 0
    assert.equal(store.passkeys().length, 1)
  })
  const mine = claude()
  await t.test('one touch connects Claude, and calls reach tlda with only the front door\'s token', async () => {
    await approve(mine)
    const reply = await call(mine.saved.tokens.access_token)
    assert.equal(reply.status, 200, reply.text)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].url, '/mcp/hosted')
    assert.equal(seen[0].headers.authorization, `Bearer ${upstreamToken}`)
    assert.equal(seen[0].headers.cookie, undefined)
    assert.equal(seen[0].headers['x-tlda-hosted-thread'], undefined)
    assert.ok(mine.saved.tokens.refresh_token)
    assert.equal(mine.saved.tokens.expires_in, 600)
  })
  await t.test('a connection the office did not expect is refused, even with the right passkey', async () => {
    // Somebody else starts it and sends the owner the link; the owner touches.
    sight.returned = null
    await page.goto(await begin(claude())); await page.waitForSelector('#go')
    assert.match(await press(), /not expecting a connection/)
    assert.equal(sight.returned, null)
    store.expectConnection(); clock = 11 * 60_000; assert.equal(store.connectionExpected(), false); clock = 0
    store.expectConnection(); assert.deepEqual([store.spendConnection(), store.spendConnection()], [true, false])
    store.expectConnection(); store.cancelSignIns(); assert.equal(store.connectionExpected(), false)
    delete mine.saved.tokens; await approve(mine)
  })
  await t.test('a second connection in the same browser needs a new touch', async () => {
    store.expectConnection()
    await page.goto(await begin(claude())); await page.waitForSelector('#go')
    sight.returned = null; await page.waitForTimeout(500); assert.equal(sight.returned, null)
    await setVerified(false)
    assert.match(await press(), /not used|fingerprint/)
    await setVerified(true)
    assert.equal(sight.returned, null)
  })
  await t.test('the sign-in renews itself, and a stolen old refresh token ends it', async () => {
    clock = 11 * 60_000
    const old = { ...mine.saved.tokens }
    // The library reads the real clock, so expiry is checked where it is stored.
    assert.equal(await renew(mine), 'AUTHORIZED')
    assert.notEqual(mine.saved.tokens.refresh_token, old.refresh_token)
    assert.equal((await call(old.access_token)).status, 401, 'expired')
    assert.equal((await call(mine.saved.tokens.access_token)).status, 200)
    const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: old.refresh_token, client_id: CLAUDE_CLIENT, resource: RESOURCE }).toString()
    const replay = await knock('POST', '/token', { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form })
    assert.equal(replay.status, 400); assert.equal(JSON.parse(replay.text).error, 'invalid_grant')
    assert.equal((await call(mine.saved.tokens.access_token)).status, 401, 'the whole sign-in ended')
    clock = 0
  })
  await t.test('other clients, return addresses and audiences are refused', async () => {
    const provider = claude(); await begin(provider)
    for (const [name, value] of [['client_id', 'https://chatgpt.com/oauth/client.json'], ['redirect_uri', 'https://evil.example/cb'], ['resource', 'https://other.example/mcp'], ['code_challenge_method', 'plain'], ['code_challenge', null], ['response_mode', 'fragment'], ['response_mode', 'form_post']]) {
      const url = new URL(provider.saved.url); if (value === null) url.searchParams.delete(name); else url.searchParams.set(name, value)
      sight.returned = null
      await page.goto(url.href); await page.waitForTimeout(300)
      assert.equal(await page.locator('#go').count(), 0, `${name}=${value} got a sign-in page`)
      if (sight.returned) assert.ok(sight.returned.searchParams.get('error') && !sight.returned.searchParams.get('code'))
    }
  })
  await t.test('each side serves only its own addresses', async () => {
    for (const path of ['/', '/auth', '/save-passkey', '/connect/x', '/jwks', '/me', '/mcp/hosted', '/mcp?x=1', '/reg', '/token/revocation', '/token/introspection', '/session/end']) assert.equal((await knock('GET', path)).status, 404, path)
    const privately = (method, path, extra = {}) => new Promise(done => http.request({ port: privatePort, method, path, headers: { host: 'x', 'tailscale-user-login': LOGIN, ...extra } }, res => { res.resume(); done(res.statusCode) }).end())
    for (const [method, path] of [['POST', '/token'], ['POST', '/mcp'], ['GET', '/'], ['POST', '/auth']]) assert.equal(await privately(method, path), 404, path)
    assert.equal(await privately('POST', '/save-passkey/options'), 403, 'another site or program without the page\'s origin')
 })
  await t.test('only Claude\'s addresses, as Cloudflare names them, are answered', async () => {
    for (const from of ['203.0.113.9', '', '160.79.104.10, 203.0.113.9', '::ffff:160.79.104.10', 'x']) assert.equal((await knock('GET', '/.well-known/oauth-authorization-server', { from })).status, 403, from)
    assert.equal((await knock('GET', '/.well-known/oauth-authorization-server', { from: '', headers: { 'x-forwarded-for': '160.79.104.10' } })).status, 403)
    assert.equal((await knock('GET', '/.well-known/oauth-authorization-server')).status, 200)
  })
  await t.test('the private page answers the owner only, and not through Funnel', async () => {
    const ask = headers => new Promise(done => http.request({ port: privatePort, path: '/save-passkey', headers }, res => { res.resume(); done(res.statusCode) }).end())
    assert.equal(await ask({ 'tailscale-user-login': LOGIN.toUpperCase() }), 200)
    for (const headers of [{}, { 'tailscale-user-login': 'other@example.org' }, { 'tailscale-user-login': LOGIN, 'tailscale-funnel-request': '?1' }]) assert.equal(await ask(headers), 403)
  })
  await t.test('cutting off ends every sign-in for good, including a call token still in date', async () => {
    const provider = claude(); await approve(provider)
    assert.equal((await call(provider.saved.tokens.access_token)).status, 200)
    assert.ok(store.cancelSignIns() > 0)
    assert.equal(store.signIns(), 0)
    assert.equal((await call(provider.saved.tokens.access_token)).status, 401)
    await assert.rejects(renew(provider), error => error.errorCode === 'invalid_grant', 'Claude learns it has to connect again')
  })
  await t.test('no token or code is in the log or the database', async () => {
    const provider = claude(); await approve(provider)
    const raw = Buffer.concat(['', '-wal'].map(end => { try { return readFileSync(file + end) } catch { return Buffer.alloc(0) } })).toString('latin1')
    for (const secret of [provider.saved.tokens.access_token, provider.saved.tokens.refresh_token, sight.returned.searchParams.get('code'), upstreamToken]) {
      assert.equal(raw.includes(secret), false); assert.equal(logs.join('\n').includes(secret), false)
    }
  })
})
