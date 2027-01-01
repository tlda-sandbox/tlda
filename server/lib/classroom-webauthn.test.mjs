import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { ClassroomStore } from './classroom-store.mjs'
import { createClassroomRouter } from '../routes/classroom-api.mjs'
import { classroomPasskeyDeployment } from './classroom-reader-session.mjs'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'
import {
  base64urlEncode,
  decodeCborStrict,
  deterministicUserHandle,
  MAX_PASSKEYS_PER_PRINCIPAL,
  resolveWebAuthnRp,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  WebAuthnValidationError,
} from './classroom-webauthn.mjs'

// Minimal RFC 8949 CBOR encoder for test fixture construction (real crypto keys).
function encodeCbor(value) {
  const head = (major, num) => {
    const m = major << 5
    if (num < 24) return Buffer.from([m | num])
    if (num < 256) return Buffer.from([m | 24, num])
    if (num < 65536) {
      const b = Buffer.alloc(3)
      b[0] = m | 25
      b.writeUInt16BE(num, 1)
      return b
    }
    const b = Buffer.alloc(5)
    b[0] = m | 26
    b.writeUInt32BE(num, 1)
    return b
  }
  if (typeof value === 'number') {
    return value >= 0 ? head(0, value) : head(1, -1 - value)
  }
  if (Buffer.isBuffer(value)) {
    return Buffer.concat([head(2, value.length), value])
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8')
    return Buffer.concat([head(3, bytes.length), bytes])
  }
  if (Array.isArray(value)) {
    return Buffer.concat([head(4, value.length), ...value.map(encodeCbor)])
  }
  if (value instanceof Map) {
    const parts = [head(5, value.size)]
    for (const [k, v] of value.entries()) {
      parts.push(encodeCbor(k), encodeCbor(v))
    }
    return Buffer.concat(parts)
  }
  throw new Error(`Unsupported CBOR test type: ${typeof value}`)
}

function makeAuthenticatorKey(alg = -7) {
  if (alg === -7) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const jwk = publicKey.export({ format: 'jwk' })
    const cose = new Map([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x, 'base64url')],
      [-3, Buffer.from(jwk.y, 'base64url')],
    ])
    return { alg, publicKey, privateKey, cose }
  }
  if (alg === -257) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
    const jwk = publicKey.export({ format: 'jwk' })
    const cose = new Map([
      [1, 3],
      [3, -257],
      [-1, Buffer.from(jwk.n, 'base64url')],
      [-2, Buffer.from(jwk.e, 'base64url')],
    ])
    return { alg, publicKey, privateKey, cose }
  }
  if (alg === -8) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
    const jwk = publicKey.export({ format: 'jwk' })
    const cose = new Map([
      [1, 1],
      [3, -8],
      [-1, 6],
      [-2, Buffer.from(jwk.x, 'base64url')],
    ])
    return { alg, publicKey, privateKey, cose }
  }
  throw new Error(`Unsupported alg ${alg}`)
}

function buildRegistrationPayload({ key, credentialId = crypto.randomBytes(32), challenge, origin, rpId, signCount = 0, flags = 0x41, crossOrigin = false, type = 'webauthn.create', transports = ['internal'] }) {
  const rpIdHash = crypto.createHash('sha256').update(rpId).digest()
  const countBuf = Buffer.alloc(4)
  countBuf.writeUInt32BE(signCount, 0)
  const aaguid = Buffer.alloc(16)
  const lenBuf = Buffer.alloc(2)
  lenBuf.writeUInt16BE(credentialId.length, 0)
  const coseBytes = encodeCbor(key.cose)
  const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), countBuf, aaguid, lenBuf, credentialId, coseBytes])
  const attestationObject = encodeCbor(new Map([
    ['fmt', 'none'],
    ['attStmt', new Map()],
    ['authData', authData],
  ]))
  const clientDataObj = { type, challenge, origin, ...(crossOrigin ? { crossOrigin: true } : {}) }
  const clientDataJSON = base64urlEncode(JSON.stringify(clientDataObj))
  const id = base64urlEncode(credentialId)
  return {
    id,
    rawId: id,
    type: 'public-key',
    response: {
      clientDataJSON,
      attestationObject: base64urlEncode(attestationObject),
      transports,
    },
  }
}

function buildAssertionPayload({ key, credentialId, challenge, origin, rpId, signCount = 1, flags = 0x05, crossOrigin = false, type = 'webauthn.get', userHandle = null }) {
  const rpIdHash = crypto.createHash('sha256').update(rpId).digest()
  const countBuf = Buffer.alloc(4)
  countBuf.writeUInt32BE(signCount, 0)
  const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), countBuf])
  const clientDataObj = { type, challenge, origin, ...(crossOrigin ? { crossOrigin: true } : {}) }
  const clientDataBytes = Buffer.from(JSON.stringify(clientDataObj), 'utf8')
  const clientDataHash = crypto.createHash('sha256').update(clientDataBytes).digest()
  const signedData = Buffer.concat([authData, clientDataHash])
  const signature = key.alg === -8
    ? crypto.sign(null, signedData, key.privateKey)
    : crypto.sign('sha256', signedData, key.privateKey)
  const id = Buffer.isBuffer(credentialId) ? base64urlEncode(credentialId) : credentialId
  return {
    id,
    rawId: id,
    type: 'public-key',
    response: {
      clientDataJSON: base64urlEncode(clientDataBytes),
      authenticatorData: base64urlEncode(authData),
      signature: base64urlEncode(signature),
      ...(userHandle != null ? { userHandle } : {}),
    },
  }
}

test('strict CBOR decoder rejects trailing bytes, indefinite lengths, duplicate keys, and excessive depth/size', () => {
  const valid = encodeCbor(new Map([['a', 1]]))
  assert.equal(decodeCborStrict(valid).get('a'), 1)

  // Trailing byte
  assert.throws(() => decodeCborStrict(Buffer.concat([valid, Buffer.from([0x00])])), WebAuthnValidationError)
  // Indefinite-length map (0xbf ... 0xff)
  assert.throws(() => decodeCborStrict(Buffer.from([0xbf, 0xff])), WebAuthnValidationError)
  // Oversized buffer
  assert.throws(() => decodeCborStrict(Buffer.alloc(65 * 1024)), WebAuthnValidationError)
  // Excessive depth (10 nested arrays)
  const deep = Buffer.alloc(11, 0x81)
  deep[10] = 0x00
  assert.throws(() => decodeCborStrict(deep), WebAuthnValidationError)
  // Duplicate map key {1: 1, 1: 2}
  assert.throws(() => decodeCborStrict(Buffer.from([0xa2, 0x01, 0x01, 0x01, 0x02])), WebAuthnValidationError)
})

test('WebAuthn registration and assertion verify cleanly for ES256, RS256, and EdDSA, and reject bad type/origin/crossOrigin/rpId/counter', () => {
  const origin = 'https://course.example.edu'
  const rpId = 'course.example.edu'
  const challenge = base64urlEncode(crypto.randomBytes(32))
  const userHandle = deterministicUserHandle({ courseId: 'qtm285', principalType: 'student', principalId: 'qtm285:alice' })

  for (const alg of [-7, -257, -8]) {
    const key = makeAuthenticatorKey(alg)
    const credId = crypto.randomBytes(32)
    const regCred = buildRegistrationPayload({ key, credentialId: credId, challenge, origin, rpId, signCount: 0 })
    const reg = verifyRegistrationResponse({ credential: regCred, expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId })
    assert.equal(reg.alg, alg)
    assert.equal(reg.credentialId, base64urlEncode(credId))

    // Synced passkey: 0 -> 0 allowed
    const authChallenge = base64urlEncode(crypto.randomBytes(32))
    const authZero = buildAssertionPayload({ key, credentialId: credId, challenge: authChallenge, origin, rpId, signCount: 0, userHandle })
    const res0 = verifyAuthenticationResponse({
      credential: authZero,
      storedPasskey: { ...reg, userHandle, signCount: 0 },
      expectedChallenge: authChallenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
    })
    assert.equal(res0.newSignCount, 0)

    // Monotonic counter advance: 0 -> 1 -> 2 allowed, 2 -> 2 rejected
    const auth1 = buildAssertionPayload({ key, credentialId: credId, challenge: authChallenge, origin, rpId, signCount: 1, userHandle })
    const res1 = verifyAuthenticationResponse({
      credential: auth1,
      storedPasskey: { ...reg, userHandle, signCount: 0 },
      expectedChallenge: authChallenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
    })
    assert.equal(res1.newSignCount, 1)

    const authReplayCount = buildAssertionPayload({ key, credentialId: credId, challenge: authChallenge, origin, rpId, signCount: 1, userHandle })
    assert.throws(() => verifyAuthenticationResponse({
      credential: authReplayCount,
      storedPasskey: { ...reg, userHandle, signCount: 1 },
      expectedChallenge: authChallenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
    }), /counter did not advance/i)
  }

  // Wrong type, crossOrigin=true, wrong origin, wrong rpId, wrong userHandle all reject
  const key = makeAuthenticatorKey(-7)
  const credId = crypto.randomBytes(32)
  assert.throws(() => verifyRegistrationResponse({
    credential: buildRegistrationPayload({ key, credentialId: credId, challenge, origin, rpId, type: 'webauthn.get' }),
    expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId,
  }), /Unexpected clientDataJSON type/)
  assert.throws(() => verifyRegistrationResponse({
    credential: buildRegistrationPayload({ key, credentialId: credId, challenge, origin, rpId, crossOrigin: true }),
    expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId,
  }), /Cross-origin/)
  assert.throws(() => verifyRegistrationResponse({
    credential: buildRegistrationPayload({ key, credentialId: credId, challenge, origin: 'https://evil.example', rpId }),
    expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId,
  }), /origin mismatch/)
  assert.throws(() => verifyRegistrationResponse({
    credential: buildRegistrationPayload({ key, credentialId: credId, challenge, origin, rpId: 'other.example.edu' }),
    expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId,
  }), /RP ID hash mismatch/)

  const reg = verifyRegistrationResponse({
    credential: buildRegistrationPayload({ key, credentialId: credId, challenge, origin, rpId }),
    expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId,
  })
  assert.throws(() => verifyAuthenticationResponse({
    credential: buildAssertionPayload({ key, credentialId: credId, challenge, origin, rpId, userHandle: base64urlEncode(crypto.randomBytes(32)) }),
    storedPasskey: { ...reg, userHandle },
    expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId,
  }), /user handle mismatch/)
})

test('RP resolution allows owning origin + approved readers and refuses untrusted origins', () => {
  const allowed = ['http://127.0.0.1:4321', 'https://class.example.edu']
  assert.deepEqual(resolveWebAuthnRp({ origin: 'https://class.example.edu', allowedOrigins: allowed }), {
    expectedOrigin: 'https://class.example.edu',
    expectedRpId: 'class.example.edu',
  })
  assert.deepEqual(resolveWebAuthnRp({ origin: 'http://127.0.0.1:4321', allowedOrigins: allowed }), {
    expectedOrigin: 'http://127.0.0.1:4321',
    expectedRpId: '127.0.0.1',
  })
  assert.throws(() => resolveWebAuthnRp({ origin: 'https://attacker.example', allowedOrigins: allowed }), /not permitted/)
  assert.throws(() => resolveWebAuthnRp({ origin: '', allowedOrigins: allowed }), /Origin header is required/)
})

test('an existing passkey loses its last-use time and keeps its counter', t => {
  const dir = mkdtempSync(join(tmpdir(), 'classroom-key-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'classroom.db')
  const old = new ClassroomStore(file)
  old.upsertCourse({ id: 'example', title: 'Example', preferredName: 'Instructor' })
  const key = { courseId: 'example', principalType: 'student', principalId: 'one', credentialId: 'mock', rpId: 'example.org' }
  const { id } = old.savePasskey({ ...key, userHandle: 'example', publicKeyJwk: {}, alg: -7, signCount: 7 })
  old.db.exec("ALTER TABLE classroom_passkeys ADD COLUMN last_used_at TEXT; UPDATE classroom_passkeys SET last_used_at='2026-01-01'")
  old.close()
  const store = new ClassroomStore(file)
  t.after(() => store.close())
  assert.equal(store.db.prepare('SELECT last_used_at FROM classroom_passkeys').get().last_used_at, null)
  assert.equal(store.findActivePasskey(key).signCount, 7)
  store.recordPasskeyUse({ id, signCount: 8 })
  assert.equal(store.db.prepare('SELECT last_used_at FROM classroom_passkeys').get().last_used_at, null)
  assert.equal(store.findActivePasskey(key).signCount, 8)
  assert.ok(!Object.hasOwn(store.listPasskeys(key)[0], 'lastUsedAt'))
})

test('end-to-end Classroom passkey API: student & instructor enroll, sign-in, replay protection, cross-course isolation, cap, and revocation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'classroom-webauthn-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new ClassroomStore(join(dir, 'classroom.db'))
  t.after(() => store.close())

  store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'Skip' })
  store.upsertCourse({ id: 'qtm300', title: 'QTM 300', preferredName: 'Skip' })
  const aliceToken = crypto.randomBytes(32).toString('hex')
  const alice = store.registerStudent({ courseId: 'qtm285', preferredName: 'Alice', universityLogin: 'alice', enrollmentToken: aliceToken })
  const instructorToken = crypto.randomBytes(32).toString('hex')
  store.registerInstructor({ courseId: 'qtm285', displayName: 'Prof Skip', preferredName: 'Skip', universityLogin: 'skip', token: instructorToken })

  const app = express()
  app.use(express.json())
  app.use('/api/classroom', createClassroomRouter({
    store,
    submissionFiles: { read: async () => Buffer.alloc(0) },
    projectDir: () => dir,
    sourceDir: () => dir,
  }))
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  t.after(() => new Promise(resolve => server.close(resolve)))
  const { port } = server.address()
  const origin = `http://127.0.0.1:${port}`
  const rpId = '127.0.0.1'

  const post = (path, body, headers = {}) => fetch(`${origin}/api/classroom${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, ...headers },
    body: JSON.stringify(body),
  })

  // 1. Untrusted origin refused
  const badOriginRes = await fetch(`${origin}/api/classroom/courses/qtm285/passkeys/authenticate/options`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: '{}',
  })
  assert.equal(badOriginRes.status, 403)

  // 2. Student enrolls passkey
  const optRes = await post('/courses/qtm285/passkeys/register/options', {}, { 'x-tlda-student-token': aliceToken })
  assert.equal(optRes.status, 200)
  const opts = await optRes.json()
  assert.equal(opts.rp.id, rpId)
  assert.equal(opts.user.id, deterministicUserHandle({ courseId: '', principalType: 'person', principalId: store.personOf(alice.id).personId }))

  const aliceKey = makeAuthenticatorKey(-7)
  const aliceCredId = crypto.randomBytes(32)
  const regPayload = buildRegistrationPayload({ key: aliceKey, credentialId: aliceCredId, challenge: opts.challenge, origin, rpId })
  const verifyRes = await post('/courses/qtm285/passkeys/register/verify', { challenge: opts.challenge, label: 'MacBook Touch ID', credential: regPayload }, { 'x-tlda-student-token': aliceToken })
  assert.equal(verifyRes.status, 201)
  const { passkey } = await verifyRes.json()
  assert.equal(passkey.label, 'MacBook Touch ID')
  assert.ok(!Object.hasOwn(passkey, 'lastUsedAt'))

  // Replay of same registration challenge fails (single-use atomic consume)
  const replayReg = await post('/courses/qtm285/passkeys/register/verify', { challenge: opts.challenge, credential: regPayload }, { 'x-tlda-student-token': aliceToken })
  assert.equal(replayReg.status, 409)

  // Malformed CBOR returns 400 (never 500)
  const optBad = await (await post('/courses/qtm285/passkeys/register/options', {}, { 'x-tlda-student-token': aliceToken })).json()
  const badCborRes = await post('/courses/qtm285/passkeys/register/verify', {
    challenge: optBad.challenge,
    credential: {
      id: 'abc',
      response: {
        clientDataJSON: base64urlEncode(JSON.stringify({ type: 'webauthn.create', challenge: optBad.challenge, origin })),
        attestationObject: base64urlEncode(Buffer.from([0xbf, 0xff])),
      },
    },
  }, { 'x-tlda-student-token': aliceToken })
  assert.equal(badCborRes.status, 400)

  // 3. Student signs in with passkey (unauthenticated) -> gets cookie + fresh enrollmentToken
  const authOptRes = await post('/courses/qtm285/passkeys/authenticate/options', {})
  assert.equal(authOptRes.status, 200)
  const authOpts = await authOptRes.json()
  const authPayload = buildAssertionPayload({
    key: aliceKey,
    credentialId: aliceCredId,
    challenge: authOpts.challenge,
    origin,
    rpId,
    signCount: 1,
    userHandle: opts.user.id,
  })
  const authVerifyRes = await post('/courses/qtm285/passkeys/authenticate/verify', { challenge: authOpts.challenge, credential: authPayload })
  assert.equal(authVerifyRes.status, 200)
  const authBody = await authVerifyRes.json()
  assert.equal(authBody.role, 'student')
  assert.equal(store.db.prepare('SELECT sign_count FROM classroom_passkeys WHERE id=?').get(passkey.id).sign_count, 1)
  assert.equal(authBody.account.id, `student:${alice.id}`)
  assert.ok(typeof authBody.enrollmentToken === 'string' && authBody.enrollmentToken.length === 64)
  assert.ok(store.studentForToken(authBody.enrollmentToken)?.id === alice.id, 'issued student token resolves in ClassroomStore')
  assert.match(authVerifyRes.headers.get('set-cookie') || '', /tlda_classroom_token=/)

  // Replay of same authentication challenge fails (409)
  const replayAuth = await post('/courses/qtm285/passkeys/authenticate/verify', { challenge: authOpts.challenge, credential: authPayload })
  assert.equal(replayAuth.status, 409)

  // 4. Cross-course isolation: passkey enrolled in qtm285 cannot sign into qtm300
  const otherCourseOpts = await (await post('/courses/qtm300/passkeys/authenticate/options', {})).json()
  const crossCourseRes = await post('/courses/qtm300/passkeys/authenticate/verify', {
    challenge: otherCourseOpts.challenge,
    credential: buildAssertionPayload({ key: aliceKey, credentialId: aliceCredId, challenge: otherCourseOpts.challenge, origin, rpId, signCount: 2 }),
  })
  assert.equal(crossCourseRes.status, 403)

  // 5. Instructor passkey sign-in sets HttpOnly cookie ONLY (never returns raw token in JSON)
  const instOpts = await (await post('/courses/qtm285/passkeys/register/options', {}, { 'x-tlda-student-token': instructorToken })).json()
  const instKey = makeAuthenticatorKey(-8)
  const instCredId = crypto.randomBytes(32)
  const instReg = await post('/courses/qtm285/passkeys/register/verify', {
    challenge: instOpts.challenge,
    label: 'Office Mac',
    credential: buildRegistrationPayload({ key: instKey, credentialId: instCredId, challenge: instOpts.challenge, origin, rpId }),
  }, { 'x-tlda-student-token': instructorToken })
  assert.equal(instReg.status, 201)

  const instAuthOpts = await (await post('/courses/qtm285/passkeys/authenticate/options', {})).json()
  const instAuthRes = await post('/courses/qtm285/passkeys/authenticate/verify', {
    challenge: instAuthOpts.challenge,
    credential: buildAssertionPayload({ key: instKey, credentialId: instCredId, challenge: instAuthOpts.challenge, origin, rpId, signCount: 1, userHandle: instOpts.user.id }),
  })
  assert.equal(instAuthRes.status, 200)
  const instAuthBody = await instAuthRes.json()
  assert.equal(instAuthBody.role, 'instructor')
  assert.equal(instAuthBody.enrollmentToken, undefined)
  assert.equal(instAuthBody.token, undefined)
  const instCookie = instAuthRes.headers.get('set-cookie') || ''
  assert.match(instCookie, /tlda_classroom_token=[^;]+; HttpOnly/)

  // 6. Revocation blocks subsequent sign-in
  const delRes = await fetch(`${origin}/api/classroom/courses/qtm285/passkeys/${encodeURIComponent(passkey.id)}`, {
    method: 'DELETE',
    headers: { Origin: origin, 'x-tlda-student-token': aliceToken },
  })
  assert.equal(delRes.status, 200)
  const afterRevokeOpts = await (await post('/courses/qtm285/passkeys/authenticate/options', {})).json()
  const afterRevokeRes = await post('/courses/qtm285/passkeys/authenticate/verify', {
    challenge: afterRevokeOpts.challenge,
    credential: buildAssertionPayload({ key: aliceKey, credentialId: aliceCredId, challenge: afterRevokeOpts.challenge, origin, rpId, signCount: 3 }),
  })
  assert.equal(afterRevokeRes.status, 401)

  // 7. Passkey count cap enforced at MAX_PASSKEYS_PER_PRINCIPAL
  for (let i = 0; i < MAX_PASSKEYS_PER_PRINCIPAL; i++) {
    store.savePasskey({
      courseId: 'qtm285',
      principalType: 'student',
      principalId: alice.id,
      userHandle: opts.user.id,
      credentialId: `cap-cred-${i}`,
      rpId,
      publicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'a', y: 'b' },
      alg: -7,
      maxPerPrincipal: MAX_PASSKEYS_PER_PRINCIPAL,
    })
  }
  const capRes = await post('/courses/qtm285/passkeys/register/options', {}, { 'x-tlda-student-token': aliceToken })
  assert.equal(capRes.status, 409)
})

test('one person signs up for the same course on the test site and then the real one, and both passkeys keep working', async (t) => {
  const origin = 'https://reader.example.github.io'
  const rpId = 'reader.example.github.io'
  const site = async (deployment) => {
    const dir = mkdtempSync(join(tmpdir(), 'classroom-webauthn-site-'))
    const store = new ClassroomStore(join(dir, 'classroom.db'))
    store.upsertCourse({ id: 'econ101', title: 'Econ 101', preferredName: 'Instructor' })
    const token = crypto.randomBytes(32).toString('hex')
    store.registerStudent({ courseId: 'econ101', preferredName: 'Alice', universityLogin: 'alice', enrollmentToken: token })
    const app = express()
    app.locals.classroomReaderUrls = [`${origin}/course/`]
    app.locals.classroomPasskeyDeployment = deployment
    app.use(express.json())
    app.use('/api/classroom', createClassroomRouter({
      store, submissionFiles: { read: async () => Buffer.alloc(0) }, projectDir: () => dir, sourceDir: () => dir,
    }))
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
    t.after(async () => {
      await new Promise(resolve => server.close(resolve))
      store.close()
      rmSync(dir, { recursive: true, force: true })
    })
    return async (path, body = {}, headers = {}) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/classroom/courses/econ101/passkeys${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'x-tlda-student-token': token, ...headers }, body: JSON.stringify(body),
      })
      return { status: res.status, body: await res.json() }
    }
  }
  // What a browser does: one passkey per RP ID and user handle, the newest wins.
  const authenticator = new Map()
  const signUp = async (post) => {
    const { body: options } = await post('/register/options')
    const key = makeAuthenticatorKey(-7), credentialId = crypto.randomBytes(32)
    const saved = await post('/register/verify', { challenge: options.challenge,
      credential: buildRegistrationPayload({ key, credentialId, challenge: options.challenge, origin, rpId: options.rp.id }) })
    assert.equal(saved.status, 201)
    authenticator.set(`${options.rp.id} ${options.user.id}`, { key, credentialId, userHandle: options.user.id })
  }
  // The person picks whichever saved passkey this site accepts.
  const canSignIn = async (post) => {
    for (const held of authenticator.values()) {
      const { body: options } = await post('/authenticate/options')
      const result = await post('/authenticate/verify', { challenge: options.challenge,
        credential: buildAssertionPayload({ ...held, challenge: options.challenge, origin, rpId, signCount: 0 }) })
      if (result.status === 200) return true
    }
    return false
  }

  const testSite = await site('course-test'), realSite = await site('course')
  await signUp(testSite)
  await signUp(realSite)
  assert.equal(await canSignIn(testSite), true, 'the test site still accepts its passkey')
  assert.equal(await canSignIn(realSite), true, 'the real site accepts its passkey')
})

test('a passkey saved before the deployment was named still signs in, and the handle without a name is unchanged', () => {
  const person = { courseId: 'econ101', principalType: 'student', principalId: 'econ101:alice' }
  const before = base64urlEncode(crypto.createHash('sha256').update('tlda-classroom-webauthn-user:v1\0econ101\0student\0econ101:alice').digest())
  assert.equal(deterministicUserHandle(person), before)
  assert.notEqual(deterministicUserHandle({ ...person, deployment: 'course' }), before)
  const origin = 'https://course.example.edu', rpId = 'course.example.edu', challenge = base64urlEncode(crypto.randomBytes(32))
  const key = makeAuthenticatorKey(-7), credentialId = crypto.randomBytes(32)
  const stored = verifyRegistrationResponse({ credential: buildRegistrationPayload({ key, credentialId, challenge, origin, rpId }),
    expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId })
  assert.doesNotThrow(() => verifyAuthenticationResponse({
    credential: buildAssertionPayload({ key, credentialId, challenge, origin, rpId, userHandle: before }),
    storedPasskey: { ...stored, userHandle: before }, expectedChallenge: challenge, expectedOrigin: origin, expectedRpId: rpId,
  }))
})

test('the deployment name is validated, and leaving it out on a course site says what can go wrong', () => {
  assert.equal(classroomPasskeyDeployment('course'), 'course')
  assert.throws(() => classroomPasskeyDeployment('Course Site'), /lowercase/)
  assert.throws(() => validateServerConfigTopLevel({ classroomPasskeyDeployment: '' }), /classroomPasskeyDeployment/)
  assert.doesNotThrow(() => validateServerConfigTopLevel({ classroomPasskeyDeployment: 'course' }))
  const said = []
  assert.equal(classroomPasskeyDeployment(undefined, ['https://reader.example/course/'], line => said.push(line)), null)
  assert.match(said[0], /classroomPasskeyDeployment.*reader\.example/)
  assert.equal(classroomPasskeyDeployment(undefined, [], line => said.push(line)), null)
  assert.equal(said.length, 1)
})

test('one passkey is the person’s: it joins a second class, signs in to each, and works on the class site and its server alike', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'classroom-one-passkey-'))
  const store = new ClassroomStore(join(dir, 'classroom.db'))
  for (const [id, title] of [['garden', 'Gardening'], ['pond', 'Ponds']]) store.upsertCourse({ id, title, preferredName: 'Fern' })
  const app = express()
  app.locals.classroomReaderUrls = ['https://class.example/', 'https://api.class.example/', 'https://old.example/']
  app.locals.classroomPasskeyDomain = 'class.example'
  app.use(express.json())
  app.use('/api/classroom', createClassroomRouter({ store, submissionFiles: {}, projectDir: () => dir, sourceDir: () => dir }))
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(async () => { await new Promise(resolve => server.close(resolve)); store.close(); rmSync(dir, { recursive: true, force: true }) })
  const post = async (path, body = {}, { origin = 'https://class.example', token } = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/classroom/courses/${path}`, { method: 'POST',
      headers: { 'content-type': 'application/json', origin, ...(token ? { 'x-tlda-student-token': token } : {}) }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  const joined = await post('garden/register', { preferredName: 'Bea', universityLogin: 'Bea@school.example' })
  assert.equal(joined.status, 201)
  const token = joined.body.enrollmentToken
  const options = (await post('garden/passkeys/register/options', {}, { token })).body
  assert.equal(options.rp.id, 'class.example')
  assert.equal(options.user.name, 'bea@school.example')
  const key = makeAuthenticatorKey(-7), credentialId = crypto.randomBytes(32)
  assert.equal((await post('garden/passkeys/register/verify', { challenge: options.challenge,
    credential: buildRegistrationPayload({ key, credentialId, challenge: options.challenge, origin: 'https://class.example', rpId: 'class.example' }) }, { token })).status, 201)
  let signCount = 0
  const signIn = async (course, extra = {}, origin = 'https://class.example') => {
    const { body: { challenge, rpId } } = await post(`${course}/passkeys/authenticate/options`, {}, { origin })
    return post(`${course}/passkeys/authenticate/verify`, { challenge, ...extra,
      credential: buildAssertionPayload({ key, credentialId, challenge, origin, rpId, signCount: ++signCount, userHandle: options.user.id }) }, { origin })
  }
  const early = await signIn('pond')
  assert.equal(early.status, 403)
  assert.equal(early.body.reason, 'not-joined')
  assert.equal(store.listStudents('pond').length, 0)
  const second = await signIn('pond', { join: true })
  assert.equal(second.body.student.id, 'pond:bea@school.example')
  assert.equal((await signIn('pond')).body.student.id, 'pond:bea@school.example')
  assert.equal((await signIn('garden', {}, 'https://api.class.example')).body.student.id, 'garden:bea@school.example')
  // The same passkey is offered for one person, not one per class.
  assert.equal((await post('pond/passkeys/register/options', {}, { token: second.body.enrollmentToken })).body.user.id, options.user.id)

  // Ending a class keeps the work and stops every way in, and nobody new joins.
  store.submit({ assignmentId: 'beds', studentId: 'garden:bea@school.example', contentRef: 'beds-bea' })
  assert.deepEqual(store.endStudentSignIns('garden'), { students: 1, devices: 1, passkeys: 1, submissionsKept: 1 })
  assert.equal(store.studentForToken(token), null)
  assert.ok(store.getSubmission('beds', 'garden:bea@school.example'))
  assert.equal((await post('garden/register', { preferredName: 'Cy', universityLogin: 'cy@school.example' })).status, 410)
  assert.deepEqual(store.openCourses().map(course => course.id), ['pond'])
})
