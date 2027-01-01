import crypto from 'node:crypto'

export const WEBAUTHN_ALGORITHMS = Object.freeze([-7, -257, -8])
export const MAX_PASSKEYS_PER_PRINCIPAL = 20
export const WEBAUTHN_CHALLENGE_TTL_MS = 5 * 60 * 1000

const MAX_CBOR_BYTES = 64 * 1024
const MAX_CBOR_DEPTH = 8
const MAX_CBOR_ITEMS = 256
const VALID_TRANSPORTS = new Set(['internal', 'hybrid', 'usb', 'nfc', 'ble', 'smart-card'])

export class WebAuthnValidationError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'WebAuthnValidationError'
    this.status = status
  }
}

export function base64urlEncode(bytes) {
  return Buffer.from(bytes).toString('base64url')
}

export function base64urlDecode(value, { label = 'value', maxBytes = MAX_CBOR_BYTES } = {}) {
  if (typeof value !== 'string' || !value || value.length > Math.ceil((maxBytes * 4) / 3) + 4) {
    throw new WebAuthnValidationError(`Invalid base64url ${label}`)
  }
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new WebAuthnValidationError(`Malformed base64url ${label}`)
  }
  const buf = Buffer.from(value, 'base64url')
  if (buf.length > maxBytes) {
    throw new WebAuthnValidationError(`Oversized ${label}`)
  }
  return buf
}

function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

function timingSafeBufferEqual(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

// An authenticator holds one passkey per (RP ID, user handle), and a second
// registration replaces the first. Two deployments read from one host (a test
// and a real course site on one GitHub Pages domain) share an RP ID, so the
// handle must name the deployment. Sign-in compares against the handle stored
// with each passkey, so passkeys made before `deployment` was set keep working.
export function deterministicUserHandle({ deployment = null, courseId, principalType, principalId }) {
  const scope = deployment ? `v2\0${deployment}` : 'v1'
  const digest = crypto
    .createHash('sha256')
    .update(`tlda-classroom-webauthn-user:${scope}\0${courseId}\0${principalType}\0${principalId}`)
    .digest()
  return base64urlEncode(digest)
}

export function generateWebAuthnChallenge() {
  return base64urlEncode(crypto.randomBytes(32))
}

export function resolveWebAuthnRp({ origin, allowedOrigins = [], configuredRpId = null }) {
  if (typeof origin !== 'string' || !origin.trim()) {
    throw new WebAuthnValidationError('An Origin header is required for Classroom passkeys', 403)
  }
  let url
  try {
    url = new URL(origin)
  } catch {
    throw new WebAuthnValidationError('Invalid Origin header', 403)
  }
  if (!allowedOrigins.includes(url.origin)) {
    throw new WebAuthnValidationError('This origin is not permitted for Classroom passkeys', 403)
  }
  const hostname = url.hostname.toLowerCase()
  const isLoopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) {
    throw new WebAuthnValidationError('Passkeys require an HTTPS origin (or localhost for local development)', 400)
  }
  let rpId = hostname
  if (configuredRpId) {
    const candidate = String(configuredRpId).trim().toLowerCase()
    if (!candidate || (hostname !== candidate && !hostname.endsWith(`.${candidate}`))) {
      throw new WebAuthnValidationError('Configured WebAuthn RP ID does not match the request origin', 400)
    }
    rpId = candidate
  }
  return { expectedOrigin: url.origin, expectedRpId: rpId }
}

// Strict RFC 8949 CBOR decoder covering the subset WebAuthn uses.
// Rejects indefinite lengths, reserved additional info, excessive depth/size,
// duplicate map keys, and trailing bytes (unless `allowTrailing` is requested
// for decoding the COSE key embedded inside authenticatorData).
export function decodeCborPrefix(input, { maxDepth = MAX_CBOR_DEPTH, maxBytes = MAX_CBOR_BYTES } = {}) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || [])
  if (buf.length === 0) throw new WebAuthnValidationError('Empty CBOR input')
  if (buf.length > maxBytes) throw new WebAuthnValidationError('CBOR input exceeds size limit')

  let offset = 0
  let totalItems = 0

  function readUint(ai) {
    if (ai < 24) return ai
    if (ai === 24) {
      if (offset + 1 > buf.length) throw new WebAuthnValidationError('Truncated CBOR uint8')
      return buf[offset++]
    }
    if (ai === 25) {
      if (offset + 2 > buf.length) throw new WebAuthnValidationError('Truncated CBOR uint16')
      const val = buf.readUInt16BE(offset)
      offset += 2
      return val
    }
    if (ai === 26) {
      if (offset + 4 > buf.length) throw new WebAuthnValidationError('Truncated CBOR uint32')
      const val = buf.readUInt32BE(offset)
      offset += 4
      return val
    }
    if (ai === 27) {
      if (offset + 8 > buf.length) throw new WebAuthnValidationError('Truncated CBOR uint64')
      const val = buf.readBigUInt64BE(offset)
      offset += 8
      if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new WebAuthnValidationError('CBOR uint64 exceeds safe integer range')
      }
      return Number(val)
    }
    if (ai === 31) throw new WebAuthnValidationError('Indefinite-length CBOR is not permitted')
    throw new WebAuthnValidationError(`Reserved CBOR additional info: ${ai}`)
  }

  function decodeItem(depth) {
    if (depth > maxDepth) throw new WebAuthnValidationError('CBOR nesting exceeds depth limit')
    if (++totalItems > MAX_CBOR_ITEMS) throw new WebAuthnValidationError('CBOR structure exceeds item limit')
    if (offset >= buf.length) throw new WebAuthnValidationError('Unexpected end of CBOR input')

    const initial = buf[offset++]
    const major = initial >> 5
    const ai = initial & 0x1f

    if (major === 0) return readUint(ai)
    if (major === 1) return -1 - readUint(ai)
    if (major === 2) {
      const len = readUint(ai)
      if (len < 0 || offset + len > buf.length) throw new WebAuthnValidationError('Truncated CBOR byte string')
      const slice = buf.subarray(offset, offset + len)
      offset += len
      return Buffer.from(slice)
    }
    if (major === 3) {
      const len = readUint(ai)
      if (len < 0 || offset + len > buf.length) throw new WebAuthnValidationError('Truncated CBOR text string')
      const str = buf.subarray(offset, offset + len).toString('utf8')
      offset += len
      return str
    }
    if (major === 4) {
      const len = readUint(ai)
      if (len > MAX_CBOR_ITEMS) throw new WebAuthnValidationError('CBOR array exceeds item limit')
      const out = []
      for (let i = 0; i < len; i++) out.push(decodeItem(depth + 1))
      return out
    }
    if (major === 5) {
      const len = readUint(ai)
      if (len > MAX_CBOR_ITEMS) throw new WebAuthnValidationError('CBOR map exceeds item limit')
      const map = new Map()
      for (let i = 0; i < len; i++) {
        const key = decodeItem(depth + 1)
        if (typeof key !== 'string' && typeof key !== 'number') {
          throw new WebAuthnValidationError('CBOR map key must be a string or integer')
        }
        if (map.has(key)) throw new WebAuthnValidationError('Duplicate CBOR map key')
        const value = decodeItem(depth + 1)
        map.set(key, value)
      }
      return map
    }
    if (major === 7) {
      if (ai === 20) return false
      if (ai === 21) return true
      if (ai === 22) return null
      if (ai === 23) return undefined
      if (ai === 31) throw new WebAuthnValidationError('Unexpected CBOR break code')
      throw new WebAuthnValidationError(`Unsupported CBOR simple/float type: ${ai}`)
    }
    throw new WebAuthnValidationError(`Unsupported CBOR major type: ${major}`)
  }

  const value = decodeItem(0)
  return { value, bytesRead: offset }
}

export function decodeCborStrict(input, options = {}) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || [])
  const { value, bytesRead } = decodeCborPrefix(buf, options)
  if (bytesRead !== buf.length) {
    throw new WebAuthnValidationError('Trailing bytes after CBOR payload')
  }
  return value
}

function parseClientDataJson(clientDataJSON, { expectedType, expectedChallenge, expectedOrigin }) {
  const rawBytes = base64urlDecode(clientDataJSON, { label: 'clientDataJSON', maxBytes: 16 * 1024 })
  let parsed
  try {
    parsed = JSON.parse(rawBytes.toString('utf8'))
  } catch {
    throw new WebAuthnValidationError('Malformed clientDataJSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WebAuthnValidationError('clientDataJSON must be a JSON object')
  }
  if (parsed.type !== expectedType) {
    throw new WebAuthnValidationError(`Unexpected clientDataJSON type: ${String(parsed.type || '')}`)
  }
  if (parsed.crossOrigin === true) {
    throw new WebAuthnValidationError('Cross-origin WebAuthn ceremonies are not permitted', 403)
  }
  if (!timingSafeStringEqual(parsed.challenge, expectedChallenge)) {
    throw new WebAuthnValidationError('WebAuthn challenge mismatch')
  }
  if (parsed.origin !== expectedOrigin) {
    throw new WebAuthnValidationError('WebAuthn origin mismatch', 403)
  }
  return { rawBytes, parsed }
}

function parseAuthenticatorData(authData, { expectedRpId, requireAttestedCredential, requireUserVerification = false }) {
  if (!Buffer.isBuffer(authData) || authData.length < 37) {
    throw new WebAuthnValidationError('authenticatorData is too short')
  }
  const rpIdHash = authData.subarray(0, 32)
  const expectedHash = crypto.createHash('sha256').update(expectedRpId).digest()
  if (!timingSafeBufferEqual(rpIdHash, expectedHash)) {
    throw new WebAuthnValidationError('WebAuthn RP ID hash mismatch', 403)
  }
  const flags = authData[32]
  const userPresent = Boolean(flags & 0x01)
  const userVerified = Boolean(flags & 0x04)
  const hasAttestedCredential = Boolean(flags & 0x40)
  const hasExtensions = Boolean(flags & 0x80)
  if (!userPresent) {
    throw new WebAuthnValidationError('Authenticator did not assert user presence')
  }
  if (requireUserVerification && !userVerified) {
    throw new WebAuthnValidationError('This passkey was used without a fingerprint, face or PIN')
  }
  const signCount = authData.readUInt32BE(33)
  let offset = 37
  let credentialId = null
  let coseKey = null

  if (requireAttestedCredential) {
    if (!hasAttestedCredential) {
      throw new WebAuthnValidationError('Registration authenticatorData is missing attested credential data')
    }
    if (offset + 18 > authData.length) {
      throw new WebAuthnValidationError('Truncated attested credential header')
    }
    // Skip 16-byte AAGUID
    offset += 16
    const credIdLen = authData.readUInt16BE(offset)
    offset += 2
    if (credIdLen === 0 || credIdLen > 1023 || offset + credIdLen > authData.length) {
      throw new WebAuthnValidationError('Invalid credential ID length')
    }
    credentialId = Buffer.from(authData.subarray(offset, offset + credIdLen))
    offset += credIdLen
    const decoded = decodeCborPrefix(authData.subarray(offset))
    if (!(decoded.value instanceof Map)) {
      throw new WebAuthnValidationError('COSE public key must be a CBOR map')
    }
    coseKey = decoded.value
    offset += decoded.bytesRead
  } else if (hasAttestedCredential) {
    throw new WebAuthnValidationError('Authentication authenticatorData must not include attested credential data')
  }

  if (hasExtensions) {
    const ext = decodeCborStrict(authData.subarray(offset))
    if (!(ext instanceof Map)) {
      throw new WebAuthnValidationError('Authenticator extensions must be a CBOR map')
    }
  } else if (offset !== authData.length) {
    throw new WebAuthnValidationError('Unexpected trailing bytes in authenticatorData')
  }

  return { userPresent, userVerified, signCount, credentialId, coseKey }
}

export function coseKeyToPublicKeyJwk(coseKey) {
  if (!(coseKey instanceof Map)) {
    throw new WebAuthnValidationError('COSE public key must be a CBOR map')
  }
  const kty = coseKey.get(1)
  const alg = coseKey.get(3)

  if (alg === -7 && kty === 2) {
    // ES256 (ECDSA P-256 + SHA-256)
    const crv = coseKey.get(-1)
    const x = coseKey.get(-2)
    const y = coseKey.get(-3)
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
      throw new WebAuthnValidationError('Invalid ES256 COSE public key parameters')
    }
    const jwk = { kty: 'EC', crv: 'P-256', x: base64urlEncode(x), y: base64urlEncode(y) }
    try {
      crypto.createPublicKey({ key: jwk, format: 'jwk' })
    } catch {
      throw new WebAuthnValidationError('ES256 COSE public key is not a valid P-256 point')
    }
    return { alg: -7, jwk }
  }

  if (alg === -257 && kty === 3) {
    // RS256 (RSASSA-PKCS1-v1_5 + SHA-256)
    const n = coseKey.get(-1)
    const e = coseKey.get(-2)
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256 || e.length === 0) {
      throw new WebAuthnValidationError('Invalid RS256 COSE public key parameters')
    }
    const jwk = { kty: 'RSA', n: base64urlEncode(n), e: base64urlEncode(e) }
    try {
      crypto.createPublicKey({ key: jwk, format: 'jwk' })
    } catch {
      throw new WebAuthnValidationError('RS256 COSE public key is invalid')
    }
    return { alg: -257, jwk }
  }

  if (alg === -8 && kty === 1) {
    // EdDSA (Ed25519)
    const crv = coseKey.get(-1)
    const x = coseKey.get(-2)
    if (crv !== 6 || !Buffer.isBuffer(x) || x.length !== 32) {
      throw new WebAuthnValidationError('Invalid EdDSA COSE public key parameters')
    }
    const jwk = { kty: 'OKP', crv: 'Ed25519', x: base64urlEncode(x) }
    try {
      crypto.createPublicKey({ key: jwk, format: 'jwk' })
    } catch {
      throw new WebAuthnValidationError('EdDSA COSE public key is invalid')
    }
    return { alg: -8, jwk }
  }

  throw new WebAuthnValidationError(`Unsupported WebAuthn key algorithm: ${String(alg)}`)
}

export function verifyRegistrationResponse({ credential, expectedChallenge, expectedOrigin, expectedRpId, requireUserVerification = false }) {
  if (!credential || typeof credential !== 'object' || !credential.response || typeof credential.response !== 'object') {
    throw new WebAuthnValidationError('Missing passkey registration response')
  }
  parseClientDataJson(credential.response.clientDataJSON, {
    expectedType: 'webauthn.create',
    expectedChallenge,
    expectedOrigin,
  })
  const attestationBytes = base64urlDecode(credential.response.attestationObject, { label: 'attestationObject' })
  const attestation = decodeCborStrict(attestationBytes)
  if (!(attestation instanceof Map)) {
    throw new WebAuthnValidationError('attestationObject must be a CBOR map')
  }
  const authData = attestation.get('authData')
  if (!Buffer.isBuffer(authData)) {
    throw new WebAuthnValidationError('attestationObject is missing authData')
  }
  const parsed = parseAuthenticatorData(authData, { expectedRpId, requireAttestedCredential: true, requireUserVerification })
  const credentialId = base64urlEncode(parsed.credentialId)
  if (typeof credential.id === 'string' && credential.id && credential.id !== credentialId) {
    throw new WebAuthnValidationError('Credential ID mismatch between response and authenticatorData')
  }
  const { alg, jwk } = coseKeyToPublicKeyJwk(parsed.coseKey)
  const rawTransports = Array.isArray(credential.response.transports) ? credential.response.transports : []
  const transports = [...new Set(rawTransports.filter(item => typeof item === 'string' && VALID_TRANSPORTS.has(item)))]
  return { credentialId, publicKeyJwk: jwk, alg, signCount: parsed.signCount, transports }
}

export function verifyAuthenticationResponse({ credential, storedPasskey, expectedChallenge, expectedOrigin, expectedRpId, requireUserVerification = false }) {
  if (!credential || typeof credential !== 'object' || !credential.response || typeof credential.response !== 'object') {
    throw new WebAuthnValidationError('Missing passkey authentication response')
  }
  if (!storedPasskey || !storedPasskey.publicKeyJwk) {
    throw new WebAuthnValidationError('Passkey not recognized', 401)
  }
  const { rawBytes: clientDataBytes } = parseClientDataJson(credential.response.clientDataJSON, {
    expectedType: 'webauthn.get',
    expectedChallenge,
    expectedOrigin,
  })
  const authDataBytes = base64urlDecode(credential.response.authenticatorData, { label: 'authenticatorData', maxBytes: 16 * 1024 })
  const signatureBytes = base64urlDecode(credential.response.signature, { label: 'signature', maxBytes: 4096 })
  const parsed = parseAuthenticatorData(authDataBytes, { expectedRpId, requireAttestedCredential: false, requireUserVerification })

  if (credential.response.userHandle != null && credential.response.userHandle !== '') {
    const suppliedHandle = base64urlEncode(base64urlDecode(credential.response.userHandle, { label: 'userHandle', maxBytes: 128 }))
    if (storedPasskey.userHandle && !timingSafeStringEqual(suppliedHandle, storedPasskey.userHandle)) {
      throw new WebAuthnValidationError('Passkey user handle mismatch', 401)
    }
  }

  const storedCount = Number(storedPasskey.signCount || 0)
  if ((storedCount > 0 || parsed.signCount > 0) && parsed.signCount <= storedCount) {
    throw new WebAuthnValidationError('Passkey signature counter did not advance', 401)
  }

  const clientDataHash = crypto.createHash('sha256').update(clientDataBytes).digest()
  const signedData = Buffer.concat([authDataBytes, clientDataHash])
  const publicKey = crypto.createPublicKey({ key: storedPasskey.publicKeyJwk, format: 'jwk' })
  const alg = Number(storedPasskey.alg)
  let valid = false
  if (alg === -7 || alg === -257) {
    valid = crypto.verify('sha256', signedData, publicKey, signatureBytes)
  } else if (alg === -8) {
    valid = crypto.verify(null, signedData, publicKey, signatureBytes)
  } else {
    throw new WebAuthnValidationError(`Unsupported stored passkey algorithm: ${alg}`)
  }
  if (!valid) {
    throw new WebAuthnValidationError('Passkey signature verification failed', 401)
  }
  return { newSignCount: parsed.signCount }
}
