import { classroomApi, type ClassroomPasskey, type PasskeyAuthResult } from './api'
import { rememberClassroomToken, selectClassroomAccount } from './classroomToken'

export function passkeysSupported(): boolean {
  return typeof window !== 'undefined'
    && typeof window.PublicKeyCredential === 'function'
    && typeof navigator !== 'undefined'
    && typeof navigator.credentials?.create === 'function'
    && typeof navigator.credentials?.get === 'function'
}

export function base64urlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
  const binary = window.atob(padded)
  const buffer = new ArrayBuffer(binary.length)
  const bytes = new Uint8Array(buffer)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function bytesToBase64url(input: ArrayBuffer | ArrayBufferView): string {
  const bytes = input instanceof ArrayBuffer
    ? new Uint8Array(input)
    : new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function defaultPasskeyLabel(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iPhone / iPad'
  if (/Android/i.test(ua)) return 'Android'
  if (/Mac OS X|Macintosh/i.test(ua)) return 'Mac'
  if (/Windows/i.test(ua)) return 'Windows'
  return 'This device'
}

function friendlyCeremonyError(error: unknown, kind: 'register' | 'authenticate'): Error {
  if (error && typeof error === 'object' && 'name' in error) {
    const name = String((error as { name?: unknown }).name || '')
    if (name === 'NotAllowedError' || name === 'AbortError') {
      return new Error(kind === 'register' ? 'Passkey setup was cancelled.' : 'Passkey sign-in was cancelled.')
    }
    if (name === 'InvalidStateError' && kind === 'register') {
      return new Error('This device already has a saved passkey for this account.')
    }
    if (name === 'SecurityError') {
      return new Error('Passkeys are not available on this address.')
    }
  }
  return error instanceof Error ? error : new Error('Passkey operation failed.')
}

export type PasskeyApi = Pick<typeof classroomApi, 'passkeyRegisterOptions' | 'passkeyRegisterVerify' |
  'passkeyAuthenticateOptions' | 'passkeyAuthenticateVerify'>

export async function saveClassroomPasskey(courseId: string, label?: string, api: PasskeyApi = classroomApi): Promise<ClassroomPasskey> {
  if (!passkeysSupported()) throw new Error('This browser does not support passkeys.')
  const options = await api.passkeyRegisterOptions(courseId)
  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: base64urlToBytes(options.challenge),
    rp: options.rp,
    user: {
      id: base64urlToBytes(options.user.id),
      name: options.user.name,
      displayName: options.user.displayName,
    },
    pubKeyCredParams: options.pubKeyCredParams.map(param => ({
      type: 'public-key' as const,
      alg: param.alg,
    })),
    timeout: options.timeout,
    attestation: options.attestation,
    authenticatorSelection: options.authenticatorSelection,
    excludeCredentials: (options.excludeCredentials || []).map(item => ({
      id: base64urlToBytes(item.id),
      type: 'public-key' as const,
      ...(item.transports?.length ? { transports: item.transports as AuthenticatorTransport[] } : {}),
    })),
  }

  let created: Credential | null
  try {
    created = await navigator.credentials.create({ publicKey })
  } catch (error) {
    throw friendlyCeremonyError(error, 'register')
  }
  if (!created || created.type !== 'public-key') {
    throw new Error('The browser did not return a passkey.')
  }
  const pk = created as PublicKeyCredential
  const response = pk.response as AuthenticatorAttestationResponse
  const transports = typeof response.getTransports === 'function' ? response.getTransports() : []
  const { passkey } = await api.passkeyRegisterVerify(courseId, {
    challenge: options.challenge,
    label: (label || defaultPasskeyLabel()).trim(),
    credential: {
      id: pk.id,
      rawId: bytesToBase64url(pk.rawId),
      type: pk.type,
      response: {
        clientDataJSON: bytesToBase64url(response.clientDataJSON),
        attestationObject: bytesToBase64url(response.attestationObject),
        transports,
      },
    },
  })
  return passkey
}

export async function signInWithClassroomPasskey(courseId: string, api: PasskeyApi = classroomApi, { join = false } = {}): Promise<PasskeyAuthResult> {
  if (!passkeysSupported()) throw new Error('This browser does not support passkeys.')
  const options = await api.passkeyAuthenticateOptions(courseId)
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: base64urlToBytes(options.challenge),
    rpId: options.rpId,
    timeout: options.timeout,
    userVerification: options.userVerification,
    ...(options.allowCredentials?.length
      ? {
          allowCredentials: options.allowCredentials.map(item => ({
            id: base64urlToBytes(item.id),
            type: 'public-key' as const,
            ...(item.transports?.length ? { transports: item.transports as AuthenticatorTransport[] } : {}),
          })),
        }
      : {}),
  }

  let asserted: Credential | null
  try {
    asserted = await navigator.credentials.get({ publicKey })
  } catch (error) {
    throw friendlyCeremonyError(error, 'authenticate')
  }
  if (!asserted || asserted.type !== 'public-key') {
    throw new Error('The browser did not return a passkey.')
  }
  const pk = asserted as PublicKeyCredential
  const response = pk.response as AuthenticatorAssertionResponse
  const result = await api.passkeyAuthenticateVerify(courseId, {
    ...(join ? { join } : {}),
    challenge: options.challenge,
    credential: {
      id: pk.id,
      rawId: bytesToBase64url(pk.rawId),
      type: pk.type,
      response: {
        clientDataJSON: bytesToBase64url(response.clientDataJSON),
        authenticatorData: bytesToBase64url(response.authenticatorData),
        signature: bytesToBase64url(response.signature),
        ...(response.userHandle ? { userHandle: bytesToBase64url(response.userHandle) } : {}),
      },
    },
  })
  if (api !== classroomApi) return result
  if (result.role === 'student' && result.enrollmentToken) {
    rememberClassroomToken(courseId, result.enrollmentToken, result.account)
  } else {
    selectClassroomAccount(courseId, result.account.id, null)
  }
  return result
}
