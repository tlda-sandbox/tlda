export type TailscalePlatform = 'ios' | 'macos' | 'android' | 'other'

export const TAILSCALE_PLATFORM_STORAGE_KEY = 'tlda:device-pref:tailscale-platform-override'

export const TAILSCALE_PLATFORM_OPTIONS: ReadonlyArray<{ value: TailscalePlatform; label: string }> = [
  { value: 'ios', label: 'iPhone / iPad' },
  { value: 'macos', label: 'macOS' },
  { value: 'android', label: 'Android' },
  { value: 'other', label: 'Other' },
]

export const ANDROID_TAILSCALE_URL = 'tailscale://navigate'
export const ANDROID_CHROME_INTENT_URL =
  'intent://navigate#Intent;scheme=tailscale;package=com.tailscale.ipn;end'

export const APPLE_SHORTCUT_NAME = 'Connect TLDA'

export const TAILSCALE_DOCS = {
  iosVpnOnDemand: 'https://tailscale.com/docs/features/client/ios-vpn-on-demand',
  macIosShortcuts: 'https://tailscale.com/docs/features/mac-ios-shortcuts',
  appleRunShortcutUrl: 'https://support.apple.com/guide/shortcuts/run-a-shortcut-from-a-url-apd624386f42/ios',
  androidManifest: 'https://github.com/tailscale/tailscale-android/blob/main/android/src/main/AndroidManifest.xml',
  chromeIntents: 'https://developer.chrome.com/docs/android/intents',
} as const

export interface PlatformDetectionInput {
  userAgent?: string
  platform?: string
  maxTouchPoints?: number
}

export function isTailscalePlatform(value: unknown): value is TailscalePlatform {
  return value === 'ios' || value === 'macos' || value === 'android' || value === 'other'
}

export function detectTailscalePlatform(input?: PlatformDetectionInput): TailscalePlatform {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined
  const ua = String(input?.userAgent ?? nav?.userAgent ?? '')
  const platform = String(input?.platform ?? nav?.platform ?? '')
  const maxTouchPoints = Number(input?.maxTouchPoints ?? nav?.maxTouchPoints ?? 0)

  if (/Android/i.test(ua)) return 'android'
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios'
  // iPadOS Safari reports Macintosh / MacIntel with multi-touch support.
  if ((/MacIntel/i.test(platform) || /Macintosh/i.test(ua)) && maxTouchPoints > 1) return 'ios'
  if (/Mac/i.test(platform) || /Macintosh|Mac OS X/i.test(ua)) return 'macos'
  return 'other'
}

export function isAndroidChrome(userAgent?: string): boolean {
  const ua = String(userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : ''))
  return /Android/i.test(ua) && /Chrome\//i.test(ua) && !/EdgA\/|OPR\/|SamsungBrowser\//i.test(ua)
}

export function buildAppleShortcutUrl(shortcutName = APPLE_SHORTCUT_NAME): string {
  return `shortcuts://run-shortcut?name=${encodeURIComponent(shortcutName)}`
}

export function isTailnetHost(hostname: string | null | undefined): boolean {
  if (typeof hostname !== 'string') return false
  const clean = hostname.trim().toLowerCase().replace(/\.$/, '')
  if (!clean || clean.includes('/') || /\s/.test(clean)) return false
  if (!clean.endsWith('.ts.net')) return false
  const labels = clean.split('.')
  // Require at least <machine>.<tailnet>.ts.net (4 labels) or <tailnet>.ts.net (3 labels) with non-empty labels.
  if (labels.length < 3) return false
  return labels.every(label => label.length > 0 && /^[a-z0-9-]+$/.test(label))
}

function parseOriginAndHost(candidate: string | null | undefined, baseOrigin?: string): { origin: string; hostname: string } | null {
  if (typeof candidate !== 'string') return null
  const trimmed = candidate.trim()
  if (!trimmed) return null
  try {
    const parsed = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
      ? new URL(trimmed)
      : trimmed.startsWith('/') && baseOrigin
        ? new URL(trimmed, baseOrigin)
        : new URL(`https://${trimmed}`)
    return {
      origin: parsed.origin,
      hostname: parsed.hostname.toLowerCase(),
    }
  } catch {
    return null
  }
}

export function extractTailnetHost(
  candidates: ReadonlyArray<string | null | undefined>,
  baseOrigin?: string,
): string | null {
  for (const candidate of candidates) {
    const parsed = parseOriginAndHost(candidate, baseOrigin)
    if (parsed && isTailnetHost(parsed.hostname)) return parsed.hostname
  }
  return null
}

export interface TailnetBackendConfig {
  appAddress?: { primary: string; origin: string }
  pages?: 'store' | 'files' | string
  database?: { http?: string | null; ws?: string | null } | null
  store?: { http?: string | null; ws?: string | null } | null
  pageOrigin?: string | null
}

export interface ResolvedTailnetBackend {
  enabled: boolean
  backendOrigin: string | null
  tailnetHost: string | null
  reason: 'tailnet' | 'file-mode' | 'non-tailnet' | 'missing-origin'
}

/**
 * Scope Tailscale-specific recovery to tailnet-dependent backends (`.ts.net`)
 * without making public file-mode classroom readers require Tailscale.
 */
export function resolveTailnetBackend(config: TailnetBackendConfig | null | undefined): ResolvedTailnetBackend {
  if (!config) {
    return { enabled: false, backendOrigin: null, tailnetHost: null, reason: 'missing-origin' }
  }
  if (config.pages === 'files') {
    return { enabled: false, backendOrigin: null, tailnetHost: null, reason: 'file-mode' }
  }

  const baseOrigin = config.pageOrigin || (typeof window !== 'undefined' ? window.location.origin : undefined)
  const candidates = [config.database?.http, config.store?.http, config.pageOrigin]

  let firstOrigin: string | null = null
  for (const candidate of candidates) {
    const parsed = parseOriginAndHost(candidate, baseOrigin)
    if (!parsed) continue
    if (!firstOrigin) firstOrigin = parsed.origin
    const alias = config.appAddress
    const primary = alias && parsed.origin === alias.origin ? parseOriginAndHost(alias.primary) : null
    if (isTailnetHost(parsed.hostname) || (primary && isTailnetHost(primary.hostname))) {
      return {
        enabled: true,
        backendOrigin: parsed.origin,
        tailnetHost: primary?.hostname ?? parsed.hostname,
        reason: 'tailnet',
      }
    }
  }

  return {
    enabled: false,
    backendOrigin: firstOrigin,
    tailnetHost: null,
    reason: firstOrigin ? 'non-tailnet' : 'missing-origin',
  }
}

export function isTailnetRecoveryEnabled(config: TailnetBackendConfig | null | undefined): boolean {
  return resolveTailnetBackend(config).enabled
}

// --- Device-local platform override (synced across recovery surface and Preferences) ---

interface SimpleStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

const platformOverrideListeners = new Set<() => void>()

function defaultStorage(): SimpleStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function getTailscalePlatformOverride(storage: SimpleStorage | null = defaultStorage()): TailscalePlatform | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(TAILSCALE_PLATFORM_STORAGE_KEY)
    return isTailscalePlatform(raw) ? raw : null
  } catch {
    return null
  }
}

export function setTailscalePlatformOverride(
  platform: TailscalePlatform | null,
  storage: SimpleStorage | null = defaultStorage(),
): void {
  if (storage) {
    try {
      if (platform && isTailscalePlatform(platform)) {
        storage.setItem(TAILSCALE_PLATFORM_STORAGE_KEY, platform)
      } else {
        storage.removeItem(TAILSCALE_PLATFORM_STORAGE_KEY)
      }
    } catch {
      /* Storage may be unavailable in private browsing. */
    }
  }
  for (const listener of platformOverrideListeners) listener()
}

export function subscribeTailscalePlatformOverride(listener: () => void): () => void {
  platformOverrideListeners.add(listener)
  return () => { platformOverrideListeners.delete(listener) }
}

export function resolveEffectivePlatform(
  detected: TailscalePlatform = detectTailscalePlatform(),
  override: TailscalePlatform | null = getTailscalePlatformOverride(),
): TailscalePlatform {
  return override ?? detected
}
