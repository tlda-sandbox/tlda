import { ACTIVE_CONFIG, PAGES_FROM } from '../activeConfig'
import { isTailnetRecoveryEnabled } from './platform'
import { computeSwUrl } from './swPolicy.mjs'

export { computeSwUrl }

export interface SwRegistrationOptions {
  baseUrl?: string
  isProd?: boolean
  force?: boolean
}

export function shouldRegisterOfflineShellSw(options: SwRegistrationOptions = {}): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
  if (!('serviceWorker' in navigator)) return false
  if (!window.isSecureContext) return false
  if (PAGES_FROM === 'files') return false
  const env = (import.meta as { env?: { BASE_URL?: string; PROD?: boolean } }).env
  const baseUrl = options.baseUrl ?? env?.BASE_URL ?? '/'
  if (baseUrl === './' || baseUrl === '.') return false
  const isProd = options.isProd ?? Boolean(env?.PROD)
  if (!isProd && !options.force) return false
  return isTailnetRecoveryEnabled({
    ...ACTIVE_CONFIG,
    pageOrigin: window.location.origin,
  })
}

let registered = false

export function registerOfflineShellSw(options: SwRegistrationOptions = {}): Promise<ServiceWorkerRegistration | null> {
  if (registered || !shouldRegisterOfflineShellSw(options)) {
    return Promise.resolve(null)
  }
  registered = true
  const baseUrl = options.baseUrl ?? import.meta.env.BASE_URL ?? '/'
  const swUrl = computeSwUrl(baseUrl)

  return navigator.serviceWorker
    .register(swUrl, { updateViaCache: 'none' })
    .then(registration => {
      // Check for SW updates cleanly when returning to the foreground.
      const checkUpdate = () => {
        if (document.visibilityState === 'visible') {
          void registration.update().catch(() => {})
        }
      }
      document.addEventListener('visibilitychange', checkUpdate)
      return registration
    })
    .catch(err => {
      registered = false
      console.warn('[tlda-sw] service worker registration failed:', err)
      return null
    })
}
