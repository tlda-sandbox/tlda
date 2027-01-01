import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import { AgentMoveHeading, AgentMoveLine, AgentMoveProjects, type AgentProjectMoveState } from './AgentProjectMove'
import type { FocusSalience } from '../readabilityDefaults'
import type { FleetAgentDirectoryRowModel } from './FleetAgentDirectoryModel'

export interface RoomyPickerProps {
  agentId: string | null
  recipients: readonly string[]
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
  recipients,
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
  onSelectAgent: (row: FleetAgentDirectoryRowModel) => void
}) {
  const headerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const namesRef = useRef<HTMLDivElement>(null)
  const title = recipients.length ? `Conversations — ${recipients.join(', ')}` : 'Conversations'

  // Fit the names as they arrive. Keep this space when Find narrows the
  // list so the buttons underneath stay where the reader saw them.
  useLayoutEffect(() => {
    const names = namesRef.current
    if (!names || projectQuery) return
    names.style.height = 'auto'
    names.style.height = names.scrollHeight + 'px'
  }, [pickerOpen, move.choosing, projectQuery, rows.length])

  // The keyboard can resize and pan the visual viewport without resizing
  // the page. Keep the recipient and menu together in the visible part
  // of this particular panel.
  useLayoutEffect(() => {
    const header = headerRef.current
    const menu = menuRef.current
    const body = triggerRef.current?.offsetParent
    const viewport = window.visualViewport
    if (!header || !viewport || !(body instanceof HTMLElement)) return
    const fit = () => {
      if (!menu && !viewport.offsetTop) {
        header.style.removeProperty('--picker-inset')
        return
      }
      const box = body.getBoundingClientRect()
      if (!box.height || !body.offsetHeight) return
      const scale = box.height / body.offsetHeight
      const inset = Math.max(0, (viewport.offsetTop - box.top) / scale)
      const bottom = (viewport.offsetTop + viewport.height - box.top) / scale
      header.style.setProperty('--picker-inset', inset + 'px')
      menu?.style.setProperty('--picker-bottom', bottom + 'px')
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
    if (!pickerOpen) return
    const onPointerDown = (e: PointerEvent) => {
      if (headerRef.current?.contains(e.target as Node)) return
      setPickerOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [pickerOpen, setPickerOpen])

  return (
    <div ref={headerRef} className="conv-top-overlay">
      <div className="conv-top-left">
        <button
          ref={triggerRef}
          type="button"
          className={`conv-circle-btn conv-picker-trigger${pickerOpen ? ' is-open' : ''}`}
          aria-expanded={pickerOpen}
          aria-label={title}
          title={title}
          onClick={() => setPickerOpen(!pickerOpen)}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 2.5h8.5A1.5 1.5 0 0 1 14 4v5.5A1.5 1.5 0 0 1 12.5 11H6.2L2.5 13.6V4A1.5 1.5 0 0 1 4 2.5Z" />
            <path d="M5.5 5.6h5.5M5.5 8H9" />
          </svg>
          {hasOtherUnread && (
            <span className="conv-unread-dot" data-conv-unread-dot="1" aria-hidden="true" />
          )}
          {recipients.length > 0 && (
            <span className="conv-recipients">
              <span className="conv-recipient-name">{recipients[0]}</span>
              {recipients.length > 1 && <span>+{recipients.length - 1}</span>}
            </span>
          )}
        </button>
        {pickerOpen && (
          <div ref={menuRef} className="conv-popover conv-agent-popover" role="menu" aria-label="Conversations">
            {move.choosing ? <>
              <AgentMoveHeading move={move} />
              {find}
              <div className="conv-agent-list">
                <AgentMoveProjects move={move} finding={projectQuery} />
              </div>
            </> : <>
            {/* This corner covers the bubble. A second tap must never start a chat. */}
            {find}
            <button
              type="button"
              role="menuitem"
              className="conv-popover-item conv-popover-new-chat"
              disabled={isCreatingChat}
              onClick={() => {
                void Promise.resolve(onNewChat()).then(ok => {
                  if (ok) setPickerOpen(false)
                })
              }}
            >
              <span className="conv-popover-item-title">
                {isCreatingChat ? 'Starting…' : 'New Chat'}
              </span>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                <path d="M8 3v10M3 8h10" />
              </svg>
            </button>
            {newChatError && (
              <div className="conv-popover-error" role="alert">{newChatError}</div>
            )}
            <div className="conv-popover-divider" />
            <div className="conv-agent-list" ref={namesRef}>
              {rows.length === 0 && emptyText && (
                <div className="conv-popover-empty">{emptyText}</div>
              )}
              {rows.map(row => (
                <button
                  key={row.id || row.exactName}
                  type="button"
                  role="menuitemradio"
                  aria-checked={row.id === agentId}
                  className={`conv-popover-item${row.id === agentId ? ' is-active' : ''}`}
                  onClick={() => onSelectAgent(row)}
                >
                  <span className="conv-popover-item-title">{row.exactName}</span>
                  {unreadIds.has(row.id) && row.id !== agentId && (
                    <span className="conv-popover-unread-dot" aria-hidden="true" />
                  )}
                </button>
              ))}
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
