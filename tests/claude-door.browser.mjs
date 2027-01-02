// The door for the owner's claude.ai chats, end to end: the official MCP client
// signs in the way Claude does, a real browser with a virtual fingerprint
// reader approves it on the private page, and calls reach the front door.
//
// Usage: node tests/claude-door.browser.mjs
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { CLAUDE_CLIENT, CLAUDE_REDIRECT, createDoor, createPrivateServer, createPublicServer, GEMINI_ADDRESSES, isValidGeminiRedirect, MUSE_CLIENT, MUSE_REDIRECT, NOT_CLAUDE, NOT_GEMINI } from '../claude-door/door.mjs'
import { openDoorStore } from '../claude-door/store.mjs'
import { createFrontDoor } from '../scripts/hosted-front-door.mjs'
import { createKnock, createSignIn } from './claude-door-sign-in.mjs'

const PUBLIC = 'https://door.example.org', GEMINI_PUBLIC = 'https://gemini.example.org', PRIVATE = 'https://signin.example-tailnet.ts.net', RESOURCE = `${PUBLIC}/mcp`, GEMINI_RESOURCE = `${GEMINI_PUBLIC}/mcp`, LOGIN = 'owner@example.org'
const GEMINI_CLIENT = 'tlda-gemini'
const GEMINI_REDIRECT = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-abc_123-XYZ'
const listen = (server, host = '127.0.0.1') => new Promise(done => server.listen(0, host, () => done(server.address().port)))
const s256 = verifier => createHash('sha256').update(verifier).digest('base64url')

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

  const knock = createKnock(publicPort, new URL(PUBLIC).host)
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
    store.expectConnection(); assert.match(await press(), /older than your word/)
    await page.goto(await begin(claude())); await page.waitForSelector('#go'); assert.match(await press(), /No passkey is saved yet/)
    const code = store.newCode()
    await page.goto(`${PRIVATE}/save-passkey`)
    await page.fill('#code', 'AAAAA-AAAAA'); assert.match(await press(), /not valid/)
    await page.fill('#code', code.toLowerCase())
    const shown = /Terminal within ten minutes: (\S{4}-\S{4})$/.exec(await press())[1]
    assert.equal(store.passkeys().length, 1)
    // Until the administrator has typed what the device shows, it does nothing.
    store.expectConnection(); await page.goto(await begin(claude())); await page.waitForSelector('#go'); assert.match(await press(), /No passkey is saved yet/)
    assert.equal(store.confirmPasskey('AAAA-AAAA'), null); assert.equal(store.confirmPasskey(''), null)
    assert.equal(store.confirmPasskey(shown.toLowerCase().replace('-', ' ')).label, 'a device'); assert.equal(store.passkeys()[0].pending, undefined)
    for (const [minutes, left] of [[9, 2], [11, 1]]) { store.savePasskey({ credentialId: `late-${minutes}`, pending: true }); clock = minutes * 60_000; assert.equal(store.passkeys().length, left, `after ${minutes} minutes`); clock = 0; store.cancelSignIns(); assert.equal(store.passkeys().length, 1, 'cut drops one that waits') }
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
    store.expectConnection(); clock = 11 * 60_000; assert.equal(store.connectionExpected(), null); clock = 0
    store.expectConnection(); const opening = store.connectionExpected(); assert.deepEqual([store.spendConnection('claude', 'another'), store.spendConnection('claude', opening), store.spendConnection('claude', opening)], [false, true, false])
    store.expectConnection(); store.cancelSignIns(); assert.equal(store.connectionExpected(), null)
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
  await t.test('each side serves only its own addresses, and unknown Host gets 404', async () => {
    for (const path of ['/', '/auth', '/save-passkey', '/connect/x', '/jwks', '/me', '/mcp/hosted', '/mcp?x=1', '/reg', '/token/revocation', '/token/introspection', '/session/end']) assert.equal((await knock('GET', path)).status, 404, path)
    for (const badHost of ['other.example.org', '127.0.0.1:8453', 'door.example.org:8453', '']) assert.equal((await knock('GET', '/.well-known/oauth-authorization-server', { host: badHost })).status, 404, `host=${badHost}`)
    const privately = (method, path, extra = {}) => new Promise(done => http.request({ port: privatePort, method, path, headers: { host: 'x', 'tailscale-user-login': LOGIN, ...extra } }, res => { res.resume(); done(res.statusCode) }).end())
    for (const [method, path] of [['POST', '/token'], ['POST', '/mcp'], ['GET', '/'], ['POST', '/auth'], ['GET', '/gemini/auth']]) assert.equal(await privately(method, path), 404, path)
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

test('Claude and Gemini share one door and passkey while staying isolated across hosts, ranges, tokens, windows, and refresh rules', { timeout: 60_000 }, async t => {
  // Redirect URI validation rejects wildcards, wrong hosts, extra paths, and query strings.
  assert.equal(isValidGeminiRedirect(GEMINI_REDIRECT), true)
  for (const bad of [
    '',
    'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-*',
    'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-',
    'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-abc/extra',
    'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-abc?x=1',
    'https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-abc',
    'http://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-abc',
    CLAUDE_REDIRECT,
  ]) assert.equal(isValidGeminiRedirect(bad), false, `rejects redirect ${bad}`)

  const dir = mkdtempSync(join(tmpdir(), 'gemini-door-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const seen = [], logs = [], log = line => logs.push(line)
  const tlda = http.createServer((req, res) => { let body = ''; req.on('data', c => { body += c }).on('end', () => { seen.push({ url: req.url, headers: req.headers, body }); res.writeHead(200, { 'content-type': 'application/json' }).end('{"jsonrpc":"2.0","id":1,"result":{}}') }) })
  const claudeToken = randomBytes(32).toString('hex'), geminiToken = randomBytes(32).toString('hex')
  const geminiSecret = randomBytes(32).toString('hex')
  const front = createFrontDoor({ tokens: [claudeToken, geminiToken], upstream: `http://127.0.0.1:${await listen(tlda)}`, log })
  const file = join(dir, 'door.db'), store = openDoorStore(file)
  const baseOpts = { publicUrl: PUBLIC, privateUrl: PRIVATE, upstream: `http://127.0.0.1:${await listen(front)}`, upstreamToken: claudeToken, ownerLogin: LOGIN, cookieKeys: ['test-key'], store, log }

  // Config validation fails closed on bad or duplicate Gemini settings.
  assert.throws(() => createDoor({ ...baseOpts, gemini: { publicUrl: PUBLIC, upstreamToken: geminiToken, clientId: GEMINI_CLIENT, clientSecret: geminiSecret, redirectUri: GEMINI_REDIRECT } }), /must differ/)
  assert.throws(() => createDoor({ ...baseOpts, gemini: { publicUrl: GEMINI_PUBLIC, upstreamToken: claudeToken, clientId: GEMINI_CLIENT, clientSecret: geminiSecret, redirectUri: GEMINI_REDIRECT } }), /must differ/)
  assert.throws(() => createDoor({ ...baseOpts, gemini: { publicUrl: GEMINI_PUBLIC, upstreamToken: geminiToken, clientId: GEMINI_CLIENT, clientSecret: 'short', redirectUri: GEMINI_REDIRECT } }), /clientSecret/)
  assert.throws(() => createDoor({ ...baseOpts, gemini: { publicUrl: GEMINI_PUBLIC, upstreamToken: geminiToken, clientId: GEMINI_CLIENT, clientSecret: geminiSecret, redirectUri: 'https://evil.example/cb' } }), /redirectUri/)

  const door = createDoor({ refusalsAMinute: Infinity, ...baseOpts, gemini: { publicUrl: GEMINI_PUBLIC, upstreamToken: geminiToken, clientId: GEMINI_CLIENT, clientSecret: geminiSecret, redirectUri: GEMINI_REDIRECT } })
  const publicServer = createPublicServer(door), privateServer = createPrivateServer(door)
  const publicPort = await listen(publicServer), privatePort = await listen(privateServer)
  const browser = await chromium.launch()
  t.after(async () => { await browser.close(); for (const s of [publicServer, privateServer, front, tlda]) { s.closeAllConnections?.(); s.close() } store.close() })

  const claudeHost = new URL(PUBLIC).host, geminiHost = new URL(GEMINI_PUBLIC).host
  const knockClaude = createKnock(publicPort, claudeHost)
  const knockGemini = (method, path, opts = {}) => knockClaude(method, path, { from: '108.177.64.10', host: geminiHost, ...opts })
  const { page, seen: sight, claude, begin, approve, press, save } = await createSignIn({
    expect: () => store.expectConnection(10 * 60_000, 'claude'),
    browser, knock: knockClaude, publicOrigin: PUBLIC, privateOrigin: PRIVATE, privatePort, login: LOGIN,
    redirectUrls: [CLAUDE_REDIRECT, GEMINI_REDIRECT],
  })
  const take = async () => assert.ok(store.confirmPasskey(/Terminal within ten minutes: (\S+)$/.exec(await save(store.newCode()))[1]))
  await take()

  await t.test('Claude discovery documents are byte-for-byte unchanged from bec8e6434, and Gemini omits registration & client metadata', async () => {
    const expectedClaudeMeta = JSON.stringify({
      issuer: PUBLIC, authorization_endpoint: `${PRIVATE}/auth`, token_endpoint: `${PUBLIC}/token`,
      response_types_supported: ['code'], response_modes_supported: ['query'], grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
      scopes_supported: ['tlda', 'offline_access'], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
    })
    const expectedClaudeRes = JSON.stringify({
      resource: RESOURCE, authorization_servers: [PUBLIC], scopes_supported: ['tlda'], bearer_methods_supported: ['header'], resource_name: 'tlda',
    })
    for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
      const r = await knockClaude('GET', path)
      assert.equal(r.status, 200)
      assert.equal(r.text, expectedClaudeMeta, `Claude ${path} byte-for-byte`)
    }
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const r = await knockClaude('GET', path)
      assert.equal(r.status, 200)
      assert.equal(r.text, expectedClaudeRes, `Claude ${path} byte-for-byte`)
    }
    const gMeta = JSON.parse((await knockGemini('GET', '/.well-known/oauth-authorization-server')).text)
    assert.deepEqual(gMeta, {
      issuer: GEMINI_PUBLIC, authorization_endpoint: `${PRIVATE}/gemini/auth`, token_endpoint: `${GEMINI_PUBLIC}/token`,
      response_types_supported: ['code'], response_modes_supported: ['query'], grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'], code_challenge_methods_supported: ['S256'],
      scopes_supported: ['tlda', 'offline_access'], authorization_response_iss_parameter_supported: true,
    })
    assert.equal('registration_endpoint' in gMeta, false)
    assert.equal('client_id_metadata_document_supported' in gMeta, false)
    const gRes = JSON.parse((await knockGemini('GET', '/.well-known/oauth-protected-resource/mcp')).text)
    assert.deepEqual(gRes, { resource: GEMINI_RESOURCE, authorization_servers: [GEMINI_PUBLIC], scopes_supported: ['tlda'], bearer_methods_supported: ['header'], resource_name: 'tlda' })
  })

  await t.test('network ranges are enforced per visitor and refusals log caller, visitor, and path without secrets', async () => {
    // All 7 MCP ranges + every user-triggered-fetchers-google IPv4 range work on Gemini and are refused on Claude.
    for (const range of GEMINI_ADDRESSES) {
      const ip = range.split('/')[0].replace(/\.0$/, '.1')
      assert.equal((await knockGemini('GET', '/.well-known/oauth-protected-resource/mcp', { from: ip })).status, 200, `Gemini allows ${ip}`)
      assert.equal((await knockClaude('GET', '/.well-known/oauth-protected-resource/mcp', { from: ip })).status, 403, `Claude refuses Google ${ip}`)
    }
    // Specific user-triggered fetcher address observed from Gemini (192.178.10.32/27): allowed on Gemini, refused on Claude.
    assert.equal((await knockGemini('GET', '/.well-known/oauth-protected-resource/mcp', { from: '192.178.10.45' })).status, 200)
    assert.equal((await knockClaude('GET', '/.well-known/oauth-protected-resource/mcp', { from: '192.178.10.45' })).status, 403)
    // Google Cloud customer ranges (cloud.json) are refused on both Claude and Gemini.
    for (const gcpCustomerIp of ['34.120.0.1', '35.192.0.1']) {
      assert.equal((await knockGemini('GET', '/.well-known/oauth-protected-resource/mcp', { from: gcpCustomerIp })).status, 403, `Gemini refuses GCP customer ${gcpCustomerIp}`)
      assert.equal((await knockClaude('GET', '/.well-known/oauth-protected-resource/mcp', { from: gcpCustomerIp })).status, 403, `Claude refuses GCP customer ${gcpCustomerIp}`)
    }
    const before = logs.length
    const refGem = await knockGemini('POST', '/token?code=secret-code-123', { from: '160.79.104.10', headers: { authorization: 'Bearer super-secret-token' } })
    assert.equal(refGem.status, 403)
    assert.equal(JSON.parse(refGem.text).error, NOT_GEMINI)
    const refClaude = await knockClaude('GET', '/.well-known/oauth-protected-resource/mcp', { from: '108.177.64.10' })
    assert.equal(refClaude.status, 403)
    assert.equal(JSON.parse(refClaude.text).error, NOT_CLAUDE)
    const refOutside = await knockGemini('GET', '/mcp', { from: '203.0.113.9' })
    assert.equal(refOutside.status, 403)
    const addedLogs = logs.slice(before).join('\n')
    assert.match(addedLogs, /refused gemini request from 160\.79\.104\.10 for \/token/)
    assert.match(addedLogs, /refused claude request from 108\.177\.64\.10 for \/\.well-known\/oauth-protected-resource\/mcp/)
    assert.match(addedLogs, /refused gemini request from 203\.0\.113\.9 for \/mcp/)
    assert.equal(addedLogs.includes('secret-code-123'), false)
    assert.equal(addedLogs.includes('super-secret-token'), false)
  })

  // Helper to drive Gemini browser approval and return { code, verifier }.
  const geminiAuthUrl = (overrides = {}) => {
    const verifier = randomBytes(32).toString('base64url')
    const url = new URL('/gemini/auth', PRIVATE)
    const params = {
      response_type: 'code', client_id: GEMINI_CLIENT, redirect_uri: GEMINI_REDIRECT,
      scope: 'tlda offline_access', resource: GEMINI_RESOURCE, state: 'gem-state',
      code_challenge: s256(verifier), code_challenge_method: 'S256',
      ...overrides,
    }
    for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) url.searchParams.set(k, v)
    return { url: url.href, verifier }
  }
  const approveGemini = async overrides => {
    sight.returned = null
    store.expectConnection(10 * 60_000, 'gemini')
    const { url, verifier } = geminiAuthUrl(overrides)
    await page.goto(url); await page.waitForSelector('#go')
    const heading = await page.textContent('h1')
    assert.equal(heading, 'Connect Gemini to tlda')
    assert.match(await page.textContent('body'), /gemini\.google\.com/)
    await page.click('#go')
    for (let i = 0; i < 100 && !sight.returned; i++) await page.waitForTimeout(100)
    assert.ok(sight.returned, `never returned to Gemini; page says: ${await page.textContent('body')}`)
    assert.equal(sight.returned.searchParams.get('state'), 'gem-state')
    assert.equal(sight.returned.searchParams.get('iss'), GEMINI_PUBLIC)
    return { code: sight.returned.searchParams.get('code'), verifier }
  }

  await t.test('one visitor\'s connect window does not open the other\'s', async () => {
    // Claude window open -> Gemini refused.
    store.cancelSignIns()
    store.expectConnection(10 * 60_000, 'claude')
    await page.goto(geminiAuthUrl().url); await page.waitForSelector('#go')
    assert.match(await press(), /not expecting a connection.*expect Gemini first at .*\/expect/)
    // Gemini window open -> Claude refused.
    store.cancelSignIns()
    store.expectConnection(10 * 60_000, 'gemini')
    await page.goto(await begin(claude())); await page.waitForSelector('#go')
    assert.match(await press(), /not expecting a connection.*expect Claude first at .*\/expect/)
    store.cancelSignIns()
  })

  await t.test('Gemini rejects no PKCE, plain PKCE, 1-char-off redirect, and cross-visitor client/redirect', async () => {
    const oneCharOff = GEMINI_REDIRECT.slice(0, -1) + (GEMINI_REDIRECT.endsWith('Z') ? 'Y' : 'Z')
    for (const overrides of [
      { code_challenge: null, code_challenge_method: null },
      { code_challenge_method: 'plain' },
      { redirect_uri: oneCharOff },
      { client_id: CLAUDE_CLIENT },
      { redirect_uri: CLAUDE_REDIRECT },
      { resource: RESOURCE },
    ]) {
      sight.returned = null
      await page.goto(geminiAuthUrl(overrides).url); await page.waitForTimeout(250)
      assert.equal(await page.locator('#go').count(), 0, `Gemini rejected ${JSON.stringify(overrides)}`)
      if (sight.returned) assert.ok(sight.returned.searchParams.get('error') && !sight.returned.searchParams.get('code'))
    }
    // Claude rejects Gemini's client_id & redirect_uri too.
    for (const [k, v] of [['client_id', GEMINI_CLIENT], ['redirect_uri', GEMINI_REDIRECT]]) {
      const provider = claude(); await begin(provider)
      const url = new URL(provider.saved.url); url.searchParams.set(k, v)
      sight.returned = null
      await page.goto(url.href); await page.waitForTimeout(250)
      assert.equal(await page.locator('#go').count(), 0, `Claude rejected ${k}=${v}`)
    }
  })

  const claudeProv = claude()
  let geminiTokensPost, geminiTokensBasic, geminiCodeForIsolation

  await t.test('Gemini signs in with client_secret_post and client_secret_basic, rejects wrong/missing secret, reuses refresh token twice, and logs /token outcomes without secrets', async () => {
    await approve(claudeProv)

    const tokenLogsBefore = logs.length
    const first = await approveGemini()
    geminiCodeForIsolation = first.code
    // Cross-visitor: Gemini's code refused at Claude's /token!
    const crossCode = await knockClaude('POST', '/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: first.code, redirect_uri: GEMINI_REDIRECT, client_id: CLAUDE_CLIENT, code_verifier: first.verifier, resource: RESOURCE }).toString(),
    })
    assert.equal(crossCode.status, 400)
    // Wrong secret (post) -> 401 invalid_client.
    const wrongPostSecret = 'wrong-' + geminiSecret.slice(6)
    const wrongPost = await knockGemini('POST', '/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: first.code, redirect_uri: GEMINI_REDIRECT, client_id: GEMINI_CLIENT, client_secret: wrongPostSecret, code_verifier: first.verifier, resource: GEMINI_RESOURCE }).toString(),
    })
    assert.equal(wrongPost.status, 401)
    assert.equal(JSON.parse(wrongPost.text).error, 'invalid_client')
    // Wrong secret (basic) -> 401 invalid_client.
    const wrongBasic = await knockGemini('POST', '/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic ' + Buffer.from(`${GEMINI_CLIENT}:wrong-secret`).toString('base64') },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: first.code, redirect_uri: GEMINI_REDIRECT, code_verifier: first.verifier, resource: GEMINI_RESOURCE }).toString(),
    })
    assert.equal(wrongBasic.status, 401)
    // Missing secret -> 401 invalid_client.
    const noSecret = await knockGemini('POST', '/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: first.code, redirect_uri: GEMINI_REDIRECT, client_id: GEMINI_CLIENT, code_verifier: first.verifier, resource: GEMINI_RESOURCE }).toString(),
    })
    assert.equal(noSecret.status, 401)
    // Valid client_secret_post -> 200!
    const okPost = await knockGemini('POST', '/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: first.code, redirect_uri: GEMINI_REDIRECT, client_id: GEMINI_CLIENT, client_secret: geminiSecret, code_verifier: first.verifier, resource: GEMINI_RESOURCE }).toString(),
    })
    assert.equal(okPost.status, 200, okPost.text)
    geminiTokensPost = JSON.parse(okPost.text)
    assert.ok(geminiTokensPost.access_token && geminiTokensPost.refresh_token)

    // 2. client_secret_basic -> 200!
    const second = await approveGemini()
    const basicHeader = 'Basic ' + Buffer.from(`${encodeURIComponent(GEMINI_CLIENT)}:${encodeURIComponent(geminiSecret)}`).toString('base64')
    const okBasic = await knockGemini('POST', '/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basicHeader },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: second.code, redirect_uri: GEMINI_REDIRECT, code_verifier: second.verifier, resource: GEMINI_RESOURCE }).toString(),
    })
    assert.equal(okBasic.status, 200, okBasic.text)
    geminiTokensBasic = JSON.parse(okBasic.text)
    assert.ok(geminiTokensBasic.access_token && geminiTokensBasic.refresh_token)

    // A sign-in that names no scope, or not ours, and no resource, can still call tlda.
    for (const scope of [null, 'openid']) {
      const bare = await approveGemini({ scope, resource: null })
      const given = await knockGemini('POST', '/token', {
        headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basicHeader },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: bare.code, redirect_uri: GEMINI_REDIRECT, code_verifier: bare.verifier }).toString(),
      })
      assert.equal(given.status, 200, given.text)
      const call = await knockGemini('POST', '/mcp', { from: '192.178.10.45', headers: { 'content-type': 'application/json', authorization: `Bearer ${JSON.parse(given.text).access_token}` }, body: '{}' })
      assert.equal(call.status, 200, call.text)
    }

    // 3. Refresh token is NOT rotated and works twice in a row!
    const refreshOnce = await knockGemini('POST', '/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: geminiTokensPost.refresh_token, client_id: GEMINI_CLIENT, client_secret: geminiSecret, resource: GEMINI_RESOURCE }).toString(),
    })
    assert.equal(refreshOnce.status, 200, refreshOnce.text)
    const r1 = JSON.parse(refreshOnce.text)
    assert.equal(r1.refresh_token, geminiTokensPost.refresh_token, 'Gemini refresh token is not rotated')
    const refreshTwice = await knockGemini('POST', '/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basicHeader },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: geminiTokensPost.refresh_token, resource: GEMINI_RESOURCE }).toString(),
    })
    assert.equal(refreshTwice.status, 200, refreshTwice.text)
    const r2 = JSON.parse(refreshTwice.text)
    assert.equal(r2.refresh_token, geminiTokensPost.refresh_token, 'same refresh token still works a second time')
    geminiTokensPost.access_token = r2.access_token

    // 4. Every /token refusal and success is logged with error name + check, and never leaks secrets/codes/tokens.
    const tokLogs = logs.slice(tokenLogsBefore).join('\n')
    assert.match(tokLogs, /refused claude \/token \(authorization_code\): invalid_grant — authorization code not found/)
    assert.match(tokLogs, /refused gemini \/token \(authorization_code\): invalid_client — invalid secret provided/)
    assert.match(tokLogs, /refused gemini \/token \(authorization_code\): invalid_client — the provided authentication mechanism does not match the registered client authentication method/)
    assert.match(tokLogs, /granted gemini \/token \(authorization_code, scope=tlda\)/)
    assert.match(tokLogs, /granted gemini \/token \(refresh_token, scope=tlda\)/)
    for (const secret of [first.code, first.verifier, second.code, second.verifier, geminiSecret, wrongPostSecret, 'wrong-secret', geminiTokensPost.access_token, geminiTokensPost.refresh_token, geminiTokensBasic.access_token, geminiTokensBasic.refresh_token]) {
      assert.equal(tokLogs.includes(secret), false, 'no code, verifier, secret, or token in /token logs')
    }
  })

  await t.test('tokens and refresh tokens never cross between Claude and Gemini, and each forwards only its own upstream token', async () => {
    seen.length = 0
    const body = '{"jsonrpc":"2.0","id":1,"method":"ping"}'
    const headers = tok => ({ 'content-type': 'application/json', authorization: `Bearer ${tok}` })

    // Own tokens succeed and carry the right upstream token to the front door.
    assert.equal((await knockClaude('POST', '/mcp', { headers: headers(claudeProv.saved.tokens.access_token), body })).status, 200)
    assert.equal(seen.at(-1).headers.authorization, `Bearer ${claudeToken}`)
    assert.equal((await knockGemini('POST', '/mcp', { headers: headers(geminiTokensPost.access_token), body })).status, 200)
    assert.equal(seen.at(-1).headers.authorization, `Bearer ${geminiToken}`)
    assert.equal((await knockGemini('POST', '/mcp', { headers: headers(geminiTokensBasic.access_token), body })).status, 200)
    assert.equal(seen.at(-1).headers.authorization, `Bearer ${geminiToken}`)

    // Cross-visitor access tokens are refused (401).
    assert.equal((await knockClaude('POST', '/mcp', { headers: headers(geminiTokensPost.access_token), body })).status, 401)
    assert.equal((await knockGemini('POST', '/mcp', { headers: headers(claudeProv.saved.tokens.access_token), body })).status, 401)

    // Cross-visitor refresh tokens are refused (400 invalid_grant).
    const gemRefAtClaude = await knockClaude('POST', '/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: geminiTokensPost.refresh_token, client_id: CLAUDE_CLIENT, resource: RESOURCE }).toString(),
    })
    assert.equal(gemRefAtClaude.status, 400)
    assert.equal(JSON.parse(gemRefAtClaude.text).error, 'invalid_grant')
    const claudeRefAtGem = await knockGemini('POST', '/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: claudeProv.saved.tokens.refresh_token, client_id: GEMINI_CLIENT, client_secret: geminiSecret, resource: GEMINI_RESOURCE }).toString(),
    })
    assert.equal(claudeRefAtGem.status, 400)
    assert.equal(JSON.parse(claudeRefAtGem.text).error, 'invalid_grant')

    assert.equal(store.signIns('claude'), 1)
    assert.equal(store.signIns('gemini'), 4)
    assert.equal(store.signIns(), 5)
  })

  await t.test('cut ends both Claude and Gemini sign-ins, and no secrets appear in DB or logs', async () => {
    const raw = Buffer.concat(['', '-wal'].map(end => { try { return readFileSync(file + end) } catch { return Buffer.alloc(0) } })).toString('latin1')
    for (const secret of [claudeProv.saved.tokens.access_token, claudeProv.saved.tokens.refresh_token, geminiTokensPost.access_token, geminiTokensPost.refresh_token, geminiTokensBasic.access_token, geminiCodeForIsolation, geminiSecret, claudeToken, geminiToken]) {
      assert.equal(raw.includes(secret), false, 'secret absent from door.db')
      assert.equal(logs.join('\n').includes(secret), false, 'secret absent from logs')
    }
    assert.ok(store.cancelSignIns() > 0)
    assert.equal(store.signIns(), 0)
    assert.equal(store.signIns('claude'), 0)
    assert.equal(store.signIns('gemini'), 0)
    assert.equal((await knockClaude('POST', '/mcp', { headers: { 'content-type': 'application/json', authorization: `Bearer ${claudeProv.saved.tokens.access_token}` }, body: '{}' })).status, 401)
    assert.equal((await knockGemini('POST', '/mcp', { headers: { 'content-type': 'application/json', authorization: `Bearer ${geminiTokensPost.access_token}` }, body: '{}' })).status, 401)
    const afterCut = await knockGemini('POST', '/token', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: geminiTokensPost.refresh_token, client_id: GEMINI_CLIENT, client_secret: geminiSecret, resource: GEMINI_RESOURCE }).toString(),
    })
    assert.equal(afterCut.status, 400)
    assert.equal(JSON.parse(afterCut.text).error, 'invalid_grant')
  })
})

test('Muse has an entrance of its own, without published addresses, and the owner picks an app with the passkey', { timeout: 60_000 }, async t => {
  const MUSE_PUBLIC = 'https://muse.example.org', dir = mkdtempSync(join(tmpdir(), 'claude-door-muse-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const seen = [], logs = [], log = line => logs.push(line)
  const tlda = http.createServer((req, res) => { req.resume().on('end', () => { seen.push(req.headers.authorization); res.writeHead(200, { 'content-type': 'application/json' }).end('{"jsonrpc":"2.0","id":1,"result":{}}') }) })
  const claudeToken = randomBytes(32).toString('hex'), museToken = randomBytes(32).toString('hex')
  const front = createFrontDoor({ tokens: [claudeToken, museToken], upstream: `http://127.0.0.1:${await listen(tlda)}`, log })
  let clock = 0
  const store = openDoorStore(join(dir, 'door.db'), () => Date.now() + clock)
  const settings = { publicUrl: PUBLIC, privateUrl: PRIVATE, upstream: `http://127.0.0.1:${await listen(front)}`, upstreamToken: claudeToken, ownerLogin: LOGIN, cookieKeys: ['test-key'], store, log }
  for (const muse of [{ publicUrl: PUBLIC, upstreamToken: museToken }, { publicUrl: MUSE_PUBLIC, upstreamToken: claudeToken }, { publicUrl: MUSE_PUBLIC, upstreamToken: 'x' }]) assert.throws(() => createDoor({ ...settings, muse }), /Muse/)
  const door = createDoor({ ...settings, muse: { publicUrl: MUSE_PUBLIC, upstreamToken: museToken } })
  const publicServer = createPublicServer(door), privateServer = createPrivateServer(door)
  const publicPort = await listen(publicServer), privatePort = await listen(privateServer)
  const browser = await chromium.launch()
  t.after(async () => { await browser.close(); for (const s of [publicServer, privateServer, front, tlda]) { s.closeAllConnections?.(); s.close() } store.close() })
  const knockClaude = createKnock(publicPort, 'door.example.org'), knock = (method, path, opts = {}) => createKnock(publicPort, 'muse.example.org')(method, path, { from: '203.0.113.50', ...opts })
  const common = { browser, publicOrigin: MUSE_PUBLIC, privateOrigin: PRIVATE, privatePort, login: LOGIN, redirectUrls: [MUSE_REDIRECT, CLAUDE_REDIRECT] }
  let choose = null
  const { page, seen: sight, claude: muse, begin, approve, renew, press, save } = await createSignIn({ ...common, knock, app: { clientId: MUSE_CLIENT, redirect: MUSE_REDIRECT }, expect: () => choose('muse') })
  choose = async who => { await page.goto(`${PRIVATE}/expect`); await page.check(`input[value=${who}]`); assert.match(await press(), /tlda expects/) }
  const call = (token, ask = knock, opts = {}) => ask('POST', '/mcp', { headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}', ...opts })
  const take = async () => assert.ok(store.confirmPasskey(/Terminal within ten minutes: (\S+)$/.exec(await save(store.newCode()))[1]))
  await take()

  await t.test('picking an app takes a choice and the passkey, and opens that app only', async () => {
    await page.goto(`${PRIVATE}/expect?who=muse#muse`)
    assert.equal(await page.locator('input:checked').count(), 0, 'a link chooses nothing')
    assert.deepEqual(await page.locator('input').evaluateAll(all => all.map(one => one.value)), ['claude', 'muse'])
    assert.match(await press(), /Choose the app first/)
    const ask = (step, body, headers = {}) => new Promise((resolve, reject) => { const req = http.request({ host: '127.0.0.1', port: privatePort, method: 'POST', path: `/expect/${step}`, headers: { 'content-type': 'application/json', 'tailscale-user-login': LOGIN, origin: PRIVATE, ...headers } }, res => { let text = ''; res.on('data', c => { text += c }).on('end', () => resolve({ status: res.statusCode, text })) }); req.on('error', reject); req.end(JSON.stringify(body)) })
    assert.equal((await ask('options', { who: 'gemini' })).status, 400, 'an app that is not installed')
    assert.equal((await ask('options', { who: 'muse' }, { origin: 'https://evil.example' })).status, 403)
    assert.equal((await ask('options', { who: 'muse' }, { 'tailscale-user-login': 'other@example.org' })).status, 403)
    const { challenge } = JSON.parse((await ask('options', { who: 'claude' })).text)
    assert.equal((await ask('verify', { who: 'muse', challenge, credential: {} })).status, 409, 'a touch for one app does not open another')
    assert.equal(store.connectionExpected('muse'), null)
    await choose('muse')
    assert.ok(store.connectionExpected('muse')); assert.equal(store.connectionExpected('claude'), null)
    clock = 11 * 60_000; assert.equal(store.connectionExpected('muse'), null); clock = 0
    store.cancelSignIns()
  })
  await t.test('all its sign-in addresses are on its own domain, and the page says what it agrees to', async () => {
    const meta = JSON.parse((await knock('GET', '/.well-known/oauth-authorization-server')).text)
    assert.deepEqual([meta.issuer, meta.authorization_endpoint, meta.token_endpoint], [MUSE_PUBLIC, `${MUSE_PUBLIC}/authorize`, `${MUSE_PUBLIC}/token`])
    assert.deepEqual([meta.token_endpoint_auth_methods_supported, meta.code_challenge_methods_supported, 'registration_endpoint' in meta], [['none'], ['S256'], false])
    assert.equal((await knockClaude('GET', '/authorize?client_id=x')).status, 404, 'Claude has none')
    await page.goto(await begin(muse())); await page.waitForSelector('#go')
    const text = await page.textContent('body')
    assert.match(text, /Muse will be able to read/); assert.ok(text.includes(MUSE_REDIRECT)); assert.match(text, /whichever Muse account you started from/)
    assert.match(await press(), /not expecting a connection/)
  })
  await t.test('a request that was waiting before the owner\'s word is not what they meant', async () => {
    await page.goto(await begin(muse())); await page.waitForSelector('#go')
    const old = page.url()
    store.expectConnection(10 * 60_000, 'muse')
    assert.match(await press(), /older than your word to expect Muse/)
    assert.ok(store.connectionExpected('muse'), 'the word still holds for the one they start now')
    await page.goto(old); await page.waitForSelector('#go'); assert.match(await press(), /older than your word/, 'and the old page stays refused')
    // Begun in this opening, it is meant, however little time has passed; but not
    // once another opening has replaced it, even between the page's two calls.
    sight.returned = null; await page.goto(await begin(muse())); await page.waitForSelector('#go')
    const renewed = page.waitForResponse(reply => reply.url().endsWith('/options')).then(() => store.expectConnection(10 * 60_000, 'muse'))
    const said = await press(); await renewed
    assert.match(said, /older than your word/); assert.equal(sight.returned, null)
    await page.goto(await begin(muse())); await page.waitForSelector('#go'); await page.click('#go')
    for (let i = 0; i < 50 && !sight.returned; i++) await page.waitForTimeout(100)
    assert.ok(sight.returned.searchParams.get('code'), 'the fresh one works'); assert.equal(store.connectionExpected('muse'), null)
    store.cancelSignIns()
  })
  await t.test('a passkey from before this version approves, and opens only once it is confirmed', async () => {
    const [{ createdAt: _at, confirmed, ...old }] = store.passkeys(); assert.equal(confirmed, true); store.usedPasskey(old)
    await page.goto(`${PRIVATE}/expect`); await page.check('input[value=muse]')
    const shown = /confirm-passkey" and type (\S{4}-\S{4}), once/.exec(await press())[1]
    assert.equal(store.connectionExpected('muse'), null)
    store.expectConnection(10 * 60_000, 'muse'); await page.goto(await begin(muse())); await page.waitForSelector('#go'); await page.click('#go')
    sight.returned = null; for (let i = 0; i < 50 && !sight.returned; i++) await page.waitForTimeout(100)
    assert.ok(sight.returned.searchParams.get('code'), 'approving as before')
    store.confirmPasskey(shown); await choose('muse'); store.cancelSignIns()
  })
  await t.test('without PKCE, or with another return address, there is no button', async () => {
    for (const change of [url => { url.searchParams.delete('code_challenge'); url.searchParams.delete('code_challenge_method') }, url => url.searchParams.set('code_challenge_method', 'plain'),
      url => url.searchParams.set('redirect_uri', MUSE_REDIRECT + '2'), url => url.searchParams.set('redirect_uri', CLAUDE_REDIRECT), url => url.searchParams.set('client_id', CLAUDE_CLIENT), url => url.searchParams.set('resource', RESOURCE)]) {
      const url = new URL(await begin(muse())); change(url); sight.returned = null
      await page.goto(url.href); await page.waitForTimeout(400)
      assert.equal(await page.locator('#go').count(), 0, url.href)
      assert.ok(!sight.returned?.searchParams.get('code'))
    }
  })
  await t.test('it connects, renews, reaches tlda as Muse only, and is cut', async () => {
    const mine = muse(); await approve(mine)
    assert.equal(store.connectionExpected('muse'), null, 'one connection for one choice')
    assert.equal((await call(mine.saved.tokens.access_token)).status, 200)
    assert.deepEqual(seen, [`Bearer ${museToken}`])
    assert.ok(logs.includes('[claude-door] muse calls from 203.0.113.50'))
    assert.equal((await call(mine.saved.tokens.access_token, knockClaude)).status, 401, 'not at Claude\'s entrance')
    assert.equal(await renew(mine), 'AUTHORIZED'); assert.equal((await call(mine.saved.tokens.access_token)).status, 200)
    assert.deepEqual([store.signIns('muse'), store.signIns('claude')], [1, 0])
    // Connecting again needs no administrator, and two new touches.
    await approve(muse())
    assert.equal((await knock('GET', '/.well-known/oauth-protected-resource/mcp', { from: null })).status, 403, 'not through Cloudflare')
    store.cancelSignIns(); assert.equal((await call(mine.saved.tokens.access_token)).status, 401)
  })
  await t.test('a flood of strangers fills neither the log nor hides the other entrance', async () => {
    const before = logs.length
    for (let i = 0; i < 80; i++) await knockClaude('GET', '/mcp', { from: '203.0.113.9' })
    assert.equal(logs.length - before, 61); assert.match(logs.at(-1), /more refusals of claude/)
    await knock('GET', '/mcp', { from: null }); assert.match(logs.at(-1), /refused muse request from missing/)
  })
})
