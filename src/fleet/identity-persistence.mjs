export function storedIdentityLoginFailureAction(err) {
  const msg = String(err?.message || err || '')
  return /No agent named/i.test(msg) ? 'register-stored' : 'retry-stored'
}

export function sanitizeIdentityName(name) {
  return String(name || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '')
}

export function isUsableIdentityName(name) {
  const clean = sanitizeIdentityName(name)
  return !!clean && clean !== 'none' && clean !== 'null' && clean !== 'undefined'
}

export function completedLoginIdentity(response) {
  if (response?.queued) throw new Error('identity login queued without a completed response')
  const id = typeof response?.id === 'string' ? response.id : ''
  const rawName = typeof response?.name === 'string' ? response.name : ''
  const name = sanitizeIdentityName(rawName)
  if (!/^fleet:\S+$/.test(id) || rawName !== name || !isUsableIdentityName(name)) {
    throw new Error('identity login returned an invalid response')
  }
  return { id, name }
}

export function completedRegistrationIdentity(response) {
  if (response?.queued) throw new Error('identity registration queued without a completed response')
  const id = typeof response?.agent?.id === 'string' ? response.agent.id : ''
  if (!/^fleet:\S+$/.test(id)) throw new Error('identity registration returned an invalid response')
  return { id }
}

/**
 * Who this tab is at boot, and whether logging in may save it to the browser.
 * The URL beats the browser's stored identity, as before. With neither, a tab
 * that was given a temporary identity is still that identity after a reload:
 * it logs in under that name again and keeps it to this tab (sessionStorage),
 * rather than minting a new reader whose HUD and drafts start empty.
 */
export function bootIdentity({ urlName, storedName, temporaryName }) {
  if (urlName) return { name: urlName, temporary: false, fromUrl: true }
  if (storedName) return { name: storedName, temporary: false, fromUrl: false }
  if (temporaryName) return { name: temporaryName, temporary: true, fromUrl: false }
  return null
}

export function shouldUseRequestedIdentity({ needsIdentity, id, name }) {
  return !!needsIdentity && !id && !isUsableIdentityName(name)
}

export function shouldAutoAssignTemporaryIdentity({ identityResolved, needsIdentity, id, name }) {
  return !!identityResolved && !!needsIdentity && !id && !isUsableIdentityName(name)
}

const TEMPORARY_NAMES = [
  'big-bird',
  'cookie',
  'grover',
  'oscar',
  'snuffy',
  'abby',
  'bert',
  'ernie',
  'count',
]

/** Whether `name` is one `temporaryIdentityName` makes up for a visitor. */
export function isTemporaryIdentityName(name) {
  return TEMPORARY_NAMES.some(base => String(name).startsWith(`${base}-`) && /^[a-z0-9]{1,4}$/.test(String(name).slice(base.length + 1)))
}

export function temporaryIdentityName() {
  const base = TEMPORARY_NAMES[Math.floor(Math.random() * TEMPORARY_NAMES.length)]
  return `${base}-${Math.random().toString(36).slice(2, 6)}`
}
