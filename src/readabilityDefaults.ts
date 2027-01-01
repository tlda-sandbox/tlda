export const GLOBAL_READABILITY_PROFILE_KEY = 'default'

export type FocusSalience = 'everything' | 'discussion-thinking' | 'discussion'

export const FOCUS_SALIENCE_OPTIONS: ReadonlyArray<{ value: FocusSalience; label: string }> = [
  { value: 'everything', label: 'Everything' },
  { value: 'discussion-thinking', label: 'Discussion + thinking' },
  { value: 'discussion', label: 'Discussion' },
]

export function isFocusSalience(value: unknown): value is FocusSalience {
  return value === 'everything' || value === 'discussion-thinking' || value === 'discussion'
}

export function focusSilencesTickers(focus: FocusSalience): boolean {
  return focus !== 'everything'
}

/** How every chat on a device is drawn. It changes nothing you can do in one. */
export type ChatLook = 'compact' | 'roomy'

export const CHAT_LOOK_OPTIONS: ReadonlyArray<{ value: ChatLook; label: string }> = [
  { value: 'compact', label: 'Compact' },
  { value: 'roomy', label: 'Roomy' },
]

export function isChatLook(value: unknown): value is ChatLook {
  return value === 'compact' || value === 'roomy'
}

export type ReadabilityProfile = {
  fontSize: number
  activityTextScale: number
  lineHeight: number
  touchTarget: number
  /** Visual salience tier for fleet chat activity and live status tickers. */
  focus: FocusSalience
  chromeOpacity: number
  contentOpacity: number
  backgroundOpacity: number
  layoutHeightFrac: number
  railAspect: number
  columnAspect: number
  columnMinAspect: number
  marginAspect: number
  /** Soft-snap pull between fleet panels, in em of the profile's font size. */
  nudgeStrength: number
  /** What opens a link's preview from the eye before it: clicking it, or resting on it. */
  linkPreview: 'click' | 'hover'
  /** Whether opening a column beside the paper zooms out until the words of both show. */
  fitBeside: boolean
  /** Unset until chosen, when a phone draws Roomy and everything else Compact. */
  chatLook?: ChatLook
}

export type ReadabilityProfiles = Record<string, Partial<ReadabilityProfile>>

/**
 * Move the retired per-device chat width preference into the canonical column
 * preference. This is a stored-data migration; runtime profile reads do not
 * interpret the retired key.
 */
export function migrateReadabilityProfiles(value: unknown): {
  profiles: ReadabilityProfiles
  migrated: boolean
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { profiles: {}, migrated: false }
  }

  let migrated = false
  const profiles = Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([deviceId, profile]) => {
      if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return [deviceId, profile]
      const next = { ...(profile as Record<string, unknown>) }
      if (!Object.prototype.hasOwnProperty.call(next, 'columnAspect') && 'chatAspect' in next) {
        next.columnAspect = next.chatAspect
        migrated = true
      }
      if ('chatAspect' in next) {
        delete next.chatAspect
        migrated = true
      }
      if (!Object.prototype.hasOwnProperty.call(next, 'focus') && typeof next.faint === 'boolean') {
        next.focus = next.faint ? 'discussion-thinking' : 'everything'
        migrated = true
      }
      if ('faint' in next) {
        delete next.faint
        migrated = true
      }
      return [deviceId, next]
    }),
  ) as ReadabilityProfiles

  return { profiles, migrated }
}

export const DEFAULT_READABILITY_PROFILE: ReadabilityProfile = {
  // 14 is the standard size, and where a conventional value exists it wins
  // over anyone's personal one.
  fontSize: 14,
  activityTextScale: 1,
  lineHeight: 1.5,
  touchTarget: 28,
  focus: 'everything',
  chromeOpacity: 1,
  contentOpacity: 0.8,
  backgroundOpacity: 0.25,
  layoutHeightFrac: 0.7,
  // Column widths are a fraction of the layout's height, which is deliberate -- you pan
  // across, not up and down, so height is the fixed dimension. These aspects are what
  // decides how much of the screen is left for the document, and they were set too
  // wide: the layout occupies a rail plus columns and gaps at 1:1 screen px, so at
  // 0.54/0.66 a 13" Air M2 was left 287px for the page and rendered it at 36% of its
  // width, against 61% on a larger screen. The document is the point, so the aspects
  // give it back the difference.
  //
  // columnAspect comes from settings that work well in daily use on a laptop: 70%
  // height and an aspect of 0.8. The old default was too narrow. The other three here
  // already match.
  railAspect: 0.40,
  columnAspect: 0.80,
  columnMinAspect: 0.25,
  marginAspect: 0.06,
  nudgeStrength: 1,
  // Settings choose between hovering and clicking the eye. Click by default.
  linkPreview: 'click',
  fitBeside: true,
}

export const DEFAULT_READABILITY_PROFILES: ReadabilityProfiles = {}
