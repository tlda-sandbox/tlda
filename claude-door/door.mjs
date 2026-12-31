// Lets the owner's claude.ai chats use the hosted connector (docs/claude-door.md).
//
// Two listeners, and nothing is on both:
// - public: what Claude's servers call. TLS ends here, behind a box that only
//   passes bytes. Discovery, the token endpoint and the MCP endpoint.
// - private: what the owner's browser opens, on the tailnet. Approving a
//   connection and saving a passkey.
// It talks to one address, the front door (scripts/hosted-front-door.mjs), and
// to nothing on the internet: Claude's client is written down below, not fetched.
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import Provider, { errors } from 'oidc-provider'
import { base64urlEncode, verifyAuthenticationResponse, verifyRegistrationResponse, WebAuthnValidationError, WEBAUTHN_ALGORITHMS } from '../server/lib/classroom-webauthn.mjs'
import { connectPage, PAGE_HEADERS, savePage } from './page.mjs'

// https://claude.ai/oauth/mcp-oauth-client-metadata. Claude sends that address
// as its client id; its answers may go to this one return address.
export const CLAUDE_CLIENT = 'https://claude.ai/oauth/mcp-oauth-client-metadata'
export const CLAUDE_REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
// The connector addresses in https://platform.claude.com/docs/en/api/ip-addresses.
// Other Claude customers share them, so they only narrow who can knock.
export const CLAUDE_ADDRESSES = ['160.79.104.0/21', '153.61.216.0/21']

const OWNER = 'owner', SCOPE = 'tlda', DAY = 86400
const MAX_BODY = 256 * 1024
const FORWARDED = ['content-type', 'accept', 'mcp-protocol-version', 'mcp-method', 'mcp-name']

const readBody = (req, limit) => new Promise((resolve, reject) => {
  const chunks = []
  let size = 0
  req.on('data', chunk => {
    size += chunk.length
    if (size > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy() } else chunks.push(chunk)
  }).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject)
})
const json = (res, status, value, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }).end(JSON.stringify(value))

export function createDoor({ publicUrl, privateUrl, upstream, upstreamToken, cookieKeys, store, log = console.log }) {
  const pub = new URL(publicUrl), priv = new URL(privateUrl), front = new URL(upstream)
  for (const [name, url] of [['publicUrl', pub], ['privateUrl', priv]]) {
    if (url.protocol !== 'https:' || url.href !== `${url.origin}/`) throw new Error(`claude-door: ${name} must be an https origin, without a path`)
  }
  if (!/^[a-f0-9]{64}$/.test(upstreamToken || '')) throw new Error('claude-door: the upstream token must be 64 lowercase hex digits')
  const issuer = pub.origin, resource = `${issuer}/mcp`, rpId = priv.hostname

  const provider = new Provider(issuer, {
    adapter: store.Adapter,
    clients: [{ client_id: CLAUDE_CLIENT, client_name: 'Claude', redirect_uris: [CLAUDE_REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }],
    clientAuthMethods: ['none'],
    responseTypes: ['code'],
    scopes: ['offline_access'],
    cookies: { keys: cookieKeys },
    // Nothing here is signed for anyone to check; the library requires a key.
    jwks: { keys: [generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' })] },
    routes: { authorization: '/auth', token: '/token' },
    features: {
      devInteractions: { enabled: false }, userinfo: { enabled: false }, rpInitiatedLogout: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        useGrantedResource: () => true,
        getResourceServerInfo(_ctx, asked) {
          if (asked !== resource) throw new errors.InvalidTarget()
          return { scope: SCOPE, audience: resource, accessTokenFormat: 'opaque', accessTokenTTL: 600 }
        },
      },
    },
    ttl: { AccessToken: 600, AuthorizationCode: 60, Interaction: 600, Session: 600, Grant: 400 * DAY, RefreshToken: 30 * DAY },
    expiresWithSession: () => false,
    issueRefreshToken: () => true,
    rotateRefreshToken: () => true,
    // Never reuse an earlier approval: every connection is a new touch.
    loadExistingGrant: ctx => ctx.oidc.result?.consent?.grantId ? ctx.oidc.provider.Grant.find(ctx.oidc.result.consent.grantId) : undefined,
    findAccount: (_ctx, id) => id === OWNER ? { accountId: OWNER, claims: () => ({ sub: OWNER }) } : undefined,
    interactions: { url: (_ctx, interaction) => `${priv.origin}/connect/${interaction.uid}` },
    renderError(ctx, out) {
      ctx.type = 'text'
      ctx.body = `Claude's request to connect could not be used: ${out.error_description || out.error}. Nothing was connected.`
    },
  })
  provider.proxy = true
  provider.on('server_error', (_ctx, error) => log(`[claude-door] sign-in failed: ${error.message}`))
  provider.on('grant.revoked', () => log('[claude-door] a sign-in ended: a used refresh token was presented again'))
  const oauth = provider.callback()
  // The library builds its addresses from the request, so the request always
  // says the address this listener has, whatever the caller sent.
  const asOrigin = (req, url) => {
    for (const name of Object.keys(req.headers)) if (name === 'forwarded' || name.startsWith('x-forwarded')) delete req.headers[name]
    req.headers.host = url.host
    req.headers['x-forwarded-proto'] = 'https'
  }

  const metadata = {
    issuer, authorization_endpoint: `${priv.origin}/auth`, token_endpoint: `${issuer}/token`,
    response_types_supported: ['code'], response_modes_supported: ['query'], grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
    scopes_supported: [SCOPE, 'offline_access'], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
  }
  const resourceMetadata = { resource, authorization_servers: [issuer], scopes_supported: [SCOPE], bearer_methods_supported: ['header'], resource_name: 'tlda' }
  const documents = new Map([
    ['/.well-known/oauth-protected-resource', resourceMetadata], ['/.well-known/oauth-protected-resource/mcp', resourceMetadata],
    ['/.well-known/oauth-authorization-server', metadata], ['/.well-known/openid-configuration', metadata],
  ])
  const challenge = extra => ({ 'www-authenticate': `Bearer ${extra}resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"` })

  async function mcp(req, res) {
    const presented = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(req.headers.authorization || '')?.[1]
    // Looked up on every call, so ending a sign-in ends it now.
    const token = presented && await provider.AccessToken.find(presented)
    if (!token || token.accountId !== OWNER || token.clientId !== CLAUDE_CLIENT || token.aud !== resource || !token.scope?.split(' ').includes(SCOPE)
      || !await provider.Grant.find(token.grantId)) return json(res, 401, { error: 'invalid_token' }, challenge(presented ? 'error="invalid_token", ' : ''))
    if (req.method !== 'POST') return res.writeHead(405, { allow: 'POST' }).end()
    const body = await readBody(req, MAX_BODY)
    const headers = { authorization: `Bearer ${upstreamToken}`, 'content-length': body.length }
    for (const name of FORWARDED) if (req.headers[name] !== undefined) headers[name] = req.headers[name]
    const forward = http.request(new URL('/mcp/hosted', front), { method: 'POST', headers, timeout: 125_000 }, reply => {
      // A refusal there is this deployment's fault; as a 401 it would send
      // Claude round the sign-in again for nothing.
      if (reply.statusCode === 401) { reply.resume(); log('[claude-door] the front door refused the connector token'); return json(res, 502, { error: 'tlda refused the door' }) }
      res.writeHead(reply.statusCode, { 'cache-control': 'no-store', 'content-type': reply.headers['content-type'] || 'application/json' })
      reply.on('error', () => res.destroy())
      reply.pipe(res)
    })
    forward.on('timeout', () => forward.destroy(new Error('timed out')))
    forward.on('error', error => {
      if (res.destroyed) return
      log(`[claude-door] the front door did not answer: ${error.code || error.message}`)
      if (res.headersSent) res.destroy()
      else json(res, 502, { error: 'tlda is not answering' })
    })
    res.once('close', () => forward.destroy())
    forward.end(body)
  }

  const guarded = handler => (req, res) => Promise.resolve(handler(req, res)).catch(error => {
    if (!error.status && !(error instanceof WebAuthnValidationError)) log(`[claude-door] ${error.stack || error}`)
    if (res.headersSent) return res.destroy()
    json(res, error.status || 500, { error: error.status ? error.message : 'Something went wrong at the office. Nothing was changed.' })
  })
  const onPublic = guarded((req, res) => {
    asOrigin(req, pub)
    if (req.url === '/mcp') return mcp(req, res)
    if (req.url === '/token' && req.method === 'POST') return oauth(req, res)
    const document = req.method === 'GET' && documents.get(req.url)
    return document ? json(res, 200, document) : json(res, 404, { error: 'not found' })
  })

  const refuse = (message, status = 400) => { throw Object.assign(new Error(message), { status }) }
  const parse = async req => {
    if (req.headers.origin !== priv.origin) refuse('This page can only be used from its own address.', 403)
    if (!/^application\/json\b/.test(req.headers['content-type'] || '')) refuse('Expected JSON.', 415)
    try { return JSON.parse((await readBody(req, 64 * 1024)).toString()) || {} } catch (error) { if (error.status) throw error; return refuse('Expected JSON.') }
  }
  const newChallenge = purpose => store.challenge(purpose, base64urlEncode(randomBytes(32)))
  const descriptor = ({ credentialId, transports }) => ({ id: credentialId, type: 'public-key', transports })

  async function connect(req, res, uid, step) {
    const interaction = await provider.interactionDetails(req, res).catch(() => null)
    if (!interaction || interaction.uid !== uid) {
      if (step) refuse('This request to connect has ended. Press Connect in Claude again.', 410)
      return res.writeHead(410, { 'content-type': 'text/plain; charset=utf-8' }).end('This request to connect has ended. Press Connect in Claude again.')
    }
    if (!step) return res.writeHead(200, PAGE_HEADERS).end(connectPage())
    if (!store.connectionExpected()) refuse('tlda is not expecting a connection, so nothing was connected. If you just pressed Connect in Claude yourself, run "connect" on the office computer and try again. If somebody sent you this link, close it.', 403)
    const body = await parse(req), purpose = `connect ${uid}`
    if (step === 'options') {
      const saved = store.passkeys()
      if (!saved.length) refuse('No passkey is saved yet. Run add-passkey on the office computer first.', 409)
      return json(res, 200, { challenge: newChallenge(purpose), rpId, userVerification: 'required', allowCredentials: saved.map(descriptor) })
    }
    if (!store.spendChallenge(purpose, body.challenge)) refuse('That took too long, or was already used. Try again.', 409)
    const passkey = store.passkey(body.credential?.id)
    if (!passkey) refuse('This passkey is not one of the saved ones.', 401)
    const { newSignCount } = verifyAuthenticationResponse({ credential: body.credential, storedPasskey: passkey, expectedChallenge: body.challenge, expectedOrigin: priv.origin, expectedRpId: rpId, requireUserVerification: true })
    store.usedPasskey({ ...passkey, signCount: newSignCount })
    if (!store.spendConnection()) refuse('That connection was already used for another request. Nothing was connected.', 409)
    const grant = new provider.Grant({ accountId: OWNER, clientId: CLAUDE_CLIENT })
    grant.addResourceScope(resource, SCOPE)
    grant.addOIDCScope('offline_access')
    const next = await provider.interactionResult(req, res, { login: { accountId: OWNER, remember: false }, consent: { grantId: await grant.save() } })
    log(`[claude-door] Claude was connected with the passkey "${passkey.label}"`)
    return json(res, 200, { next })
  }

  async function savePasskey(req, res, step) {
    if (!step) return res.writeHead(200, PAGE_HEADERS).end(savePage())
    const body = await parse(req)
    if (!store.checkCode(body.code)) refuse('That code is not valid. It works for ten minutes, once, and five wrong tries cancel it.', 403)
    if (step === 'options') return json(res, 200, {
      challenge: newChallenge('save'), rp: { id: rpId, name: 'tlda' }, user: { id: base64urlEncode(Buffer.from(OWNER)), name: 'tlda', displayName: 'tlda' },
      pubKeyCredParams: WEBAUTHN_ALGORITHMS.map(alg => ({ type: 'public-key', alg })), attestation: 'none',
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' }, excludeCredentials: store.passkeys().map(descriptor),
    })
    if (!store.spendChallenge('save', body.challenge)) refuse('That took too long, or was already used. Try again.', 409)
    const verified = verifyRegistrationResponse({ credential: body.credential, expectedChallenge: body.challenge, expectedOrigin: priv.origin, expectedRpId: rpId, requireUserVerification: true })
    if (!store.spendCode(body.code)) refuse('That code was already used.', 409)
    const label = /iPhone|iPad|Android|Macintosh|Windows/.exec(req.headers['user-agent'] || '')?.[0] || 'a device'
    store.savePasskey({ ...verified, label })
    log(`[claude-door] a passkey was saved from ${label}`)
    return json(res, 200, { said: 'Saved.' })
  }

  const onPrivate = guarded((req, res) => {
    asOrigin(req, priv)
    const path = req.url.split('?', 1)[0]
    if (path === '/auth' && new URL(req.url, priv).searchParams.getAll('response_mode').some(mode => mode !== 'query')) return json(res, 400, { error: 'unsupported response_mode' })
    if (req.method === 'GET' && (path === '/auth' || /^\/auth\/[\w-]+$/.test(path))) return oauth(req, res)
    const [, uid, step] = /^\/connect\/([\w-]+)(?:\/(options|verify))?$/.exec(path) || []
    if (uid && req.method === (step ? 'POST' : 'GET')) return connect(req, res, uid, step)
    const [, saving, saveStep] = /^(\/save-passkey)(?:\/(options|verify))?$/.exec(path) || []
    if (saving && req.method === (saveStep ? 'POST' : 'GET')) return savePasskey(req, res, saveStep)
    return json(res, 404, { error: 'not found' })
  })
  return { onPublic, onPrivate, resource }
}

const LIMITS = { headersTimeout: 10_000, requestTimeout: 30_000, maxHeaderSize: 16 * 1024 }
export const createPrivateServer = door => http.createServer(LIMITS, door.onPrivate)

/**
 * The public listener. The box prepends one line naming the caller (PROXY
 * protocol v1); the encrypted connection follows. The box enforces the address
 * list first. This check covers a box that was set up wrong, not one that lies.
 */
export function createPublicServer(door, { cert, key, addresses = CLAUDE_ADDRESSES, log = console.log }) {
  const allowed = new net.BlockList()
  for (const range of addresses) { const [address, bits] = range.split('/'); allowed.addSubnet(address, Number(bits), 'ipv4') }
  const web = http.createServer(LIMITS, door.onPublic)
  const secure = tls.createServer({ cert, key, minVersion: 'TLSv1.2', handshakeTimeout: 5_000, ALPNProtocols: ['http/1.1'] }, socket => web.emit('connection', socket))
  secure.on('tlsClientError', () => {})
  const outer = net.createServer(socket => {
    const give = setTimeout(() => socket.destroy(), 5_000)
    let head = Buffer.alloc(0)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => clearTimeout(give))
    const onReadable = () => {
      const chunk = socket.read()
      if (!chunk) return
      head = Buffer.concat([head, chunk])
      const end = head.indexOf('\r\n')
      if (end < 0) { if (head.length > 107) socket.destroy(); return }
      clearTimeout(give)
      socket.off('readable', onReadable)
      const caller = /^PROXY TCP4 (\d{1,3}(?:\.\d{1,3}){3}) /.exec(head.subarray(0, end).toString('latin1'))?.[1]
      if (!caller || !net.isIPv4(caller) || !allowed.check(caller, 'ipv4')) { log('[claude-door] refused a connection from outside Claude\'s addresses'); return socket.destroy() }
      const rest = head.subarray(end + 2)
      if (rest.length) socket.unshift(rest)
      secure.emit('connection', socket)
    }
    socket.on('readable', onReadable)
  })
  outer.maxConnections = 256
  return { server: outer, setCertificate: next => secure.setSecureContext({ ...next, minVersion: 'TLSv1.2' }), closeAll: () => web.closeAllConnections() }
}
