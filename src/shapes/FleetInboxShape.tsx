/**
 * FleetInboxShape — a threaded, intentional message inbox for the fleet dashboard.
 *
 * Unlike the all-agent chat firehose, this panel is scoped to messages to/from
 * the logged-in human (getHumanId), grouped into per-correspondent threads. You
 * open a thread on purpose (master/detail drill-in), read it, and its unread
 * clears. The conversation view keeps one reply composer pinned below the
 * thread.
 *
 * Reuses renderChatLine (identical chip/math/link rendering to FleetChatShape)
 * and the fleet-data event store via useFleetEvents.
 */
import { agentNickClass, agentNickColor } from '../fleet/agent-palette.mjs'
import {
  BaseBoxShapeUtil,
  HTMLContainer,
  stopEventPropagation,
  useEditor,
  useValue,
  type TLShapeId,
} from 'tldraw'
import { linkifyNote, useNoteLinks } from './useNoteLinks'
import type { LabelRegionInfo } from '../docLinks'
import { useToasts } from './shapeToasts'
import { fleetInboxProps } from '../../shared/shapes/fleet-panel-schema.mjs'
import { fleetParticipantResolver } from '../fleet/participant-resolver'
import { inboxDmLabel, inboxThreadBuckets, olderHistoryUnloaded } from '../fleet/inbox-threads'
// @ts-ignore — vanilla JS module
import { agentDisplayLabel, nudgeFleetPanelResize, nudgeFleetPanelTranslate, settleFleetPanelTranslate } from './fleet-utils'
import { FleetPanelButtonGroup } from './FleetPanelChrome'
import { usePillDrag, type FleetPillDropData } from './FleetAgentsShape'
import { registerWMDropTarget, type WMDropPayload } from '../wm/drop-targets'
import { useFleetInteractionFrame } from '../wm/useFleetInteractionFrame'
// @ts-ignore — vanilla JS module
import { inboxNoteTask, inboxTaskTransfer, notesClaimedByTasks, openTasksForOwner } from './fleet-task-inbox.mjs'
import { ChatComposer } from './ChatComposer'
import { RoomySendArrow, tldaRenderMarkdown, useChatMessageLinks, useChatMessagePresses } from './FleetChatShape'
import { autoDereferenceChatHtml } from '../fleet/reference-preview.mjs'
import { chatRecordReference, type ChatLinkActions } from '../tlda-ui/chatLinks'
import { indexChatLinks } from '../fleet/index-chat-links'
import { FrontInboxContext, type InboxPicker, type PickerProject, type RoomyInboxPicker } from './FrontInboxContext'
import { toFleetAgentDirectoryRow } from './FleetAgentDirectoryModel'
import { useHeldOrder, useHeldRows } from './held-order'
import { taskMessages } from '../../shared/task-brief.mjs'
import { StandaloneChatPanel, resolveMessageDeepLink, type MessageDeepLinkState } from '../fleet/StandaloneChatPanel'
import { STORE_HTTP } from '../activeConfig'
// @ts-ignore — vanilla JS module
import { buildFleetDmFilter } from '../../shared/filter-semantics.mjs'
import type { VoiceTargetHandle } from './ChatComposer'
import { useState, useCallback, useRef, useMemo, useEffect, useContext, useSyncExternalStore, memo } from 'react'
import { useFleetChatAgents, useFleetTaskPage, useFleetEvents, useFleetIdentity, useRoomyHistory, fleetEphemeral, receiveFilterEvents, ensureFleetAgentsHeld } from '../fleet-data-adapter'
import { chatHistoryStatus, subscribeChat, subscribeChatHistoryContinuation } from '../fleet/chat-subscription.mjs'
import { ProjectContext } from '../PanelContext'
import { fetchProofInfo } from '../docInfoCache'
import { onReloadSignal } from '../useYjsSync'
import katex from 'katex'
import { getActiveMacros } from '../katexMacros'
import MarkdownIt from 'markdown-it'
// @ts-ignore — vanilla JS module
import { esc, previewText, timeShort, renderChatText } from '../fleet/chat-render.mjs'
// @ts-ignore — vanilla JS module
import { fleetDurable } from '../fleet/fleet-data.mjs'
import { answerChoiceTask, dismissChoiceTask, markAllUnreadRead } from '../fleet-data-adapter'
// @ts-ignore — vanilla JS module
import { copySourceTemplate, decodeMarkdownInput, loadPanelState, savePanelState } from '../fleet/utils.mjs'
// @ts-ignore — vanilla JS module
import { getHumanId } from '../fleet/fleet-data.mjs'
import { FleetHudRenderGate, useIsInViewport } from './useIsInViewport'
import { chatFileOpenError, openChatMarkdownColumn } from './fleet-chat-markdown-open'
import { log } from '../logger'
import { getPref, subscribePref } from '../preferences'
import { fleetChatTargetForMode } from './fleet-agent-filter-choices'
import { isPhoneViewport } from '../phoneViewport'
import { composerFontSize, getChatLook, readabilityStyleVars } from '../readabilityProfile'
import { useProjectPreambleMacros } from '../fleet/useProjectPreambleMacros'
import './fleet-chat.css'
import './fleet-inbox.css'

const DEFAULT_W = 360
const DEFAULT_H = 560

type LinkedMessage = Extract<MessageDeepLinkState, { status: 'ready' }>

// --- Markdown renderer (same shape as FleetSearchShape's) ---
const md = new MarkdownIt({ html: true, breaks: true, linkify: true })
md.renderer.rules.fence = (tokens: any[], idx: number) => {
  const token = tokens[idx]
  const lang = token.info.trim()
  const code = token.content
  const langLabel = lang ? `<span class="code-block-lang">${lang}</span>` : ''
  const escaped = code.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return `<div class="code-block-wrap"><div class="code-block-header">${langLabel}<span class="code-block-copy" title="Copy">⎘</span></div>${copySourceTemplate(code)}<pre><code>${escaped}</code></pre></div>`
}

function inboxRenderMarkdown(escapedHtml: string): string {
  let text: string = decodeMarkdownInput(escapedHtml)
  text = text.replace(/<(?:task-notification|system-reminder|local-command-caveat|command-name|command-message|command-args|local-command-stdout)[^>]*>[\s\S]*?<\/(?:task-notification|system-reminder|local-command-caveat|command-name|command-message|command-args|local-command-stdout)>/g, '')
  const macros = getActiveMacros()
  text = text.replace(/\$\$([\s\S]*?)\$\$/g, (_, tex: string) => {
    try { return katex.renderToString(tex.trim(), { displayMode: true, throwOnError: true, strict: false, macros }) }
    catch { return `<div class="math-display">$$${esc(tex)}$$</div>` }
  })
  text = text.replace(/(?<![\\$\w])\$([^$\n]+?)\$(?![\\$\w\d])/g, (_, tex: string) => {
    try { return katex.renderToString(tex.trim(), { displayMode: false, throwOnError: true, strict: false, macros }) }
    catch { return `<span class="math-inline">$${esc(tex)}$</span>` }
  })
  let result = md.render(text)
  const trimmed = result.trim()
  if (trimmed.startsWith('<p>') && trimmed.endsWith('</p>') && trimmed.indexOf('<p>', 1) === -1) {
    result = trimmed.slice(3, -4)
  }
  result = result.replace(/<a(?![^>]*target=)([^>]*href=")/g, '<a target="_blank"$1')
  return result
}

interface DocNote {
  id: TLShapeId         // the math-note shape id (also the annotation-viewer target)
  text: string          // full note body, rendered in the detail view
  preview: string       // one-line text preview
  file: string
  line: number | null
  color: string
  createdAt: number     // note creation time (0 if undated) — sort key
}

interface OwnedFleetTask {
  id: string
  description: string
  status: string
  delegatedAt: string
  delegatedBy: string
  message: string
  criteria: string[]
  choice?: { options: { label: string; text?: string }[] }
}

// One row of the inbox, regardless of kind. The unified model behind both the
// time-interleaved stream and the grouped-by-type view.
type InboxItem =
  | { kind: 'fleet-task'; key: string; time: number; task: OwnedFleetTask }
  | { kind: 'note'; key: string; time: number; note: DocNote }
  | { kind: 'message'; key: string; time: number; thread: Thread }

type DetailItem =
  | { kind: 'fleet-task'; key: string; task: OwnedFleetTask }
  | { kind: 'note'; key: string; note: DocNote }

type PaperDetailItem = Exclude<DetailItem, { kind: 'fleet-task' }>

type SortMode = 'time' | 'type'

interface Correspondent {
  partnerId: string
  partnerName: string
  friendly: string      // stable filter value for drag-to-chat (friendly name)
  dmLabel: string
  color: string         // nick hex for the drag pill
  nickClass: string
}

interface Thread extends Correspondent {
  messages: any[]       // chat events in this thread, oldest → newest
  last: any             // newest message
  lastTs: string
  unread: number
  preview: string
  markdownTag?: InboxMarkdownTag
}

interface InboxMarkdownTag {
  label: string
  path: string
  url: string
}

function isMarkdownTarget(value: unknown): boolean {
  if (typeof value !== 'string' || !value) return false
  let decoded = value
  try { decoded = decodeURIComponent(value) } catch { /* keep raw */ }
  return /\.(?:md|markdown)(?:$|[?#\s)])/i.test(decoded)
}

function pathFromMarkdownUrl(value: string): string {
  try {
    const url = new URL(value, 'https://tlda.local')
    return url.searchParams.get('path') || url.searchParams.get('file') || ''
  } catch {
    const match = value.match(/[?&](?:path|file)=([^&#]+)/)
    if (!match) return ''
    try { return decodeURIComponent(match[1]) } catch { return match[1] }
  }
}

function normalizeMarkdownTag(input: { label?: unknown; path?: unknown; url?: unknown }): InboxMarkdownTag | null {
  const rawPath = typeof input.path === 'string' ? input.path.trim() : ''
  const rawUrl = typeof input.url === 'string' ? input.url.trim() : ''
  const path = rawPath || (rawUrl ? pathFromMarkdownUrl(rawUrl) : '')
  const target = path || rawUrl
  if (!isMarkdownTarget(target)) return null
  const labelSource = typeof input.label === 'string' && input.label.trim()
    ? input.label.trim()
    : target.split('/').pop() || target
  return {
    label: labelSource,
    path,
    url: rawUrl,
  }
}

function markdownTagFromAttachment(a: any): InboxMarkdownTag | null {
  if (!a || typeof a !== 'object') return null
  const path = typeof a.path === 'string' ? a.path : ''
  const url = typeof a.url === 'string' ? a.url : ''
  const name = typeof a.name === 'string' ? a.name : ''
  const title = typeof a.title === 'string' ? a.title : ''
  const rawTarget = path || url || name || title
  if (!isMarkdownTarget(rawTarget) && a.type !== 'text/markdown') return null
  return normalizeMarkdownTag({
    label: title || name || rawTarget,
    path: path || (isMarkdownTarget(url) ? pathFromMarkdownUrl(url) : ''),
    url,
  })
}

function markdownTagFromText(text: unknown): InboxMarkdownTag | null {
  if (typeof text !== 'string' || !text) return null
  const markdownLink = text.match(/\[([^\]]+)\]\(([^)\s]+(?:\.md|\.markdown)(?:[?#][^)\s]*)?)\)/i)
  if (markdownLink) {
    const url = markdownLink[2]
    return normalizeMarkdownTag({ label: markdownLink[1], path: pathFromMarkdownUrl(url), url })
  }
  const bare = text.match(/((?:https?:\/\/|\/api\/(?:read-file|file)\?|\/)[^\s)]+(?:\.md|\.markdown)(?:[?#][^\s)]*)?)/i)
  if (!bare) return null
  const url = bare[1]
  return normalizeMarkdownTag({ path: pathFromMarkdownUrl(url), url })
}

function markdownTagFromMessage(m: any): InboxMarkdownTag | null {
  const attachments = [
    ...(Array.isArray(m?.attachments) ? m.attachments : []),
    ...(Array.isArray(m?.metadata?.attachments) ? m.metadata.attachments : []),
    ...(Array.isArray(m?._inlineAttachments) ? m._inlineAttachments : []),
    ...(Array.isArray(m?.metadata?.inline_attachments) ? m.metadata.inline_attachments : []),
  ]
  for (const attachment of attachments) {
    const tag = markdownTagFromAttachment(attachment)
    if (tag) return tag
  }
  return markdownTagFromText(m?.text)
}

function markdownTagForThread(messages: any[]): InboxMarkdownTag | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const tag = markdownTagFromMessage(messages[i])
    if (tag) return tag
  }
  return undefined
}

const INBOX_PRESS_SELECTOR = '.fleet-inbox-thread, .fleet-inbox-task, .fleet-inbox-node, .fleet-inbox-note, button'

export class FleetInboxShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'fleet-inbox' as const
  static override props = fleetInboxProps

  getDefaultProps() {
    return { w: DEFAULT_W, h: DEFAULT_H, userId: '', deviceId: '' }
  }

  override canEdit = () => true
  override canResize = () => true
  override onTranslate = (initial: any, current: any) => nudgeFleetPanelTranslate(this.editor, initial, current)
  override onTranslateEnd = (_initial: any, current: any) => settleFleetPanelTranslate(this.editor, current)
  override onResize = (shape: any, info: any) => nudgeFleetPanelResize(this.editor, shape, info)
  override canSnap = () => true
  override canBind = () => false
  override hideRotateHandle = () => true

  component(shape: any) {
    return <FleetHudRenderGate><FleetInboxComponent shape={shape} /></FleetHudRenderGate>
  }

  getIndicatorPath() {
    return undefined
  }

  indicator() {
    return null
  }
}

// How many messages the inbox subscription asks the server for. The panel shows
// threads rather than rows, so this is the pool the threads are grouped from —
// the same kind of panel-sized window as UNREAD_RAIL_PAGE in FleetChatShape.
const INBOX_PAGE = 200

type IndexInbox = {
  projects: PickerProject[]
  links: Partial<ChatLinkActions>
  renderChat: (links: Partial<ChatLinkActions>) => React.ReactNode
}

export function FleetInboxInner({ shape, index }: { shape: any; index?: IndexInbox }) {
  const editor = useEditor()
  const docCtx = useContext(ProjectContext)
  const projectName = index ? '' : docCtx?.projectName || ''
  const { w, h } = shape.props

  // Where this doc's labels are (proof-info.json `labelRegions`), for links in
  // notes. Reloaded on a rebuild (the shared cache clears on signal:reload).
  const [proofInfo, setProofInfo] = useState<{ labelRegions?: Record<string, LabelRegionInfo> } | null>(null)
  useEffect(() => {
    if (!projectName) return
    let live = true
    const load = () => { fetchProofInfo(projectName).then((d) => { if (live) setProofInfo(d || null) }) }
    load()
    const off = onReloadSignal(load)
    return () => { live = false; if (typeof off === 'function') off() }
  }, [projectName])
  void useValue('editing', () => editor.getEditingShapeId() === shape.id, [editor, shape.id])
  const containerRef = useRef<HTMLDivElement>(null)
  const isSelectedRef = useRef(false)
  isSelectedRef.current = useValue('isSelected', () => editor.getSelectedShapeIds().includes(shape.id), [editor, shape.id])

  // Capture-phase pointerdown so clicks inside the panel don't get hijacked by
  // tldraw's setPointerCapture (mirrors FleetSearchShape).
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    function onPointerDown(e: PointerEvent) {
      const target = e.target as HTMLElement
      if (!el!.contains(target)) return
      if (isSelectedRef.current) return
      // Let draggable names handle their own pointerdown (they start a pill drag).
      if (target.closest('.fleet-inbox-pill')) return
      editor.markEventAsHandled(e)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [editor])

  const identity = useFleetIdentity()
  const myId = identity.id || getHumanId()
  const myName = identity.name || ''
  const roomy = !!index && getChatLook() === 'roomy'
  const { history, error: historyError } = useRoomyHistory(roomy ? myId || null : null)

  // Names, labels and roles: the fields chat rendering reads, published only
  // when one of them changes (chatAgentSignature), as the chat shape does.
  const agents = useFleetChatAgents()
  const { tasks, ready: tasksReady } = useFleetTaskPage()
  const resolveParticipant = useMemo(() => fleetParticipantResolver(agents, myId, myName), [agents, myId, myName])
  // Drag a partner name → spawn a filtered chat (same pill drag as the agents panel).
  const { startDrag } = usePillDrag(!index)

  // Scope to messages to/from me. The DNF filter resolves my labels (name + id).
  const filter = useMemo<[string, string][][] | null>(
    () => (myName || myId ? [[['to', myName || myId!]], [['from', myName || myId!]]] : null),
    [myId, myName],
  )
  // The inbox reads its own server-fed buffer, the same way a chat panel does.
  // Without a bufferKey `useFleetEvents` filters the browser's global event
  // store, and nothing has fed that store received mail since efc152156 removed
  // the global intake — every remaining writer is this tab's own optimistic
  // send. So the inbox could only ever show messages the tab itself sent, and
  // showed "no messages yet" to an identity holding delivered mail.
  // `chat:` prefix marks the buffer server-fed — it holds exactly the rows the
  // server said match, with no second client-side predicate over them. Without
  // the prefix isServerFedBufferKey is false and applyFilterEvents drops every
  // row the subscription delivers, which is a subscribed panel that still shows
  // nothing. Same convention as unreadRailBufferKey.
  const bufferKey = filter ? `chat:inbox:${shape.id}` : null
  const events = useFleetEvents(filter, undefined, bufferKey)
  const historyReady = useSyncExternalStore(subscribeChatHistoryContinuation,
    () => !!index && !!bufferKey && chatHistoryStatus(bufferKey, null) !== 'loading')
  const [olderUnloaded, setOlderUnloaded] = useState(false)
  useEffect(() => {
    if (!filter || !bufferKey) return
    return subscribeChat(
      filter,
      INBOX_PAGE,
      (rows, meta) => {
        receiveFilterEvents(bufferKey, rows, meta)
        setOlderUnloaded(previous => olderHistoryUnloaded(previous, meta))
      },
      { humanId: myId, humanName: myName, correlationKey: bufferKey },
    )
  }, [filter, bufferKey, myId, myName])
  // Which thread is open (partnerId), or null = thread list.
  const conversationScope = myId && !index ? JSON.stringify(['inbox', projectName, shape.id, myId]) : null
  const storedPartner = useMemo(() => {
    const value = conversationScope && loadPanelState(conversationScope, 'openPartner')
    return typeof value === 'string' && value ? value : null
  }, [conversationScope])
  const [selection, setSelection] = useState<{ scope: string; partnerId: string | null } | null>(null)
  const [taskChat, setTaskChat] = useState<string | LinkedMessage | null>(null)
  const linkedMessage = typeof taskChat === 'string' ? null : taskChat
  const openPartner = typeof taskChat === 'string' ? taskChat
    : selection && selection.scope === conversationScope ? selection.partnerId : storedPartner
  const setOpenPartner = useCallback((partnerId: string | null) => {
    if (!conversationScope) return
    setSelection({ scope: conversationScope, partnerId })
    savePanelState(conversationScope, 'openPartner', partnerId)
  }, [conversationScope])
  const [openItemKey, setOpenItemKey] = useState<string | null>(null)

  // Sort mode — time (one interleaved stream, newest first) or type (grouped
  // sections). Persisted so it sticks across reloads. Default: time.
  const [sortMode, setSortMode] = useState<SortMode>(() => {
    try {
      const stored = localStorage.getItem('fleet-inbox-sort')
      return stored === 'type' ? 'type' : 'time'
    } catch { return 'time' }
  })
  const setSort = useCallback((m: SortMode) => {
    setSortMode(m)
    try { localStorage.setItem('fleet-inbox-sort', m) } catch { /* private mode */ }
  }, [])

  const describeCorrespondent = useCallback((partnerId: string): Correspondent => {
    const agent = agents.find((a: any) => a.id === partnerId)
    const partnerName = agent ? agentDisplayLabel(agent) : partnerId.replace('fleet:', '')
    const friendlyName = agent?.friendly_name as string | undefined
    return {
      partnerId,
      partnerName,
      // Filters resolve friendly names, never IDs (see app-development), so the
      // drag value is the friendly name, falling back to the display name.
      friendly: friendlyName || partnerName,
      dmLabel: inboxDmLabel(partnerId, friendlyName),
      nickClass: agent?.human ? 'nick-human' : agentNickClass(partnerId),
      color: agentNickColor(partnerId),
    }
  }, [agents])

  // Group chat messages into per-correspondent threads.
  const { threads, newByPartner } = useMemo(() => {
    if (!myId) return { threads: [], newByPartner: new Set<string>() }
    const { byPartner, unreadByPartner, newByPartner } = inboxThreadBuckets(events, resolveParticipant, myId)
    const out: Thread[] = []
    for (const [partnerId, msgs] of byPartner) {
      msgs.sort((a, b) => ((a.timestamp || '') < (b.timestamp || '') ? -1 : 1))
      const last = msgs[msgs.length - 1]
      out.push({
        ...describeCorrespondent(partnerId),
        messages: msgs,
        last,
        lastTs: last?.timestamp || '',
        unread: unreadByPartner.get(partnerId) || 0,
        preview: previewText(last?.text || ''),
        markdownTag: markdownTagForThread(msgs),
      })
    }
    // Newest thread on top (inbox order).
    out.sort((a, b) => (a.lastTs < b.lastTs ? 1 : -1))
    return { threads: out, newByPartner }
  }, [events, myId, describeCorrespondent, resolveParticipant])

  const visibleThreads = threads
  const [now, setNow] = useState(Date.now)
  const { chats, dots, recent } = useMemo(() => {
    const newest = new Map<string, InboxChat>()
    // The live page takes precedence even when its newest row was read or
    // answered and does not appear among the server's unread results.
    if (history) {
      for (const row of history.rows) newest.set(row.agentId, {
        agentId: row.agentId, preview: previewText(row.text || ''), timestamp: row.timestamp,
      })
      for (const t of threads) {
        if (!newByPartner.has(t.partnerId) || t.lastTs < history.since) newest.delete(t.partnerId)
        else newest.set(t.partnerId, { agentId: t.partnerId, preview: t.preview, timestamp: t.lastTs })
      }
    }
    const chats = [...newest.values()].filter(row => Date.parse(row.timestamp) + 72 * 3600000 > now)
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    return { chats, dots: new Set(newest.keys()), recent: new Set(chats.map(c => c.agentId)) }
  }, [history, threads, newByPartner, now])
  useEffect(() => {
    const oldest = chats.at(-1)
    if (!oldest) return
    const delay = Date.parse(oldest.timestamp) + 72 * 3600000 - Date.now()
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, delay))
    return () => window.clearTimeout(timer)
  }, [chats])
  // A partner the tab does not hold would show as a bare ID; fetch it.
  useEffect(() => {
    const partners = [...threads.map(t => t.partnerId), ...recent, ...(history?.waiting ?? []).map(q => q.from)]
    if (openPartner) partners.push(openPartner)
    ensureFleetAgentsHeld(partners)
  }, [threads, openPartner, recent, history])
  const totalUnread = useMemo(() => visibleThreads.reduce((n, t) => n + t.unread, 0), [visibleThreads])
  // Unread is counted over the messages loaded so far: the first page plus live
  // arrivals. While the server says older history exists, older unread
  // messages may too, so the total is a floor.
  const unreadIsFloor = olderUnloaded

  const ownedFleetTasks = useMemo<OwnedFleetTask[]>(() => {
    return openTasksForOwner(tasks, myId)
  }, [tasks, myId])
  const assignTask = useCallback((task: OwnedFleetTask, agent: string) => {
    if (!myId) return
    fleetDurable('delegate', {
      ...inboxTaskTransfer(task, agent, myId, myName),
    }).catch((error: unknown) => log.error('fleet-inbox', 'task assignment failed', {
      taskId: task.id,
      agent,
      error: error instanceof Error ? error.message : String(error),
    }))
  }, [myId, myName])

  // A sticky row becomes a task row: one button, assigned to whoever pressed it.
  // Same durable delegate path assignment already uses, minus a task_id, which
  // is what makes it a create rather than a transfer.
  const captureNote = useCallback((note: DocNote) => {
    if (!myId) return Promise.resolve()
    return fleetDurable('delegate', inboxNoteTask(note, myId))
      .catch((error: unknown) => {
        log.error('fleet-inbox', 'note capture failed', {
          noteId: note.id,
          error: error instanceof Error ? error.message : String(error),
        })
        throw error
      })
  }, [myId])

  // Notes group — a live projection of the doc's open (unaddressed) annotations.
  // Read math-note shapes from the MAIN editor
  // (fleet panels render in a separate HUD editor), keep it inside useValue so it
  // stays reactive, and let it auto-resolve — reply_note sets meta.addressed, so
  // an answered note drops out with no separate store. Doc-scoped: the inbox lives
  // in this doc's room, so these are this doc's open notes.
  const docNotes = useValue(
    'doc-notes',
    () => {
      if (index) return []
      const me = (typeof window !== 'undefined' && (window as any).__tldraw_editor__) || editor
      const shapes = me.getCurrentPageShapes().filter((s: any) => s.type === 'math-note' && s.meta?.addressed !== true)
      return shapes
        .map((s: any) => {
          const anchor = s.meta?.sourceAnchor
          const anchoredAnchor = anchor?.anchored !== false && Number.isFinite(Number(anchor?.line)) ? anchor : null
          return {
            id: s.id,
            text: String(s.props?.text || ''),
            preview: previewText(s.props?.text || ''),
            file: (anchoredAnchor?.file as string) || '',
            line: (anchoredAnchor?.line as number) ?? null,
            color: (s.props?.color as string) || '',
            createdAt: typeof s.meta?.createdAt === 'number' ? s.meta.createdAt : 0,
            _y: typeof s.y === 'number' ? s.y : 0,
          }
        })
        // Stable order: topmost note first.
        .sort((a: any, b: any) => a._y - b._y)
        .map(({ _y, ...n }: any) => n as DocNote)
    },
    [editor, !!index],
  )

  const { addToast } = useToasts()
  const showError = useCallback((message: string) => {
    addToast({ title: message, severity: 'error' })
  }, [addToast])

  const [markingAllRead, setMarkingAllRead] = useState(false)
  const [clearedOlderUnreads, setClearedOlderUnreads] = useState(false)
  useEffect(() => {
    setClearedOlderUnreads(false)
  }, [myId])
  useEffect(() => {
    if (totalUnread > 0) setClearedOlderUnreads(false)
  }, [totalUnread])

  const markAllRead = useCallback(async () => {
    if (!myId || markingAllRead) return
    setMarkingAllRead(true)
    try {
      await markAllUnreadRead(myId)
      setClearedOlderUnreads(true)
    } catch (error) {
      log.error('fleet-inbox', 'mark-all-read failed', {
        agent: myId,
        error: error instanceof Error ? error.message : String(error),
      })
      showError('Could not mark all messages read')
    } finally {
      setMarkingAllRead(false)
    }
  }, [myId, markingAllRead, showError])

  const showMarkAllRead = !!myId && (totalUnread > 0 || (unreadIsFloor && !clearedOlderUnreads))

  const openThread = useCallback((t: Thread) => {
    setOpenPartner(t.partnerId)
  }, [setOpenPartner])

  // The opened conversation queries its own history, including when its partner
  // is outside the initial inbox page.
  const activeThread = useMemo(
    () => openPartner ? describeCorrespondent(openPartner) : null,
    [openPartner, describeCorrespondent],
  )
  const openInboxMarkdownTag = useCallback((tag: InboxMarkdownTag, sourceEl: HTMLElement) => {
    // Live resolution only — the tag's path opens as the versioned document,
    // or nothing opens. There is no byte fetch and no snapshot along the way.
    // A failed resolve opens NO document — same rule as the chat chip path.
    if (!tag.path) {
      log.error('chat-chip', 'inbox chip has no path; opening no document', {
        label: tag.label, url: tag.url,
      })
      showError(chatFileOpenError(tag.label, 'the message gives no source file path'))
      return
    }
    void openChatMarkdownColumn({
      editor,
      sourceShapeId: shape.id,
      title: tag.label,
      sourceEl,
      placementEl: containerRef.current,
      sourcePath: tag.path,
      sourceUrl: tag.url,
      logPrefix: 'fleet-inbox',
      showError,
      projectName: projectName || null,
    })
  }, [editor, shape, showError, projectName])

  const openableItems = useMemo<DetailItem[]>(() => [
    ...ownedFleetTasks.map((task): DetailItem => ({ kind: 'fleet-task', key: `fleet-task:${task.id}`, task })),
    ...docNotes.map((n: DocNote): DetailItem => ({ kind: 'note', key: `note:${n.id}`, note: n })),
  ], [ownedFleetTasks, docNotes])

  // A note that has become a task is no longer a note row — it is the task row.
  const visibleDocNotes = useMemo(() => {
    const claimed = notesClaimedByTasks(ownedFleetTasks)
    return claimed.size === 0 ? docNotes : docNotes.filter((n: DocNote) => !claimed.has(n.id))
  }, [docNotes, ownedFleetTasks])

  const activeItem = useMemo(
    () => (openItemKey ? openableItems.find((it) => it.key === openItemKey) || null : null),
    [openItemKey, openableItems],
  )

  useEffect(() => {
    if (openItemKey && !activeItem) {
      setTaskChat(null)
      setOpenItemKey(null)
    }
  }, [openItemKey, activeItem])

  const activeChat = linkedMessage ?? activeThread
  const activeTitle = activeThread
    ? activeThread.partnerName
    : activeItem?.kind === 'fleet-task'
      ? taskTitle(activeItem.task)
      : activeItem?.kind === 'note'
        ? 'note'
        : null

  // The interleaved stream: every row as a typed item, newest first. Items with
  // no usable time (undated notes) sink to the bottom but keep their relative order. Messages use last-activity time.
  const timeItems = useMemo<InboxItem[]>(() => {
    const items: InboxItem[] = [
      ...ownedFleetTasks.map((task): InboxItem => ({ kind: 'fleet-task', key: `fleet-task:${task.id}`, time: Date.parse(task.delegatedAt) || 0, task })),
      ...visibleDocNotes.map((n: DocNote): InboxItem => ({ kind: 'note', key: `note:${n.id}`, time: n.createdAt, note: n })),
      ...visibleThreads.map((t): InboxItem => ({ kind: 'message', key: `msg:${t.partnerId}`, time: Date.parse(t.lastTs) || 0, thread: t })),
    ]
    return items.sort((a, b) => b.time - a.time)
  }, [ownedFleetTasks, visibleDocNotes, visibleThreads])

  // Drives the header badge.
  const taskCount = ownedFleetTasks.length
  const [styleVars, setStyleVars] = useState(() => readabilityStyleVars())
  useEffect(() => subscribePref(() => setStyleVars(readabilityStyleVars())), [])

  const indexLinks = useMemo(() => ({
    ...index?.links,
    openTask: (id: string) => {
      if (!ownedFleetTasks.some(task => task.id === id)) {
        showError(`Task ${id} isn’t in your open tasks.`)
        return
      }
      setTaskChat(null)
      setOpenItemKey(`fleet-task:${id}`)
    },
  }), [index?.links, ownedFleetTasks, showError])

  const back = (event: React.SyntheticEvent) => {
    stopEventPropagation(event)
    if (taskChat) { setTaskChat(null); return }
    setOpenPartner(null)
    setOpenItemKey(null)
  }
  const ready = historyReady && tasksReady && (!roomy || !!history)
  const list = (picker?: InboxPicker) => picker?.tab ? (
    <TabbedInboxList picker={picker} agents={agents} chats={chats} fleetTasks={ownedFleetTasks}
      ready={ready} error={historyError} onOpenItem={setOpenItemKey} onAssignTask={assignTask} />
  ) : picker && !ready ? null : (
    <InboxList
      sortMode={sortMode}
      timeItems={timeItems}
      fleetTasks={ownedFleetTasks}
      onAssignTask={assignTask}
      onCaptureNote={captureNote}
      threads={visibleThreads}
      notes={visibleDocNotes}
      onOpen={picker ? t => picker.pick(t.dmLabel, t.partnerId) : openThread}
      onOpenMarkdownTag={openInboxMarkdownTag}
      onOpenItem={setOpenItemKey}
      onStartDrag={startDrag}
      picker={picker}
    />
  )
  const panel = (
      <div
        ref={containerRef}
        className={`fleet-shape fleet-inbox-shape${roomy ? ' fleet-chat-shape--roomy' : ''}`}
        // A row or button here handles the lift itself and keeps it from the
        // canvas. The canvas then has to miss the press too: its context menu
        // starts a long-press timer on a finger or pen going down, and opened
        // over the panel 0.7 s after every tap because it never heard the lift.
        onPointerDown={(e) => {
          if (e.pointerType !== 'mouse' && (e.target as Element).closest(INBOX_PRESS_SELECTOR)) e.stopPropagation()
        }}
        style={{
          ...styleVars,
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          borderRadius: 0,
          fontSize: 'var(--fleet-font-body, var(--fleet-base-font, 11px))',
          overflow: 'hidden',
          fontFamily: "'SF Mono', 'Menlo', 'Consolas', monospace",
          fontWeight: 300,
          lineHeight: 1.4,
          position: 'relative',
          color: 'var(--text, #8888a0)',
        }}
      >
        {!index && <FleetPanelButtonGroup editor={editor} shape={shape} />}

        {/* Header */}
        <div className="fleet-inbox-header" onPointerDown={(e) => stopEventPropagation(e)}>
          {activeThread || activeItem ? (
            // On the front page this sits over Compact's size button. Keep
            // Back in place through the click WebKit sends after touchend.
            <button className={roomy ? 'fleet-inbox-back conv-circle-btn' : 'fleet-inbox-back'}
              aria-label={roomy ? (taskChat ? 'Back to task' : 'Back to Inbox') : undefined}
              onPointerUp={index ? undefined : back} onClick={index ? back : undefined}>
              {roomy ? (
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M13.5 8h-11M7 3.5 2.5 8 7 12.5" />
                </svg>
              ) : taskChat ? '← task' : '← inbox'}
            </button>
          ) : (
            <>
              <span className="fleet-inbox-title">Inbox</span>
            </>
          )}
          {activeThread || activeItem ? (
            roomy ? null : activeThread ? (
              <span
                className={`fleet-inbox-thread-name fleet-inbox-pill ${activeThread.nickClass}`}
                style={{ cursor: 'grab', touchAction: 'none' }}
                onPointerDown={(e) => { e.stopPropagation(); startDrag(e, 'agent', activeThread.friendly, activeThread.partnerName, activeThread.color) }}
              >{activeThread.partnerName}</span>
            ) : (
              <span className="fleet-inbox-detail-title">{linkedMessage?.ref ?? activeTitle}</span>
            )
          ) : (
            <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6, alignItems: 'center' }}>
              {/* Sort toggle — time (interleaved) ↔ type (grouped). */}
              <span className="fleet-inbox-sort" title="Sort by">
                <button
                  className={`fleet-inbox-sort-btn${sortMode === 'time' ? ' active' : ''}`}
                  onPointerUp={(e) => { stopEventPropagation(e); setSort('time') }}
                >time</button>
                <button
                  className={`fleet-inbox-sort-btn${sortMode === 'type' ? ' active' : ''}`}
                  onPointerUp={(e) => { stopEventPropagation(e); setSort('type') }}
                >type</button>
              </span>
              {taskCount > 0 && (
                <span className="fleet-inbox-task-total" title="Revalidation tasks">{taskCount}</span>
              )}
              {docNotes.length > 0 && (
                <span className="fleet-inbox-note-total" title="Open notes">{docNotes.length}</span>
              )}
              {showMarkAllRead && (
                <button
                  type="button"
                  className="fleet-inbox-mark-all-read"
                  disabled={markingAllRead}
                  title="Mark all unread messages as read"
                  onPointerUp={(e) => { stopEventPropagation(e); void markAllRead() }}
                  onClick={(e) => {
                    if (e.detail === 0) {
                      stopEventPropagation(e)
                      void markAllRead()
                    }
                  }}
                >
                  {markingAllRead ? 'marking…' : 'mark all read'}
                </button>
              )}
              {totalUnread > 0 && (
                <span
                  className="fleet-inbox-unread-total"
                  title={unreadIsFloor ? `At least ${totalUnread} unread among the messages loaded so far` : `${totalUnread} unread`}
                >
                  {unreadIsFloor ? `${totalUnread}+` : totalUnread}
                </span>
              )}
            </span>
          )}
        </div>

        {/* Keep the exact scroll position and open folds while reading a chat. */}
        {activeItem?.kind === 'fleet-task' && (
          <div style={{ display: taskChat ? 'none' : 'contents' }}>
            <FleetTaskDetail key={activeItem.task.id} task={activeItem.task} myId={myId} onAssign={assignTask}
              inboxId={shape.id} onOpenChat={setTaskChat} indexLinks={index && indexLinks} roomy={roomy} />
          </div>
        )}
        {activeChat ? (
          <ConversationView thread={activeChat} myName={myName} index={!!index} />
        ) : activeItem?.kind === 'fleet-task' ? null : activeItem ? (
          <div className="fleet-inbox-modal-pop-wrap">
            <ItemDetail item={activeItem} inboxId={shape.id} labels={proofInfo?.labelRegions} />
          </div>
        ) : list()}
      </div>
  )
  if (!index) return <HTMLContainer style={{ width: w, height: h, pointerEvents: 'all', overflow: 'visible' }}>{panel}</HTMLContainer>

  // Opening a task must not replace the index chat, its picker or its draft.
  return <>
    <FrontInboxContext.Provider value={{
      ready,
      newByPartner: roomy ? recent : newByPartner,
      dots,
      waitingHistory: history?.waiting ?? [],
      projects: index.projects, taskOpen: !!activeItem, list,
      partners: new Set(visibleThreads.map(thread => thread.partnerId)),
    }}>
      <div className="index-inbox-chat" inert={!!activeItem} style={{ display: 'contents' }}>
        {index.renderChat(indexLinks)}
      </div>
    </FrontInboxContext.Provider>
    {activeItem && <div className="index-inbox-detail" style={{ position: 'absolute', inset: 0 }}>{panel}</div>}
  </>
}

// Scroll like a chat: TLDraw grabs the wheel in the capture phase for canvas
// pan/zoom, so a panel's overflow div never scrolls on its own. Intercept the
// wheel on the container in the capture phase and scroll it ourselves — same
// pattern FleetChatShape uses for its backscroll.
// TLDraw grabs the wheel in the capture phase for canvas pan/zoom, so a panel's
// overflow div never scrolls on its own — this intercepts the wheel and scrolls
// it ourselves. `innerSelector`: when the pointer is over a NESTED scroller that
// matches it (e.g. an open mini-chat's body inside the thread), scroll THAT
// element instead of this one. One reliable handler (this outer one is the one
// that actually fires) rather than relying on a fragile nested-listener hand-off.
function useWheelScroll(ref: { current: HTMLDivElement | null }, innerSelector?: string) {
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      e.stopPropagation()
      const inner = innerSelector && e.target instanceof Element
        ? (e.target.closest(innerSelector) as HTMLElement | null)
        : null
      if (inner && inner.scrollHeight > inner.clientHeight) inner.scrollTop += e.deltaY
      else el.scrollTop += e.deltaY
    }
    el.addEventListener('wheel', onWheel, { capture: true, passive: false })
    return () => el.removeEventListener('wheel', onWheel, { capture: true } as any)
  }, [ref, innerSelector])
}

type StartDrag = (
  e: React.PointerEvent,
  pillType: 'agent' | 'label',
  value: string,
  displayName: string,
  color: string,
  onTap?: (e: PointerEvent) => void,
) => void

// --- Row components — one per kind, shared by both the grouped and the
// interleaved renderers so the two views can't visually drift. ---

function taskTitle(task: OwnedFleetTask) {
  return previewText(task.description.split('\n')[0])
}

function FleetTaskRow({ task, onAssign, onOpen, dragTask }: { task: OwnedFleetTask; onAssign: (task: OwnedFleetTask, agent: string) => void; onOpen?: () => void; dragTask?: RoomyInboxPicker['dragTask'] }) {
  const targetRef = useRef<HTMLDivElement>(null)
  const [dropAgent, setDropAgent] = useState<string | null>(null)
  const dismissingRef = useRef(false)
  const { addToast } = useToasts()
  useEffect(() => {
    const element = targetRef.current
    if (!element) return
    return registerWMDropTarget<FleetPillDropData>(element, {
      accepts: (payload: WMDropPayload): payload is WMDropPayload<FleetPillDropData> =>
        payload.kind === 'fleet-pill' && (payload.data as FleetPillDropData).pillType === 'agent',
      preview: (payload) => setDropAgent(payload.data.displayName),
      leave: () => setDropAgent(null),
      drop: (payload) => onAssign(task, payload.data.value),
    })
  }, [onAssign, task])
  const remove = useCallback(async (e: React.MouseEvent) => {
    stopEventPropagation(e)
    const agent = getHumanId()
    if (!agent || dismissingRef.current) return
    dismissingRef.current = true
    try {
      if (task.choice) await dismissChoiceTask(task.id)
      else await fleetDurable('retract', { agent, from: agent, task_id: task.id })
    } catch (error) {
      dismissingRef.current = false
      addToast({ title: task.choice ? 'Could not close task' : 'Could not delete task',
        description: error instanceof Error ? error.message : String(error), severity: 'error' })
    }
  }, [task.choice, task.id, addToast])
  const removeButton = (
    <button type="button" className="fleet-inbox-task-remove"
      onPointerDown={stopEventPropagation} onPointerUp={stopEventPropagation} onClick={remove}
    >{task.choice ? 'Close' : 'Delete'}</button>
  )
  return (
    <div ref={targetRef} className="fleet-inbox-task" style={{ touchAction: 'pan-y' }}
      onPointerDown={dragTask ? e => dragTask(e, name => onAssign(task, name)) : undefined}
      onPointerUp={onOpen ? (e) => {
        if (e.button !== 0 || dropAgent) return
        stopEventPropagation(e)
        onOpen()
      } : undefined}>
      {dragTask ? <><span className="fleet-inbox-task-text">{dropAgent ? `Assign to ${dropAgent}` : taskTitle(task)}</span>{removeButton}</> : <>
      <div className="fleet-inbox-task-row">
        <span className="fleet-inbox-task-icon">●</span>
        <span className="fleet-inbox-task-text">{taskTitle(task)}</span>
        {removeButton}
      </div>
      <div className="fleet-inbox-task-sub">
        {dropAgent ? `Assign to ${dropAgent}` : `${task.status}${task.criteria.length ? ` · ${task.criteria.length} ${task.criteria.length === 1 ? 'criterion' : 'criteria'}` : ''} · drop an agent here to assign`}
      </div>
      </>}
    </div>
  )
}

function NoteRow({ n, onOpen, onCapture }: { n: DocNote; onOpen?: () => void; onCapture?: (note: DocNote) => Promise<unknown> }) {
  // No pressed state: the task row appearing in the group above IS the feedback.
  // The ref only stops a double-press making two tasks.
  const pressed = useRef(false)
  const capture = useCallback((e: React.PointerEvent) => {
    stopEventPropagation(e)
    if (!onCapture || pressed.current) return
    pressed.current = true
    onCapture(n).catch(() => { pressed.current = false })
  }, [onCapture, n])
  return (
    <div className="fleet-inbox-note" onPointerUp={onOpen ? (e) => { stopEventPropagation(e); onOpen() } : undefined}>
      <div className="fleet-inbox-note-row">
        <span className="fleet-inbox-note-dot" style={n.color ? { color: n.color } : undefined}>●</span>
        <span className="fleet-inbox-note-text">{n.preview || '(empty note)'}</span>
        {onCapture ? (
          <button
            type="button"
            className="fleet-inbox-note-capture"
            title="Make a task from this note, assigned to you"
            onPointerUp={capture}
          >
            📋
          </button>
        ) : null}
      </div>
      <div className="fleet-inbox-note-sub">open{n.line != null ? ` · line ${n.line}` : ''}{n.file ? ` · ${n.file}` : ''}</div>
    </div>
  )
}

function MessageRow({
  t,
  onOpen,
  onOpenMarkdownTag,
  onStartDrag,
}: {
  t: Thread
  onOpen: (t: Thread) => void
  onOpenMarkdownTag: (tag: InboxMarkdownTag, sourceEl: HTMLElement) => void
  onStartDrag: StartDrag
}) {
  return (
    <div
      className={`fleet-inbox-thread${t.unread > 0 ? ' unread' : ''}`}
      data-markdown-tag={t.markdownTag ? 'true' : undefined}
      onPointerUp={(e) => { stopEventPropagation(e); onOpen(t) }}
      style={{ touchAction: 'pan-y' }}
    >
      <div className="fleet-inbox-thread-row">
        <span
          className={`fleet-inbox-thread-partner fleet-inbox-pill ${t.nickClass}`}
          style={{ cursor: 'grab', touchAction: 'none' }}
          onPointerDown={(e) => { e.stopPropagation(); onStartDrag(e, 'agent', t.friendly, t.partnerName, t.color, () => onOpen(t)) }}
        >{t.partnerName}</span>
        <span className="fleet-inbox-thread-time">{timeShort(t.lastTs)}</span>
        {t.unread > 0 && <span className="fleet-inbox-thread-badge">{t.unread}</span>}
      </div>
      <div className="fleet-inbox-thread-preview-row">
        {t.markdownTag && (
          <span
            className="fleet-inbox-markdown-chip"
            title={t.markdownTag.path || t.markdownTag.url || t.markdownTag.label}
            onPointerUp={(e) => { stopEventPropagation(e); onOpenMarkdownTag(t.markdownTag!, e.currentTarget) }}
          >
            <span className="fleet-inbox-markdown-chip-icon">doc</span>
            <span className="fleet-inbox-markdown-chip-label">{t.markdownTag.label}</span>
          </span>
        )}
        <span className="fleet-inbox-thread-preview">
          {t.markdownTag && /\{\{att:\d+\}\}/.test(t.preview) ? 'markdown attachment' : (t.preview || '…')}
        </span>
      </div>
    </div>
  )
}

interface InboxListProps {
  picker?: InboxPicker
  sortMode: SortMode
  timeItems: InboxItem[]
  fleetTasks: OwnedFleetTask[]
  onAssignTask: (task: OwnedFleetTask, agent: string) => void
  onCaptureNote: (note: DocNote) => Promise<unknown>
  threads: Thread[]
  notes: DocNote[]
  onOpen: (t: Thread) => void
  onOpenMarkdownTag: (tag: InboxMarkdownTag, sourceEl: HTMLElement) => void
  onOpenItem: (key: string) => void
  onStartDrag: StartDrag
}

const taskId = (task: OwnedFleetTask) => task.id
type InboxChat = { agentId: string; timestamp: string; preview: string }
const chatId = (chat: InboxChat) => chat.agentId

function TabbedInboxList({ picker, agents, chats, fleetTasks, onAssignTask, onOpenItem, ready, error }:
  Pick<InboxListProps, 'fleetTasks' | 'onAssignTask' | 'onOpenItem'> &
    { picker: RoomyInboxPicker; agents: any[]; chats: InboxChat[]; ready: boolean; error: string }) {
  const fresh = new Set(chats.map(chatId))
  // The unread rail also knows about unanswered questions, including ones
  // with no unread chat. Reading a message never answers a question.
  const waiting = [...picker.unreadIds].filter(id => !fresh.has(id))
    .map(agentId => ({ agentId, timestamp: '', preview: '' }))
  const held = useHeldRows(ready ? [...chats, ...waiting] : [], true, '', chatId)
  const tasks = useHeldOrder(fleetTasks, true, '', taskId, 'append')
  const people = new Map(agents.map(agent => [agent.id, agent]))
  const others = held.filter(t => t.agentId !== picker.current)
  const { query, tab } = picker
  if (!query && tab === 'Friends') return null
  return <div className="fleet-inbox-list">
    {!query && tab === 'Chats' ? <>
      {error ? <div className="conv-popover-error" role="alert">{error}</div>
        : ready && !others.length && <div className="conv-popover-empty">No new messages.</div>}
      {others.map(t => {
        const row = toFleetAgentDirectoryRow(people.get(t.agentId) ?? { id: t.agentId, friendly_name: t.agentId })
        return picker.renderThread(row, t.preview)
      })}
    </> : <>
      {!query && ready && !tasks.length && <div className="conv-popover-empty">No open tasks.</div>}
      {tasks.filter(t => !query || taskTitle(t).toLowerCase().includes(query)).map(task =>
        <FleetTaskRow key={task.id} task={task} dragTask={picker.dragTask} onAssign={onAssignTask}
          onOpen={() => onOpenItem(`fleet-task:${task.id}`)} />)}
    </>}
  </div>
}

function InboxList(props: InboxListProps) {
  const { sortMode, onAssignTask, onCaptureNote, notes, onOpen, onOpenMarkdownTag, onOpenItem, onStartDrag, picker } = props
  const listRef = useRef<HTMLDivElement>(null)
  useWheelScroll(listRef)

  // An open picker holds its places. Keep task actions tied to the live
  // owner and status even if the task has changed while the menu was up.
  const [initial] = useState(() => {
    if (!picker) return null
    return {
      tasks: props.fleetTasks.map(t => t.id),
      threads: props.threads,
      items: props.timeItems,
    }
  })
  const query = picker?.query || ''
  const { threads, fleetTasks, timeItems } = useMemo(() => {
    if (!initial) return props
    const matching = new Map(props.fleetTasks.filter(t => t.description.split('\n')[0].toLowerCase().includes(query))
      .map(t => [t.id, t]))
    const threads = initial.threads.filter(t =>
      [t.friendly, t.partnerName].some(name => name.toLowerCase().includes(query)))
    const partners = new Set(threads.map(t => t.partnerId))
    const fleetTasks = initial.tasks.flatMap<OwnedFleetTask>(id => matching.get(id) ?? [])
    const timeItems = initial.items.flatMap<InboxItem>(it => {
      if (it.kind === 'message' && partners.has(it.thread.partnerId)) return [it]
      if (it.kind !== 'fleet-task') return []
      const task = matching.get(it.task.id)
      return task ? [{ ...it, task }] : []
    })
    return { threads, fleetTasks, timeItems }
  }, [initial, query, props.fleetTasks, props.threads, props.timeItems])
  const empty = fleetTasks.length === 0 && threads.length === 0 && notes.length === 0

  const renderThread = (t: Thread) => {
    return <MessageRow key={t.partnerId} t={picker ? { ...t, markdownTag: undefined } : t}
      onOpen={onOpen} onOpenMarkdownTag={onOpenMarkdownTag} onStartDrag={onStartDrag} />
  }
  const renderItem = (it: InboxItem) => {
    if (it.kind === 'fleet-task') return <FleetTaskRow key={it.key} task={it.task} onAssign={onAssignTask} onOpen={() => onOpenItem(it.key)} />
    if (it.kind === 'note') return <NoteRow key={it.key} n={it.note} onOpen={() => onOpenItem(it.key)} onCapture={onCaptureNote} />
    return renderThread(it.thread)
  }

  return (
    <div ref={picker ? undefined : listRef} className="fleet-inbox-list">
      {empty && !picker && <div className="fleet-inbox-empty">no messages yet</div>}

      {sortMode === 'time' ? (
        // Interleaved stream — every kind, newest first.
        timeItems.map(renderItem)
      ) : (
        // Grouped by type — Tasks, Notes, Messages.
        <>
          {fleetTasks.length > 0 && (
            <div className="fleet-inbox-tasks">
              <div className="fleet-inbox-group-label">Tasks</div>
              {fleetTasks.map((task) => <FleetTaskRow key={task.id} task={task} onAssign={onAssignTask} onOpen={() => onOpenItem(`fleet-task:${task.id}`)} />)}
            </div>
          )}
          {notes.length > 0 && (
            <div className="fleet-inbox-notes">
              <div className="fleet-inbox-group-label">Notes</div>
              {notes.map((n) => <NoteRow key={n.id} n={n} onOpen={() => onOpenItem(`note:${n.id}`)} onCapture={onCaptureNote} />)}
            </div>
          )}
          {threads.length > 0 && (
            <div className="fleet-inbox-messages">
              <div className="fleet-inbox-group-label">Messages</div>
              {threads.map(renderThread)}
            </div>
          )}
        </>
      )}
    </div>
  )
}

type InboxNoteContext = { inboxId: TLShapeId; labels?: Record<string, LabelRegionInfo> }

function InboxNoteBody({ note, inboxId, labels }: InboxNoteContext & { note: DocNote }) {
  const editor = useEditor()
  const paper = (window as any).__tldraw_editor__ || editor
  const shape = paper.getShape(note.id) ?? note
  const [body, setBody] = useState<HTMLDivElement | null>(null)
  const { handleDocLinkClick, handleContentKeyDown } = useNoteLinks(paper, shape, body, { editor, id: inboxId })
  const html = linkifyNote(inboxRenderMarkdown(esc(note.text || note.preview || '(empty note)')), shape, labels ?? {})
  return <div ref={setBody} className="fleet-inbox-detail-body" onClick={handleDocLinkClick}
    onKeyDown={handleContentKeyDown} dangerouslySetInnerHTML={{ __html: html }} />
}

function ItemDetail({ item, inboxId, labels }: InboxNoteContext & { item: PaperDetailItem }) {
  const detailRef = useRef<HTMLDivElement>(null)
  useWheelScroll(detailRef)

  const note = item.note
  return (
    <div ref={detailRef} className="fleet-inbox-detail">
      <div className="fleet-inbox-detail-kicker">Open note</div>
      <InboxNoteBody note={note} inboxId={inboxId} labels={labels} />
      <div className="fleet-inbox-detail-meta">{note.line != null ? `line ${note.line}` : 'unanchored'}{note.file ? ` · ${note.file}` : ''}</div>
    </div>
  )
}

/**
 * A thread, opened. This is the real chat panel — the same component a chat
 * shape renders — filtered to the correspondent.
 *
 * The inbox uses the same chat as everywhere else, with the normal composer when
 * you click into a thread, so the inbox works as a stand-alone tool.
 *
 * What stood here was that lesser thing: a map over `thread.messages` calling
 * renderChatLine, its own scroll-to-bottom, its own send-with-retry, its own
 * markdown-chip handling, and a bare composer. Every one of those exists in the
 * chat panel already, along with earlier history, folds, operation cards, the
 * unread rail and the filter modes that none of this had. It is deleted rather
 * than kept in step.
 *
 * The filter is the DM filter the chat panel's own DM mode uses, so a thread
 * here and the same conversation in a chat panel are the same query.
 */
function ConversationView({ thread, myName, index }: { thread: Correspondent | LinkedMessage; myName: string; index: boolean }) {
  const editor = useEditor()
  const frame = useFleetInteractionFrame()
  // A message link uses the same conversation and starting row as ?message=.
  // An ordinary Inbox thread keeps its direct-message filter and detail.
  const homeMessage = 'homeMessage' in thread ? thread.homeMessage : undefined
  const key = 'partnerId' in thread ? thread.partnerId : 'message:' + thread.homeMessage
  const [initialMode] = useState(() => 'dmLabel' in thread
    ? fleetChatTargetForMode(myName, thread.dmLabel, getPref('fleet-chat-default-mode')).trafficMode : 'normal')
  const filter = useMemo(
    () => 'filter' in thread ? thread.filter : buildFleetDmFilter(myName, thread.dmLabel) as [string, string][][],
    [myName, thread],
  )
  return (
    <StandaloneChatPanel
      key={key}
      className="fleet-inbox-conv-panel"
      filter={filter}
      homeMessage={homeMessage}
      trafficMode={getChatLook() === 'roomy' ? initialMode : 'normal'}
      panelKey={`inbox:${key}`}
      surface={index ? 'index' : 'canvas'}
      links={index ? indexChatLinks : undefined}
      senderDragCanvas={index ? undefined : { editor, frame }}
    />
  )
}

interface TaskLedgerEvent {
  id: number
  type: string
  timestamp: string
  from?: string
  text?: string
  metadata?: string | Record<string, unknown> | null
}

function TaskMessage({ text, author, at, agents, macros, children }: {
  text: string
  author?: string
  at: string
  agents: any[]
  macros: Record<string, string>
  children?: React.ReactNode
}) {
  const maker = agents.find(agent => agent.id === author)
  const html = useMemo(() => autoDereferenceChatHtml(
    renderChatText(text, (input: string) => tldaRenderMarkdown(input, macros)), { agents },
  ), [text, agents, macros])
  // Keep the existing nodes, including expanded code and loaded pictures, when
  // a later message arrives or the roster changes outside this message.
  const content = useMemo(() => ({ __html: html }), [html])
  return (
    <div className="fleet-inbox-task-ledger-entry chat-row-wrap">
      <div className="fleet-inbox-task-byline">
        {author && <span className="agent-nick" data-agent-id={author}>{maker ? agentDisplayLabel(maker) : author}</span>}
        {at && <time dateTime={at}>{timeShort(at)}</time>}
      </div>
      <div className="chat-line"><div className="message-body" dangerouslySetInnerHTML={content} /></div>
      {children}
    </div>
  )
}

// A task can stay mounted when a name opens a conversation over it.
export function FleetTaskDetail({ task, myId, onAssign, inboxId, onOpenChat, indexLinks, roomy }: {
  roomy?: boolean
  indexLinks?: Partial<ChatLinkActions>
  task: OwnedFleetTask
  myId: string | null
  onAssign: (task: OwnedFleetTask, agent: string) => void
  inboxId: TLShapeId
  onOpenChat: (chat: string | LinkedMessage) => void
}) {
  const [events, setEvents] = useState<TaskLedgerEvent[]>([])
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const voiceTargetSnapshotRef = useRef<(() => VoiceTargetHandle) | null>(null)
  const targetRef = useRef<HTMLDivElement>(null)
  const [dropAgent, setDropAgent] = useState<string | null>(null)

  const agents = useFleetChatAgents()
  const doc = useContext(ProjectContext)
  const macros = useProjectPreambleMacros(doc?.projectName)
  const { startDrag, grabbing } = usePillDrag(!indexLinks)
  const pendingMessage = useRef<AbortController | null>(null)
  useEffect(() => () => pendingMessage.current?.abort(), [])
  const onOpenAgent = useCallback((agent: string) => {
    pendingMessage.current?.abort()
    onOpenChat(agent)
  }, [onOpenChat])
  const links = useMemo(() => ({ ...indexLinks, openAgent: onOpenAgent }), [indexLinks, onOpenAgent])
  const { handleDocLinkClick } = useChatMessageLinks(inboxId, targetRef, links)
  const parts = useMemo(() => taskMessages(task.message || task.description, task.delegatedBy, task.delegatedAt),
    [task.message, task.description, task.delegatedBy, task.delegatedAt])
  useWheelScroll(targetRef, 'pre, .katex-display')
  const { addToast } = useToasts()
  const openMessage = useCallback(async (reference: string) => {
    pendingMessage.current?.abort()
    const request = new AbortController()
    pendingMessage.current = request
    try {
      const result = await resolveMessageDeepLink(reference, STORE_HTTP, agents, myId, fetch, request.signal)
      if (request.signal.aborted) return
      if (result.status === 'ready') onOpenChat(result)
      else addToast({ title: `Could not open ${reference}: ${result.error}`, severity: 'error' })
    } catch (error) {
      if (!request.signal.aborted) addToast({ title: `Could not open ${reference}: ${String(error)}`, severity: 'error' })
    }
  }, [addToast, agents, myId, onOpenChat])
  const press = (e: React.PointerEvent) => {
    const target = e.target as HTMLElement
    e.stopPropagation()
    const record = chatRecordReference(target)
    if (record?.pillType === 'msg' && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      startDrag(e, 'msg', record.value, record.element.innerText, '#8888a0', () => openMessage(record.value))
      return
    }
    const name = target.closest<HTMLElement>('.agent-nick[data-agent-id]')
    const id = name?.dataset.agentId
    if (!name || !id) return
    const agent = agents.find((a: any) => a.id === id)
    startDrag(e, 'agent', agent?.friendly_name || id, name.innerText, agentNickColor(id), () => onOpenAgent(id))
  }
  const [taskLogEl, setTaskLogEl] = useState<HTMLDivElement | null>(null)
  const click = useCallback((e: MouseEvent) => {
    const target = e.target as HTMLElement
    // A pointer tap on a draggable reference is handled by its drag gesture.
    if ((e.type === 'pointerup' || e.detail) && target.closest('.agent-nick')) return
    const record = chatRecordReference(target)
    if (record && record.pillType === 'msg' && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      e.preventDefault()
      if (e.type === 'click' && !e.detail) openMessage(record.value)
    } else handleDocLinkClick(e)
  }, [handleDocLinkClick, openMessage])
  useChatMessagePresses(taskLogEl, click)

  useEffect(() => {
    const element = targetRef.current
    // A name dragged out of this task must never reassign the task itself.
    if (!element || grabbing) return
    return registerWMDropTarget<FleetPillDropData>(element, {
      accepts: (payload: WMDropPayload): payload is WMDropPayload<FleetPillDropData> =>
        payload.kind === 'fleet-pill' && (payload.data as FleetPillDropData).pillType === 'agent',
      preview: (payload) => setDropAgent(payload.data.displayName),
      leave: () => setDropAgent(null),
      drop: (payload) => onAssign(task, payload.data.value),
    })
  }, [onAssign, task, grabbing])

  const loadEvents = useCallback(async () => {
    try {
      const result = await fleetEphemeral('task-events', { task_id: task.id })
      setEvents(Array.isArray(result?.events) ? result.events : [])
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [task.id])

  useEffect(() => { void loadEvents() }, [loadEvents])

  const report = useCallback(async (text: string, close: boolean, optionIndex?: number) => {
    if (!myId || (!text && optionIndex === undefined) || sending) return false
    setSending(true)
    setError('')
    try {
      if (task.choice) {
        await answerChoiceTask(task.id, optionIndex === undefined ? { text } : { optionIndex })
        return
      }
      await fleetDurable('report-close', {
        agent: myId,
        task_id: task.id,
        summary: text,
        close,
        operation_id: crypto.randomUUID(),
      })
      if (!close) await loadEvents()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return false
    } finally {
      setSending(false)
    }
  }, [loadEvents, myId, sending, task.id, task.choice])

  const closeTask = useCallback(async () => {
    if (!myId || sending) return
    setSending(true)
    setError('')
    try {
      if (task.choice) await dismissChoiceTask(task.id)
      else await fleetDurable('task-done', { agent: myId, task_id: task.id })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSending(false)
    }
  }, [myId, sending, task.choice, task.id])

  const sendTargets = useMemo(() => [task.id], [task.id])
  const agentNames = useMemo(() => ({ [task.id]: task.description }), [task.description, task.id])
  const field = (
    <ChatComposer
      sendTargets={sendTargets}
      agentNames={agentNames}
      onSend={(text) => report(text, false)}
      onAlternateSend={(text) => { void report(text, true) }}
      voiceTargetSnapshotRef={voiceTargetSnapshotRef}
      isTouchDevice={_isTouchDevice}
      draftKey={`inbox-task:${task.id}`}
      className="fleet-inbox-composer-textarea"
      placeholder={task.choice ? 'Type an answer' : 'Write something'}
      style={roomy ? { ...COMPOSER_STYLE, maxHeight: 168 } : COMPOSER_STYLE}
    />
  )
  const taskAction = (
    <button type="button" className="fleet-inbox-task-report-close" disabled={sending}
      onClick={() => task.choice ? voiceTargetSnapshotRef.current?.().submitCurrent() : void closeTask()}
    >{task.choice ? 'Answer' : 'Close'}</button>
  )

  return (
    <>
      <div ref={targetRef} className="fleet-inbox-conv fleet-inbox-task-ledger fleet-chat-shape fleet-chat-shape--roomy"
        onPointerDown={press}>
        {roomy && <div className="fleet-inbox-detail-title">{taskTitle(task)}</div>}
        <div ref={setTaskLogEl} className="fleet-chat-log">
        {dropAgent && <div className="fleet-inbox-task-byline">Assign to {dropAgent}</div>}
        <TaskMessage {...parts[0]} agents={agents} macros={macros}>
          {task.choice?.options.map((option, index) => (
            <button type="button" key={index} disabled={sending} title={option.text}
              onPointerDown={stopEventPropagation} onClick={() => void report('', true, index)}>{option.label}</button>
          ))}
          {task.choice && (
            <button type="button" disabled={sending} title="Close without replying"
              onPointerDown={stopEventPropagation} onClick={() => void closeTask()}>Close</button>
          )}
          {task.criteria.length > 0 && (
            <ul>{task.criteria.map((criterion, index) => <li key={index}>{criterion}</li>)}</ul>
          )}
        </TaskMessage>
        {parts.slice(1).map((part, index) => (
          <TaskMessage key={index} {...part} agents={agents} macros={macros} />
        ))}
        {events.filter(event => event.type !== 'delegate' && event.text).map(event => (
          <TaskMessage key={'event:' + event.id} author={event.from} at={event.timestamp}
            text={event.text!} agents={agents} macros={macros} />
        ))}
        </div>
        {error && <div className="fleet-inbox-task-ledger-error">{error}</div>}
      </div>
      <div className={roomy ? 'fleet-chat-input-area fleet-inbox-task-composer' : 'fleet-inbox-composer-slot fleet-inbox-task-composer'}
        onPointerDown={stopEventPropagation}>
        {roomy ? (
          <div className="conv-composer-capsule">
            <div className="conv-composer-row">
              <div className="conv-composer-field-slot">{field}</div>
              <div className="conv-composer-right-slot">
                {taskAction}
                {!task.choice && (
                  <button type="button" className="conv-slot-btn conv-send-btn" aria-label="Send" title="Send"
                    disabled={sending} onClick={() => voiceTargetSnapshotRef.current?.().submitCurrent()}>
                    <RoomySendArrow />
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : <>{field}{taskAction}</>}
      </div>
    </>
  )
}

type ComposerStyle = React.CSSProperties & { fieldSizing?: 'content' }

const _isPhone = isPhoneViewport()

const COMPOSER_STYLE: ComposerStyle = {
  width: '100%',
  background: 'transparent',
  border: '1px solid rgba(128, 128, 128, 0.15)',
  borderRadius: 4,
  padding: '4px 8px',
  fontSize: composerFontSize(_isPhone),
  color: 'inherit',
  outline: 'none',
  resize: 'none',
  lineHeight: 1.4,
  fontFamily: 'inherit',
  fieldSizing: 'content',
  minHeight: 'calc(1.4em + 10px)',
  maxHeight: 200,
}
const _isTouchDevice = (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)

const FleetInboxComponent = memo(function FleetInboxComponent({ shape }: { shape: any }) {
  const { w, h } = shape.props as { w: number; h: number }
  const isInViewport = useIsInViewport(shape.id)
  if (!isInViewport) {
    return <HTMLContainer id={shape.id}><div style={{ width: w, height: h }} /></HTMLContainer>
  }
  return <FleetInboxInner shape={shape} />
}, (prev, next) => prev.shape.props === next.shape.props)
