import { useEffect, useMemo, useRef, useState } from 'react'
import { AgentMoveHeading, AgentMoveLine, AgentMoveProjects, useAgentProjectMove } from './AgentProjectMove'
import type { FocusSalience } from '../readabilityDefaults'

export interface ConversationalAgentChoice {
  id: string
  name: string
  project?: string | null
  status?: string
  hosted?: boolean
  hasUnread?: boolean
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
  chatAgent,
  agentOptions,
  focus,
  onFocusChange,
  hasOtherUnread = false,
  isCreatingChat,
  newChatError,
  onSelectAgent,
  onNewChat,
}: {
  agentId: string | null
  chatAgent?: any
  agentOptions: readonly ConversationalAgentChoice[]
  focus: FocusSalience
  onFocusChange: (value: FocusSalience) => void
  hasOtherUnread?: boolean
  isCreatingChat: boolean
  newChatError: string | null
  onSelectAgent: (agent: ConversationalAgentChoice) => void
  onNewChat: () => Promise<boolean> | void
}) {
  const [pickerOpen, setPickerOpen] = useState(false)
  const move = useAgentProjectMove(chatAgent, pickerOpen)
  const [finding, setFinding] = useState('')
  const headerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!pickerOpen) return
    const onPointerDown = (e: PointerEvent) => {
      if (headerRef.current?.contains(e.target as Node)) return
      setPickerOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPickerOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [pickerOpen])

  const orderedOptions = useMemo(() => {
    if (agentOptions.length <= 1) return agentOptions
    const unread: ConversationalAgentChoice[] = []
    const rest: ConversationalAgentChoice[] = []
    for (const opt of agentOptions) {
      if (opt.hasUnread && opt.id !== agentId) unread.push(opt)
      else rest.push(opt)
    }
    return [...unread, ...rest]
  }, [agentOptions, agentId])

  return (
    <div ref={headerRef} className="conv-top-overlay">
      <div className="conv-top-left">
        <button
          type="button"
          className={`conv-circle-btn conv-picker-trigger${pickerOpen ? ' is-open' : ''}`}
          aria-expanded={pickerOpen}
          aria-label="Conversations"
          title="Conversations"
          onClick={() => { setPickerOpen(v => !v) }}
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
          <div className="conv-popover conv-agent-popover" role="menu" aria-label="Conversations">
            {move.choosing ? <>
              <AgentMoveHeading move={move} />
              <input type="search" className="fleet-unread-rail-find" aria-label="Find a project" placeholder="Find"
                value={finding} onChange={e => setFinding(e.target.value)} />
              <div className="conv-agent-list">
                <AgentMoveProjects move={move} finding={finding.trim().toLowerCase()} />
              </div>
            </> : <>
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
            <div className="conv-agent-list">
              {orderedOptions.length === 0 && (
                <div className="conv-popover-empty">No conversations yet.</div>
              )}
              {orderedOptions.slice(0, 20).map(opt => (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={opt.id === agentId}
                  className={`conv-popover-item${opt.id === agentId ? ' is-active' : ''}`}
                  onClick={() => {
                    onSelectAgent(opt)
                    setPickerOpen(false)
                  }}
                >
                  <span className="conv-popover-item-title">{opt.name}</span>
                  {opt.hasUnread && opt.id !== agentId && (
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
            <AgentMoveLine move={move} onChoose={() => { setFinding(''); move.setChoosing(true) }} onStopChoosing={() => move.setChoosing(false)} />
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
