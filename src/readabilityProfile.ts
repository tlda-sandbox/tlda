import type { CSSProperties } from 'react'
import { getPref, setPref } from './preferences'
import { getDeviceId } from './fleet/fleet-data.mjs'
import {
  CHAT_LOOK_OPTIONS,
  DEFAULT_READABILITY_PROFILE,
  DEFAULT_READABILITY_PROFILES,
  FOCUS_SALIENCE_OPTIONS,
  GLOBAL_READABILITY_PROFILE_KEY,
  focusSilencesTickers,
  isChatLook,
  isFocusSalience,
  type ChatLook,
  type FocusSalience,
  type ReadabilityProfile,
  type ReadabilityProfiles,
} from './readabilityDefaults'
import { isPhoneScreen } from './phoneViewport'

export {
  CHAT_LOOK_OPTIONS,
  DEFAULT_READABILITY_PROFILE,
  DEFAULT_READABILITY_PROFILES,
  FOCUS_SALIENCE_OPTIONS,
  GLOBAL_READABILITY_PROFILE_KEY,
  focusSilencesTickers,
  isFocusSalience,
  type FocusSalience,
  type ReadabilityProfile,
  type ReadabilityProfiles,
}

function clamp(n: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, n))
}

function opacity(value: number, fallback: number, max = 1) {
  return Number.isFinite(Number(value)) ? clamp(Number(value), 0, max) : fallback
}

function currentDeviceId() {
  return getDeviceId() || 'this-device'
}

function normalizeLegacyLayer(
  layer: (Partial<ReadabilityProfile> & { faint?: unknown }) | undefined,
): Partial<ReadabilityProfile> {
  if (!layer) return {}
  if (!('faint' in layer)) return layer
  const { faint, ...rest } = layer
  if (isFocusSalience(rest.focus)) return rest
  if (typeof faint === 'boolean') {
    return { ...rest, focus: faint ? 'discussion-thinking' : 'everything' }
  }
  return rest
}

export function cleanReadabilityProfile(
  value: (Partial<ReadabilityProfile> & { faint?: unknown }) | undefined,
): ReadabilityProfile {
  const base = DEFAULT_READABILITY_PROFILE
  const stored = normalizeLegacyLayer(value)
  const p = { ...base, ...stored }
  const columnAspect = clamp(Number(p.columnAspect) || base.columnAspect, 0.2, 2)
  return {
    fontSize: clamp(Number(p.fontSize) || base.fontSize, 8, 24),
    activityTextScale: clamp(Number(p.activityTextScale) || base.activityTextScale, 0.75, 1.5),
    lineHeight: clamp(Number(p.lineHeight) || base.lineHeight, 1.15, 1.8),
    touchTarget: clamp(Number(p.touchTarget) || base.touchTarget, 24, 64),
    focus: isFocusSalience(p.focus) ? p.focus : base.focus,
    chromeOpacity: opacity(p.chromeOpacity, base.chromeOpacity, 1.5),
    contentOpacity: opacity(p.contentOpacity, base.contentOpacity),
    backgroundOpacity: opacity(p.backgroundOpacity, base.backgroundOpacity),
    layoutHeightFrac: clamp(Number(p.layoutHeightFrac) || base.layoutHeightFrac, 0.1, 1),
    railAspect: clamp(Number(p.railAspect) || base.railAspect, 0.2, 2),
    columnAspect,
    columnMinAspect: Math.min(
      columnAspect,
      clamp(Number(p.columnMinAspect) || base.columnMinAspect, 0.1, 2),
    ),
    marginAspect: clamp(Number(p.marginAspect) || base.marginAspect, 0, 0.4),
    // Not `|| base`: 0 is a meaningful value here — it turns soft snap off.
    nudgeStrength: clamp(Number.isFinite(Number(p.nudgeStrength)) ? Number(p.nudgeStrength) : base.nudgeStrength, 0, 4),
    linkPreview: p.linkPreview === 'hover' || p.linkPreview === 'click' ? p.linkPreview : base.linkPreview,
    fitBeside: typeof p.fitBeside === 'boolean' ? p.fitBeside : base.fitBeside,
    ...(isChatLook(p.chatLook) ? { chatLook: p.chatLook } : {}),
  }
}

/**
 * Resolve a profile by layering:
 *   DEFAULT_READABILITY_PROFILE ← global (`default`) ← per-device override (`[deviceId]`).
 * Passing `GLOBAL_READABILITY_PROFILE_KEY` resolves only the global base.
 */
export function resolveReadabilityProfile(
  profiles: ReadabilityProfiles | undefined,
  deviceId: string = currentDeviceId(),
): ReadabilityProfile {
  const globalProfile = normalizeLegacyLayer(profiles?.[GLOBAL_READABILITY_PROFILE_KEY])
  if (deviceId === GLOBAL_READABILITY_PROFILE_KEY) {
    return cleanReadabilityProfile(globalProfile)
  }
  const deviceOverride = normalizeLegacyLayer(profiles?.[deviceId])
  return cleanReadabilityProfile({ ...globalProfile, ...deviceOverride })
}

/**
 * Pure update for a global readability setting: writes into `default` and
 * removes any shadowing override for that same key on `activeDeviceId` so the
 * change takes effect immediately on the screen the user is looking at.
 */
export function applyGlobalReadabilitySetting<K extends keyof ReadabilityProfile>(
  profiles: ReadabilityProfiles,
  key: K,
  value: ReadabilityProfile[K],
  activeDeviceId?: string,
): ReadabilityProfiles {
  const next: ReadabilityProfiles = {
    ...profiles,
    [GLOBAL_READABILITY_PROFILE_KEY]: {
      ...(profiles[GLOBAL_READABILITY_PROFILE_KEY] ?? {}),
      [key]: value,
    },
  }
  if (activeDeviceId && activeDeviceId !== GLOBAL_READABILITY_PROFILE_KEY && profiles[activeDeviceId]) {
    const deviceNext = { ...profiles[activeDeviceId] }
    delete deviceNext[key]
    // Kept even when empty: taking the device away would also take whatever
    // another window has set for it since this one last read the settings.
    next[activeDeviceId] = deviceNext
  }
  return next
}

/** Pure update for a sparse per-device override. */
export function applyDeviceReadabilityOverride<K extends keyof ReadabilityProfile>(
  profiles: ReadabilityProfiles,
  deviceId: string,
  key: K,
  value: ReadabilityProfile[K],
): ReadabilityProfiles {
  return {
    ...profiles,
    [deviceId]: {
      ...(profiles[deviceId] ?? {}),
      [key]: value,
    },
  }
}

/** Pure reset: removes all per-device overrides so the device inherits global. */
export function removeDeviceReadabilityOverrides(
  profiles: ReadabilityProfiles,
  deviceId: string,
): ReadabilityProfiles {
  if (!deviceId || deviceId === GLOBAL_READABILITY_PROFILE_KEY || !(deviceId in profiles)) return profiles
  const next = { ...profiles }
  delete next[deviceId]
  return next
}

/**
 * How close a fleet panel must be before a soft snap takes it, in screen px.
 * Inside this it goes to the line; outside it nothing happens. The setting is
 * in em so it tracks the device's own text size: 3 CSS px is nothing on a
 * high-DPI tablet, one line of text is the same apparent distance everywhere.
 */
export function getFleetNudgeStrengthPx(deviceId?: string): number {
  const p = getReadabilityProfile(deviceId)
  return p.nudgeStrength * p.fontSize
}

export function getCurrentReadabilityDeviceId(): string {
  return currentDeviceId()
}

export function getReadabilityProfiles(): ReadabilityProfiles {
  return getPref('readability-profiles') as ReadabilityProfiles
}

export function getReadabilityProfile(deviceId: string = currentDeviceId()): ReadabilityProfile {
  return resolveReadabilityProfile(getReadabilityProfiles(), deviceId)
}

/** The look of every chat on this device: the one chosen here, or else what its screen starts on. */
export function getChatLook(deviceId?: string): ChatLook {
  return getReadabilityProfile(deviceId).chatLook ?? (isPhoneScreen() ? 'roomy' : 'compact')
}

export function setGlobalReadabilitySetting<K extends keyof ReadabilityProfile>(
  key: K,
  value: ReadabilityProfile[K],
  activeDeviceId: string = currentDeviceId(),
): void {
  setPref('readability-profiles', applyGlobalReadabilitySetting(getReadabilityProfiles(), key, value, activeDeviceId))
}

export function setDeviceReadabilityOverride<K extends keyof ReadabilityProfile>(
  deviceId: string,
  key: K,
  value: ReadabilityProfile[K],
): void {
  setPref('readability-profiles', applyDeviceReadabilityOverride(getReadabilityProfiles(), deviceId, key, value))
}

export function resetDeviceReadabilityOverrides(deviceId: string): void {
  setPref('readability-profiles', removeDeviceReadabilityOverrides(getReadabilityProfiles(), deviceId))
}

/** `textStep` is how many px larger than Font size this surface is drawn. */
export function readabilityStyleVars(deviceId?: string, textStep = 0): CSSProperties {
  const p = getReadabilityProfile(deviceId)
  const fontSize = p.fontSize + textStep
  const foreground = String(p.contentOpacity)
  const background = String(p.backgroundOpacity)
  return {
    '--fleet-base-font': `${fontSize}px`,
    '--fleet-composer-scale': String(Math.min(1, fontSize / 16)),
    '--fleet-activity-font': `${fontSize * p.activityTextScale}px`,
    '--fleet-line-height': String(p.lineHeight),
    '--fleet-touch-target': `${p.touchTarget}px`,
    '--fleet-chrome-alpha': String(p.chromeOpacity),
    '--fleet-content-alpha': foreground,
    '--fleet-reasoning-alpha': p.focus === 'discussion' ? background : foreground,
    '--fleet-tool-alpha': p.focus === 'everything' ? foreground : background,
  } as CSSProperties
}

/** Font size for composer textareas: inherits the panel body font on desktop,
 *  and keeps a 16px floor on phone so iOS Safari does not auto-zoom on focus. */
export function composerFontSize(isPhone: boolean): string {
  return isPhone
    ? 'max(16px, var(--fleet-font-body, var(--fleet-base-font, 11px)))'
    : 'var(--fleet-font-body, var(--fleet-base-font, 11px))'
}

export function getLayoutReadabilityTokens(
  viewport: { w: number; h: number },
  deviceId: string = currentDeviceId(),
) {
  const p = getReadabilityProfile(deviceId)
  const w = Math.max(1, Number(viewport.w) || 1)
  const h = Math.max(1, Number(viewport.h) || 1)
  const totalH = Math.round(h * p.layoutHeightFrac)
  return {
    gap: Math.round(Math.max(8, p.touchTarget * 0.35)),
    leftW: Math.round(clamp(totalH * p.railAspect, 160, w)),
    columnW: Math.round(clamp(totalH * p.columnAspect, 1, w)),
    columnMinW: Math.round(clamp(totalH * p.columnMinAspect, 1, w)),
    marginGap: Math.round(clamp(totalH * p.marginAspect, 0, Math.max(0, w * 0.25))),
    totalH,
  }
}
