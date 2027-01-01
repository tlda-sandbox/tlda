/**
 * User preferences — configurable defaults for things that have no other UI.
 *
 * NOT for settings that already have direct-manipulation controls
 * (zone width slider, warm mode button, layout toggles, etc.)
 *
 * Backed by server-side fleet_prefs table (per fleet user ID).
 * Local cache makes getPref() synchronous; loadPrefs() populates it async.
 */

import type { CurveHandles } from './curveEditor.ts'
import { DEFAULT_CURVE } from './curveEditor.ts'
import {
  DEFAULT_TOUCH_RESIZE_BREAKOUT_PX,
  DEFAULT_TOUCH_RESIZE_CURVE,
  DEFAULT_TOUCH_RESIZE_RELOCK_PX,
  clampTouchResizeBreakoutPx,
  clampTouchResizeRelockPx,
} from './wm/gesture-policy.ts'
import {
  DEFAULT_READABILITY_PROFILES,
  GLOBAL_READABILITY_PROFILE_KEY,
  isChatLook,
  migrateReadabilityProfiles,
  type ChatLook,
  type FocusSalience,
  type ReadabilityProfiles,
} from './readabilityDefaults.ts'
import { isPhoneScreen } from './phoneViewport.ts'
import { fleetDurable, fleetEphemeral, getDeviceId } from './fleet/fleet-data.mjs'
import { log } from './logger.ts'
import { PREF_ENTRY_DEPTH, prefChanges } from '../shared/pref-changes.mjs'
import type { FleetNudgeGridGuide } from './shapes/fleet-nudge-grid'

export const DEFAULT_RADIO_SUBTITLE_DWELL_SEC = 15
export const MIN_RADIO_SUBTITLE_DWELL_SEC = 3
export const MAX_RADIO_SUBTITLE_DWELL_SEC = 120

export function normalizeRadioSubtitleDwellSec(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return DEFAULT_RADIO_SUBTITLE_DWELL_SEC
  return Math.min(MAX_RADIO_SUBTITLE_DWELL_SEC, Math.max(MIN_RADIO_SUBTITLE_DWELL_SEC, parsed))
}

export function normalizeTouchResizeBreakoutPx(value: unknown): number {
  return clampTouchResizeBreakoutPx(value)
}

export function normalizeTouchResizeRelockPx(value: unknown): number {
  return clampTouchResizeRelockPx(value)
}

export function normalizeTouchResizeAxisCurve(value: unknown): CurveHandles {
  const raw = value as Partial<CurveHandles> | null | undefined
  const okPoint = (pt: unknown): pt is { x: number; y: number } => (
    !!pt && typeof pt === 'object'
    && Number.isFinite((pt as { x?: unknown }).x)
    && Number.isFinite((pt as { y?: unknown }).y)
  )
  if (!raw || !okPoint(raw.h1) || !okPoint(raw.h2)) {
    return {
      h1: { ...DEFAULT_TOUCH_RESIZE_CURVE.h1 },
      h2: { ...DEFAULT_TOUCH_RESIZE_CURVE.h2 },
    }
  }
  return {
    h1: {
      x: Math.max(0.05, Math.min(0.95, raw.h1.x)),
      y: Math.max(0, Math.min(1, raw.h1.y)),
    },
    h2: {
      x: Math.max(0.05, Math.min(0.95, raw.h2.x)),
      y: Math.max(0, Math.min(1, raw.h2.y)),
    },
  }
}

const DEFAULTS = {
  // How the Edits column shows a change: the new text with what is new marked, or what went crossed out in it too.
  'edits-marks': 'highlight' as 'highlight' | 'cross-out',
  'voice-note-color': 'yellow' as string,
  'response-curve': DEFAULT_CURVE as CurveHandles,
  // 2-finger touch panel resize per-axis sticky hysteresis:
  // curve = elastic pull response on [0, breakout] before breaking into 1:1;
  // breakout-px = screen-px spread required to break a locked axis free;
  // relock-px = quiet perpendicular spread required to re-lock a free axis.
  'touch-resize-axis-curve': DEFAULT_TOUCH_RESIZE_CURVE as CurveHandles,
  'touch-resize-breakout-px': DEFAULT_TOUCH_RESIZE_BREAKOUT_PX as number,
  'touch-resize-relock-px': DEFAULT_TOUCH_RESIZE_RELOCK_PX as number,
  'known-devices': {} as Record<string, { lastSeen: string }>,
  'device-names': {} as Record<string, string>,
  // Where you were reading in each document, as a distance in page units from
  // the document's top edge. Per person, because a reading position is one
  // reader's place and not a property of the document. Here rather than in its
  // own table because opening a document must not wait on a round trip: prefs
  // are already in memory by then, and a camera that arrives and then corrects
  // itself is two jumps. See src/readingPosition.ts.
  'reading-positions': {} as Record<string, number>,
  'deck-display-depths': {} as Record<string, import('./deck-display-depth').DeckDepthChoice>,
  // Quarto/Reveal speaker notes (`::: {.notes}` -> `<aside class="notes">`). Pure boolean
  // toggle controlled from the deck toolbar.
  'deck-speaker-notes': false as boolean,
  // What steps a step cue for this viewer, one choice per format. Slides step
  // on a click; a chapter's own sequence script steps on hover. Each rendered
  // page gets its format's value as data-cue-trigger on <html>
  // (src/iframeCueTrigger.ts).
  'cue-trigger-slides': 'click' as 'click' | 'hover',
  'cue-trigger-chapters': 'hover' as 'click' | 'hover',
  // Default OFF: voice is opt-in, so a fresh/anonymous client (incl.
  // automated/Playwright tabs) never opens the paid Deepgram path on defaults —
  // that default was the source of the Deepgram cost. The user selects a backend
  // in Preferences; until then voice is silent. There is NO fallback: a selected
  // backend that's unreachable goes quiet, it never switches.
  'voice-backend': '' as string,
  'voice-toggle-key': 'ShiftRight' as string,
  'voice-hud-meter': 'background' as string,
  // Where recording voice state shows: anchored to the active chat composer
  // with the HUD only as fallback ('composer', default), or always the floating
  // #voice-hud ('hud'). Read by src/voice.mjs (normalizeVoiceIndicatorMode) and
  // src/shapes/FleetChatShape.tsx (useVoiceComposerIndicator).
  'voice-indicator-mode': 'composer' as 'hud' | 'composer',
  'voice-submit-words': 'send, send it, sent' as string,
  'source-editor-voice-target': false as boolean,
  'voice-pcm-backlog-mb': 64 as number,
  // Holding the pen still for a second opens a circle of tools (eraser,
  // highlighter, Browse, pen). Default on; off removes the circle entirely.
  'pen-tool-wheel': true as boolean,
  // Radio subtitle popup cards: opt-in by default.
  'radio-subtitles-enabled': false as boolean,
  'radio-subtitle-dwell-sec': DEFAULT_RADIO_SUBTITLE_DWELL_SEC as number,
  // Browser/OS web notifications: opt-in by default.
  'web-notifications-enabled': false as boolean,
  // Voice→Deepgram conservation feel (sent to the bridge on connect). Idle cutoff
  // = ms of no speech before the upstream session is torn down (stays warm across
  // a thinking pause, closes an abandoned one). Pre-roll = ms of audio buffered
  // while paused so resume never clips the first words. Resume RMS = energy a
  // frame must exceed to count as speech (vs a silent-but-live mic) and reconnect.
  'voice-idle-cutoff-ms': 30000 as number,
  'voice-preroll-ms': 300 as number,
  'voice-resume-rms': 250 as number,
  // Deepgram recognition window (applied via the bridge's voiceParams hook).
  // endpointing = ms of silence before Deepgram finalizes an utterance;
  // utterance_end_ms = ms before it emits UtteranceEnd. Raise both if Deepgram
  // keeps cutting off the tail of a sentence.
  'voice-endpointing': 300 as number,
  'voice-utterance-end-ms': 1000 as number,
  // Enter waits for the dictated tail to finalize before it sends, so the message
  // carries Deepgram's revision rather than the provisional interim that was on
  // screen. These two bound that wait; neither is a pacing knob.
  // carry-backstop = the bridge's own forward-release of a carried epoch.
  // finalize-wait = how long Enter holds before sending what he has anyway. It sits
  // above the bridge's backstop on purpose, so the bridge releases first and this is
  // a last resort. Enter ALWAYS sends when it elapses — it never swallows a send.
  'voice-carry-backstop-ms': 800 as number,
  'voice-finalize-wait-ms': 1500 as number,
  'readability-profiles': DEFAULT_READABILITY_PROFILES as ReadabilityProfiles,
  'fleet-agents-view': { sort: 'active', asc: false } as import('./shapes/fleet-agent-panel-order').AgentPanelView,
  // Default Agents panel scope when inside a project: filter to the current
  // project by default so collaborators see who is working with them here;
  // power users can switch to 'all' for the whole fleet.
  'fleet-agents-default-scope': 'project' as 'project' | 'all',
  // The Agents panel filter a person set or cleared themselves. Null until they
  // do; from then on it seeds the panel on every mount, so a cleared filter
  // stays cleared across reloads and document switches.
  'fleet-agents-filter': null as import('./shapes/agent-panel-filter').AgentPanelFilter | null,
  // Compact starts with tools visible. Roomy folds work until a mode is chosen.
  'fleet-chat-default-mode': 'dm' as 'dm-chat' | 'dm-quiet' | 'dm' | 'agent',
  'compare-context-lines': 10,
  // Reversible opt-in Product design trial for Conversational TLDA (#12616411).
  // Strictly false by default so production behavior stays completely untouched.
  'conversational-tlda-trial': false as boolean,
  // Top-left unread-sender rail visibility in chat panels: 'single' shows only on
  // single-chat / phone layouts; 'all' shows on every owned chat with cross-panel
  // deduplicated unread senders; 'off' disables the rail and skips its server subscription.
  'fleet-unread-rail-mode': 'single' as 'single' | 'all' | 'off',
  'fleet-maximized-size': null as { w: number; h: number } | null,
  // The snap lines a layout made permanent, per project + person + device. Here
  // rather than in the room because a layout is one person's on one device, and
  // here rather than recomputed because a layout is placed once and does not
  // reflow — the lines have to describe the box it actually made. Written by
  // createFleetLayout, read by the panel nudge. See shapes/fleet-permanent-guide-store.ts.
  'layout-permanent-guides': {} as Record<string, FleetNudgeGridGuide[]>,
  'fleet-layout-slots': {} as Record<string, import('./shapes/fleet-layout-slots').LayoutSlots>,
  // Per-tool fold heights for monitoring/tool-call content (lines). 0 = never fold.
  // Communication (messages, images) is never folded and has no pref here.
  'fold-bash-lines': 10 as number,
  'fold-write-lines': 10 as number,
  'fold-md-lines': 0 as number,
  'fold-diff-lines': 0 as number,
  // Agents' thinking rows, folded like everything else that folds.
  'fold-reasoning-lines': 3 as number,
  'activity-auto-fold-seconds': 0 as number,
  // The thread card's range view, in messages. Two or three is enough, and the
  // unit is a thing -- a row, whether it's a message or an activity entry. Not
  // lines: the card shows a range, and a line count would cut a message in half
  // to hit it.
  'thread-front-messages': 3 as number,
  'thread-tail-messages': 2 as number,
  'semantic-operation-page-size': 40 as number,
  // Document panel hover trigger width. This is the same value the old ToC
  // bottom thumb adjusted. It should be as visible as possible, so the default
  // is the widest the zone goes, which is the panel itself (ZONE_WIDTH_MAX in
  // TocTab.tsx). This is THE default: getPref falls back to it, so a constant
  // raised in TocTab alone would never have reached anyone. Must agree with
  // ZONE_WIDTH_DEFAULT in panels/TocTab.tsx, which carries the decision and the
  // reasons for it. This is the value a reader actually gets, since getPref
  // never reports a pref unset.
  'toc-hover-zone-width': 50 as number,
  // The labelled TOC controls remain the discoverable default. Compact mode
  // keeps the same controls and actions, but presents their glyphs in one row.
  'toc-controls-compact': false as boolean,
  // Open the document panel from the explicit ToC button by default. Desktop
  // readers who prefer the former always-present hover strip can opt back into
  // it; phone, touch, and slides surfaces remain button-driven regardless.
  'toc-button-mode': true as boolean,
  // Provenance/cascade surfacing mode. off = no surfacing (also hides the ribbon
  // hover tooltip). hover = ephemeral tooltip; panel = docked side panel; inline =
  // click-to-pin card. Default off for a quieter reading surface.
  'provenance-display-mode': 'off' as string,
  // Todd's optional automatic turn-end introspection poke. Read live over
  // /api/fleet/prefs. Default off: the routine automatic watchdog is task-kick
  // for genuinely idle active tasks; this poke is available manually unless
  // explicitly enabled here.
  'todd-self-check-auto-enabled': false as boolean,
  'todd-self-check-countdown-sec': 30 as number,
  'bot-self-check-enabled': {} as Record<string, boolean>,
  'bot-self-check-countdown-sec': {} as Record<string, number>,
  // Source editor writes are checkpoints, not a stream — see AGENTS.md
  // "Project as world". A write commits when you click out or leave insert
  // mode; this is the third boundary, for when you stop without doing either.
  // Seconds of no typing before the editor commits on its own.
  'source-write-idle-sec': 4 as number,
  // Whether the source editor and the rendered document follow each other.
  // follow = each follows the other's scrolling (never while you type, never
  // on a rebuild); off = nothing moves on its own, and the editor names where
  // the document is when the two drift apart, with a click to rejoin. Off by
  // default: off behaves as elastic did. A stored 'elastic' from before is
  // read as off (loadPrefs).
  'source-editor-motion': 'off' as 'follow' | 'off',
  // What sends the editor's text to the app for a build: a typing pause (and
  // leaving the editor), leaving the editor only, or Cmd-S / the status click.
  'source-save-trigger': 'pause' as 'pause' | 'leave' | 'manual',
  // Where Cmd-click on a rendered passage opens its source. Default 'browser'
  // opens (or places) the in-browser source editor so collaborators don't need
  // local texsync; Cmd-Shift-click always picks the other one.
  'source-click-target': 'browser' as 'browser-visible' | 'browser' | 'local',
  // Preferences panel disclosure state. Kept server-backed so touch-only
  // devices don't need localStorage access to recover usable panel space.
  'prefs-open-sections': ['appearance'] as string[],
}

export type PrefKey = keyof typeof DEFAULTS

export const VOICE_BACKEND_DEVICE_STORAGE_KEY = 'tlda:device-pref:voice-backend'

function hasLocalVoiceBackendStorage(): boolean {
  try {
    return typeof localStorage !== 'undefined'
      && typeof localStorage?.getItem === 'function'
      && typeof localStorage?.setItem === 'function'
  } catch {
    // Accessing localStorage can throw in restricted browser contexts.
    return false
  }
}

function readLocalVoiceBackend(): string | null {
  if (!hasLocalVoiceBackendStorage()) return null
  try {
    return localStorage.getItem(VOICE_BACKEND_DEVICE_STORAGE_KEY)
  } catch {
    // Storage reads can fail in restricted browser contexts; treat as unset.
    return null
  }
}

function writeLocalVoiceBackend(value: string): void {
  if (!hasLocalVoiceBackendStorage()) return
  try {
    localStorage.setItem(VOICE_BACKEND_DEVICE_STORAGE_KEY, value)
  } catch {
    // Storage writes can fail under quota or private-mode restrictions; _cache keeps the session value.
  }
}

const _cache: Partial<typeof DEFAULTS> = {}
const _listeners = new Set<() => void>()
let _userId: string | null = null
let _loadError: string | null = null

let _loadedResolve: (() => void) | null = null
const _loaded = new Promise<void>(r => { _loadedResolve = r })

/** Resolves after the first loadPrefs() completes (or fails). Callers that
 * read prefs at startup should await this to avoid racing against the
 * async fetch — otherwise getPref() returns DEFAULTS even when the user
 * has a saved value. */
export function whenPrefsLoaded(): Promise<void> { return _loaded }

export function parseCsvPref(value: unknown): string[] {
  return String(value || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
}

function _notify() { _listeners.forEach(cb => cb()) }

export function subscribePref(cb: () => void): () => void {
  _listeners.add(cb)
  return () => _listeners.delete(cb)
}

export function getPrefsLoadError(): string | null { return _loadError }

/** The same device choice governs the chat and its unset New chats default. */
export function getChatLook(deviceId = getDeviceId() || 'this-device'): ChatLook {
  const profiles = _cache['readability-profiles'] ?? DEFAULT_READABILITY_PROFILES
  const look = profiles[deviceId]?.chatLook ?? profiles[GLOBAL_READABILITY_PROFILE_KEY]?.chatLook
  return isChatLook(look) ? look : isPhoneScreen() ? 'roomy' : 'compact'
}

/** Capture the Roomy choice at creation, even if this device currently uses Compact. */
export function newChatRoomyFocus(): FocusSalience {
  const mode = _cache['fleet-chat-default-mode']
  if (mode === 'dm' || mode === 'agent') return 'everything'
  return mode === 'dm-chat' ? 'discussion' : 'discussion-thinking'
}

export function getPref<K extends PrefKey>(key: K): (typeof DEFAULTS)[K] {
  if (key === 'fleet-chat-default-mode' && !(key in _cache) && getChatLook() === 'roomy') {
    return 'dm-quiet' as (typeof DEFAULTS)[K]
  }
  if (key === 'voice-backend') {
    if (hasLocalVoiceBackendStorage()) {
      const localVal = readLocalVoiceBackend()
      return (localVal !== null ? localVal : DEFAULTS['voice-backend']) as (typeof DEFAULTS)[K]
    }
    return ('voice-backend' in _cache ? _cache['voice-backend'] : DEFAULTS['voice-backend']) as (typeof DEFAULTS)[K]
  }
  return (key in _cache ? _cache[key] : DEFAULTS[key]) as (typeof DEFAULTS)[K]
}

// Distinguish a local size edit from a profile arriving on reconnect. Record
// only the two sizes that can affect this screen, never the field's draft.
function traceFontSize(source: 'edit' | 'load', next: ReadabilityProfiles) {
  const previous = _cache['readability-profiles']
  if (!previous) return
  const device = getDeviceId()
  const before = previous[device]?.fontSize ?? previous.default?.fontSize
  const after = next[device]?.fontSize ?? next.default?.fontSize
  if (before !== after) log.metric('prefs', 'font size changed', { source, before, after })
}

export function setPref<K extends PrefKey>(key: K, value: (typeof DEFAULTS)[K]) {
  if (key === 'voice-backend') {
    const strVal = String(value ?? '')
    _cache['voice-backend'] = strVal
    writeLocalVoiceBackend(strVal)
    _notify()
    return
  }
  if (key === 'readability-profiles') traceFontSize('edit', value as ReadabilityProfiles)
  const before = getPref(key)
  _cache[key] = value
  _notify()
  if (_userId) savePref(_userId, key, before, value)
}

/** Saves a setting: all of it, or for one with an entry per device or document, only what changed (shared/pref-changes.mjs). */
function savePref(user: string, key: PrefKey, before: unknown, value: unknown) {
  const depth = (PREF_ENTRY_DEPTH as Partial<Record<PrefKey, number>>)[key]
  const changes = depth && prefChanges(before, value, depth)
  if (changes && !changes.length) return
  fleetDurable('prefs-set', { user, key, ...(changes ? { changes } : { value }) })
    .catch((e: Error) => console.warn('[prefs] save failed:', e.message))
}

export function getAllPrefs(): typeof DEFAULTS {
  return {
    ...DEFAULTS, ..._cache,
    'voice-backend': getPref('voice-backend'),
    'fleet-chat-default-mode': getPref('fleet-chat-default-mode'),
  }
}

/** Fetch all prefs for a user and populate the local cache. Call after login. */
export async function loadPrefs(userId: string): Promise<void> {
  _userId = userId
  let loaded = false
  try {
    const data = await fleetEphemeral('prefs-get-all', { user: userId })
    const readability = migrateReadabilityProfiles(data?.['readability-profiles'])
    const { 'voice-backend': serverVoiceBackend, ...restData } = data || {}
    const localVoiceBackend = readLocalVoiceBackend()
    let resolvedVoiceBackend = DEFAULTS['voice-backend']
    if (localVoiceBackend !== null) {
      resolvedVoiceBackend = localVoiceBackend
    } else if (typeof serverVoiceBackend === 'string' && serverVoiceBackend.length > 0) {
      resolvedVoiceBackend = serverVoiceBackend
      writeLocalVoiceBackend(serverVoiceBackend)
    }
    // Elastic and Off were folded into one Off; a stored 'elastic' is
    // rewritten once so it reads as the choice it now is.
    const motionMigrated = restData['source-editor-motion'] === 'elastic'
    if (motionMigrated) restData['source-editor-motion'] = 'off'
    traceFontSize('load', readability.profiles)
    Object.assign(_cache, {
      ...restData,
      'readability-profiles': readability.profiles,
      'voice-backend': resolvedVoiceBackend,
    })
    if (motionMigrated) savePref(userId, 'source-editor-motion', 'elastic', 'off')
    if (readability.migrated) savePref(userId, 'readability-profiles', data['readability-profiles'], readability.profiles)
    _loadError = null
    _notify()
    loaded = true
  } catch (e) {
    _loadError = e instanceof Error ? e.message : String(e)
    _notify()
    console.warn('[prefs] load failed; using defaults until preferences reconnect:', e)
  }
  finally {
    if ((loaded || _loadError) && _loadedResolve) { _loadedResolve(); _loadedResolve = null }
  }
}

/**
 * Keep these prefs in this browser, for a reader with no fleet login to load
 * them from (the Classroom app). Saved values are read into the cache now, and
 * every later change to one of them is written back. Storage that cannot be
 * read or written leaves the in-memory value, as `writeLocalVoiceBackend` does.
 */
export function keepPrefsInBrowser(keys: readonly PrefKey[], storageKey: string): () => void {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || '{}') as Partial<typeof DEFAULTS>
    for (const key of keys) if (key in saved) (_cache as Record<string, unknown>)[key] = saved[key]
    _notify()
  } catch {
    // Unreadable or malformed storage: the defaults stand.
  }
  return subscribePref(() => {
    const kept: Record<string, unknown> = {}
    for (const key of keys) if (key in _cache) kept[key] = _cache[key]
    try { localStorage.setItem(storageKey, JSON.stringify(kept)) } catch { /* the session keeps the value */ }
  })
}

export { DEFAULTS }
