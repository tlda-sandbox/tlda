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

interface PresentationMap {
  byAgent: Record<string, ChatPresentation>
  byPanel: Record<string, ChatPresentation>
}

function readPresentationMap(storage: Pick<Storage, 'getItem'> | null = safeLocalStorage()): PresentationMap {
  if (!storage) return { byAgent: {}, byPanel: {} }
  try {
    const raw = storage.getItem(PRESENTATION_STORE_KEY)
    if (!raw) return { byAgent: {}, byPanel: {} }
    const parsed = JSON.parse(raw)
    return {
      byAgent: parsed?.byAgent && typeof parsed.byAgent === 'object' ? { ...parsed.byAgent } : {},
      byPanel: parsed?.byPanel && typeof parsed.byPanel === 'object' ? { ...parsed.byPanel } : {},
    }
  } catch { /* corrupted local preference falls back cleanly */
    return { byAgent: {}, byPanel: {} }
  }
}

function writePresentationMap(map: PresentationMap, storage: Pick<Storage, 'setItem'> | null = safeLocalStorage()): void {
  if (!storage) return
  try {
    storage.setItem(PRESENTATION_STORE_KEY, JSON.stringify(map))
  } catch { /* storage quota exceeded or private mode */ }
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
  if (agentKey && (map.byAgent[agentKey] === 'conversational' || map.byAgent[agentKey] === 'working')) {
    return map.byAgent[agentKey]
  }
  const panelKey = String(options.panelKey || '').trim()
  if (panelKey && (map.byPanel[panelKey] === 'conversational' || map.byPanel[panelKey] === 'working')) {
    return map.byPanel[panelKey]
  }
  return options.surface === 'index' ? 'conversational' : 'working'
}

export function setChatPresentationOverride(options: {
  presentation: ChatPresentation
  agentId?: string | null
  panelKey?: string | null
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
}): void {
  const storage = options.storage !== undefined ? options.storage : safeLocalStorage()
  const map = readPresentationMap(storage)
  const agentKey = String(options.agentId || '').trim()
  const panelKey = String(options.panelKey || '').trim()
  if (agentKey) map.byAgent[agentKey] = options.presentation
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
    // Preserve chosen presentation across the move on the canonical agent id.
    setChatPresentationOverride({
      presentation: record.presentation,
      agentId: record.agentId,
      storage,
    })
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

function eventIsBlockingFailure(event: any, meta: Record<string, any> | null): boolean {
  if (!event) return false
  const type = String(event?.type || event?.event_type || '')
  // Routine failed tool calls (e.g. grep exit 1 or missing CLI) belong in Details,
  // not dumped as Working-mode terminal boxes into the main conversation stream.
  if (type === 'activity' || event._activity) return false
  if (event._failed || event._error || event.error) return true
  if (type === 'kill-session') return true
  const text = String(event.text || event.message || '').toLowerCase()
  if (event._evType === 'system_notice' && /(failed|error|unreachable|crashed|dead|refused)/i.test(text)) return true
  if (meta?.fatal || meta?.blocked) return true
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
 * - `'primary'`: direct human ↔ active-agent chat turns, explicit requests for
 *   human input (`plan_approval`, `terminal_attention`), and real blocking
 *   failures (`_failed` send, `kill-session`).
 * - `'detail'`: incidental progress, tool calls (`activity`, including routine
 *   tool errors), delegations, reports/task_done cards, build notices, timers,
 *   interrupts, and terminal cards for this agent — hidden from the main stream
 *   by default and inspectable on demand via the quiet inline `Details` toggle.
 * - `'unrelated'`: ambient agent-to-agent chatter not involving the human, and
 *   traffic from other agents in a busy fleet not participating in this thread.
 */
export function classifyConversationalEvent(
  event: any,
  activeParticipantIds: ReadonlySet<string> | null,
  humanId?: string | null,
): ConversationalEventBucket {
  if (!event) return 'detail'
  const type = String(event.type || event.event_type || '')
  const evType = String(event._evType || '')
  const meta = parseEventMeta(event)
  const from = String(event.from || event.from_id || '')
  const to = String(event.to || event.to_id || '')
  const addressed: string[] = Array.isArray(event.addressed_to)
    ? event.addressed_to.map(String)
    : Array.isArray(meta?.addressed_to)
      ? meta.addressed_to.map(String)
      : []
  const recipients: string[] = Array.isArray(event.recipients) ? event.recipients.map(String) : []
  const targets = addressed.length > 0 ? addressed : [...recipients, ...(to ? [to] : [])]
  const owner = String(event.agent || event.agent_id || event._agent || event._agentId || '')

  const isBuildCard = meta?.type === 'build_result' || from === 'fleet:tlda'
  const isSystem = !from || from === 'system' || from === 'fleet:tlda'

  const participants = [from, owner, ...targets].filter(Boolean)
  const touchesActiveAgent = !activeParticipantIds || activeParticipantIds.size === 0
    ? true
    : participants.some(id => activeParticipantIds.has(id))
  const touchesHumanOnly = Boolean(humanId && participants.length > 0 && participants.every(id => id === humanId))

  if (isBuildCard) {
    return touchesActiveAgent ? 'detail' : 'unrelated'
  }

  if (activeParticipantIds && activeParticipantIds.size > 0 && !isSystem) {
    if (!touchesActiveAgent && !touchesHumanOnly) {
      return 'unrelated'
    }
  }

  if (eventIsInputRequest(event, meta)) return 'primary'
  if (eventIsBlockingFailure(event, meta)) return 'primary'

  // Task delegations and task completions carry task titles/bookkeeping rather
  // than agent prose — keep them folded under Details so a finished task's
  // title never renders as if the agent had spoken it (#12671117).
  if (
    type === 'delegate' || evType === 'delegate'
    || type === 'task_done' || evType === 'task_done'
  ) {
    return 'detail'
  }

  // Reports: when an agent's actual answer to the human arrives as a report
  // with substantive prose, keep it in the main conversation as plain prose.
  // Fold short receipts or peer-addressed reports into Details (or unrelated).
  if (type === 'report' || evType === 'report') {
    const hasExplicitTargets = targets.length > 0
    const addressedToHuman = !humanId
      ? true
      : (targets.includes(humanId) || recipients.includes(humanId) || to === humanId || !hasExplicitTargets)
    const body = String(event.text || event._summary || '').trim()
    const substantiveProse = body.length >= 24 && !/^(done|completed|finished|ok|acknowledged|received|queued)\.?$/i.test(body)
    if (addressedToHuman && substantiveProse) {
      return 'primary'
    }
    return addressedToHuman ? 'detail' : 'unrelated'
  }

  if (type === 'activity' || event._activity || type === 'timer' || type === 'interrupt' || type === 'terminal_card') {
    return 'detail'
  }

  if (type === 'chat') {
    if (evType === 'system_notice') return 'detail'
    // In a real busy fleet, an agent (e.g. a lead/coordinator) chats constantly
    // with peer agents. Only turns involving the human belong in the human's
    // conversational stream; peer-to-peer ambient chatter stays out.
    if (humanId) {
      const fromHuman = from === humanId
      const toHuman = targets.includes(humanId) || recipients.includes(humanId) || to === humanId
      if (!fromHuman && !toHuman) {
        return 'unrelated'
      }
    }
    return 'primary'
  }

  return 'detail'
}

/**
 * Resolve the single continuous edge-to-edge background color for Conversational
 * mode so `html`, `body`, `<meta name="theme-color">`, the conversation surface,
 * and the below-the-fold scroll area stay seamless with zero color seams.
 */
export function resolveConversationalSurfaceBg(
  family: string | null | undefined,
  isDark: boolean,
): string {
  const f = String(family || '').trim().toLowerCase()
  if (isDark) {
    if (f === 'warm') return '#1b191c'
    if (f === 'fog') return '#192024'
    if (f === 'power') return '#0a0a0c'
    return '#17181c'
  }
  if (f === 'warm') return '#faf7f2'
  if (f === 'fog') return '#f3f7f8'
  return '#ffffff'
}

/**
 * Resolve raw `fleet:<id>` agent IDs in conversational HTML to plain readable
 * agent names without adding Working-mode rainbow colors or `.ref-chip` boxes.
 */
export function resolveConversationalPlainReferences(
  html: string,
  agents: ReadonlyArray<{ id?: string | null; friendly_name?: string | null; name?: string | null }>,
): string {
  if (!html || !html.includes('fleet:')) return html
  const byId = new Map<string, string>()
  for (const agent of agents || []) {
    const id = String(agent?.id || '').trim()
    const label = String(agent?.friendly_name || agent?.name || '').trim()
    if (id && label) byId.set(id, label)
  }
  if (byId.size === 0) return html
  const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const replaceIds = (text: string) => text.replace(/\bfleet:[a-z0-9][a-z0-9_-]*/gi, (match) => {
    const found = byId.get(match)
    return found ? escapeHtml(found) : match
  })
  const parts = String(html).match(/<[^>]*>|[^<]+/g) || []
  const out: string[] = []
  let pre = 0
  let skip = 0
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (part.startsWith('<')) {
      if (/^<pre\b/i.test(part)) pre++
      else if (/^<\/pre>/i.test(part)) pre = Math.max(0, pre - 1)
      if (skip > 0) {
        if (/^<(a|template|span)\b/i.test(part)) skip++
        else if (/^<\/(a|template|span)>/i.test(part)) skip--
      } else if (/^<(a|template)\b/i.test(part) || /^<span\b[^>]*class="[^"]*\bkatex\b/i.test(part)) {
        skip = 1
      } else if (pre === 0 && /^<code>$/i.test(part) && parts[i + 2] && /^<\/code>$/i.test(parts[i + 2]) && !parts[i + 1].startsWith('<')) {
        const inner = parts[i + 1].trim()
        const resolved = byId.get(inner)
        if (resolved) {
          out.push(escapeHtml(resolved))
          i += 2
          continue
        }
      }
      out.push(part)
      continue
    }
    out.push(pre === 0 && skip === 0 ? replaceIds(part) : part)
  }
  return out.join('')
}

export function conversationalEventKey(event: any, fallbackIndex = 0): string {
  return String(event?._dbId || event?._tempId || `${event?.timestamp || fallbackIndex}:${event?.from || ''}:${fallbackIndex}`)
}

export function partitionConversationalEvents<T>(
  events: readonly T[],
  activeParticipantIds: ReadonlySet<string> | null,
  humanId?: string | null,
): { primary: T[]; details: T[]; unrelatedCount: number } {
  const { primary, details, unrelatedCount } = partitionConversationalTurns(events, activeParticipantIds, humanId)
  return { primary, details, unrelatedCount }
}

/**
 * Partition conversational events and attach each run of folded detail steps
 * directly to the turn they belong to in the chat history (keyed by primary
 * event object identity, never bolted onto the top of the composer as a footer).
 */
export function partitionConversationalTurns<T>(
  events: readonly T[],
  activeParticipantIds: ReadonlySet<string> | null,
  humanId?: string | null,
  options?: { isAgentBusy?: boolean },
): {
  primary: T[]
  detailsByTurn: Map<T, T[]>
  trailingDetails: T[]
  details: T[]
  unrelatedCount: number
} {
  const primary: T[] = []
  const details: T[] = []
  const detailsByTurn = new Map<T, T[]>()
  let pendingDetails: T[] = []
  let lastPrimaryEvent: T | null = null
  let lastPrimaryIsFromHuman = false
  let unrelatedCount = 0

  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    const bucket = classifyConversationalEvent(event, activeParticipantIds, humanId)
    if (bucket === 'unrelated') {
      unrelatedCount += 1
      continue
    }
    if (bucket === 'detail') {
      details.push(event)
      pendingDetails.push(event)
      continue
    }
    primary.push(event)
    const senderRecord = event && typeof event === 'object' ? (event as { from?: unknown; from_id?: unknown }) : null
    const from = String(senderRecord?.from || senderRecord?.from_id || '')
    const isFromHuman = Boolean(humanId && from === humanId)
    if (pendingDetails.length > 0) {
      if (!isFromHuman) {
        detailsByTurn.set(event, pendingDetails)
      } else if (lastPrimaryEvent) {
        const existing = detailsByTurn.get(lastPrimaryEvent)
        detailsByTurn.set(lastPrimaryEvent, existing ? [...existing, ...pendingDetails] : pendingDetails)
      }
      pendingDetails = []
    }
    lastPrimaryEvent = event
    lastPrimaryIsFromHuman = isFromHuman
  }

  // While the agent is actively working (thinking/compacting or running a live
  // tool), hold newly arriving trailing steps out of the previous assistant
  // reply so nothing already on screen jumps while the user is reading
  // (#12653717). Once idle, attach any completed follow-up steps cleanly to
  // the last assistant reply so Details keeps uniform turn spacing and never
  // snaps on a later send (#12652674).
  const hasRunningTrailingTool = pendingDetails.some(ev => {
    const rec = ev && typeof ev === 'object' ? (ev as { type?: unknown; _toolStatus?: unknown; metadata?: { status?: unknown } }) : null
    if (rec?.type !== 'activity') return false
    const st = String(rec._toolStatus || rec.metadata?.status || '').toLowerCase()
    return st === 'started'
  })
  if (pendingDetails.length > 0 && lastPrimaryEvent && !lastPrimaryIsFromHuman && !options?.isAgentBusy && !hasRunningTrailingTool) {
    const existing = detailsByTurn.get(lastPrimaryEvent)
    detailsByTurn.set(lastPrimaryEvent, existing ? [...existing, ...pendingDetails] : pendingDetails)
    pendingDetails = []
  }

  return {
    primary,
    detailsByTurn,
    trailingDetails: pendingDetails,
    details,
    unrelatedCount,
  }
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

export function mergeDictationIntoDraft(existingDraft: string, spokenBuffer: string): string {
  const base = String(existingDraft || '')
  const spoken = String(spokenBuffer || '').trim()
  if (!spoken) return base
  if (!base.trim()) return spoken
  const sep = /[\s\n]$/.test(base) ? '' : ' '
  return `${base}${sep}${spoken}`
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
const OPAQUE_FLEET_HEX_ID_RE = /^(?:fleet:)?[0-9a-f]{8,}$/i

export function isOpaqueFleetHexId(value: string | null | undefined): boolean {
  const s = String(value || '').trim()
  return Boolean(s && OPAQUE_FLEET_HEX_ID_RE.test(s))
}

export function formatReadableAgentTitle(name: string | null | undefined, id?: string | null): string {
  const raw = String(name || '').trim()
  if (raw && !isOpaqueFleetHexId(raw)) {
    return raw.startsWith('fleet:') ? raw.slice('fleet:'.length) : raw
  }
  const fallback = String(id || '').trim()
  if (fallback && !isOpaqueFleetHexId(fallback)) {
    return fallback.startsWith('fleet:') ? fallback.slice('fleet:'.length) : fallback
  }
  return ''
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

export interface ConversationalDictationStatus {
  kind: 'starting' | 'listening' | 'paused' | 'reconnecting' | 'error'
  message: string
  canRetry: boolean
}

export interface ConversationalDictationPollState {
  startedAt: number
  hasOpened: boolean
  micDeadSince: number | null
  reconnectingSince: number | null
}

export const DICTATION_REOPEN_GRACE_MS = 4000

const MIC_PERMISSION_FAILURE_RE = /\b(permission|denied|not\s*allowed|notallowed|refused|blocked|off\s+in\s+settings)\b/i

export function isMicPermissionFailure(message: string | null | undefined): boolean {
  return Boolean(message && MIC_PERMISSION_FAILURE_RE.test(message))
}

/**
 * Map a voice status snapshot into the calm inline Conversational dictation
 * state. Grants a fresh reopen grace window every time the microphone drops
 * (e.g., iOS ending a track while `voice.mjs` restarts it ~500ms later) or the
 * connection briefly reconnects/buffers, keeps error copy short enough to fit
 * cleanly at 375px, and omits Retry when microphone permission is denied in
 * system Settings.
 */
export function resolveConversationalDictationStatus(
  snap: {
    backend: string
    statusWord: string | null
    reason: string | null
    hardFailure: string | null
    micOpen: boolean
    micWarning: { detail?: string | null } | null
    paused: boolean
  },
  state: ConversationalDictationPollState,
  now: number,
): ConversationalDictationStatus {
  if (snap.micOpen) {
    state.hasOpened = true
    state.micDeadSince = null
  }

  // Background/lock pause on iOS: capture is stopped until the user taps.
  if (snap.paused || snap.statusWord === 'paused') {
    state.micDeadSince = null
    state.reconnectingSince = null
    return {
      kind: 'paused',
      message: 'Paused. Tap to continue',
      canRetry: false,
    }
  }

  // Genuine immediate hard failures (e.g., permission denied, no backend).
  if (snap.hardFailure || snap.backend === 'none') {
    state.micDeadSince = null
    state.reconnectingSince = null
    if (isMicPermissionFailure(snap.hardFailure)) {
      return {
        kind: 'error',
        message: 'Microphone is off in Settings',
        canRetry: false,
      }
    }
    return {
      kind: 'error',
      message: 'Microphone stopped',
      canRetry: true,
    }
  }

  // Startup OR mid-recording mic restart (e.g. iOS ending the track and
  // voice.mjs reopening ~500ms later): stay completely quiet during the grace
  // window instead of flashing a red warning mid-sentence.
  if (snap.statusWord === 'mic dead') {
    state.reconnectingSince = null
    if (state.micDeadSince === null) state.micDeadSince = now
    if (now - state.micDeadSince < DICTATION_REOPEN_GRACE_MS) {
      return {
        kind: state.hasOpened ? 'listening' : 'starting',
        message: '',
        canRetry: false,
      }
    }
    if (isMicPermissionFailure(snap.reason)) {
      return {
        kind: 'error',
        message: 'Microphone is off in Settings',
        canRetry: false,
      }
    }
    return {
      kind: 'error',
      message: 'Microphone stopped',
      canRetry: true,
    }
  }

  state.micDeadSince = null

  if (snap.statusWord === 'buffered' && !snap.reason) {
    state.reconnectingSince = null
    return {
      kind: state.hasOpened ? 'listening' : 'starting',
      message: '',
      canRetry: false,
    }
  }

  // Brief connection blip or queued speech behind the recognizer: stay quiet
  // for a fresh 4s window starting when the state begins; if it lasts, show
  // muted "Reconnecting…" (never red).
  if (snap.statusWord === 'reconnecting' || (snap.statusWord === 'buffered' && snap.reason)) {
    if (state.reconnectingSince === null) state.reconnectingSince = now
    if (now - state.reconnectingSince < DICTATION_REOPEN_GRACE_MS) {
      return {
        kind: state.hasOpened ? 'listening' : 'starting',
        message: '',
        canRetry: false,
      }
    }
    return {
      kind: 'reconnecting',
      message: 'Reconnecting…',
      canRetry: true,
    }
  }

  state.reconnectingSince = null

  // Never nag the speaker for pausing to think when the mic is open.
  // Only surface an explicit hardware/external silent-mic fault.
  if (snap.micWarning) {
    return {
      kind: 'error',
      message: 'Microphone stopped',
      canRetry: true,
    }
  }

  return {
    kind: state.hasOpened ? 'listening' : 'starting',
    message: '',
    canRetry: false,
  }
}

export interface ConversationalViewportMetrics {
  height: number
  below: number
}

/**
 * Compute Conversational stage height and keyboard-overlap inset from the
 * visual viewport without depending on `visualViewport.offsetTop` (so scrolling
 * with the keyboard open on iOS never redraws the index or shifts bottom space).
 */
export function resolveConversationalViewportMetrics(
  innerHeight: number,
  vvHeight: number | null | undefined,
): ConversationalViewportMetrics | null {
  const h = Math.round(vvHeight || innerHeight)
  if (!(h > 200)) return null
  const below = vvHeight ? Math.max(0, Math.round(innerHeight - vvHeight)) : 0
  return { height: h, below }
}

/**
 * Keep the open conversation picker's row order completely frozen while visible
 * so background refreshes or newly arriving unread messages never shift rows
 * under a finger (`#12673014`). Live unread dots and resolved names still
 * update in place without moving any item.
 */
export function projectFrozenPickerOptions<T extends { id: string }>(
  frozenSnapshot: readonly T[] | null,
  liveOptions: readonly T[],
): readonly T[] {
  if (!frozenSnapshot || frozenSnapshot.length === 0) return liveOptions
  const byId = new Map<string, T>()
  for (const item of liveOptions) byId.set(item.id, item)
  return frozenSnapshot.map(item => byId.get(item.id) ?? item)
}
