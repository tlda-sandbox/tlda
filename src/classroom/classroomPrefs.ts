import type { PrefKey } from '../preferences'

/**
 * The reader settings Classroom offers (ClassroomSettings) and keeps in the
 * browser: each is read by something in Classroom — the page's step cues, and
 * the book panel's table of contents.
 */
export const CLASSROOM_PREF_KEYS = [
  'cue-trigger-slides', 'cue-trigger-chapters', 'toc-button-mode', 'toc-controls-compact', 'toc-hover-zone-width',
  'pen-tool-wheel', 'readability-profiles',
] as const satisfies readonly PrefKey[]
export const CLASSROOM_PREFS_STORAGE_KEY = 'tlda-classroom-prefs'
