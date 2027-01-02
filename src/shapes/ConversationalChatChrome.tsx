import { useContext, useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import { FrontInboxContext, type PickerProject } from './FrontInboxContext'
import { useFleetProjectListing } from '../fleet-data-adapter'
import { registerWMDropTarget } from '../wm/drop-targets'
import { AgentMoveHeading, AgentMoveLine, AgentMoveProjects, type AgentProjectMoveState } from './AgentProjectMove'
import type { FocusSalience } from '../readabilityDefaults'
import type { FleetAgentDirectoryRowModel } from './FleetAgentDirectoryModel'

export interface RoomyPickerProps {
  agentId: string | null
  focus: FocusSalience
  onFocusChange: (value: FocusSalience) => void
  hasOtherUnread: boolean
  isCreatingChat: boolean
  newChatError: string | null
  onNewChat: () => Promise<boolean>
}

export interface ConversationalDetailItem {
  key: string
  label: string
  text: string
  time: string
}

/**
 * Roomy's button at a chat's top left: who you are talking to, with at most one
 * small still dot when somebody else has written to you. `New Chat` is in it.
 */
export function ConversationalHeader({
  agentId,
  rows,
  unreadIds,
  find,
  emptyText,
  pickerOpen,
  setPickerOpen,
  move,
  projectQuery,
  onChooseProject,
  focus,
  onFocusChange,
  hasOtherUnread = false,
  isCreatingChat,
  newChatError,
  onSelectAgent,
  onNewChat,
  onDragName,
  onTerminal,
  terminalOpen,
}: RoomyPickerProps & {
  rows: readonly FleetAgentDirectoryRowModel[]
  unreadIds: ReadonlySet<string>
  move: AgentProjectMoveState
  projectQuery: string
  onChooseProject: () => void
  find: ReactNode
  emptyText: string
  pickerOpen: boolean
  setPickerOpen: (open: boolean) => void
  onSelectAgent: (name: string, id: string) => void
  onDragName: (event: React.PointerEvent, row: FleetAgentDirectoryRowModel, complete: () => void) => void
  onTerminal: (row: FleetAgentDirectoryRowModel) => void
  terminalOpen: boolean
}) {
  const headerRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const namesRef = useRef<HTMLDivElement>(null)
  const inbox = useContext(FrontInboxContext)
  const dragged = useRef(false)
  const current = rows.find(row => row.id === agentId)

  // Fit the rows on opening. Filtering and incoming mail leave the three
  // actions where they were. Flex still shrinks the list for the keyboard.
  useLayoutEffect(() => {
    const names = namesRef.current
    if (names) names.style.height = inbox && !inbox.ready ? '100%' : names.scrollHeight + 'px'
  }, [pickerOpen, move.choosing])

  // A name passing over the list must not open the chat filter underneath.
  // Individual task rows are closer drop targets and keep their assignment.
  useEffect(() => {
    const menu = menuRef.current
    if (!menu) return
    return registerWMDropTarget(menu, {
      accepts: (payload): payload is typeof payload => payload.kind === 'fleet-pill',
      drop: () => {},
    })
  }, [pickerOpen])

  // The keyboard can resize and pan the visual viewport without resizing
  // the page. Limit the menu to the visible part of this particular panel.
  useLayoutEffect(() => {
    const menu = menuRef.current
    const body = menu?.offsetParent
    const viewport = window.visualViewport
    if (!menu || !viewport || !(body instanceof HTMLElement)) return
    const fit = () => {
      const box = body.getBoundingClientRect()
      if (!box.height || !body.offsetHeight) return
      const scale = box.height / body.offsetHeight
      const inset = Math.max(0, (viewport.offsetTop - box.top) / scale)
      const bottom = (viewport.offsetTop + viewport.height - box.top) / scale
      menu.style.setProperty('--picker-inset', inset + 'px')
      menu.style.setProperty('--picker-bottom', bottom + 'px')
    }
    fit()
    viewport.addEventListener('resize', fit)
    viewport.addEventListener('scroll', fit)
    const observer = new ResizeObserver(fit)
    observer.observe(body)
    return () => {
      observer.disconnect()
      viewport.removeEventListener('resize', fit)
      viewport.removeEventListener('scroll', fit)
    }
  }, [pickerOpen])

  useEffect(() => {
    if (!pickerOpen || terminalOpen || inbox?.taskOpen) return
    const onPointerDown = (e: PointerEvent) => {
      if (headerRef.current?.contains(e.target as Node)) return
      setPickerOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [pickerOpen, setPickerOpen, terminalOpen, inbox?.taskOpen])

  const contact = (row: FleetAgentDirectoryRowModel, preview = '', open = () => onSelectAgent(row.exactName, row.id)) => {
    const selected = row.id === agentId
    const project = row.project || row.labels.find((s: string) => s.startsWith('project:'))?.slice(8)
    const agent = !row.human && !row.agent?.dead && row.id !== 'fleet:tlda'
    return <div key={row.id || row.exactName} className={`conv-contact${selected ? ' is-active' : ''}`}>
      <button type="button" role="menuitemradio" aria-checked={selected} aria-label={row.exactName}
        className="conv-popover-item conv-contact-name"
        onPointerDownCapture={() => { dragged.current = false }}
        onClick={event => { if (!dragged.current || event.detail === 0) open() }}>
        <span className="conv-contact-copy">
          <span className="conv-popover-item-title"
            onPointerDown={event => onDragName(event, row, () => { dragged.current = true })}>{row.exactName}</span>
          {(project || preview) && <span className="conv-contact-project">{project}{preview && <span>{project && '  '}{preview}</span>}</span>}
        </span>
        {!selected && (inbox?.newByPartner.has(row.id) || unreadIds.has(row.id)) && <span className="conv-popover-unread-dot" aria-hidden="true" />}
      </button>
      {agent && <button type="button" className="conv-contact-action" aria-label={`Open terminal for ${row.exactName}`}
        title="Open terminal" onClick={() => onTerminal(row)}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="4,5 7,8 4,11" /><path d="M8.5 11h4" />
        </svg>
      </button>}
      {selected && agent && <button type="button" className="conv-contact-action" data-rail-action="move"
        aria-label="Move to project" title="Move to project" onClick={onChooseProject}
        disabled={move.busy || !!move.unsaved || move.move?.state === 'waiting' || move.move?.state === 'moving'}>
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M15.5 11v2.5A1.5 1.5 0 0 1 14 15H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3l2 2h1.5M9 9h7m-3-3 3 3-3 3" />
        </svg>
      </button>}
    </div>
  }

  return (
    <div ref={headerRef} className="conv-top-overlay">
      <div className="conv-top-left">
        <button
          type="button"
          className={`conv-circle-btn conv-picker-trigger${pickerOpen ? ' is-open' : ''}`}
          aria-expanded={pickerOpen}
          aria-label="Conversations"
          title="Conversations"
          onClick={() => setPickerOpen(!pickerOpen)}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 2.5h8.5A1.5 1.5 0 0 1 14 4v5.5A1.5 1.5 0 0 1 12.5 11H6.2L2.5 13.6V4A1.5 1.5 0 0 1 4 2.5Z" />
            <path d="M5.5 5.6h5.5M5.5 8H9" />
          </svg>
          {hasOtherUnread && (
            <span className="conv-unread-dot" data-conv-unread-dot="1" aria-hidden="true" />
          )}
        </button>
        {pickerOpen && (
          <div ref={menuRef} className="conv-popover conv-agent-popover" role="menu" aria-label="Conversations">
            {!inbox && move.name && <PaperMoveProjects move={move} finding={projectQuery} />}
            {move.choosing ? <>
              <AgentMoveHeading move={move} />
              {find}
              {inbox && <div className="conv-agent-list">
                <AgentMoveProjects move={move} finding={projectQuery} known={inbox.projects} />
              </div>}
            </> : <>
            {/* This corner covers the bubble. A second tap must never start a chat. */}
            {current && contact(current)}
            <div className="conv-contact-find">
            {find}
            <button
              type="button"
              role="menuitem"
              className="conv-contact-action conv-popover-new-chat"
              aria-label="New Chat"
              title="New Chat"
              disabled={isCreatingChat}
              onClick={() => {
                void Promise.resolve(onNewChat()).then(ok => {
                  if (ok) setPickerOpen(false)
                })
              }}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                <path d="M8 3v10M3 8h10" />
              </svg>
            </button>
            </div>
            {newChatError && (
              <div className="conv-popover-error" role="alert">{newChatError}</div>
            )}
            <div className="conv-agent-list" ref={namesRef}>
              {inbox?.list({ current: agentId, query: projectQuery, renderThread: contact, pick: onSelectAgent })}
              {rows.filter(row => row.id !== agentId).map(row => contact(row))}
              {emptyText && (
                <div className="conv-popover-empty">{emptyText}</div>
              )}
            </div>
            <div className="conv-popover-divider" />
            <div role="group" aria-label="Show in this chat">
              {([['discussion', 'Just talk'], ['discussion-thinking', 'With work folded'], ['everything', 'Everything']] as const).map(([value, label]) => (
                <button key={value} type="button" role="menuitemradio" className="conv-popover-item"
                  aria-checked={focus === value} onClick={() => { onFocusChange(value); setPickerOpen(false) }}>
                  {label}{focus === value && <span aria-hidden="true">✓</span>}
                </button>
              ))}
            </div>
            </>}
            <AgentMoveLine move={move} onChoose={onChooseProject} onStopChoosing={() => move.setChoosing(false)} />
          </div>
        )}
      </div>
    </div>
  )
}

// A paper doesn't have the index's manifest. Read its ordinary project
// choices while the menu is open, without asking any agent about a move.
function PaperMoveProjects({ move, finding }: { move: AgentProjectMoveState; finding: string }) {
  const { projects, loading, error } = useFleetProjectListing()
  if (!move.choosing) return null
  // AgentMoveProjects holds its first list still. Don't give it the
  // empty array from before the paper's project names came back.
  if (!projects.length && loading) return null
  if (!projects.length && error) return <span role="alert">{error}</span>
  const known: PickerProject[] = projects.filter(p => !p.archived).map(p => ({ name: p.name, title: p.title || p.name }))
  return <div className="conv-agent-list" style={{ order: 1 }}><AgentMoveProjects move={move} finding={finding} known={known} /></div>
}

/**
 * Understated inline disclosure for expandable activity details (#12623980):
 * plain text label + small understated inline chevron + comfortable invisible
 * tap area. Zero banner boxes, zero counts, zero animated pulse dots, zero
 * self-advertising copy about quietness.
 */
export function ConversationalActivityBar({
  statusLabel,
  isBusy,
  details,
  detailsOpen,
  onToggleDetails,
  onStop,
}: {
  statusLabel: string | null
  isBusy: boolean
  details: readonly ConversationalDetailItem[]
  detailsOpen: boolean
  onToggleDetails: () => void
  onStop: () => void
}) {
  if (!isBusy && details.length === 0) return null

  return (
    <div className="conv-activity-wrap">
      {detailsOpen && details.length > 0 && (
        <div className="conv-details-drawer" role="region" aria-label="Activity details">
          <div className="conv-details-list">
            {details.slice(-25).map(item => (
              <div key={item.key} className="conv-detail-row">
                <span className="conv-detail-label">{item.label}</span>
                <span className="conv-detail-text">{item.text}</span>
                {item.time && <span className="conv-detail-time">{item.time}</span>}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="conv-activity-inline" role="status" aria-live="polite">
        <div className="conv-activity-left">
          {details.length > 0 && (
            <button
              type="button"
              className={`conv-details-disclosure${detailsOpen ? ' is-open' : ''}`}
              aria-expanded={detailsOpen}
              onClick={onToggleDetails}
            >
              <span>Details</span>
              <svg
                className="conv-details-chevron"
                width="12"
                height="12"
                viewBox="0 0 12 12"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M4.25 2.5L7.75 6L4.25 9.5" />
              </svg>
            </button>
          )}
          {isBusy && (
            <span className="conv-activity-label">{statusLabel || 'Thinking…'}</span>
          )}
        </div>
        {isBusy && (
          <button
            type="button"
            className="conv-stop-link"
            onClick={onStop}
            aria-label="Stop response"
          >
            Stop
          </button>
        )}
      </div>
    </div>
  )
}
