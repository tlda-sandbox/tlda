// Lets the owner's claude.ai (and optionally gemini.google.com and Muse) chats
// use the hosted connector (docs/claude-door.md).
//
// Two listeners, and nothing is on both:
// - public: what each visitor's servers call, through Cloudflare and the tunnel
//   that ends on this computer. Chosen by the Host header; any other host gets
//   404. Discovery, the token endpoint and the MCP endpoint.
// - private: what the owner's browser opens, on the tailnet. Approving a
//   connection and saving a passkey.
// It talks to one address, the front door (scripts/hosted-front-door.mjs), and
// to nothing on the internet: each visitor's client is configured locally.
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import Provider, { errors } from 'oidc-provider'
import { base64urlEncode, verifyAuthenticationResponse, verifyRegistrationResponse, WebAuthnValidationError, WEBAUTHN_ALGORITHMS } from '../server/lib/classroom-webauthn.mjs'
import { connectPage, expectPage, PAGE_HEADERS, savePage } from './page.mjs'
import { checkOf } from './store.mjs'
import { GEMINI_ADDRESSES } from './gemini-addresses.mjs'
export { GEMINI_ADDRESSES }

// https://claude.ai/oauth/mcp-oauth-client-metadata. Claude sends that address
// as its client id; its answers may go to this one return address.
export const CLAUDE_CLIENT = 'https://claude.ai/oauth/mcp-oauth-client-metadata'
export const CLAUDE_REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
// The connector addresses in https://platform.claude.com/docs/en/api/ip-addresses.
// Other Claude customers share them, so they only narrow who can knock.
export const CLAUDE_ADDRESSES = ['160.79.104.0/21', '153.61.216.0/21']

// Exact per-app callback URL form for Gemini custom MCP connectors.
export const GEMINI_REDIRECT_PATTERN = /^https:\/\/oauth-redirect\.googleusercontent\.com\/r\/user_bound_custom-mcp-[A-Za-z0-9_-]+$/
export const isValidGeminiRedirect = value => typeof value === 'string' && GEMINI_REDIRECT_PATTERN.test(value)

// Where Meta's Muse takes its answers, as the makers of several servers it
// connects to document it. Meta publishes neither this nor the addresses it
// calls from, so its entrance cannot turn a stranger away by address.
export const MUSE_CLIENT = 'tlda-muse'
export const MUSE_REDIRECT = 'https://agent.meta.ai/api/hatch/oauth/callback'

const OWNER = 'owner', SCOPE = 'tlda', DAY = 86400
const MAX_BODY = 256 * 1024
// `door status` looks for these words to know that a call from outside arrived.
export const NOT_CLAUDE = 'this door answers Claude\'s servers only'
export const NOT_GEMINI = 'this door answers Google\'s servers only'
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
const sanitizeLog = (value, max) => String(value || '').replace(/[\r\n\x00-\x1f]/g, '?').slice(0, max)

function checkOrigin(name, raw) {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.href !== `${url.origin}/`) throw new Error(`claude-door: ${name} must be an https origin, without a path`)
  return url
}

export function createDoor({ publicUrl, privateUrl, upstream, upstreamToken, ownerLogin, cookieKeys, store, addresses = CLAUDE_ADDRESSES, gemini = null, muse = null, refusalsAMinute = 60, log = console.log, now = Date.now }) {
  const claudePub = checkOrigin('publicUrl', publicUrl), priv = checkOrigin('privateUrl', privateUrl), front = new URL(upstream)
  if (!/^[a-f0-9]{64}$/.test(upstreamToken || '')) throw new Error('claude-door: the upstream token must be 64 lowercase hex digits')
  if (!ownerLogin) throw new Error('claude-door: the owner\'s tailnet login must be set')
  const rpId = priv.hostname

  const specs = [{
    id: 'claude',
    label: 'Claude',
    publicUrl: claudePub,
    clientId: CLAUDE_CLIENT,
    clientSecret: null,
    authMethods: ['none'],
    clientAuthMethod: 'none',
    redirectUri: CLAUDE_REDIRECT,
    addresses,
    notAllowed: NOT_CLAUDE,
    upstreamToken,
    rotateRefreshToken: true,
    clientMetadataDocumentSupported: true,
    authPath: '/auth',
    connectPrefix: '/connect',
    cookieNames: null,
    connectHint: 'Press Connect in Claude again.',
    windowHint: 'If you just pressed Connect in Claude yourself, expect Claude first (see above) and press Connect again.',
  }]

  if (gemini) {
    const geminiPub = checkOrigin('gemini.publicUrl', gemini.publicUrl)
    if (geminiPub.host.toLowerCase() === claudePub.host.toLowerCase()) throw new Error('claude-door: Gemini publicUrl must differ from Claude publicUrl')
    if (!/^[a-f0-9]{64}$/.test(gemini.upstreamToken || '')) throw new Error('claude-door: Gemini upstream token must be 64 lowercase hex digits')
    if (gemini.upstreamToken === upstreamToken) throw new Error('claude-door: Gemini upstream token must differ from Claude upstream token')
    if (typeof gemini.clientId !== 'string' || !/^[A-Za-z0-9._-]{4,128}$/.test(gemini.clientId) || gemini.clientId === CLAUDE_CLIENT) {
      throw new Error('claude-door: Gemini clientId is invalid')
    }
    if (typeof gemini.clientSecret !== 'string' || gemini.clientSecret.length < 32 || /\s/.test(gemini.clientSecret)) {
      throw new Error('claude-door: Gemini clientSecret must be at least 32 non-whitespace characters')
    }
    if (!isValidGeminiRedirect(gemini.redirectUri)) {
      throw new Error('claude-door: Gemini redirectUri does not match the allowed Google callback form')
    }
    specs.push({
      id: 'gemini',
      label: 'Gemini',
      publicUrl: geminiPub,
      clientId: gemini.clientId,
      clientSecret: gemini.clientSecret,
      authMethods: ['client_secret_post', 'client_secret_basic'],
      clientAuthMethod: 'client_secret_post',
      redirectUri: gemini.redirectUri,
      addresses: gemini.addresses ?? GEMINI_ADDRESSES,
      notAllowed: NOT_GEMINI,
      upstreamToken: gemini.upstreamToken,
      rotateRefreshToken: false,
      fixedScope: true,
      clientMetadataDocumentSupported: false,
      authPath: '/gemini/auth',
      connectPrefix: '/gemini/connect',
      cookieNames: { session: '_gemini_session', interaction: '_gemini_interaction', resume: '_gemini_interaction_resume' },
      connectHint: 'Start connecting Gemini again.',
      windowHint: 'If you just started connecting Gemini yourself, expect Gemini first (see above) and start connecting it again.',
    })
  }

  if (muse) {
    const musePub = checkOrigin('muse.publicUrl', muse.publicUrl)
    if (specs.some(spec => spec.publicUrl.host.toLowerCase() === musePub.host.toLowerCase())) throw new Error('claude-door: Muse publicUrl must differ from the others')
    if (!/^[a-f0-9]{64}$/.test(muse.upstreamToken || '')) throw new Error('claude-door: Muse upstream token must be 64 lowercase hex digits')
    if (specs.some(spec => spec.upstreamToken === muse.upstreamToken)) throw new Error('claude-door: Muse upstream token must differ from the others')
    specs.push({
      id: 'muse',
      label: 'Muse',
      publicUrl: musePub,
      clientId: MUSE_CLIENT,
      clientSecret: null,
      authMethods: ['none'],
      clientAuthMethod: 'none',
      redirectUri: MUSE_REDIRECT,
      addresses: null,
      upstreamToken: muse.upstreamToken,
      rotateRefreshToken: true,
      fixedScope: true,
      // Muse accepts sign-in addresses on the issuer's own domain only. This one
      // does nothing but send the browser on to the private page.
      publicAuthorize: '/authorize',
      clientMetadataDocumentSupported: false,
      authPath: '/muse/auth',
      connectPrefix: '/muse/connect',
      cookieNames: { session: '_muse_session', interaction: '_muse_interaction', resume: '_muse_interaction_resume' },
      connectHint: 'Start connecting Muse again.',
      windowHint: 'If you just started connecting Muse yourself, expect Muse first (see above) and start connecting it again.',
    })
  }
  for (const spec of specs) spec.windowHint = spec.windowHint.replace('(see above)', `at ${priv.origin}/expect`)

  // Strangers can cause these lines, so there is a limit to how many. Each
  // entrance has its own, or a flood at one would hide what happens at another.
  const refusals = new Map()
  const logRefusal = (visitor, line) => {
    if (now() - (refusals.get(visitor)?.since ?? -Infinity) >= 60_000) refusals.set(visitor, { since: now(), count: 0 })
    const count = ++refusals.get(visitor).count
    if (count <= refusalsAMinute) log(line)
    else if (count === refusalsAMinute + 1) log(`[claude-door] more refusals of ${visitor} in this minute are not written down`)
  }

  // The library builds its addresses from the request, so the request always
  // says the address this listener has, whatever the caller sent.
  const asOrigin = (req, url) => {
    for (const name of Object.keys(req.headers)) if (name === 'forwarded' || name.startsWith('x-forwarded')) delete req.headers[name]
    req.headers.host = url.host
    req.headers['x-forwarded-proto'] = 'https'
  }

  const buildVisitor = spec => {
    const issuer = spec.publicUrl.origin, resource = `${issuer}/mcp`
    const adapter = typeof store.adapterFor === 'function' ? store.adapterFor(spec.id) : store.Adapter
    const client = {
      client_id: spec.clientId,
      ...(spec.clientSecret ? { client_secret: spec.clientSecret } : {}),
      client_name: spec.label,
      redirect_uris: [spec.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: spec.clientAuthMethod,
    }
    const provider = new Provider(issuer, {
      adapter,
      clients: [client],
      clientAuthMethods: spec.authMethods,
      responseTypes: ['code'],
      scopes: ['offline_access'],
      pkce: { required: () => true, methods: ['S256'] },
      cookies: { keys: cookieKeys, ...(spec.cookieNames ? { names: spec.cookieNames } : {}) },
      // Nothing here is signed for anyone to check; the library requires a key.
      jwks: { keys: [generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' })] },
      routes: { authorization: spec.authPath, token: '/token' },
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
      rotateRefreshToken: () => spec.rotateRefreshToken,
      // Never reuse an earlier approval: every connection is a new touch.
      loadExistingGrant: ctx => ctx.oidc.result?.consent?.grantId ? ctx.oidc.provider.Grant.find(ctx.oidc.result.consent.grantId) : undefined,
      findAccount: (_ctx, id) => id === OWNER ? { accountId: OWNER, claims: () => ({ sub: OWNER }) } : undefined,
      interactions: { url: (_ctx, interaction) => { store.requestBegan(interaction.uid, spec.id); return `${priv.origin}${spec.connectPrefix}/${interaction.uid}` } },
      renderError(ctx, out) {
        ctx.type = 'text'
        ctx.body = `${spec.label}'s request to connect could not be used: ${out.error_description || out.error}. Nothing was connected.`
      },
    })
    provider.proxy = true
    provider.on('server_error', (_ctx, error) => log(`[claude-door] ${spec.id} sign-in failed: ${error.message}`))
    provider.on('grant.revoked', () => log(`[claude-door] a ${spec.id} sign-in ended: a used refresh token was presented again`))
    provider.on('grant.error', (ctx, error) => {
      const name = sanitizeLog(error?.error || error?.name || 'error', 64)
      const check = sanitizeLog(error?.error_detail || error?.error_description || error?.message || 'unknown', 160)
      const grantType = /^[a-z0-9_:-]{1,40}$/i.test(ctx.oidc?.params?.grant_type || '') ? ` (${ctx.oidc.params.grant_type})` : ''
      logRefusal(spec.id, `[claude-door] refused ${spec.id} /token${grantType}: ${name} — ${check}`)
    })
    provider.on('grant.success', ctx => {
      const grantType = /^[a-z0-9_:-]{1,40}$/i.test(ctx.oidc?.params?.grant_type || '') ? ctx.oidc.params.grant_type : 'unknown'
      const scope = sanitizeLog(ctx.oidc?.entities?.AccessToken?.scope || 'none', 64)
      log(`[claude-door] granted ${spec.id} /token (${grantType}, scope=${scope})`)
    })
    const oauth = provider.callback()

    const metadata = {
      issuer, authorization_endpoint: spec.publicAuthorize ? `${issuer}${spec.publicAuthorize}` : `${priv.origin}${spec.authPath}`, token_endpoint: `${issuer}/token`,
      response_types_supported: ['code'], response_modes_supported: ['query'], grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: spec.authMethods, code_challenge_methods_supported: ['S256'],
      scopes_supported: [SCOPE, 'offline_access'],
      ...(spec.clientMetadataDocumentSupported ? { client_id_metadata_document_supported: true } : {}),
      authorization_response_iss_parameter_supported: true,
    }
    const resourceMetadata = { resource, authorization_servers: [issuer], scopes_supported: [SCOPE], bearer_methods_supported: ['header'], resource_name: 'tlda' }
    const documents = new Map([
      ['/.well-known/oauth-protected-resource', resourceMetadata], ['/.well-known/oauth-protected-resource/mcp', resourceMetadata],
      ['/.well-known/oauth-authorization-server', metadata], ['/.well-known/openid-configuration', metadata],
    ])
    const challenge = extra => ({ 'www-authenticate': `Bearer ${extra}resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"` })
    const allowed = spec.addresses && new net.BlockList()
    for (const range of spec.addresses || []) { const [address, bits] = range.split('/'); allowed.addSubnet(address, Number(bits), 'ipv4') }

    return { ...spec, issuer, resource, provider, oauth, documents, challenge, allowed, callers: new Set() }
  }

  const visitors = specs.map(buildVisitor)
  const byHost = new Map()
  for (const visitor of visitors) {
    const host = visitor.publicUrl.host.toLowerCase()
    byHost.set(host, visitor)
    if (!visitor.publicUrl.port) byHost.set(`${visitor.publicUrl.hostname.toLowerCase()}:443`, visitor)
  }

  async function mcp(visitor, req, res) {
    const presented = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(req.headers.authorization || '')?.[1]
    // Looked up on every call, so ending a sign-in ends it now.
    const token = presented && await visitor.provider.AccessToken.find(presented)
    if (!token || token.accountId !== OWNER || token.clientId !== visitor.clientId || token.aud !== visitor.resource || !token.scope?.split(' ').includes(SCOPE)
      || !await visitor.provider.Grant.find(token.grantId)) {
      if (token) {
        const reason = token.accountId !== OWNER ? 'account mismatch'
          : token.clientId !== visitor.clientId ? 'client mismatch'
          : token.aud !== visitor.resource ? 'audience mismatch'
          : !token.scope?.split(' ').includes(SCOPE) ? 'missing required scope'
          : 'grant ended'
        logRefusal(visitor.id, `[claude-door] refused ${visitor.id} /mcp token: ${reason}`)
      }
      return json(res, 401, { error: 'invalid_token' }, visitor.challenge(presented ? 'error="invalid_token", ' : ''))
    }
    // Which addresses a visitor without published ones calls from: signed in, so
    // it is the visitor and not somebody knocking.
    const caller = req.headers['cf-connecting-ip']
    if (!visitor.allowed && visitor.callers.size < 100 && !visitor.callers.has(caller)) { visitor.callers.add(caller); log(`[claude-door] ${visitor.id} calls from ${caller}`) }
    if (req.method !== 'POST') return res.writeHead(405, { allow: 'POST' }).end()
    const body = await readBody(req, MAX_BODY)
    const headers = { authorization: `Bearer ${visitor.upstreamToken}`, 'content-length': body.length }
    for (const name of FORWARDED) if (req.headers[name] !== undefined) headers[name] = req.headers[name]
    const forward = http.request(new URL('/mcp/hosted', front), { method: 'POST', headers, timeout: 125_000 }, reply => {
      // A refusal there is this deployment's fault; as a 401 it would send
      // the visitor round the sign-in again for nothing.
      if (reply.statusCode === 401) { reply.resume(); log(`[claude-door] the front door refused the ${visitor.id} connector token`); return json(res, 502, { error: 'tlda refused the door' }) }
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
    json(res, error.status || 500, { error: error.status ? error.message : 'Something went wrong at the door. Nothing was changed.' })
  })
  const onPublic = guarded((req, res) => {
    const visitor = byHost.get(String(req.headers.host || '').trim().toLowerCase())
    if (!visitor) return json(res, 404, { error: 'not found' })
    // Cloudflare writes this header itself and discards one the caller sent.
    // Without it, or with two, the call did not come through Cloudflare.
    const caller = req.headers['cf-connecting-ip'] || ''
    if (visitor.allowed ? !net.isIPv4(caller) || !visitor.allowed.check(caller, 'ipv4') : !net.isIP(caller)) {
      const safeCaller = sanitizeLog(caller || 'missing', 64)
      const safePath = sanitizeLog(String(req.url || '/').split('?', 1)[0], 128)
      logRefusal(visitor.id, `[claude-door] refused ${visitor.id} request from ${safeCaller} for ${safePath}`)
      return json(res, 403, { error: visitor.notAllowed || 'this call did not come through the tunnel' })
    }
    asOrigin(req, visitor.publicUrl)
    if (req.url === '/mcp') return mcp(visitor, req, res)
    if (req.url === '/token' && req.method === 'POST') return visitor.oauth(req, res)
    if (visitor.publicAuthorize && req.method === 'GET' && req.url.split('?', 1)[0] === visitor.publicAuthorize) {
      return res.writeHead(302, { location: `${priv.origin}${visitor.authPath}${new URL(req.url, visitor.publicUrl).search}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end()
    }
    const document = req.method === 'GET' && visitor.documents.get(req.url)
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

  async function connect(visitor, req, res, uid, step) {
    const interaction = await visitor.provider.interactionDetails(req, res).catch(() => null)
    if (!interaction || interaction.uid !== uid) {
      const ended = `This request to connect has ended. ${visitor.connectHint}`
      if (step) refuse(ended, 410)
      return res.writeHead(410, { 'content-type': 'text/plain; charset=utf-8' }).end(ended)
    }
    if (!step) return res.writeHead(200, PAGE_HEADERS).end(connectPage(visitor))
    const opening = store.connectionExpected(visitor.id)
    if (!opening) refuse(`tlda is not expecting a connection, so nothing was connected. ${visitor.windowHint} If somebody sent you this link, close it.`, 403)
    // The owner's word is for what they start after it. A request that was waiting
    // already, in an old tab or started by somebody else, is not meant.
    if (store.openingOf(uid) !== opening) refuse(`This request is older than your word to expect ${visitor.label}, so nothing was connected. Close this page and start connecting ${visitor.label} again.`, 403)
    const body = await parse(req), purpose = `connect ${visitor.id} ${uid}`
    if (step === 'options') return askPasskey(res, purpose)
    const passkey = checkPasskey(purpose, body)
    if (!store.spendConnection(visitor.id, opening)) refuse('That connection was already used for another request. Nothing was connected.', 409)
    const grant = new visitor.provider.Grant({ accountId: OWNER, clientId: visitor.clientId })
    grant.addResourceScope(visitor.resource, SCOPE)
    grant.addOIDCScope('offline_access')
    const next = await visitor.provider.interactionResult(req, res, { login: { accountId: OWNER, remember: false }, consent: { grantId: await grant.save() } })
    log(`[claude-door] ${visitor.label} was connected with the passkey "${passkey.label}"`)
    return json(res, 200, { next })
  }

  const askPasskey = (res, purpose) => {
    const saved = store.passkeys().filter(passkey => !passkey.pending)
    if (!saved.length) refuse('No passkey is saved yet. Run "door add-passkey" first, and type in Terminal what the device shows.', 409)
    return json(res, 200, { challenge: newChallenge(purpose), rpId, userVerification: 'required', allowCredentials: saved.map(descriptor) })
  }
  // Spends the challenge, and returns the saved passkey that answered it.
  const checkPasskey = (purpose, body) => {
    if (!store.spendChallenge(purpose, body.challenge)) refuse('That took too long, or was already used. Try again.', 409)
    const passkey = store.passkey(body.credential?.id)
    if (!passkey) refuse('This passkey is not one of the saved ones.', 401)
    if (passkey.pending) refuse('This passkey is not in use yet. Type in Terminal what the device showed when it was saved.', 401)
    const { newSignCount } = verifyAuthenticationResponse({ credential: body.credential, storedPasskey: passkey, expectedChallenge: body.challenge, expectedOrigin: priv.origin, expectedRpId: rpId, requireUserVerification: true })
    store.usedPasskey({ ...passkey, signCount: newSignCount })
    return passkey
  }

  // The owner says, with a passkey, which app to expect. Nothing is chosen for
  // them, by a link or otherwise, and only apps the installation allows are here.
  async function expect(req, res, step) {
    if (!step) return res.writeHead(200, PAGE_HEADERS).end(expectPage(visitors))
    const body = await parse(req), visitor = visitors.find(value => value.id === body.who)
    if (!visitor) refuse('Choose the app first.')
    if (step === 'options') return askPasskey(res, `expect ${visitor.id}`)
    const passkey = checkPasskey(`expect ${visitor.id}`, body)
    // One that was saved when only the administrator could open the door.
    if (!passkey.confirmed) refuse(`This passkey works for approving, but not for this yet. Run "door confirm-passkey" and type ${checkOf(passkey)}, once. Then try again.`, 403)
    store.expectConnection(10 * 60_000, visitor.id)
    log(`[claude-door] ${visitor.label} is expected for ten minutes, with the passkey "${passkey.label}"`)
    return json(res, 200, { said: `tlda expects ${visitor.label} for ten minutes, once. Now connect tlda in ${visitor.label}.` })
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
    const passkey = { ...verified, label, pending: true }
    store.savePasskey(passkey)
    log(`[claude-door] a passkey was saved from ${label}, and waits to be confirmed`)
    return json(res, 200, { said: `Saved, but not in use yet. Type this in Terminal within ten minutes: ${checkOf(passkey)}` })
  }

  // `tailscale serve` names the caller in these headers and discards any the
  // caller sent. Whoever runs as the everyday user can turn on Funnel, which
  // makes the page public; those calls carry no login, so they get nothing.
  const isOwner = req => req.headers['tailscale-user-login']?.toLowerCase() === ownerLogin.toLowerCase() && req.headers['tailscale-funnel-request'] === undefined
  const onPrivate = guarded((req, res) => {
    if (!isOwner(req)) return json(res, 403, { error: 'This page opens only on the owner\'s own devices, on the tailnet.' })
    asOrigin(req, priv)
    const path = req.url.split('?', 1)[0]
    for (const visitor of visitors) {
      if (path === visitor.authPath && new URL(req.url, priv).searchParams.getAll('response_mode').some(mode => mode !== 'query')) return json(res, 400, { error: 'unsupported response_mode' })
      // There is one scope, and the page asks the owner for all of it. Asked for
      // without it, every call after the sign-in would fail; with one we don't
      // have, the page would only come back.
      if (visitor.fixedScope && path === visitor.authPath) {
        const asked = new URL(req.url, priv)
        asked.searchParams.set('scope', `${SCOPE} offline_access`)
        req.url = asked.pathname + asked.search
      }
      if (req.method === 'GET' && (path === visitor.authPath || (path.startsWith(`${visitor.authPath}/`) && /^[\w-]+$/.test(path.slice(visitor.authPath.length + 1))))) return visitor.oauth(req, res)
      if (path.startsWith(`${visitor.connectPrefix}/`)) {
        const [, uid, step] = /^([\w-]+)(?:\/(options|verify))?$/.exec(path.slice(visitor.connectPrefix.length + 1)) || []
        if (uid && req.method === (step ? 'POST' : 'GET')) return connect(visitor, req, res, uid, step)
      }
    }
    const [, expecting, expectStep] = /^(\/expect)(?:\/(options|verify))?$/.exec(path) || []
    if (expecting && req.method === (expectStep ? 'POST' : 'GET')) return expect(req, res, expectStep)
    const [, saving, saveStep] = /^(\/save-passkey)(?:\/(options|verify))?$/.exec(path) || []
    if (saving && req.method === (saveStep ? 'POST' : 'GET')) return savePasskey(req, res, saveStep)
    return json(res, 404, { error: 'not found' })
  })
  return { onPublic, onPrivate, resource: visitors[0].resource, resources: Object.fromEntries(visitors.map(v => [v.id, v.resource])) }
}

const LIMITS = { headersTimeout: 10_000, requestTimeout: 30_000, maxHeaderSize: 16 * 1024 }
const serve = handler => { const server = http.createServer(LIMITS, handler); server.maxConnections = 256; return server }
export const createPrivateServer = door => serve(door.onPrivate)
export const createPublicServer = door => serve(door.onPublic)
