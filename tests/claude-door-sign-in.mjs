// Both ends of a sign-in through the Claude door, for its tests: Claude's
// servers (the official MCP client) and the owner's browser (Chromium with a
// virtual fingerprint reader).
import assert from 'node:assert/strict'
import http from 'node:http'
import tls from 'node:tls'
import { auth } from '@modelcontextprotocol/sdk/client/auth.js'
import { CLAUDE_CLIENT, CLAUDE_REDIRECT } from '../claude-door/door.mjs'

/** `open()` gives a connected socket to the public side, `name` its TLS name. */
export const createKnock = ({ open, ca, name }) => (method, path, { headers = {}, body, ...how } = {}) => new Promise((resolve, reject) => {
  const socket = open(how)
  const secure = tls.connect({ socket, ca, servername: how.name || name }, () => {
    const req = http.request({ createConnection: () => secure, method, path, headers: { host: name, ...headers, ...(body ? { 'content-length': Buffer.byteLength(body) } : {}) } }, res => {
      const chunks = []; res.on('data', c => chunks.push(c)).on('end', () => { secure.destroy(); resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }) })
    })
    req.on('error', reject); req.end(body)
  })
  secure.on('error', reject)
  socket.on('error', reject).on('close', () => reject(new Error('closed')))
})

export async function createSignIn({ expect, browser, knock, publicOrigin, privateOrigin, privatePort }) {
  const resource = `${publicOrigin}/mcp`
  const fetchFn = async (url, init = {}) => {
    const { origin, pathname, search } = new URL(url)
    assert.equal(origin, publicOrigin, 'Claude\'s servers never need the private address')
    const reply = await knock(init.method || 'GET', pathname + search, { headers: Object.fromEntries(new Headers(init.headers)), body: init.body?.toString() })
    return new Response(reply.text, { status: reply.status, headers: reply.headers })
  }
  // The owner's browser: only the private address and Claude's return address exist.
  const context = await browser.newContext(), page = await context.newPage()
  page.setDefaultTimeout(5_000)
  const seen = { returned: null }
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    if (url.href.startsWith(CLAUDE_REDIRECT)) { seen.returned = url; return route.fulfill({ body: 'back in Claude' }) }
    assert.equal(url.origin, privateOrigin)
    const headers = await request.allHeaders()
    for (const key of Object.keys(headers)) if (key.startsWith(':') || key === 'content-length') delete headers[key]
    const reply = await new Promise((resolve, reject) => {
      const body = request.postDataBuffer()
      const req = http.request({ host: '127.0.0.1', port: privatePort, method: request.method(), path: url.pathname + url.search, headers: { ...headers, host: 'evil.example', ...(body ? { 'content-length': body.length } : {}) } }, res => {
        const c = []; res.on('data', d => c.push(d)).on('end', () => resolve({ status: res.statusCode, headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join('\n') : v])), body: Buffer.concat(c) }))
      })
      req.on('error', reject); req.end(body || undefined)
    })
    if (reply.status >= 300 && reply.status < 400) { // fulfill() cannot redirect a page, so go there from one
      return route.fulfill({ status: 200, headers: { ...reply.headers, location: '', 'content-type': 'text/html' }, body: `<meta http-equiv="refresh" content="0;url=${reply.headers.location.replaceAll('&', '&amp;')}">` })
    }
    await route.fulfill(reply)
  })
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })
  const setVerified = isUserVerified => cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified })
  const press = async () => { await page.click('#go'); await page.waitForFunction(() => document.getElementById('said')?.textContent || !document.getElementById('go') || document.getElementById('go').hidden); return page.textContent('#said').catch(() => '') }
  const save = async code => { await page.goto(`${privateOrigin}/save-passkey`); await page.fill('#code', code); return press() }

  const claude = (saved = {}) => ({
    saved, redirectUrl: CLAUDE_REDIRECT, clientMetadataUrl: CLAUDE_CLIENT,
    clientMetadata: { client_name: 'Claude', redirect_uris: [CLAUDE_REDIRECT], token_endpoint_auth_method: 'none' },
    clientInformation: () => saved.client, saveClientInformation: value => { saved.client = value },
    tokens: () => saved.tokens, saveTokens: value => { saved.tokens = value },
    redirectToAuthorization: url => { saved.url = url }, state: () => 'the-state',
    saveCodeVerifier: value => { saved.verifier = value }, codeVerifier: () => saved.verifier,
  })
  const begin = async provider => { assert.equal(await auth(provider, { serverUrl: resource, fetchFn }), 'REDIRECT'); assert.equal(provider.saved.url.origin, privateOrigin); return provider.saved.url.href }
  const approve = async provider => {
    seen.returned = null
    await expect()
    await page.goto(await begin(provider)); await page.waitForSelector('#go')
    await page.click('#go')
    for (let i = 0; i < 100 && !seen.returned; i++) await page.waitForTimeout(100)
    assert.ok(seen.returned, `never returned to Claude; the page says: ${await page.textContent('body')}`)
    assert.equal(seen.returned.searchParams.get('state'), 'the-state')
    assert.equal(seen.returned.searchParams.get('iss'), publicOrigin)
    assert.equal(await auth(provider, { serverUrl: resource, authorizationCode: seen.returned.searchParams.get('code'), fetchFn }), 'AUTHORIZED')
  }
  const renew = provider => auth(provider, { serverUrl: resource, fetchFn })
  return { page, seen, fetchFn, claude, begin, approve, renew, press, save, setVerified }
}
