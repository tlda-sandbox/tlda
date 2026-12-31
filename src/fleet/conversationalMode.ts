/**
 * Conversational TLDA — pure state, opt-in gating, presentation persistence,
 * signal-vs-noise event classification, deferred dictation draft merging, and
 * unified Move-to-Project state modeling.
 *
 * Strictly opt-in and reversible: production defaults stay 100% unchanged
 * unless explicitly enabled via `?conversational=1` (persisted per tab in
 * sessionStorage; `?conversational=0` exits immediately) or the opt-in
 * `conversational-tlda-trial` preference (default `false`).
 */

export type ChatPresentation = 'conversational' | 'working'
export type ChatSurface = 'index' | 'canvas'

const SESSION_TRIAL_KEY = 'tlda:conversational-trial:v1'
const PRESENTATION_STORE_KEY = 'tlda:conversational-presentation:v1'
const MOVED_AGENT_STORE_KEY = 'tlda:conversational-moved-agents:v1'

const trialListeners = new Set<() => void>()
const presentationListeners = new Set<() => void>()

function safeSessionStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null
  } catch { /* private browsing or restricted storage */
    return null
  }
}

function safeLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch { /* private browsing or restricted storage */
    return null
  }
}

export function isConversationalTrialEnabled(options?: {
  search?: string
  session?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
  prefEnabled?: boolean
}): boolean {
  const search = options?.search ?? (typeof window !== 'undefined' ? window.location.search : '')
  const session = options?.session !== undefined ? options.session : safeSessionStorage()
  const params = new URLSearchParams(search)
  const raw = params.get('conversational')
  if (raw === '1' || raw === 'true') {
    try { session?.setItem(SESSION_TRIAL_KEY, '1') } catch { /* storage quota or restricted context */ }
    return true
  }
  if (raw === '0' || raw === 'false') {
    try { session?.removeItem(SESSION_TRIAL_KEY) } catch { /* storage quota or restricted context */ }
    return false
  }
  try {
    if (session?.getItem(SESSION_TRIAL_KEY) === '1') return true
  } catch { /* storage unavailable in sandboxed iframe */ }
  return options?.prefEnabled === true
}

export function setConversationalTrialSession(enabled: boolean): void {
  const session = safeSessionStorage()
  try {
    if (enabled) session?.setItem(SESSION_TRIAL_KEY, '1')
    else session?.removeItem(SESSION_TRIAL_KEY)
  } catch { /* ignore unavailable session storage */ }
  for (const listener of trialListeners) listener()
}

export function subscribeConversationalTrial(listener: () => void): () => void {
  trialListeners.add(listener)
  return () => { trialListeners.delete(listener) }
}

/** An agent's choice is kept apart for the front page (`byAgent`) and for
 *  papers (`byAgentOnCanvas`): one made in one place is not made in the other. */
interface PresentationMap {
  byAgentOnCanvas: Record<string, ChatPresentation>
  byAgent: Record<string, ChatPresentation>
  byPanel: Record<string, ChatPresentation>
}

function readPresentationMap(storage: Pick<Storage, 'getItem'> | null = safeLocalStorage()): PresentationMap {
  const empty = { byAgent: {}, byAgentOnCanvas: {}, byPanel: {} }
  if (!storage) return empty
  try {
    const raw = storage.getItem(PRESENTATION_STORE_KEY)
    if (!raw) return empty
    const parsed = JSON.parse(raw)
    return {
      byAgent: parsed?.byAgent && typeof parsed.byAgent === 'object' ? { ...parsed.byAgent } : {},
      byAgentOnCanvas: parsed?.byAgentOnCanvas && typeof parsed.byAgentOnCanvas === 'object' ? { ...parsed.byAgentOnCanvas } : {},
      byPanel: parsed?.byPanel && typeof parsed.byPanel === 'object' ? { ...parsed.byPanel } : {},
    }
  } catch { /* corrupted local preference falls back cleanly */
    return empty
  }
}

function writePresentationMap(map: PresentationMap, storage: Pick<Storage, 'setItem'> | null = safeLocalStorage()): void {
  if (!storage) return
  try {
    storage.setItem(PRESENTATION_STORE_KEY, JSON.stringify(map))
  } catch { /* storage quota exceeded or private mode */ }
}

function agentChoices(map: PresentationMap, surface: ChatSurface): Record<string, ChatPresentation> {
  return surface === 'canvas' ? map.byAgentOnCanvas : map.byAgent
}

export function resolveChatPresentation(options: {
  surface: ChatSurface
  trialEnabled: boolean
  agentId?: string | null
  panelKey?: string | null
  storage?: Pick<Storage, 'getItem'> | null
}): ChatPresentation {
  if (!options.trialEnabled) return 'working'
  const map = readPresentationMap(options.storage)
  const agentKey = String(options.agentId || '').trim()
  const byAgent = agentChoices(map, options.surface)
  if (agentKey && (byAgent[agentKey] === 'conversational' || byAgent[agentKey] === 'working')) {
    return byAgent[agentKey]
  }
  const panelKey = String(options.panelKey || '').trim()
  if (panelKey && (map.byPanel[panelKey] === 'conversational' || map.byPanel[panelKey] === 'working')) {
    return map.byPanel[panelKey]
  }
  return options.surface === 'index' ? 'conversational' : 'working'
}

export function setChatPresentationOverride(options: {
  surface: ChatSurface
  presentation: ChatPresentation
  agentId?: string | null
  panelKey?: string | null
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
}): void {
  const storage = options.storage !== undefined ? options.storage : safeLocalStorage()
  const map = readPresentationMap(storage)
  const agentKey = String(options.agentId || '').trim()
  const panelKey = String(options.panelKey || '').trim()
  if (agentKey) agentChoices(map, options.surface)[agentKey] = options.presentation
  if (panelKey) map.byPanel[panelKey] = options.presentation
  writePresentationMap(map, storage)
  for (const listener of presentationListeners) listener()
}

export function clearIndexWorkingOverrides(options?: {
  agentId?: string | null
  panelKey?: string | null
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
}): void {
  const storage = options?.storage !== undefined ? options.storage : safeLocalStorage()
  const map = readPresentationMap(storage)
  let changed = false
  const agentKey = String(options?.agentId || '').trim()
  const panelKey = String(options?.panelKey || '').trim()
  if (panelKey && map.byPanel[panelKey] === 'working') {
    delete map.byPanel[panelKey]
    changed = true
  }
  for (const key of Object.keys(map.byPanel)) {
    if (key.startsWith('shape:standalone-chat:index') && map.byPanel[key] === 'working') {
      delete map.byPanel[key]
      changed = true
    }
  }
  if (agentKey) {
    if (map.byAgent[agentKey] === 'working') {
      delete map.byAgent[agentKey]
      changed = true
    }
  } else {
    // When toggled from global Preferences (Chat & Activity) without an active
    // agent id, drop stale 'working' overrides so index chats immediately enter
    // Conversational mode.
    for (const key of Object.keys(map.byAgent)) {
      if (map.byAgent[key] === 'working') {
        delete map.byAgent[key]
        changed = true
      }
    }
  }
  if (changed) {
    writePresentationMap(map, storage)
    for (const listener of presentationListeners) listener()
  }
}

/**
 * Bidirectional Settings toggle for Conversational index chat (`Working` ↔
 * `Conversational`). Keeps URL query overrides, per-tab session state, durable
 * preference storage, and stale per-agent/panel `'working'` overrides in sync
 * so enabling and disabling both work cleanly from either mode on clean and
 * existing sessions.
 */
export function applyConversationalModeSetting(
  enabled: boolean,
  options?: {
    agentId?: string | null
    panelKey?: string | null
    writePref?: (enabled: boolean) => void
    locationHref?: string
    replaceUrl?: (nextUrl: string) => void
    session?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
    storage?: Pick<Storage, 'getItem' | 'setItem'> | null
  },
): void {
  const href = options?.locationHref ?? (typeof window !== 'undefined' ? window.location.href : '')
  if (href) {
    try {
      const nextUrl = new URL(href)
      if (nextUrl.searchParams.has('conversational')) {
        nextUrl.searchParams.delete('conversational')
        if (options?.replaceUrl) {
          options.replaceUrl(nextUrl.toString())
        } else if (typeof window !== 'undefined') {
          window.history.replaceState(window.history.state, '', nextUrl.toString())
        }
      }
    } catch { /* non-URL test context */ }
  }
  const session = options?.session !== undefined ? options.session : safeSessionStorage()
  try {
    if (enabled) session?.setItem(SESSION_TRIAL_KEY, '1')
    else session?.removeItem(SESSION_TRIAL_KEY)
  } catch { /* ignore unavailable session storage */ }
  options?.writePref?.(enabled)
  if (enabled) {
    clearIndexWorkingOverrides({
      agentId: options?.agentId,
      panelKey: options?.panelKey,
      storage: options?.storage,
    })
  }
  for (const listener of trialListeners) listener()
}

export function subscribeChatPresentation(listener: () => void): () => void {
  presentationListeners.add(listener)
  return () => { presentationListeners.delete(listener) }
}

export interface SimulatedMovedAgentRecord {
  agentId: string
  agentName: string
  targetProject: string
  targetTitle: string
  presentation: ChatPresentation
  movedAt: string
  simulated: true
}

export function recordSimulatedAgentMove(
  record: SimulatedMovedAgentRecord,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = safeLocalStorage(),
): void {
  if (!storage) return
  try {
    const raw = storage.getItem(MOVED_AGENT_STORE_KEY)
    const map = raw ? JSON.parse(raw) : {}
    map[record.agentId] = record
    storage.setItem(MOVED_AGENT_STORE_KEY, JSON.stringify(map))
    // Preserve chosen presentation across the move on the canonical agent id,
    // in the paper it moves to as well as where it was.
    for (const surface of ['index', 'canvas'] as const) {
      setChatPresentationOverride({
        surface,
        presentation: record.presentation,
        agentId: record.agentId,
        storage,
      })
    }
  } catch { /* storage unavailable in sandbox */ }
}

export function getSimulatedAgentMove(
  agentId: string | null | undefined,
  storage: Pick<Storage, 'getItem'> | null = safeLocalStorage(),
): SimulatedMovedAgentRecord | null {
  if (!agentId || !storage) return null
  try {
    const raw = storage.getItem(MOVED_AGENT_STORE_KEY)
    if (!raw) return null
    const map = JSON.parse(raw)
    const rec = map?.[agentId]
    return rec && typeof rec === 'object' ? (rec as SimulatedMovedAgentRecord) : null
  } catch { /* malformed move cache ignored */
    return null
  }
}

export type ConversationalEventBucket = 'primary' | 'detail' | 'unrelated'

function parseEventMeta(event: any): Record<string, any> | null {
  const raw = event?.metadata
  if (!raw) return null
  if (typeof raw === 'object') return raw
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) } catch { /* unparseable metadata string */ return null }
  }
  return null
}

function eventIsFailure(event: any, meta: Record<string, any> | null): boolean {
  if (!event) return false
  if (event._failed || event._error || event.error) return true
  const status = String(meta?.status || event._toolStatus || '').toLowerCase()
  if (status === 'error' || status === 'failed') return true
  if (meta?.result?.error || event._toolResult?.error || meta?.buildFailed) return true
  const text = String(event.text || event.message || '').toLowerCase()
  if (event.type === 'kill-session') return true
  if (event._evType === 'system_notice' && /(failed|error|unreachable|crashed|dead|refused)/i.test(text)) return true
  return false
}

function eventIsInputRequest(event: any, meta: Record<string, any> | null): boolean {
  const type = String(event?.type || event?.event_type || '')
  if (type === 'plan_approval' || type === 'terminal_attention') return true
  if (meta?.needsInput || meta?.requiresApproval || meta?.requestFeedback) return true
  return false
}

/**
 * Partition events in Conversational presentation:
 * - `'primary'`: human/agent chat turns, report/task_done completions, failures,
 *   and requests for user input — strictly belonging to the active conversation.
 * - `'detail'`: incidental progress, tool calls (`activity`), timers, interrupts,
 *   and terminal cards for this agent — hidden from the main transcript by default
 *   and inspectable on demand via the quiet `Details` disclosure.
 * - `'unrelated'`: traffic from other agents in a busy fleet not participating in
 *   this conversation.
 */
export function classifyConversationalEvent(
  event: any,
  activeParticipantIds: ReadonlySet<string> | null,
  humanId?: string | null,
): ConversationalEventBucket {
  if (!event) return 'detail'
  const type = String(event.type || event.event_type || '')
  const meta = parseEventMeta(event)
  const from = String(event.from || event.from_id || '')
  const to = String(event.to || event.to_id || '')
  const recipients: string[] = Array.isArray(event.recipients) ? event.recipients.map(String) : []
  const owner = String(event.agent || event.agent_id || '')

  const isSystem = !from || from === 'system' || from === 'fleet:tlda'
  if (activeParticipantIds && activeParticipantIds.size > 0 && !isSystem) {
    const participants = [from, to, owner, ...recipients].filter(Boolean)
    const touchesActiveAgent = participants.some(id => activeParticipantIds.has(id))
    const touchesHumanOnly = humanId && participants.length > 0 && participants.every(id => id === humanId)
    if (!touchesActiveAgent && !touchesHumanOnly) {
      return 'unrelated'
    }
  }

  if (eventIsInputRequest(event, meta)) return 'primary'
  if (eventIsFailure(event, meta)) return 'primary'

  if (type === 'chat' || type === 'report' || type === 'task_done' || type === 'delegate') {
    if (event._evType === 'system_notice' && !eventIsFailure(event, meta)) return 'detail'
    return 'primary'
  }

  if (type === 'activity' || type === 'timer' || type === 'interrupt' || type === 'terminal_card') {
    return 'detail'
  }

  return 'detail'
}

export function partitionConversationalEvents<T>(
  events: readonly T[],
  activeParticipantIds: ReadonlySet<string> | null,
  humanId?: string | null,
): { primary: T[]; details: T[]; unrelatedCount: number } {
  const primary: T[] = []
  const details: T[] = []
  let unrelatedCount = 0
  for (const event of events) {
    const bucket = classifyConversationalEvent(event, activeParticipantIds, humanId)
    if (bucket === 'primary') primary.push(event)
    else if (bucket === 'detail') details.push(event)
    else unrelatedCount += 1
  }
  return { primary, details, unrelatedCount }
}

/**
 * Hosted / non-daemon seats (such as ChatGPT/`dot` or stateless bots) have no
 * local daemon `mintStore` or `permissionLedger` entry, so local workspace
 * relocation is unavailable for them (`#12616982`).
 */
export function isHostedNonDaemonSeat(agent: {
  id?: string | null
  friendly_name?: string | null
  name?: string | null
  human?: boolean
  runtime_status?: { kind?: string | null } | null
  metadata?: Record<string, unknown> | null
} | null | undefined): boolean {
  if (!agent) return false
  const id = String(agent.id || '')
  const name = String(agent.friendly_name || agent.name || '').toLowerCase()
  const kind = String(agent.runtime_status?.kind || '').toLowerCase()
  if (id.startsWith('fleet:chatgpt-') || id.startsWith('fleet:bot-')) return true
  if (kind === 'hosted' || kind === 'bot' || kind === 'chatgpt' || kind === 'human') return true
  if (name === 'dot' && id.includes('chatgpt')) return true
  if (agent.metadata?.hosted === true || agent.metadata?.provider === 'chatgpt') return true
  return false
}

export interface ProjectMoveChoice {
  key: string
  title: string
}

const DIRECT_MOVE_PATTERNS = [
  /\b(?:please\s+)?move\s+(?:yourself|this(?:\s+chat|\s+conversation|\s+agent)?|us|over)?\s*(?:in)?to\s+(?:the\s+)?(?:project\s+)?["'`]?([a-z0-9][a-z0-9 _.-]{1,60})["'`]?/i,
  /\b(?:please\s+)?switch\s+(?:yourself|this(?:\s+chat|\s+agent)?)?\s*to\s+(?:the\s+)?project\s+["'`]?([a-z0-9][a-z0-9 _.-]{1,60})["'`]?/i,
  /\b(?:please\s+)?take\s+(?:this|yourself|us)\s+(?:in)?to\s+(?:the\s+)?(?:project\s+)?["'`]?([a-z0-9][a-z0-9 _.-]{1,60})["'`]?/i,
]

export function detectDirectMoveRequest(
  rawText: string,
  projects: readonly ProjectMoveChoice[],
): ProjectMoveChoice | null {
  const text = String(rawText || '').trim()
  if (!text || projects.length === 0) return null
  for (const re of DIRECT_MOVE_PATTERNS) {
    const match = text.match(re)
    if (!match?.[1]) continue
    const candidate = match[1].trim().replace(/[?.!,;:]+$/, '').trim().toLowerCase()
    if (!candidate) continue
    // Exact key or title match first
    const exact = projects.find(p => p.key.toLowerCase() === candidate || p.title.toLowerCase() === candidate)
    if (exact) return exact
    // Prefix or whole-word substring match (longest key/title first so specific matches win)
    const sorted = [...projects].sort((a, b) => b.key.length - a.key.length)
    const partial = sorted.find(p => {
      const k = p.key.toLowerCase()
      const t = p.title.toLowerCase()
      return candidate.startsWith(k) || candidate.startsWith(t) || k === candidate.replace(/\s+/g, '-')
    })
    if (partial) return partial
  }
  return null
}

export function buildNewChatAgentName(existingNames: Iterable<string>): string {
  const taken = new Set<string>()
  for (const n of existingNames) {
    const cleaned = String(n || '').trim().toLowerCase()
    if (cleaned) taken.add(cleaned)
  }
  for (let i = 1; i <= 999; i++) {
    const candidate = `chat-${i}`
    if (!taken.has(candidate)) return candidate
  }
  return `chat-${Date.now().toString(36).slice(-4)}`
}

/**
 * Pure deferred-dictation helpers: accumulate edits from `src/voice.mjs`'s
 * `voiceSpanEdit` without touching the visible textarea during recording, then
 * merge cleanly into the editable composer draft on Stop (or discard on Cancel).
 */
export function applyDeferredDictationEdit(buffer: string, from: number, to: number, insert: string): string {
  const safeFrom = Math.max(0, Math.min(buffer.length, Number.isFinite(from) ? from : buffer.length))
  const safeTo = Math.max(safeFrom, Math.min(buffer.length, Number.isFinite(to) ? to : safeFrom))
  return buffer.slice(0, safeFrom) + String(insert ?? '') + buffer.slice(safeTo)
}

/** The spoken words as they go in between `before` and `after`, spaced from both. */
export function dictationBetween(before: string, spoken: string, after: string): string {
  const words = String(spoken || '').trim()
  if (!words) return ''
  return (before && !/\s$/.test(before) ? ' ' : '') + words + (after && !/^[\s.,;:!?)\]]/.test(after) ? ' ' : '')
}

/** Puts spoken words in at the cursor, as one step that Undo takes back out.
 *  Without `focus`, for when you have gone on to write somewhere else. */
export function insertDictation(field: HTMLTextAreaElement, spoken: string, focus = true): void {
  const { value, selectionStart: from, selectionEnd: to } = field
  const words = dictationBetween(value.slice(0, from), spoken, value.slice(to))
  if (!words) return
  if (focus) {
    field.focus({ preventScroll: true })
    // Deprecated, and still the only edit a page can make that Undo knows about.
    if (document.execCommand('insertText', false, words)) return
  }
  field.setRangeText(words, from, to, 'end')
  field.dispatchEvent(new Event('input', { bubbles: true }))
}

export type MoveStepId = 'finishing_turn' | 'moving_workspace' | 'waking' | 'verifying'

export interface MoveStepDescriptor {
  id: MoveStepId
  label: string
}

export const SIMULATED_MOVE_STEPS: readonly MoveStepDescriptor[] = [
  { id: 'finishing_turn', label: 'Finishing current turn' },
  { id: 'moving_workspace', label: 'Updating project label, workspace cwd & human-clamped permissions' },
  { id: 'waking', label: 'Waking agent with migrated session' },
  { id: 'verifying', label: 'Verifying destination workspace' },
]

export type MoveLifecycleState =
  | { status: 'idle' }
  | {
      status: 'running'
      stepIndex: number
      targetProject: string
      targetTitle: string
      agentId: string
      agentName: string
      presentation: ChatPresentation
      draftSnapshot: string
      attempt: number
      simulated: true
    }
  | {
      status: 'failed'
      failedStepIndex: number
      error: string
      targetProject: string
      targetTitle: string
      agentId: string
      agentName: string
      presentation: ChatPresentation
      draftSnapshot: string
      attempt: number
      simulated: true
    }
  | {
      status: 'done'
      targetProject: string
      targetTitle: string
      agentId: string
      agentName: string
      presentation: ChatPresentation
      draftSnapshot: string
      attempt: number
      simulated: true
      openUrl: string
    }

export function buildMovedProjectUrl(targetProject: string, agentId: string, presentation: ChatPresentation): string {
  const params = new URLSearchParams()
  params.set('project', targetProject)
  params.set('conversational', '1')
  if (agentId) params.set('chatAgent', agentId)
  params.set('chatPresentation', presentation)
  return `/?${params.toString()}`
}

/**
 * Responsive index layout defaults (`#12620165`):
 * - Phone & narrow iPad Split View (`< 768px` window width): `single` (tucked-away picker/drawer).
 * - Around 11-inch iPad portrait (`834px`) / landscape (`1194px`) and larger: `browse`
 *   (collapsible quiet sidebar on left, ONE active chat on right).
 */
export const BROWSE_SIDEBAR_MIN_WIDTH = 768

export type ConversationalIndexLayout = 'single' | 'browse'

export function resolveDefaultIndexLayout(viewportWidth: number): ConversationalIndexLayout {
  if (!Number.isFinite(viewportWidth) || viewportWidth < BROWSE_SIDEBAR_MIN_WIDTH) {
    return 'single'
  }
  return 'browse'
}

/**
 * Present an existing agent's title cleanly in the quiet Browse sidebar without
 * introducing a new conversation object or exposing raw `fleet:` hash prefixes
 * when a readable name exists.
 */
export function formatReadableAgentTitle(name: string | null | undefined, id?: string | null): string {
  const raw = String(name || '').trim()
  if (raw && !raw.startsWith('fleet:')) return raw
  const fallback = String(id || raw || '').trim()
  if (fallback.startsWith('fleet:')) return fallback.slice('fleet:'.length)
  return fallback || 'Conversation'
}

export const FRESH_MINT_GRACE_MS = 15_000

export interface PendingFreshMint {
  id: string
  name: string
  mintedAt: number
}

/**
 * Suppress the transient false "Filter matches no known agents" warning while
 * a freshly minted `New Chat` agent is still completing its initial daemon
 * login, while preserving genuine broken/nonexistent filter warnings and
 * letting the warning surface if startup genuinely stalls past `graceMs`.
 */
export function shouldSuppressTransientMintImpossibleFilter(options: {
  pendingMint: PendingFreshMint | null
  activeTargetTokens: readonly string[]
  knownAgents: ReadonlyArray<{ id?: string; name?: string; friendly_name?: string }>
  now?: number
  graceMs?: number
}): boolean {
  const { pendingMint, activeTargetTokens, knownAgents } = options
  if (!pendingMint) return false
  const now = options.now ?? Date.now()
  const graceMs = options.graceMs ?? FRESH_MINT_GRACE_MS
  if (now - pendingMint.mintedAt > graceMs) return false
  const matchesTarget = activeTargetTokens.some(token =>
    token === pendingMint.name || token === pendingMint.id,
  )
  if (!matchesTarget) return false
  const alreadyKnown = knownAgents.some(a =>
    a?.id === pendingMint.id
    || a?.friendly_name === pendingMint.name
    || a?.name === pendingMint.name,
  )
  return !alreadyKnown
}

export async function mintConversationalChatAgent(existingNames: Iterable<string>): Promise<
  | { ok: true; id: string; name: string }
  | { ok: false; error: string }
> {
  const desiredName = buildNewChatAgentName(existingNames)
  try {
    const res = await fetch('/api/agents/mint', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: desiredName }),
    })
    const data = await res.json().catch(() => ({ /* non-JSON mint error */ }))
    if (!res.ok) {
      return { ok: false, error: String(data?.error || `Could not start a new chat (HTTP ${res.status})`) }
    }
    const id = String(data?.agent_id || data?.agentId || data?.id || '')
    const name = String(data?.name || data?.friendly_name || desiredName)
    if (!id) {
      return { ok: false, error: 'New chat request succeeded but returned no agent id.' }
    }
    return { ok: true, id, name }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Could not reach server to start a new chat.' }
  }
}
