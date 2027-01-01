import { useState, useCallback, useContext, useEffect, useId, useRef, type ReactNode } from 'react'
import { EditorContext } from 'tldraw'
import { ProjectContext } from '../PanelContext'
import { log } from '../logger'
import {
  MAX_RADIO_SUBTITLE_DWELL_SEC,
  MIN_RADIO_SUBTITLE_DWELL_SEC,
  getPref,
  getPrefsLoadError,
  normalizeRadioSubtitleDwellSec,
  normalizeTouchResizeAxisCurve,
  normalizeTouchResizeBreakoutPx,
  normalizeTouchResizeRelockPx,
  setPref,
  subscribePref,
} from '../preferences'
import {
  DEFAULT_TOUCH_RESIZE_BREAKOUT_PX,
  DEFAULT_TOUCH_RESIZE_CURVE,
  DEFAULT_TOUCH_RESIZE_RELOCK_PX,
  MAX_TOUCH_RESIZE_BREAKOUT_PX,
  MAX_TOUCH_RESIZE_RELOCK_PX,
  MIN_TOUCH_RESIZE_BREAKOUT_PX,
  MIN_TOUCH_RESIZE_RELOCK_PX,
} from '../wm/gesture-policy'
import { downloadEmergencyDump } from '../emergencyDump'
import { NOTE_COLORS } from '../shapes/MathNoteShape'
import { CurveEditor } from '../components/CurveEditor'
import {
  VimModeToggle,
  ZoneWidthThumbControl,
} from './TocTab'
import { useFleetAgentsSelection, useFleetChatAgents, useFleetIdentity } from '../fleet-data-adapter'
// @ts-ignore — vanilla JS module
import { getDeviceId, subscribe as subscribeFleet } from '../fleet/fleet-data.mjs'
import { VoiceMicrophonePicker } from './VoiceMicrophonePicker'
import { createVoiceBackendProbe, type VoiceBackendOption } from '../voiceBackendProbe'
import { agentDisplayLabel } from '../shapes/fleet-utils'
import { normalizeUnreadRailVisibilityMode } from '../shapes/fleet-unread-agent-rail'
// @ts-ignore - vanilla JS module
import { runtimeStatusName } from '../../shared/fleet-runtime-status.mjs'
import {
  THEME_FAMILIES,
  applyThemeClass,
  getStoredFamily,
  getStoredScheme,
  setStoredFamily,
  setStoredScheme,
  subscribeFleetTheme,
  SCHEME_OPTIONS,
  type ColorScheme,
  type ThemeFamily,
} from '../hooks/useFleetTheme'
import {
  FOCUS_SALIENCE_OPTIONS,
  GLOBAL_READABILITY_PROFILE_KEY,
  getCurrentReadabilityDeviceId,
  getReadabilityProfiles,
  readabilityStyleVars,
  resetDeviceReadabilityOverrides,
  resolveReadabilityProfile,
  getChatLook,
  CHAT_LOOK_OPTIONS,
  setDeviceReadabilityOverride,
  setGlobalReadabilitySetting,
  type ReadabilityProfile,
} from '../readabilityProfile'
import { TailscaleSetupGuide } from '../tailscale/TailscaleSetupGuide'
import { resolveTailnetBackend } from '../tailscale/platform'
import { ACTIVE_CONFIG } from '../activeConfig'
import {
  applyConversationalModeSetting,
  isConversationalTrialEnabled,
  subscribeConversationalTrial,
} from '../fleet/conversationalMode'
import '../DocumentPanel.css'

type DeviceRecord = { lastSeen: string }

const COLOR_OPTIONS = Object.keys(NOTE_COLORS)

const FOCUS_OPACITIES = [
  { key: 'contentOpacity', label: 'Foreground opacity', id: 'prefs-content-opacity' },
  { key: 'backgroundOpacity', label: 'Background opacity', id: 'prefs-background-opacity' },
] as const

const CHAT_MODE_OPTIONS: ReadonlyArray<{ value: 'dm' | 'dm-quiet' | 'dm-chat' | 'agent'; label: string }> = [
  { value: 'dm', label: 'DM (with tools)' },
  { value: 'dm-quiet', label: 'DM (tools hidden)' },
  { value: 'dm-chat', label: 'Chat only' },
  { value: 'agent', label: 'All activity' },
]

type PrefsSectionId = 'account' | 'appearance' | 'chat-activity' | 'document-editor' | 'voice' | 'devices-system'
const PREFS_SEARCH_TEXT: Record<PrefsSectionId, string> = {
  account: 'account user identity switch classroom device transfer',
  appearance: 'appearance chats compact roomy theme colour color scheme dark light system one fog warm power company text font size content foreground background opacity focus salience discussion thinking quiet',
  'chat-activity': 'chat activity workspace agents project all default dm quiet tools only conversational working index unread sender rail badge single chat off compare context lines per tap activity text size auto-fold live activity step cues slides chapters hover click subtitles radio dwell browser notifications',
  'document-editor': 'document editor link previews eye hover click panel toc button table of contents compact vim follow build save cmd click local texsync',
  voice: 'voice microphone audio input system default bluetooth backend off browser deepgram suppress computer audio playback tv tts echo cancellation collaborators livekit recording toggle shortcut right shift f18 submit phrases dictation destination editor note color',
  'devices-system': 'devices system rename per device overrides global zoom out fit column beside paper history edits panel layout height rail column preferred minimum margin aspect snap strength nudge touch resize stickiness single axis elastic breakout relock re-lock edge zone response curve bots self check countdown tailscale vpn on demand magicdns automatic shortcut android ios iphone ipad macos server connection recovery',
}
const ADVANCED_SEARCH_TEXT = {
  appearance: 'advanced typography panel tone line height opacity chrome touch target',
  'chat-activity': 'advanced tool output fold bash writes markdown edit diffs agent reasoning thread search cards messages',
  'document-editor': 'advanced reading toc hover region ribbon provenance pen tool circle wheel',
  voice: 'advanced tuning meter deepgram idle cutoff pre-roll preroll resume rms offline buffer endpointing utterance',
}
type PrefsAdvancedId = keyof typeof ADVANCED_SEARCH_TEXT

// A blank or the first digit of "14" must survive a profile refresh.
function ReadabilityNumber({ value, min, max, step, onValue }: {
  value: number
  min: number
  max: number
  step: number
  onValue: (value: number) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <input
      className="prefs-num"
      type="number"
      inputMode={step < 1 ? 'decimal' : 'numeric'}
      min={min} max={max} step={step}
      value={draft ?? value}
      onChange={({ currentTarget }) => {
        setDraft(currentTarget.value)
        const n = currentTarget.valueAsNumber
        if (n >= min && n <= max) onValue(n)
      }}
      onBlur={({ currentTarget }) => {
        const n = currentTarget.valueAsNumber
        if (n < min || n > max) onValue(Math.max(min, Math.min(max, n)))
        setDraft(null)
      }}
      onKeyDown={event => {
        if (event.key === 'Enter') event.currentTarget.blur()
      }}
    />
  )
}

const FONT_SIZES = Array.from({ length: 17 }, (_, index) => 8 + index)

function FontSizeMenu({ value, onValue, device = false }: { value: number; onValue: (size: number) => void; device?: boolean }) {
  return (
    <select
      aria-label={device ? 'Device font size' : 'Font size'}
      className="prefs-select"
      value={value}
      onChange={({ currentTarget }) => {
        const size = Number(currentTarget.value)
        if (size === value || !FONT_SIZES.includes(size)) return
        log.metric('prefs', 'font size selected', { scope: device ? 'device' : 'global', size })
        onValue(size)
      }}
    >
      {!Number.isInteger(value) && <option value={value}>{value}</option>}
      {FONT_SIZES.map(size => <option key={size} value={size}>{size}</option>)}
    </select>
  )
}

function PrefsAdvanced({ autoOpen, children }: { autoOpen: boolean; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false)
  const bodyId = useId()
  const open = autoOpen || expanded
  return (
    <div className="prefs-advanced">
      <button type="button" className="prefs-section-toggle" aria-expanded={open}
        aria-controls={bodyId} onClick={() => setExpanded(!expanded)}>
        <span className="prefs-section-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span>Advanced</span>
      </button>
      {open && <div className="prefs-section-body" id={bodyId}>{children}</div>}
    </div>
  )
}

type SpeechRecognitionWindow = Window & {
  SpeechRecognition?: unknown
  webkitSpeechRecognition?: unknown
}

function labelsFor(agent: any): string[] {
  if (Array.isArray(agent?.labels)) return agent.labels
  if (typeof agent?.labels === 'string') {
    try {
      const parsed = JSON.parse(agent.labels)
      return Array.isArray(parsed) ? parsed : []
    } catch { return [] }
  }
  return []
}

function isRunningBot(agent: any): boolean {
  const status = runtimeStatusName(agent)
  return !agent?.dead && labelsFor(agent).includes('bot') && status !== 'dead' && status !== 'hibernating'
}

// The backend list is only known once the server has answered. Until then, and
// when the request fails, the honest state is "not known yet" — NOT a short
// hardcoded list.
function useVoiceBackends(isOpen: boolean): { backends: VoiceBackendOption[]; status: 'loading' | 'ready' | 'error' } {
  const [backends, setBackends] = useState<VoiceBackendOption[]>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const refreshRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    let hasAnswer = false
    const probe = createVoiceBackendProbe({
      onBackends: backends => {
        let next = backends.filter(b => b?.available !== false)
        const speechWindow = window as SpeechRecognitionWindow
        const hasBrowserSpeech = !!(speechWindow.SpeechRecognition || speechWindow.webkitSpeechRecognition)
        next = next.filter((b: VoiceBackendOption) => b.value !== 'chrome' || hasBrowserSpeech)
        if (!next.some((b: VoiceBackendOption) => b.value === '')) next.unshift({ value: '', label: 'Off', available: true })
        setBackends(next)
        setStatus('ready')
        hasAnswer = true
      },
      onError: () => {
        if (!hasAnswer) setStatus('error')
      },
    })
    const refresh = () => { void probe.refresh() }
    const visible = () => { if (document.visibilityState === 'visible') refresh() }
    refreshRef.current = refresh
    const unsubscribe = subscribeFleet('connection', null, (event: { connected?: boolean }) => {
      if (event.connected) refresh()
    })
    window.addEventListener('online', refresh)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', visible)
    refresh()
    return () => {
      refreshRef.current = null
      unsubscribe()
      window.removeEventListener('online', refresh)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', visible)
      probe.dispose()
    }
  }, [])

  useEffect(() => { if (isOpen) refreshRef.current?.() }, [isOpen])

  return { backends, status }
}

function formatLastSeen(value?: string): string {
  if (!value) return 'never'
  const t = new Date(value).getTime()
  if (!Number.isFinite(t)) return value
  const sec = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (sec < 60) return 'just now'
  const min = Math.round(sec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.round(min / 60)
  if (hr < 48) return `${hr}h ago`
  return new Date(value).toLocaleDateString()
}

export function PrefSubsection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="prefs-subsection">
      <div className="prefs-subsection-title">{title}</div>
      {children}
    </div>
  )
}

function IdentitySectionBody({
  identityContent,
  accountAdditions,
}: {
  identityContent: () => ReactNode
  accountAdditions?: ReactNode
}) {
  return (
    <>
      {identityContent()}
      {accountAdditions}
    </>
  )
}

function CollapsiblePrefsSection({
  id,
  title,
  summary,
  open,
  onToggle,
  children,
}: {
  id: PrefsSectionId
  title: string
  summary?: ReactNode
  open: boolean
  onToggle: (id: PrefsSectionId) => void
  children: ReactNode
}) {
  const bodyId = `prefs-section-${id}`

  return (
    <section className={`prefs-section ${open ? 'prefs-section--open' : 'prefs-section--closed'}`}>
      <button
        type="button"
        className="prefs-section-toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => onToggle(id)}
      >
        <span className="prefs-section-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span className="prefs-section-heading">
          <span className="prefs-section-label">{title}</span>
          {!open && summary && <span className="prefs-section-summary">{summary}</span>}
        </span>
      </button>
      {open && (
        <div id={bodyId} className="prefs-section-body">
          {children}
        </div>
      )}
    </section>
  )
}

function readAll() {
  const storedSections = getPref('prefs-open-sections')
  const openSections = storedSections.flatMap(section =>
    section === 'workspace' ? ['chat-activity', 'document-editor']
      : section === 'advanced' ? ['devices-system'] : [section])
  return {
    openSections: Array.from(new Set(openSections)),
    voiceColor: getPref('voice-note-color'),
    curve: getPref('response-curve'),
    touchResizeAxisCurve: normalizeTouchResizeAxisCurve(getPref('touch-resize-axis-curve')),
    touchResizeBreakoutPx: normalizeTouchResizeBreakoutPx(getPref('touch-resize-breakout-px')),
    touchResizeRelockPx: normalizeTouchResizeRelockPx(getPref('touch-resize-relock-px')),
    knownDevices: getPref('known-devices'),
    deviceNames: getPref('device-names'),
    voiceBackend: getPref('voice-backend'),
    voiceToggleKey: getPref('voice-toggle-key'),
    voiceHudMeter: getPref('voice-hud-meter'),
    voiceIndicatorMode: getPref('voice-indicator-mode'),
    voiceSubmitWords: getPref('voice-submit-words'),
    sourceEditorVoiceTarget: getPref('source-editor-voice-target'),
    voicePcmBacklogMb: getPref('voice-pcm-backlog-mb'),
    penToolWheel: getPref('pen-tool-wheel'),
    cueTriggerSlides: getPref('cue-trigger-slides'),
    cueTriggerChapters: getPref('cue-trigger-chapters'),
    radioSubtitlesEnabled: getPref('radio-subtitles-enabled'),
    radioSubtitleDwellSec: normalizeRadioSubtitleDwellSec(getPref('radio-subtitle-dwell-sec')),
    webNotificationsEnabled: getPref('web-notifications-enabled'),
    voiceIdleCutoffMs: getPref('voice-idle-cutoff-ms'),
    voicePrerollMs: getPref('voice-preroll-ms'),
    voiceResumeRms: getPref('voice-resume-rms'),
    voiceEndpointing: getPref('voice-endpointing'),
    voiceUtteranceEndMs: getPref('voice-utterance-end-ms'),
    readabilityProfiles: getReadabilityProfiles(),
    agentsDefaultScope: getPref('fleet-agents-default-scope'),
    chatDefaultMode: getPref('fleet-chat-default-mode'),
    compareLines: getPref('compare-context-lines'),
    conversationalTrial: isConversationalTrialEnabled({ prefEnabled: Boolean(getPref('conversational-tlda-trial')) }),
    unreadRailMode: normalizeUnreadRailVisibilityMode(getPref('fleet-unread-rail-mode')),
    foldBash: getPref('fold-bash-lines'),
    foldWrite: getPref('fold-write-lines'),
    foldMd: getPref('fold-md-lines'),
    foldDiff: getPref('fold-diff-lines'),
    foldReasoning: getPref('fold-reasoning-lines'),
    activityAutoFoldSeconds: getPref('activity-auto-fold-seconds'),
    threadFront: getPref('thread-front-messages'),
    threadTail: getPref('thread-tail-messages'),
    semanticOperationPageSize: getPref('semantic-operation-page-size'),
    tocControlsCompact: getPref('toc-controls-compact'),
    tocButtonMode: getPref('toc-button-mode'),
    provenanceMode: getPref('provenance-display-mode'),
    sourceEditorMotion: getPref('source-editor-motion'),
    sourceSaveTrigger: getPref('source-save-trigger'),
    sourceClickTarget: getPref('source-click-target'),
    selfCheckEnabled: getPref('todd-self-check-auto-enabled'),
    selfCheckCountdown: getPref('todd-self-check-countdown-sec'),
    botSelfCheckEnabled: getPref('bot-self-check-enabled'),
    botSelfCheckCountdown: getPref('bot-self-check-countdown-sec'),
    loadError: getPrefsLoadError(),
  }
}

/**
 * The emergency exit for content that cannot sync.
 *
 * A plain button with a spoken label, so iPadOS Voice Control can trigger it by name.
 * Sits below the sections and outside the search filter.
 */
function EmergencyDumpButton() {
  const editor = useContext(EditorContext)
  const doc = useContext(ProjectContext)
  const [saved, setSaved] = useState<string | null>(null)

  const dump = useCallback(() => {
    if (!editor) return
    const name = downloadEmergencyDump(editor, doc?.projectName || 'document')
    setSaved(name)
  }, [editor, doc?.projectName])

  if (!editor) return null

  return (
    <button className="toc-diff-hint" onClick={dump} title="Write every note and the whole canvas to a Markdown file, without the server">
      <span className="toc-toggle-icon">{'⤓'}</span> {saved ? `Saved ${saved}` : 'Download everything to a file'}
    </button>
  )
}

export function PrefsTab({
  query = '',
  identityContent,
  accountAdditions,
  showEmergencyDump = true,
  first,
}: {
  query?: string
  identityContent: () => ReactNode
  accountAdditions?: ReactNode
  showEmergencyDump?: boolean
  /** The page's own rows, above everybody's sections. */
  first?: ReactNode
}) {
  const editor = useContext(EditorContext)
  const identity = useFleetIdentity()
  const scrollRef = useRef<HTMLDivElement>(null)
  const [prefs, setPrefs] = useState(readAll)
  const [scheme, setSchemeState] = useState<ColorScheme>(getStoredScheme)
  const [family, setFamilyState] = useState<ThemeFamily>(getStoredFamily)
  const [advancedScope, setAdvancedScope] = useState<string>(GLOBAL_READABILITY_PROFILE_KEY)
  // Only the running bots are shown, so only a change to one re-renders this.
  const runningBots = useFleetAgentsSelection(agents => agents.filter(isRunningBot), [])
  // Labels are told apart against every name; this updates when a name does.
  const agents = useFleetChatAgents()
  const { backends: voiceBackends, status: voiceBackendsStatus } = useVoiceBackends(
    prefs.openSections.includes('voice') || Boolean(query.trim()),
  )

  useEffect(() => {
    const refresh = () => setPrefs(readAll())
    const unsubPref = subscribePref(refresh)
    const unsubTrial = subscribeConversationalTrial(refresh)
    return () => { unsubPref(); unsubTrial() }
  }, [])
  useEffect(() => subscribeFleetTheme(() => {
    setSchemeState(getStoredScheme())
    setFamilyState(getStoredFamily())
  }), [])

  // Record this device in known-devices whenever Settings opens.
  const deviceId = getDeviceId()
  useEffect(() => {
    if (!deviceId) return
    const current = getPref('known-devices') as Record<string, DeviceRecord>
    setPref('known-devices', { ...current, [deviceId]: { lastSeen: new Date().toISOString() } })
  }, [deviceId])

  useEffect(() => {
    const root = scrollRef.current
    if (!root) return

    // Keep trackpad wheel input inside Settings so the canvas behind it doesn't hijack scroll.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      event.stopPropagation()
      root.scrollTop += event.deltaY
    }

    root.addEventListener('wheel', onWheel, { capture: true, passive: false })
    return () => root.removeEventListener('wheel', onWheel, true)
  }, [])

  const selectScheme = useCallback((next: ColorScheme) => {
    setStoredScheme(next)
    setSchemeState(next)
    applyThemeClass(getStoredFamily(), next)
    editor?.user.updateUserPreferences({ colorScheme: next })
  }, [editor])

  const selectFamily = useCallback((rawValue: string) => {
    const opt = THEME_FAMILIES.find(o => o.value === rawValue)
    const next = opt?.value ?? null
    setStoredFamily(next)
    setFamilyState(next)
    applyThemeClass(next, getStoredScheme())
  }, [])

  const renameDevice = useCallback((id: string, deviceName: string) => {
    const current = getPref('device-names') as Record<string, string>
    const next = { ...current }
    const clean = deviceName.trim()
    if (clean) next[id] = clean
    else delete next[id]
    setPref('device-names', next)
  }, [])

  const handleVoiceColor = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    setPref('voice-note-color', e.target.value)
  }, [])

  const toggleSection = useCallback((id: PrefsSectionId) => {
    const isOpen = prefs.openSections.includes(id)
    const next = isOpen
      ? prefs.openSections.filter(sectionId => sectionId !== id)
      : [...prefs.openSections, id]
    setPref('prefs-open-sections', next)
  }, [prefs.openSections])

  const selectedVoiceBackend = voiceBackendsStatus !== 'ready' || voiceBackends.some(b => b.value === prefs.voiceBackend)
    ? prefs.voiceBackend
    : ''
  const LOCAL_VOICE_BACKENDS = [
    { value: '', label: 'Off' },
    { value: 'chrome', label: 'Browser' },
  ]
  const serverVoiceBackends = voiceBackendsStatus === 'ready'
    ? voiceBackends.filter(b => !LOCAL_VOICE_BACKENDS.some(l => l.value === b.value))
    : []
  const pendingVoiceBackendLabel = voiceBackendsStatus === 'loading'
    ? 'Deepgram — checking…'
    : 'Deepgram — server unreachable'
  const voiceEnabled = selectedVoiceBackend !== ''

  const currentDeviceId = getCurrentReadabilityDeviceId()
  const devices = Object.entries(prefs.knownDevices as Record<string, DeviceRecord>)
    .sort((a, b) => new Date(b[1]?.lastSeen || 0).getTime() - new Date(a[1]?.lastSeen || 0).getTime())
  const knownDeviceIds = devices.map(([id]) => id)
  const readabilityDeviceIds = Array.from(new Set([currentDeviceId, ...knownDeviceIds].filter(Boolean)))

  const currentReadability = resolveReadabilityProfile(prefs.readabilityProfiles, currentDeviceId)
  const chatLook = getChatLook(currentDeviceId)
  const scopedReadability = resolveReadabilityProfile(prefs.readabilityProfiles, advancedScope)
  const isEditingDeviceOverride = advancedScope !== GLOBAL_READABILITY_PROFILE_KEY
  const scopedDeviceHasOverrides = isEditingDeviceOverride
    && Object.keys(prefs.readabilityProfiles[advancedScope] ?? {}).length > 0

  const setScopedReadability = useCallback(<K extends keyof ReadabilityProfile>(key: K, value: ReadabilityProfile[K]) => {
    if (advancedScope === GLOBAL_READABILITY_PROFILE_KEY) {
      setGlobalReadabilitySetting(key, value, currentDeviceId)
    } else {
      setDeviceReadabilityOverride(advancedScope, key, value)
    }
  }, [advancedScope, currentDeviceId])

  const setBotEnabled = useCallback((botId: string, enabled: boolean) => {
    setPref('bot-self-check-enabled', { ...(getPref('bot-self-check-enabled') as Record<string, boolean>), [botId]: enabled })
  }, [])

  const setBotCountdown = useCallback((botId: string, seconds: number) => {
    setPref('bot-self-check-countdown-sec', { ...(getPref('bot-self-check-countdown-sec') as Record<string, number>), [botId]: seconds })
  }, [])

  const toggleWebNotifications = useCallback((enabled: boolean) => {
    setPref('web-notifications-enabled', enabled)
    if (enabled && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      void Notification.requestPermission().catch(() => {})
    }
  }, [])

  const normalizedQuery = query.trim().toLowerCase()
  const searchTerms = normalizedQuery ? normalizedQuery.split(/\s+/) : []
  const sectionVisible = (id: PrefsSectionId) =>
    searchTerms.every(term => `${PREFS_SEARCH_TEXT[id]} ${ADVANCED_SEARCH_TEXT[id as PrefsAdvancedId] || ''}`.includes(term))
  const sectionOpen = (id: PrefsSectionId) =>
    Boolean(normalizedQuery) || prefs.openSections.includes(id)
  const advancedOpen = (id: PrefsAdvancedId) =>
    searchTerms.some(term => ADVANCED_SEARCH_TEXT[id].includes(term))

  const schemeLabel = SCHEME_OPTIONS.find(o => o.value === scheme)?.label || 'System'
  const familyLabel = THEME_FAMILIES.find(o => o.value === family)?.label || 'One'
  const chatModeLabel = CHAT_MODE_OPTIONS.find(o => o.value === prefs.chatDefaultMode)?.label || 'DM'
  const voiceSummaryLabel = (voiceBackendsStatus === 'ready' ? voiceBackends : LOCAL_VOICE_BACKENDS)
    .find(b => b.value === selectedVoiceBackend)?.label || 'Off'

  return (
    <div ref={scrollRef} className="doc-panel-content prefs-tab" style={readabilityStyleVars(currentDeviceId)}>
      {prefs.loadError && (
        <div className="prefs-load-error">
          Preferences could not load; defaults are in use until preferences reconnect: {prefs.loadError}
        </div>
      )}

      {first && <div className="prefs-section">{first}</div>}

      {sectionVisible('account') && <CollapsiblePrefsSection
        id="account"
        title="Account"
        summary={identity.name || 'User'}
        open={sectionOpen('account')}
        onToggle={toggleSection}
      >
        <IdentitySectionBody identityContent={identityContent} accountAdditions={accountAdditions} />
      </CollapsiblePrefsSection>}

      {sectionVisible('appearance') && <CollapsiblePrefsSection
        id="appearance"
        title="Appearance"
        summary={`${schemeLabel} · ${familyLabel} · ${currentReadability.fontSize}px`}
        open={sectionOpen('appearance')}
        onToggle={toggleSection}
      >
        <div className="prefs-choice-row">
          <span>Scheme</span>
          <div className="prefs-segment-row" role="group" aria-label="Color scheme">
            {SCHEME_OPTIONS.map(opt => (
              <button
                key={opt.value}
                type="button"
                className={`prefs-segment${scheme === opt.value ? ' active' : ''}`}
                aria-pressed={scheme === opt.value}
                onClick={() => selectScheme(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="prefs-choice-row">
          <span>Theme</span>
          <select
            aria-label="Theme"
            className="prefs-select"
            value={family ?? ''}
            onChange={e => selectFamily(e.target.value)}
          >
            {THEME_FAMILIES.map(opt => (
              <option key={opt.value ?? 'one'} value={opt.value ?? ''}>{opt.label}</option>
            ))}
          </select>
        </div>

        <div className="prefs-choice-row">
          <span>Chats</span>
          <div className="prefs-segment-row" role="group" aria-label="Chats">
            {CHAT_LOOK_OPTIONS.map(opt => (
              <button
                key={opt.value}
                type="button"
                className={`prefs-segment${chatLook === opt.value ? ' active' : ''}`}
                aria-pressed={chatLook === opt.value}
                onClick={() => setDeviceReadabilityOverride(currentDeviceId, 'chatLook', opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="prefs-focus-group">
          <span className="prefs-focus-label">Focus</span>
          <div className="prefs-segment-row" role="group" aria-label="Focus">
            {FOCUS_SALIENCE_OPTIONS.map(opt => (
              <button
                key={opt.value}
                type="button"
                className={`prefs-segment${currentReadability.focus === opt.value ? ' active' : ''}`}
                aria-pressed={currentReadability.focus === opt.value}
                onClick={() => setGlobalReadabilitySetting('focus', opt.value, currentDeviceId)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {FOCUS_OPACITIES.map(({ key, label, id }) => {
          const value = Math.round(currentReadability[key] * 100)
          const inactive = key === 'backgroundOpacity' && currentReadability.focus === 'everything'
          return (
            <div key={key} className="prefs-content-opacity" title={inactive ? 'Everything puts all activity in the foreground' : undefined}>
              <label htmlFor={id}>{label}</label>
              <input
                id={id}
                type="range"
                min={0} max={100} step={5}
                value={value}
                disabled={inactive}
                aria-valuetext={value + '%'}
                onChange={e => setGlobalReadabilitySetting(key, e.target.valueAsNumber / 100, currentDeviceId)}
              />
              <span className="prefs-slider-value">{value}%</span>
            </div>
          )
        })}

        <div className="prefs-num-row">
          <span className="prefs-num-label">Font size</span>
          <FontSizeMenu
            value={currentReadability.fontSize}
            onValue={n => setGlobalReadabilitySetting('fontSize', n, currentDeviceId)}
          />
          <span className="prefs-num-unit">px</span>
        </div>

        <PrefsAdvanced autoOpen={advancedOpen('appearance')}>
          <PrefSubsection title="Typography & panel tone">
            {isEditingDeviceOverride && (
              <div className="prefs-hint">Editing {prefs.deviceNames[advancedScope] || (advancedScope === currentDeviceId ? 'this device' : advancedScope)}</div>
            )}
            {isEditingDeviceOverride && (
              <div className="prefs-num-row">
                <span className="prefs-num-label">Font size</span>
                <FontSizeMenu device value={scopedReadability.fontSize} onValue={n => setScopedReadability('fontSize', n)} />
                <span className="prefs-num-unit">px</span>
              </div>
            )}
            <div className="prefs-num-row">
              <span className="prefs-num-label">Line height</span>
              <ReadabilityNumber min={1.15} max={1.8} step={0.05} value={scopedReadability.lineHeight} onValue={n => setScopedReadability('lineHeight', n)} />
              <span className="prefs-num-unit">x</span>
            </div>
            <div className="prefs-num-row">
              <span className="prefs-num-label">Touch target</span>
              <ReadabilityNumber min={24} max={64} step={2} value={scopedReadability.touchTarget} onValue={n => setScopedReadability('touchTarget', n)} />
              <span className="prefs-num-unit">px</span>
            </div>
            <div className="prefs-num-row">
              <span className="prefs-num-label">Chrome opacity</span>
              <ReadabilityNumber min={0} max={150} step={5} value={Math.round(scopedReadability.chromeOpacity * 100)} onValue={n => setScopedReadability('chromeOpacity', n / 100)} />
              <span className="prefs-num-unit">%</span>
            </div>
            {isEditingDeviceOverride && FOCUS_OPACITIES.map(({ key, label }) => (
              <label key={key} className="prefs-num-row">
                <span className="prefs-num-label">{label}</span>
                <ReadabilityNumber min={0} max={100} step={5} value={Math.round(scopedReadability[key] * 100)} onValue={n => setScopedReadability(key, n / 100)} />
                <span className="prefs-num-unit">%</span>
              </label>
            ))}
          </PrefSubsection>
        </PrefsAdvanced>
      </CollapsiblePrefsSection>}

      {sectionVisible('chat-activity') && <CollapsiblePrefsSection
        id="chat-activity"
        title="Chat & Activity"
        summary={`${prefs.agentsDefaultScope === 'project' ? 'Current project' : 'All projects'} · ${chatModeLabel}`}
        open={sectionOpen('chat-activity')}
        onToggle={toggleSection}
      >
        <div className="prefs-choice-row">
          <span>Agents panel default</span>
          <div className="prefs-segment-row" role="group" aria-label="Agents panel default">
            {([['project', 'Current project'], ['all', 'All projects']] as const).map(([scope, label]) => (
              <button
                key={scope}
                type="button"
                className={`prefs-segment${prefs.agentsDefaultScope === scope ? ' active' : ''}`}
                aria-pressed={prefs.agentsDefaultScope === scope}
                onClick={() => setPref('fleet-agents-default-scope', scope)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="prefs-choice-row">
          <span>New chats default</span>
          <select
            aria-label="New chats default"
            className="prefs-select"
            value={prefs.chatDefaultMode}
            onChange={e => setPref('fleet-chat-default-mode', e.target.value as 'dm' | 'dm-quiet' | 'dm-chat' | 'agent')}
          >
            {CHAT_MODE_OPTIONS.map(opt => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </div>

        <label className="prefs-toggle-row">
          <input
            type="checkbox"
            checked={prefs.conversationalTrial}
            onChange={e => applyConversationalModeSetting(e.target.checked, {
              writePref: v => setPref('conversational-tlda-trial', v),
            })}
          />
          <span>Conversational index chat</span>
        </label>

        <div className="prefs-choice-row">
          <span>Unread sender rail</span>
          <div className="prefs-segment-row" role="group" aria-label="Unread sender rail">
            {([['single', 'Single chat only'], ['all', 'All chats'], ['off', 'Off']] as const).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className={`prefs-segment${prefs.unreadRailMode === mode ? ' active' : ''}`}
                aria-pressed={prefs.unreadRailMode === mode}
                onClick={() => setPref('fleet-unread-rail-mode', mode)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <label className="prefs-num-row">
          <span className="prefs-num-label">Compare context per tap</span>
          <ReadabilityNumber min={1} max={Number.MAX_SAFE_INTEGER} step={1}
            value={prefs.compareLines} onValue={n => setPref('compare-context-lines', Math.round(n))} />
          <span className="prefs-num-unit">lines</span>
        </label>

        <label className="prefs-num-row">
          <span className="prefs-num-label">Activity text size</span>
          <ReadabilityNumber min={75} max={150} step={5}
            value={Math.round(currentReadability.activityTextScale * 100)}
            onValue={n => setGlobalReadabilitySetting('activityTextScale', n / 100, currentDeviceId)} />
          <span className="prefs-num-unit">%</span>
        </label>

        <label className="prefs-num-row">
          <span className="prefs-num-label">Auto-fold live activity</span>
          <input type="number" min={0} step={1} value={prefs.activityAutoFoldSeconds}
            title="Seconds after the latest prose or thinking. Use 0 to turn off."
            onChange={e => setPref('activity-auto-fold-seconds', Math.max(0, Math.floor(e.target.valueAsNumber || 0)))} className="prefs-num" />
          <span className="prefs-num-unit">{prefs.activityAutoFoldSeconds === 0 ? 'off' : 'seconds'}</span>
        </label>

        <PrefSubsection title="Step cues">
          {([['cue-trigger-slides', 'Slides', prefs.cueTriggerSlides], ['cue-trigger-chapters', 'Chapters', prefs.cueTriggerChapters]] as const).map(([key, format, current]) => (
            <div key={key} className="prefs-segment-row" role="group" aria-label={`${format}: step cues by`}>
              <span>{format}</span>
              {([['click', 'Click'], ['hover', 'Hover']] as const).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className={`prefs-segment${current === mode ? ' active' : ''}`}
                  aria-pressed={current === mode}
                  onClick={() => setPref(key, mode)}
                >
                  {label}
                </button>
              ))}
            </div>
          ))}
        </PrefSubsection>

        <PrefSubsection title="Subtitles & notifications">
          <label className="prefs-check">
            <input type="checkbox" checked={prefs.radioSubtitlesEnabled} onChange={e => setPref('radio-subtitles-enabled', e.target.checked)} />
            <span>Agent subtitles</span>
          </label>
          {prefs.radioSubtitlesEnabled && (
            <div className="prefs-num-row">
              <label className="prefs-num-label" htmlFor="radio-subtitle-dwell">Card dwell</label>
              <input
                id="radio-subtitle-dwell"
                type="number"
                min={MIN_RADIO_SUBTITLE_DWELL_SEC}
                max={MAX_RADIO_SUBTITLE_DWELL_SEC}
                step={1}
                value={prefs.radioSubtitleDwellSec}
                onChange={e => setPref('radio-subtitle-dwell-sec', normalizeRadioSubtitleDwellSec(e.target.value))}
                className="prefs-num"
              />
              <span className="prefs-num-unit">sec</span>
            </div>
          )}
          <label className="prefs-check" style={{ marginTop: 4 }}>
            <input type="checkbox" checked={prefs.webNotificationsEnabled} onChange={e => toggleWebNotifications(e.target.checked)} />
            <span>Browser notifications</span>
          </label>
        </PrefSubsection>

        <PrefsAdvanced autoOpen={advancedOpen('chat-activity')}>
          <PrefSubsection title="Tool output & cards">
            <div className="prefs-hint">
              Collapse long tool output and agent reasoning past N lines. Use 0 to show it in full.
            </div>
            {([
              ['Bash', 'fold-bash-lines', prefs.foldBash],
              ['File writes', 'fold-write-lines', prefs.foldWrite],
              ['Markdown writes', 'fold-md-lines', prefs.foldMd],
              ['Edit diffs', 'fold-diff-lines', prefs.foldDiff],
              ['Agent reasoning', 'fold-reasoning-lines', prefs.foldReasoning],
            ] as const).map(([label, key, val]) => (
              <div className="prefs-num-row" key={key}>
                <span className="prefs-num-label">{label}</span>
                <input type="number" min={0} step={1} value={val} onChange={e => setPref(key, Number(e.target.value))} className="prefs-num" />
                <span className="prefs-num-unit">{val === 0 ? 'full' : 'lines'}</span>
              </div>
            ))}
            <div className="prefs-num-row">
              <span className="prefs-num-label">Thread/search cards</span>
              <input type="number" min={5} step={5} value={prefs.semanticOperationPageSize} onChange={e => setPref('semantic-operation-page-size', Number(e.target.value))} className="prefs-num" />
              <span className="prefs-num-unit">items</span>
            </div>
            <div className="prefs-num-row">
              <span className="prefs-num-label">Thread card top</span>
              <input type="number" min={0} step={1} value={prefs.threadFront} onChange={e => setPref('thread-front-messages', Number(e.target.value))} className="prefs-num" />
              <span className="prefs-num-unit">messages</span>
            </div>
            <div className="prefs-num-row">
              <span className="prefs-num-label">Thread card bottom</span>
              <input type="number" min={0} step={1} value={prefs.threadTail} onChange={e => setPref('thread-tail-messages', Number(e.target.value))} className="prefs-num" />
              <span className="prefs-num-unit">messages</span>
            </div>
          </PrefSubsection>
        </PrefsAdvanced>
      </CollapsiblePrefsSection>}

      {sectionVisible('document-editor') && <CollapsiblePrefsSection
        id="document-editor"
        title="Document & Editor"
        open={sectionOpen('document-editor')}
        onToggle={toggleSection}
      >
        <PrefSubsection title="Document panel">
          <label className="prefs-check">
            <input type="checkbox" checked={prefs.tocButtonMode} onChange={e => setPref('toc-button-mode', e.target.checked)} />
            <span>Open ToC with button</span>
          </label>
          <label className="prefs-check">
            <input type="checkbox" checked={prefs.tocControlsCompact} onChange={e => setPref('toc-controls-compact', e.target.checked)} />
            <span>Compact ToC controls</span>
          </label>
        </PrefSubsection>

        <div className="prefs-choice-row">
          <span>Link previews</span>
          <div className="prefs-segment-row" role="group" aria-label="Link previews">
            {([['click', 'Click the eye'], ['hover', 'Hover the eye']] as const).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className={`prefs-segment${currentReadability.linkPreview === mode ? ' active' : ''}`}
                aria-pressed={currentReadability.linkPreview === mode}
                onClick={() => setGlobalReadabilitySetting('linkPreview', mode, currentDeviceId)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <PrefSubsection title="Editor">
          <VimModeToggle />
          <div className="prefs-num-row">
            <span className="prefs-num-label">Scroll follow</span>
            <select
              className="prefs-select"
              value={prefs.sourceEditorMotion}
              onChange={e => setPref('source-editor-motion', e.target.value as 'off' | 'follow')}
            >
              <option value="off">Off</option>
              <option value="follow">Follow document</option>
            </select>
          </div>
          <div className="prefs-num-row">
            <span className="prefs-num-label">Send for build</span>
            <select
              className="prefs-select"
              value={prefs.sourceSaveTrigger}
              onChange={e => setPref('source-save-trigger', e.target.value as 'pause' | 'leave' | 'manual')}
            >
              <option value="pause">After typing pause</option>
              <option value="leave">When leaving editor</option>
              <option value="manual">Manual (Cmd-S)</option>
            </select>
          </div>
          <div className="prefs-num-row">
            <span className="prefs-num-label">Cmd-click opens</span>
            <select
              className="prefs-select"
              value={prefs.sourceClickTarget}
              onChange={e => setPref('source-click-target', e.target.value as 'browser' | 'browser-visible' | 'local')}
            >
              <option value="browser">Browser editor</option>
              <option value="browser-visible">Browser when on screen</option>
              <option value="local">Local editor (texsync)</option>
            </select>
          </div>
        </PrefSubsection>

        <PrefsAdvanced autoOpen={advancedOpen('document-editor')}>
          <PrefSubsection title="Document & reading">
            {/* The hover region is the hover entry path's width. With the button
                opening the panel, the hover strip is inert (.doc-panel--button-mode)
                and the slider would change nothing anyone can see. */}
            {!prefs.tocButtonMode && <div className="prefs-zone-width-control">
              <span className="prefs-num-label">ToC hover region</span>
              <ZoneWidthThumbControl className="prefs-zone-width-slider" />
            </div>}
            <div className="prefs-num-row" style={{ marginTop: 4 }}>
              <span className="prefs-num-label">Ribbon provenance</span>
              <select className="prefs-select" value={prefs.provenanceMode} onChange={e => setPref('provenance-display-mode', e.target.value)}>
                <option value="off">Off</option>
                <option value="hover">Ribbon hover</option>
                <option value="panel">Side panel</option>
                <option value="inline">Inline pinned card</option>
              </select>
            </div>
          </PrefSubsection>

          <label className="prefs-check">
            <input type="checkbox" checked={prefs.penToolWheel} onChange={e => setPref('pen-tool-wheel', e.target.checked)} />
            <span>Tool circle on pen hold</span>
          </label>
        </PrefsAdvanced>
      </CollapsiblePrefsSection>}

      {sectionVisible('voice') && <CollapsiblePrefsSection
        id="voice"
        title="Voice"
        summary={voiceSummaryLabel}
        open={sectionOpen('voice')}
        onToggle={toggleSection}
      >
        <div className="prefs-choice-row">
          <span>Backend</span>
          <select aria-label="Backend" value={selectedVoiceBackend} onChange={e => setPref('voice-backend', e.target.value)} className="prefs-select">
            {LOCAL_VOICE_BACKENDS.map(backend => (
              <option key={backend.value || 'off'} value={backend.value}>{backend.label}</option>
            ))}
            {serverVoiceBackends.map(backend => (
              <option key={backend.value} value={backend.value}>{backend.label}</option>
            ))}
            {voiceBackendsStatus !== 'ready' && (
              <option value="__pending" disabled>{pendingVoiceBackendLabel}</option>
            )}
          </select>
        </div>

        <div className="prefs-choice-row">
          <span>Voice indicator</span>
          <select
            aria-label="Voice indicator"
            value={prefs.voiceIndicatorMode}
            onChange={e => setPref('voice-indicator-mode', e.target.value as 'hud' | 'composer')}
            className="prefs-select"
          >
            <option value="composer">In composer</option>
            <option value="hud">Floating HUD</option>
          </select>
        </div>

        <PrefSubsection title="Microphone">
          <VoiceMicrophonePicker browserManaged={selectedVoiceBackend === 'chrome'} />
        </PrefSubsection>

        {voiceEnabled && (
          <>
            <div className="prefs-choice-row">
              <span>Toggle shortcut</span>
              <select
                aria-label="Voice toggle shortcut"
                value={prefs.voiceToggleKey}
                onChange={e => setPref('voice-toggle-key', e.target.value)}
                className="prefs-select"
              >
                <option value="ShiftRight">Right Shift</option>
                <option value="F18">F18</option>
              </select>
            </div>

            <div className="prefs-num-row">
              <span className="prefs-color-label">Submit phrases</span>
              <input className="prefs-num" style={{ width: 170, textAlign: 'left' }} value={prefs.voiceSubmitWords} onChange={e => setPref('voice-submit-words', e.target.value)} placeholder="send, send it" />
            </div>

            <label className="prefs-check">
              <input type="checkbox" checked={prefs.sourceEditorVoiceTarget} onChange={e => setPref('source-editor-voice-target', e.target.checked)} />
              <span>Browser editor accepts dictation</span>
            </label>

            <div className="prefs-color-row">
              <span className="prefs-color-label">Voice note color</span>
              <select value={prefs.voiceColor} onChange={handleVoiceColor} className="prefs-select">
                {COLOR_OPTIONS.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
              <span className="prefs-color-swatch" style={{ background: NOTE_COLORS[prefs.voiceColor] }} />
            </div>
          </>
        )}

        {voiceEnabled && (
          <PrefsAdvanced autoOpen={advancedOpen('voice')}>
            <PrefSubsection title="Voice tuning">
              <div className="prefs-num-row">
                <span className="prefs-num-label">Meter</span>
                <select
                  value={prefs.voiceHudMeter}
                  onChange={e => setPref('voice-hud-meter', e.target.value)}
                  className="prefs-select"
                >
                  <option value="background">Background</option>
                  <option value="edge">Edge</option>
                </select>
              </div>
              {selectedVoiceBackend === 'deepgram-sdk' && (
                <>
                  <div className="prefs-hint" style={{ marginTop: 4 }}>
                    Deepgram tuning applies on the next voice session.
                  </div>
                  {([
                    ['Idle cutoff', 'voice-idle-cutoff-ms', prefs.voiceIdleCutoffMs, 'ms'],
                    ['Pre-roll', 'voice-preroll-ms', prefs.voicePrerollMs, 'ms'],
                    ['Resume RMS', 'voice-resume-rms', prefs.voiceResumeRms, ''],
                    ['Offline buffer', 'voice-pcm-backlog-mb', prefs.voicePcmBacklogMb, 'MB'],
                    ['Endpointing', 'voice-endpointing', prefs.voiceEndpointing, 'ms'],
                    ['Utterance end', 'voice-utterance-end-ms', prefs.voiceUtteranceEndMs, 'ms'],
                  ] as const).map(([label, key, val, unit]) => (
                    <div className="prefs-num-row" key={key}>
                      <span className="prefs-num-label">{label}</span>
                      <input type="number" min={0} step={1} value={val} onChange={e => setPref(key, Number(e.target.value))} className="prefs-num" />
                      <span className="prefs-num-unit">{unit}</span>
                    </div>
                  ))}
                </>
              )}
            </PrefSubsection>
          </PrefsAdvanced>
        )}
      </CollapsiblePrefsSection>}

      {sectionVisible('devices-system') && <CollapsiblePrefsSection
        id="devices-system"
        title="Devices & System"
        summary="Devices, panel layout, bots"
        open={sectionOpen('devices-system')}
        onToggle={toggleSection}
      >
        <PrefSubsection title="Per-device overrides">
          <div className="prefs-segment-row">
            <button
              type="button"
              className={`prefs-segment${advancedScope === GLOBAL_READABILITY_PROFILE_KEY ? ' active' : ''}`}
              onClick={() => setAdvancedScope(GLOBAL_READABILITY_PROFILE_KEY)}
            >
              Global
            </button>
            {readabilityDeviceIds.map(id => (
              <button
                key={id}
                type="button"
                className={`prefs-segment${advancedScope === id ? ' active' : ''}`}
                onClick={() => setAdvancedScope(id)}
              >
                {prefs.deviceNames[id] || (id === currentDeviceId ? 'this device' : id)}
              </button>
            ))}
          </div>
          <div className="prefs-hint">
            {isEditingDeviceOverride
              ? 'This, Panel layout and Appearance → Advanced use this device’s override.'
              : 'Global applies to every device without its own override.'}
          </div>
          <div className="prefs-focus-group">
            <span className="prefs-focus-label">Zoom out to fit a column beside the paper</span>
            <div className="prefs-segment-row" role="group" aria-label="Zoom out to fit a column beside the paper">
              {[true, false].map(fits => (
                <button
                  key={String(fits)}
                  type="button"
                  className={`prefs-segment${scopedReadability.fitBeside === fits ? ' active' : ''}`}
                  aria-pressed={scopedReadability.fitBeside === fits}
                  onClick={() => setScopedReadability('fitBeside', fits)}
                >
                  {fits ? 'On' : 'Off'}
                </button>
              ))}
            </div>
          </div>
          {isEditingDeviceOverride && (
            <div className="prefs-focus-group">
              <span className="prefs-focus-label">Focus</span>
              <div className="prefs-segment-row" role="group" aria-label="Focus (device override)">
                {FOCUS_SALIENCE_OPTIONS.map(opt => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`prefs-segment${scopedReadability.focus === opt.value ? ' active' : ''}`}
                    aria-pressed={scopedReadability.focus === opt.value}
                    onClick={() => setScopedReadability('focus', opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          )}
          {scopedDeviceHasOverrides && (
            <button
              type="button"
              className="prefs-btn"
              style={{ marginTop: 4 }}
              onClick={() => resetDeviceReadabilityOverrides(advancedScope)}
            >
              Reset device to global
            </button>
          )}
        </PrefSubsection>

        <PrefSubsection title="Panel layout & snap">
          <div className="prefs-hint">
            Sizes a fleet layout when it is created. Panels already on the canvas keep their size.
          </div>
          <div className="prefs-num-row">
            <span className="prefs-num-label">Layout height</span>
            <ReadabilityNumber min={10} max={100} step={5} value={Math.round(scopedReadability.layoutHeightFrac * 100)} onValue={n => setScopedReadability('layoutHeightFrac', n / 100)} />
            <span className="prefs-num-unit">% of view</span>
          </div>
          <div className="prefs-num-row">
            <span className="prefs-num-label">Rail aspect</span>
            <ReadabilityNumber min={0.2} max={2} step={0.05} value={scopedReadability.railAspect} onValue={n => setScopedReadability('railAspect', n)} />
            <span className="prefs-num-unit">w/h</span>
          </div>
          <div className="prefs-num-row">
            <span className="prefs-num-label">Column preferred aspect</span>
            <ReadabilityNumber min={0.2} max={2} step={0.05} value={scopedReadability.columnAspect} onValue={n => setScopedReadability('columnAspect', n)} />
            <span className="prefs-num-unit">w/h</span>
          </div>
          <div className="prefs-num-row">
            <span className="prefs-num-label">Column minimum aspect</span>
            <ReadabilityNumber min={0.1} max={2} step={0.05} value={scopedReadability.columnMinAspect} onValue={n => setScopedReadability('columnMinAspect', n)} />
            <span className="prefs-num-unit">w/h</span>
          </div>
          <div className="prefs-num-row">
            <span className="prefs-num-label">Margin aspect</span>
            <ReadabilityNumber min={0} max={0.4} step={0.01} value={scopedReadability.marginAspect} onValue={n => setScopedReadability('marginAspect', n)} />
            <span className="prefs-num-unit">gap/h</span>
          </div>
          <div className="prefs-num-row">
            <span className="prefs-num-label">Snap strength</span>
            <ReadabilityNumber min={0} max={4} step={0.5} value={scopedReadability.nudgeStrength} onValue={n => setScopedReadability('nudgeStrength', n)} />
            <span className="prefs-num-unit">em</span>
          </div>
        </PrefSubsection>

        <PrefSubsection title="Touch resize stickiness">
          <div className="prefs-hint">
            Keeps single-axis pinches straight until you pull past the break distance, then matches your fingers 1:1.
          </div>
          <CurveEditor
            value={prefs.touchResizeAxisCurve}
            onChange={h => setPref('touch-resize-axis-curve', normalizeTouchResizeAxisCurve(h))}
            yMin={0}
            yMax={1}
            clampY
            xLabels={['Stuck', 'Break']}
            yLabels={['0%', '1:1']}
            ariaLabel="Touch resize elastic curve"
          />
          <div className="prefs-slider-row" style={{ marginTop: 8 }}>
            <label className="prefs-slider-label" style={{ width: 60 }} htmlFor="prefs-touch-resize-breakout">Breakout</label>
            <input
              id="prefs-touch-resize-breakout"
              type="range"
              className="prefs-slider"
              style={{ minWidth: 0 }}
              min={MIN_TOUCH_RESIZE_BREAKOUT_PX}
              max={MAX_TOUCH_RESIZE_BREAKOUT_PX}
              step={4}
              value={prefs.touchResizeBreakoutPx}
              onChange={e => setPref('touch-resize-breakout-px', normalizeTouchResizeBreakoutPx(Number(e.target.value)))}
            />
            <span className="prefs-slider-value" style={{ width: 40 }}>{prefs.touchResizeBreakoutPx}px</span>
          </div>
          <div className="prefs-slider-row">
            <label className="prefs-slider-label" style={{ width: 60 }} htmlFor="prefs-touch-resize-relock">Re-lock</label>
            <input
              id="prefs-touch-resize-relock"
              type="range"
              className="prefs-slider"
              style={{ minWidth: 0 }}
              min={MIN_TOUCH_RESIZE_RELOCK_PX}
              max={MAX_TOUCH_RESIZE_RELOCK_PX}
              step={4}
              value={prefs.touchResizeRelockPx}
              onChange={e => setPref('touch-resize-relock-px', normalizeTouchResizeRelockPx(Number(e.target.value)))}
            />
            <span className="prefs-slider-value" style={{ width: 40 }}>{prefs.touchResizeRelockPx}px</span>
          </div>
          <button
            type="button"
            className="prefs-btn"
            style={{ marginTop: 2 }}
            onClick={() => {
              setPref('touch-resize-axis-curve', {
                h1: { ...DEFAULT_TOUCH_RESIZE_CURVE.h1 },
                h2: { ...DEFAULT_TOUCH_RESIZE_CURVE.h2 },
              })
              setPref('touch-resize-breakout-px', DEFAULT_TOUCH_RESIZE_BREAKOUT_PX)
              setPref('touch-resize-relock-px', DEFAULT_TOUCH_RESIZE_RELOCK_PX)
            }}
          >
            Reset default
          </button>
        </PrefSubsection>

        <PrefSubsection title="Edge-zone response curve">
          <div className="prefs-hint">
            Drag handles to shape scroll/pan velocity near viewport edges (pan mode).
          </div>
          <CurveEditor value={prefs.curve} onChange={h => setPref('response-curve', h)} />
        </PrefSubsection>

        <PrefSubsection title="Tailscale & automatic connection">
          <TailscaleSetupGuide
            tailnetHost={resolveTailnetBackend({
              ...ACTIVE_CONFIG,
              pageOrigin: typeof window !== 'undefined' ? window.location.origin : null,
            }).tailnetHost}
            compact
          />
        </PrefSubsection>

        <PrefSubsection title="Devices">
          {devices.length === 0 && <div className="prefs-hint">No devices seen yet.</div>}
          {devices.map(([id, rec]) => (
            <div className="prefs-device-row" key={id}>
              <div className="prefs-device-meta">
                <span className="prefs-device-id">{id}{id === deviceId ? ' (this device)' : ''}</span>
                <span className="prefs-device-seen">{formatLastSeen(rec?.lastSeen)}</span>
              </div>
              <input
                className="prefs-num prefs-device-name"
                style={{ textAlign: 'left' }}
                value={prefs.deviceNames[id] || ''}
                placeholder="device name"
                onChange={e => renameDevice(id, e.target.value)}
              />
            </div>
          ))}
        </PrefSubsection>

        {runningBots.length > 0 && (
          <PrefSubsection title="Bots">
            {runningBots.map(bot => {
              const botId = bot.id as string
              const enabled = prefs.botSelfCheckEnabled[botId] ?? prefs.selfCheckEnabled
              const countdown = prefs.botSelfCheckCountdown[botId] ?? prefs.selfCheckCountdown
              return (
                <div key={botId} className="prefs-bot-block">
                  <div className="prefs-bot-name">{agentDisplayLabel(bot, agents)}</div>
                  <label className="prefs-check">
                    <input type="checkbox" checked={enabled} onChange={e => setBotEnabled(botId, e.target.checked)} />
                    <span>Turn-end self-check poke</span>
                  </label>
                  <div className="prefs-num-row">
                    <span className="prefs-num-label">Countdown</span>
                    <input type="number" min={5} max={300} step={5} value={countdown} onChange={e => setBotCountdown(botId, Number(e.target.value))} className="prefs-num" />
                    <span className="prefs-num-unit">sec</span>
                  </div>
                </div>
              )
            })}
          </PrefSubsection>
        )}
      </CollapsiblePrefsSection>}

      {normalizedQuery && (Object.keys(PREFS_SEARCH_TEXT) as PrefsSectionId[]).every(id => !sectionVisible(id)) && (
        <div className="panel-empty">No settings found</div>
      )}

      {showEmergencyDump && editor && (
        <PrefSubsection title="If something is wrong">
          <EmergencyDumpButton />
        </PrefSubsection>
      )}

      <div className="prefs-footer">
        <a
          className="prefs-feedback-link"
          href="https://github.com/tlda-app/tlda/issues"
          target="_blank"
          rel="noopener noreferrer"
        >
          Report Bug / Feedback ↗
        </a>
      </div>
    </div>
  )
}
