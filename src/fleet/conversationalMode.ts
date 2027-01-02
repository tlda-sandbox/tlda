import { isFocusSalience, type FocusSalience } from '../readabilityDefaults'
import { isFullyMarked } from '../../shared/terminal-system-markers.mjs'
import { roomyActivityLabel } from './activity-render.mjs'

export type ChatSurface = 'index' | 'canvas'

const PRESENTATION_STORE_KEY = 'tlda:conversational-presentation:v1'

const focusListeners = new Set<() => void>()

function safeLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch { /* private browsing or restricted storage */
    return null
  }
}

// The existing storage key also held display overrides. The only choice
// scoped to a panel or a conversation now is which work to show.
function readRoomyFocus(storage: Pick<Storage, 'getItem'> | null): Record<string, FocusSalience> {
  try {
    const choices = JSON.parse(storage?.getItem(PRESENTATION_STORE_KEY) || '{}')?.roomyFocus
    if (choices && typeof choices === 'object' && !Array.isArray(choices)) return choices
  } catch { /* Restricted or invalid local preferences. */ }
  return {}
}

// Earlier panels stored the menu choice by conversation and otherwise folded
// work, regardless of Compact's traffic mode. A front-page chat still has no
// persistent panel of its own.
export function getRoomyFocus(
  { panel, conversation, initial }: { panel?: string; conversation: string; initial?: unknown },
  storage: Pick<Storage, 'getItem'> | null = safeLocalStorage(),
): FocusSalience {
  const choices = readRoomyFocus(storage)
  const chosen = panel && choices[panel]
  if (isFocusSalience(chosen)) return chosen
  const saved = choices[conversation]
  if (isFocusSalience(saved)) return saved
  return isFocusSalience(initial) ? initial : 'discussion-thinking'
}

export function setRoomyFocus(key: string, value: FocusSalience | null, storage: Pick<Storage, 'getItem' | 'setItem'> | null = safeLocalStorage()) {
  const roomyFocus = readRoomyFocus(storage)
  if (value) roomyFocus[key] = value
  else delete roomyFocus[key]
  try {
    storage?.setItem(PRESENTATION_STORE_KEY, JSON.stringify({ roomyFocus }))
  } catch { /* Private mode or quota exceeded. */ }
  for (const listener of focusListeners) listener()
}

export function subscribeRoomyFocus(listener: () => void): () => void {
  focusListeners.add(listener)
  return () => { focusListeners.delete(listener) }
}

function parseEventMeta(event: any): Record<string, any> | null {
  const raw = event?.metadata
  if (!raw) return null
  if (typeof raw === 'object') return raw
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) } catch { /* unparseable metadata string */ return null }
  }
  return null
}

function eventIsInputRequest(event: any, meta: Record<string, any> | null): boolean {
  const type = String(event?.type || event?.event_type || '')
  if (type === 'plan_approval' || type === 'terminal_attention') return true
  if (meta?.needsInput || meta?.requiresApproval || meta?.requestFeedback) return true
  return false
}

type WorkLine = { start: string; label: string; until: number; recent: string[] }

// Keep just the last ten distinct lines for the current, open turn. The
// existing quiet timer picks up the newest event after a burst.
export function workLineAt(start: string, item: any, prior: WorkLine | undefined, now: number) {
  const next = roomyActivityLabel(item)
  const until = now + (next && item._isText ? 5000 : 2000)
  if (!prior || prior.start !== start) {
    const label = next || (item._isText ? 'Writing' : 'Thinking')
    return { line: { start, label, until, recent: [label] }, revisitAt: Infinity }
  }
  if (!next || prior.recent.includes(next)) return { line: prior, revisitAt: Infinity }
  if (now < prior.until) return { line: prior, revisitAt: prior.until }
  return { line: { start, label: next, until, recent: [...prior.recent.slice(-9), next] }, revisitAt: Infinity }
}

// A turn runs to the next message addressed to that speaker. History has
// no idle events. Only the open end of each speaker's conversation needs
// the live status or a short wait for more words.
export function roomyConversation(events: any[], focus: FocusSalience, {
  reader, working = new Map(), ended = new Set(), shown = new Set(), repliesWithoutWork: seen, previousLines, now = Date.now(),
}: {
  reader?: string | null
  working?: ReadonlyMap<string, number>
  ended?: ReadonlySet<string>
  shown?: ReadonlySet<number>
  repliesWithoutWork?: ReadonlySet<number>
  previousLines?: ReadonlyMap<string, WorkLine>
  now?: number
} = {}) {
  const live = new Map<string, WorkLine>()
  const thinking = new Set(working.keys())
  const repliesWithoutWork = new Set<number>()
  let revisitAt = Infinity
  if (focus === 'everything') return { lines: events, live, thinking, repliesWithoutWork, revisitAt }

  type Turn = { work: any[]; afterReply?: any; delayed?: boolean }
  const turns = new Map<string, Turn>()
  // Each direct reply closes the work that preceded it. Later work starts
  // its own group and must never move above that reply, even on reload.
  const before = new Map<any, any[]>()
  const after = new Map<any, any[]>()
  const answers = new Set<any>()
  const talk = new Set<any>()
  function finish(from: string, atEnd = false, reply?: any) {
    const since = working.get(from)
    if (reply && since != null && Date.parse(reply.timestamp) >= since) thinking.delete(from)
    const turn = turns.get(from)
    if (!turn) return
    turns.delete(from)
    const { work, afterReply } = turn
    const last = work.at(-1)
    if (!last) return
    const current = atEnd && !ended.has(from)
    const running = current && since != null && !reply
    let answer
    if (last._isText && !reply && !afterReply) {
      const received = last._liveActivityReceivedAt ?? (running ? Date.parse(last.timestamp) : 0)
      const due = received + 4000
      if (current && received && now < due && !shown.has(last._dbId)) {
        revisitAt = Math.min(revisitAt, due)
      } else {
        answer = work.pop()
        answers.add(answer)
        if (since != null && Date.parse(answer.timestamp) >= since) thinking.delete(from)
      }
    }
    if (focus !== 'discussion-thinking' || !work.length) return
    const start = work[0]
    const elapsed = Date.parse((answer || reply || last).timestamp) - Date.parse(start.timestamp)
    const minutes = Math.round(elapsed / 60_000)
    const active = !answer && !reply && (running || (current && last._isText && !afterReply))
    if (active) {
      thinking.delete(from)
      const next = workLineAt(String(start._dbId ?? start.timestamp), last, previousLines?.get(from), now)
      live.set(from, next.line)
      revisitAt = Math.min(revisitAt, next.revisitAt)
    }
    if (!active && (answer || reply || afterReply) && work.every(item => item._isReasoning || item._toolName === '_reasoning')) return
    const label = active ? 'Working' : elapsed >= 60_000
      ? `Worked for ${minutes} minute${minutes === 1 ? '' : 's'}` : 'Worked'
    const group = work.map(item => ({ ...item, _roomyWork: label }))
    if (turn.delayed && !reply) after.set(afterReply, group)
    else before.set(reply || answer || start, group)
  }

  for (const event of events) {
    const { from, recipients, type } = event
    if (type === 'timer' || type === 'terminal_card') continue
    if (type === 'chat' || type === 'delegate' || type === 'interrupt' || type === 'kill-session') {
      for (const id of recipients || []) if (id !== from) finish(id)
    }
    if (!event._activity) {
      talk.add(event)
      if (type === 'chat' && reader && recipients?.includes(reader) && !event._failed) {
        // An older page can bring work for an answer already on screen.
        // Extend an existing fold, but never insert a new one above it.
        const delayed = seen?.has(event._dbId) ? turns.get(from)?.work : undefined
        if (!delayed?.length) finish(from, false, event)
        if (focus === 'discussion-thinking' && event._dbId != null && !before.has(event)) repliesWithoutWork.add(event._dbId)
        turns.set(from, { work: delayed ?? [], afterReply: event, delayed: !!delayed?.length })
      }
      continue
    }
    if (eventIsInputRequest(event, parseEventMeta(event)) || /ask.?user|request.?user.?input/i.test(event._toolName || '') ||
      event._failed || event._viewCompletion?.status === 'failed') {
      talk.add(event)
      continue
    }
    if (event._isText && (!event._text?.trim() || isFullyMarked(event._text))) continue
    // A new busy timestamp can be another burst in the very same turn.
    // Splitting here created an extra work card that vanished on idle.
    const turn: Turn = turns.get(from) ?? { work: [] }
    turn.work.push(event)
    turns.set(from, turn)
    // Quiet can end before the turn does. Never take a line back once
    // the reader has seen it on this visit.
    if (event._isText && shown.has(event._dbId)) finish(from)
  }
  for (const from of turns.keys()) finish(from, true)
  const lines = []
  for (const event of events) {
    const group = before.get(event)
    if (group) lines.push(...group)
    if (answers.has(event)) lines.push({ ...event, _activity: false, text: event._text })
    else if (talk.has(event)) lines.push(event)
    const delayed = after.get(event)
    if (delayed) lines.push(...delayed)
  }
  return { lines, live, thinking, repliesWithoutWork, revisitAt }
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
