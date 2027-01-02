/**
 * The real chat, on a surface that has no canvas shape behind it.
 *
 * Two places in this app used to carry their own chat: the project index, and
 * the inbox's thread view. Each was a second render loop over the same
 * `renderChatLine` the panel uses, with its own cut-down scroll model and a bare
 * composer. Everything the panel does around those renderers — earlier history,
 * folds, thread and operation cards, image retry, linkified references, filter
 * modes, the unread rail — neither had, because each was a different
 * implementation rather than a different configuration.
 *
 * The inbox uses the same chat as everywhere else, with the normal composer when
 * you click into a thread, so the inbox works as a stand-alone tool.
 *
 * This renders `FleetChatMounted`, the same component the canvas shape renders,
 * inside an index editor. The chat asks its editor for the things a panel needs
 * and gets real answers for its own state and deliberate nothing for the canvas.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { EditorContext, TldrawUiToastsProvider, useValue } from 'tldraw'
import { FleetChatMounted, type FleetChatDragCanvas } from '../shapes/FleetChatShape'
import { IndexPreviewWindow } from '../overlays/IndexPreviewWindow'
import type { PanelMaximizeControl } from '../shapes/FleetPanelChrome'
import { asEditorContextValue, createIndexEditor, type IndexEditor, type IndexEditorShape } from './index-editor'
import { indexChatLinks } from './index-chat-links'
import type { ChatSurface } from './conversationalMode'
import type { ChatLinkActions } from '../tlda-ui/chatLinks'
import { useFleetIdentity } from '../fleet-data-adapter'
import { isPhoneScreen } from '../phoneViewport'
import { postLivePerf } from '../livePerfUpload'
import { readPerfContext } from '../livePerfViewer'
// @ts-ignore — vanilla JS module
import { parseCanonicalEventReference } from '../../shared/canonical-references.mjs'
// @ts-ignore — vanilla JS module
import { fleetSearchResultAgentChatFilter } from '../../shared/filter-semantics.mjs'
import { fleetFilterForPillDrop } from '../shapes/fleet-pill-drop-filter'
// @ts-ignore — vanilla JS module
import { getDeviceId } from './fleet-data.mjs'

export type ChatFilter = [string, string][][]

export type MessageLinkEvent = {
  id?: number | string
  type?: string
  from?: string
  from_id?: string
  to?: string
  to_id?: string
  recipients?: string[]
  agent?: string
  agent_id?: string
  fromName?: string
  fromNameNow?: string
  toName?: string
  toNameNow?: string
  agentName?: string
  agentNameNow?: string
}

export type MessageDeepLinkState =
  | { status: 'ready'; ref: string; homeMessage: string; filter: ChatFilter }
  | { status: 'error'; ref: string; error: string }

type MessageLinkAgent = {
  id?: string
  friendly_name?: string
  human?: boolean
  runtime_status?: { kind?: string } | null
}

/**
 * Parse a `?message=` query value. Accepts canonical event references like
 * `chat#12570915` as well as bare positive integer ids (including shorter ids
 * than `parseCanonicalEventReference`'s 6-digit untyped shorthand).
 */
export function parseMessageLinkParam(raw: string | null | undefined): { type: string | null; id: number; canonical: string } | null {
  const value = String(raw ?? '').trim()
  if (!value) return null
  const parsed = parseCanonicalEventReference(value)
  if (parsed) return parsed
  if (/^\d+$/.test(value)) {
    const id = Number(value)
    if (Number.isSafeInteger(id) && id > 0) return { type: null, id, canonical: `#${id}` }
  }
  return null
}

/**
 * Derive the agent conversation filter for a deep-linked event returned by
 * `/api/events/by-id/:id`. Uses `fleetSearchResultAgentChatFilter` (supplying
 * `recipients` as `to` candidates since hydrated DB rows omit scalar `to`),
 * and falls back to the first non-human participant so a human-sent message
 * opens its agent's thread instead of the human's own traffic.
 */
export function resolveMessageLinkFilter(
  event: MessageLinkEvent,
  agents: readonly MessageLinkAgent[] = [],
  humanId?: string | null,
): ChatFilter {
  const sender = event.from || event.from_id || ''
  const owner = event.agent_id || event.agent || ''
  const recipients = Array.isArray(event.recipients) ? event.recipients.filter(Boolean) : []
  const candidates = [event.to || event.to_id || '', ...recipients].filter(Boolean)
  const isHuman = (id: string) => Boolean(id && (
    (humanId && id === humanId)
    || agents.some(agent => agent?.id === id && (agent.human || agent.runtime_status?.kind === 'human'))
  ))
  const context = { agents, humanId: humanId || undefined }
  for (const to of candidates.length ? candidates : ['']) {
    const filter = fleetSearchResultAgentChatFilter(
      { ...event, from: sender, to: to || undefined, agentId: owner || undefined },
      context,
    ) as ChatFilter
    if (filter.length) return filter
  }
  const fallback = [owner, sender, ...candidates].find(id => id && !isHuman(id)) || sender || candidates[0] || ''
  return fallback ? fleetFilterForPillDrop('agent', fallback) : []
}

/**
 * Resolve a `?message=` URL parameter to its event id and conversation filter.
 * Errors return `{ status: 'error' }` so callers surface the failure instead of
 * falling back to an unrelated initial chat agent.
 */
export async function resolveMessageDeepLink(
  raw: string,
  apiBase: string,
  knownAgents: readonly MessageLinkAgent[] = [],
  humanId?: string | null,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<MessageDeepLinkState> {
  const ref = raw.trim()
  const parsed = parseMessageLinkParam(ref)
  if (!parsed) return { status: 'error', ref, error: 'invalid message reference' }
  const base = apiBase.replace(/\/$/, '')
  const route = parsed.type ? `${encodeURIComponent(parsed.type)}/${parsed.id}` : `by-id/${parsed.id}`
  try {
    const response = await fetchFn(`${base}/api/events/${route}?versions=1`, { signal })
    if (!response.ok) return { status: 'error', ref: parsed.canonical, error: `HTTP ${response.status}` }
    const body = await response.json()
    const event = body?.event as MessageLinkEvent | undefined
    if (!event || Number(event.id) !== parsed.id || (parsed.type && event.type !== parsed.type)) {
      return { status: 'error', ref: parsed.canonical, error: 'message unavailable' }
    }
    const participantIds = [...new Set([
      event.from || event.from_id || '',
      event.to || event.to_id || '',
      event.agent_id || event.agent || '',
      ...(Array.isArray(event.recipients) ? event.recipients : []),
    ].filter(Boolean))]
    let agents: readonly MessageLinkAgent[] = knownAgents
    const missingIds = participantIds.filter(id => !knownAgents.some(agent => agent?.id === id && agent.friendly_name))
    if (missingIds.length > 0) {
      try {
        const rosterRes = await fetchFn(
          `${base}/api/fleet-table?filter=${encodeURIComponent(missingIds.join(' | '))}&limit=20`,
          { signal },
        )
        if (rosterRes.ok) {
          const rosterBody = await rosterRes.json()
          if (Array.isArray(rosterBody?.agents) && rosterBody.agents.length > 0) {
            const byId = new Map<string, MessageLinkAgent>()
            for (const agent of [...knownAgents, ...rosterBody.agents]) {
              if (agent?.id) byId.set(agent.id, agent)
            }
            agents = [...byId.values()]
          }
        }
      } catch (err) {
        if (signal?.aborted) throw err
      }
    }
    const filter = resolveMessageLinkFilter(event, agents, humanId)
    if (!filter.length) return { status: 'error', ref: parsed.canonical, error: 'conversation unavailable' }
    return { status: 'ready', ref: parsed.canonical, homeMessage: String(event.id), filter }
  } catch (error) {
    if (signal?.aborted) throw error
    return { status: 'error', ref: parsed.canonical, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Each mount is its own panel with its own state, so it gets its own shape id.
 * Two of these on one page — an index chat and an inbox thread — must not share
 * a filter because they happen to share a component.
 */
function panelShapeId(panelKey: string) {
  return `shape:standalone-chat:${panelKey}`
}

function standaloneChatShape(
  id: string,
  filter: ChatFilter,
  trafficMode: 'normal' | 'quiet' | 'chat' = 'normal',
  homeMessage?: string,
): IndexEditorShape {
  const shape: IndexEditorShape & { meta?: Record<string, unknown> } = {
    id,
    type: 'fleet-chat',
    x: 0,
    y: 0,
    // Size arrives from the container measurement below; ownership arrives with
    // identity. Both are written once they are known rather than guessed here.
    props: { w: 0, h: 0, filter, trafficMode, userId: '', deviceId: '' },
  }
  if (homeMessage) shape.meta = { homeMessage }
  return shape
}

type StandaloneChatProps = {
  inbox?: (shape: IndexEditorShape, links: Partial<ChatLinkActions>,
    renderChat: (actions: Partial<ChatLinkActions>) => React.ReactNode) => React.ReactNode
  filter: ChatFilter
  trafficMode?: 'normal' | 'quiet' | 'chat'
  onFilterCommit?: (filter: ChatFilter) => void
  className?: string
  /** Distinguishes one panel's state from another's. See panelShapeId. */
  panelKey?: string
  /** Where the chat stands: the front page, or a panel in a paper. */
  surface?: ChatSurface
  homeMessage?: string
  initialMaximized?: boolean
  /** The page already gives this chat the whole screen. */
  fillsScreen?: boolean
  maximize?: PanelMaximizeControl
  senderDragCanvas?: FleetChatDragCanvas
  /** What this page does differently with a link in the chat. */
  links?: (editor: IndexEditor, chatId: string) => Partial<ChatLinkActions>
  /** Optional index project list & callbacks for Conversational TLDA opt-in trial. */
  browseSidebarOpen?: boolean
  onToggleBrowseSidebar?: () => void
  onJumpToProjects?: () => void
  onExitTrial?: () => void
  onSelectConversationalAgent?: (agent: { id: string; name: string }) => void
}

// Where the visual viewport and the maximized panel were, read-only, at each
// visual-viewport event and each touch. On a phone the panel is placed from
// visualViewport.offsetTop, and a report of the chat drawn shifted while
// touches land by another position could not be reproduced in emulation,
// which never moves the visual viewport inside the layout viewport; these
// readings are what a mistap on the device looked like. Posted as live-perf
// rows of kind 'index-chat-viewport', at most once per 10 s while there are any.
type IndexViewportReading = {
  t: number
  cause: string
  vvTop: number | null
  vvHeight: number | null
  innerHeight: number
  scrollY: number
  panelTop: number | null
  touchY?: number
  touchTarget?: string
}
const INDEX_VIEWPORT_READINGS_MAX = 40
const INDEX_VIEWPORT_FLUSH_MS = 10_000

function safeAreaInsetTop(): number | null {
  const probe = document.createElement('div')
  probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top)'
  document.body.appendChild(probe)
  const value = Number.parseFloat(getComputedStyle(probe).paddingTop)
  probe.remove()
  return Number.isFinite(value) ? value : null
}

function describeTarget(target: EventTarget | null): string | undefined {
  if (!(target instanceof Element)) return undefined
  const label = target.getAttribute('aria-label') || target.getAttribute('title')
  return (label || `${target.tagName.toLowerCase()}${typeof target.className === 'string' && target.className ? '.' + target.className.trim().split(/\s+/)[0] : ''}`).slice(0, 60)
}

export function IndexChatPanel(props: Pick<StandaloneChatProps, 'inbox' | 'filter' | 'trafficMode' | 'onFilterCommit' | 'homeMessage' | 'initialMaximized' | 'fillsScreen' | 'browseSidebarOpen' | 'onToggleBrowseSidebar' | 'onJumpToProjects' | 'onExitTrial' | 'onSelectConversationalAgent'>) {
  const initialMaximize = Boolean(props.initialMaximized ?? (props.homeMessage && isPhoneScreen()))
  const [wantsMaximized, setMaximized] = useState(initialMaximize)
  const maximized = wantsMaximized && !props.fillsScreen
  const autoMaximizedForRef = useRef<string | undefined>(initialMaximize ? props.homeMessage : undefined)
  useEffect(() => {
    if (!props.homeMessage || autoMaximizedForRef.current === props.homeMessage) return
    autoMaximizedForRef.current = props.homeMessage
    if (isPhoneScreen()) setMaximized(true)
  }, [props.homeMessage])
  // On a phone the maximized chat keeps clear of the notch and home indicator,
  // and the voice HUD moves from over the composer to just below the header.
  // A phone by its screen, which the keyboard and rotation do not change, so
  // a tablet whose keyboard is up when Maximize is tapped is still a tablet.
  const phone = maximized && isPhoneScreen()
  const slot = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!maximized) return
    const viewport = window.visualViewport
    const style = slot.current!.style
    const root = document.documentElement.style
    // A body class, not `body:has(...)`: a :has() anchored on <body> makes
    // every DOM change anywhere restyle the whole document.
    if (phone) document.body.classList.add('index-chat-phone-maximized')
    const measure = () => {
      if (!viewport) return
      style.setProperty('--index-chat-left', viewport.offsetLeft + 'px')
      style.setProperty('--index-chat-top', viewport.offsetTop + 'px')
      style.setProperty('--index-chat-width', viewport.width + 'px')
      style.setProperty('--index-chat-height', viewport.height + 'px')
      if (!phone) return
      // Below the visual viewport sits the keyboard when it is open, which
      // already covers the home indicator's inset. Where the keyboard resizes
      // the layout viewport instead (Android, interactive-widget=
      // resizes-content), this reads 0 and the inset is still kept.
      style.setProperty('--index-chat-below', Math.max(0, window.innerHeight - viewport.offsetTop - viewport.height) + 'px')
      const log = slot.current!.querySelector('.fleet-chat-log')
      if (log) root.setProperty('--index-chat-hud-top', Math.round(log.getBoundingClientRect().top) + 6 + 'px')
    }
    const escape = (event: KeyboardEvent) => {
      // Esc closes an open preview first (PreviewWindow), and only that.
      if (slot.current?.querySelector('.annotation-viewer--hovering')) return
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) setMaximized(false)
    }
    const readings: IndexViewportReading[] = []
    const safeTop = safeAreaInsetTop()
    const read = (cause: string, touch?: { y: number, target: EventTarget | null }) => {
      const panel = slot.current?.querySelector('.standalone-chat-panel')
      readings.push({
        t: Math.round(performance.now()),
        cause,
        vvTop: viewport ? Math.round(viewport.offsetTop * 10) / 10 : null,
        vvHeight: viewport ? Math.round(viewport.height * 10) / 10 : null,
        innerHeight: window.innerHeight,
        scrollY: Math.round(window.scrollY * 10) / 10,
        panelTop: panel ? Math.round(panel.getBoundingClientRect().top * 10) / 10 : null,
        ...(touch ? { touchY: Math.round(touch.y), touchTarget: describeTarget(touch.target) } : {}),
      })
      if (readings.length > INDEX_VIEWPORT_READINGS_MAX) readings.splice(0, readings.length - INDEX_VIEWPORT_READINGS_MAX)
    }
    const flush = () => {
      if (!readings.length) return
      postLivePerf({ kind: 'index-chat-viewport', ...readPerfContext(), phone, safeAreaInsetTop: safeTop, readings: readings.splice(0) })
    }
    const onViewport = (event: Event) => {
      measure()
      read(`vv-${event.type}`)
    }
    const onTouch = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (touch) read('touchstart', { y: touch.clientY, target: event.target })
    }
    measure()
    read('maximize')
    const flushTimer = window.setInterval(flush, INDEX_VIEWPORT_FLUSH_MS)
    viewport?.addEventListener('resize', onViewport)
    viewport?.addEventListener('scroll', onViewport)
    document.addEventListener('touchstart', onTouch, { capture: true, passive: true })
    window.addEventListener('keydown', escape)
    return () => {
      viewport?.removeEventListener('resize', onViewport)
      viewport?.removeEventListener('scroll', onViewport)
      document.removeEventListener('touchstart', onTouch, { capture: true })
      window.removeEventListener('keydown', escape)
      window.clearInterval(flushTimer)
      flush()
      root.removeProperty('--index-chat-hud-top')
      document.body.classList.remove('index-chat-phone-maximized')
    }
  }, [maximized, phone])

  // The slot stays in the index layout so expanding its child never changes
  // the page's scroll range. The editor and its chat stay mounted in place.
  // A message deep link gets its own persist key so an old scroll position on
  // the regular index chat cannot override scrolling to `homeMessage`.
  const panelKey = props.homeMessage ? `index:message:${props.homeMessage}` : 'index'
  return <div ref={slot} className={`index-top-chat${maximized ? ' index-chat-maximized' : ''}${phone ? ' index-chat-phone' : ''}`}>
    <StandaloneChatPanel
      filter={props.filter}
      trafficMode={props.trafficMode}
      onFilterCommit={props.onFilterCommit}
      homeMessage={props.homeMessage}
      panelKey={panelKey}
      fillsScreen={props.fillsScreen}
      links={indexChatLinks}
      inbox={props.inbox}
      maximize={{ maximized, toggle: () => setMaximized(value => !value) }}
      browseSidebarOpen={props.browseSidebarOpen}
      onToggleBrowseSidebar={props.onToggleBrowseSidebar}
      onJumpToProjects={props.onJumpToProjects}
      onExitTrial={props.onExitTrial}
      onSelectConversationalAgent={props.onSelectConversationalAgent}
    />
    {/* Inside the slot: a maximized chat hides everything on the index beside it. */}
    <IndexPreviewWindow />
  </div>
}

export function StandaloneChatPanel({
  inbox,
  filter,
  trafficMode = 'normal',
  onFilterCommit,
  className,
  panelKey = 'index',
  surface = 'index',
  homeMessage,
  fillsScreen,
  maximize,
  senderDragCanvas,
  links,
  browseSidebarOpen,
  onToggleBrowseSidebar,
  onJumpToProjects,
  onExitTrial,
  onSelectConversationalAgent,
}: StandaloneChatProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const identity = useFleetIdentity()
  const shapeId = useMemo(() => panelShapeId(panelKey), [panelKey])
  const onFilterCommitRef = useRef(onFilterCommit)
  useLayoutEffect(() => {
    onFilterCommitRef.current = onFilterCommit
  }, [onFilterCommit])
  // eslint-disable-next-line react-hooks/refs -- the editor callback reads the ref only on a later shape update
  const [editor] = useState(() => createIndexEditor(
    [standaloneChatShape(panelShapeId(panelKey), filter, trafficMode, homeMessage)],
    (_shape, update) => {
      if (!Object.prototype.hasOwnProperty.call(update.props ?? {}, 'filter')) return
      onFilterCommitRef.current?.(update.props?.filter as ChatFilter)
    },
  ))

  // The panel sizes itself from its shape's w/h, which on the canvas is the box
  // you dragged. Here the box is the DOM element, so the element's size IS the
  // shape's size and the chat lays out against its container the way it lays out
  // against its frame.
  //
  // The element must also be a positioning context, which
  // `.standalone-chat-panel` makes it. tldraw's HTMLContainer is `position:
  // absolute; top: 0; left: 0`, and with a static wrapper it resolves against the
  // page instead — measured on the deployed index page, the chat drew at viewport
  // x=0 while its box sat centred at x=462, and `overflow: hidden` could not clip
  // it because the containing block was outside.
  useEffect(() => {
    const element = containerRef.current
    if (!element || typeof ResizeObserver === 'undefined') return
    // clientWidth/clientHeight, not getBoundingClientRect: the wrapper has a
    // border, and the panel has to fit inside it rather than over it.
    const apply = () => {
      editor.updateShape({
        id: shapeId,
        props: { w: element.clientWidth, h: element.clientHeight },
      })
    }
    apply()
    const observer = new ResizeObserver(apply)
    observer.observe(element)
    return () => observer.disconnect()
  }, [editor, shapeId])

  // Maximize and Restore, and a page that gives the chat its whole screen or
  // takes it back, change the element's size in the same commit. The
  // observer above would report it only after layout, and for that one pass
  // the chat would draw at its old size without the maximized header, a
  // height it never really has. The log clamps its position to that height's
  // tail, and Restore loses the row it was returning to. So the new size is
  // written here, before anything observes the old one.
  const maximized = maximize?.maximized
  useLayoutEffect(() => {
    const element = containerRef.current
    if (!element) return
    editor.updateShape({ id: shapeId, props: { w: element.clientWidth, h: element.clientHeight } })
  }, [editor, shapeId, maximized, fillsScreen])

  // Picking an agent on the index sets the chat's filter — the same value the
  // filter pane writes, through the same path, so choosing an agent and editing
  // the filter by hand cannot end up as two sources of truth.
  // Keyed on the serialised filter rather than the array, which is a fresh
  // object every render — and read back out of the key, so the effect has no
  // dependency it does not declare.
  const filterKey = JSON.stringify(filter)
  useEffect(() => {
    if (JSON.stringify(editor.getShape(shapeId)?.props.filter) === filterKey) return
    editor.updateShape({ id: shapeId, props: { filter: JSON.parse(filterKey), trafficMode } })
  }, [editor, shapeId, filterKey, trafficMode])
  useEffect(() => {
    editor.updateShape({ id: shapeId, props: { trafficMode } })
  }, [editor, shapeId, trafficMode])

  useEffect(() => {
    const current = (editor.getShape(shapeId) as { meta?: Record<string, unknown> } | undefined)?.meta
    if (String(current?.homeMessage || '') === String(homeMessage || '')) return
    editor.updateShape({ id: shapeId, meta: { ...current, homeMessage: homeMessage || undefined } })
  }, [editor, shapeId, homeMessage])

  // Identity arrives after login and ownership checks in the chat read it off
  // the shape, so it is written when it lands rather than guessed at mount.
  useEffect(() => {
    if (!identity.id) return
    editor.updateShape({
      id: shapeId,
      props: { userId: identity.id, deviceId: getDeviceId() || '' },
    })
  }, [editor, shapeId, identity.id])

  const shape = useValue('standalone-chat-shape', () => editor.getShape(shapeId), [editor, shapeId])
  const linkActions = useMemo(() => links?.(editor, shapeId), [editor, links, shapeId])
  const contextValue = useMemo(() => asEditorContextValue(editor), [editor])
  const renderChat = (actions?: Partial<ChatLinkActions>) => (
    <FleetChatMounted
      shape={shape}
      standalone
      surface={surface}
      maximize={maximize}
      senderDragCanvas={senderDragCanvas}
      links={actions}
      browseSidebarOpen={browseSidebarOpen}
      onToggleBrowseSidebar={onToggleBrowseSidebar}
      onJumpToProjects={onJumpToProjects}
      onExitTrial={onExitTrial}
      onSelectConversationalAgent={onSelectConversationalAgent}
    />
  )

  return (
    <div ref={containerRef} className={`standalone-chat-panel${className ? ` ${className}` : ''}`}>
      {shape && (
        <EditorContext.Provider value={contextValue}>
          <TldrawUiToastsProvider>
            {inbox && linkActions ? inbox(shape, linkActions, renderChat) : renderChat(linkActions)}
          </TldrawUiToastsProvider>
        </EditorContext.Provider>
      )}
    </div>
  )
}
