import { useEffect, useMemo, useRef, useState } from 'react'
import {
  type ChatPresentation,
  type ChatSurface,
} from '../fleet/conversationalMode'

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
 * Minimal top overlay controls matching familiar TLDA single-chat positions:
 * - Top-left: soft circular TLDA chat-bubble thread-picker trigger, with at most
 *   ONE small static dot when unread messages for the user exist in OTHER threads
 *   (never counts, routine agent activity, names, labels, or motion).
 *   `New Chat` lives inside this picker.
 * - Top-right (index surface): owned exclusively by the paper's own panel button
 *   (`.phone-toc-btn`), with the Working/Conversational toggle in its Settings.
 * - Top-right (canvas surface only, where index Settings does not exist):
 *   matching unobtrusive circular options button.
 */
export function ConversationalHeader({
  surface,
  agentId,
  agentOptions,
  hasOtherUnread = false,
  presentation,
  isCreatingChat,
  newChatError,
  onSelectAgent,
  onNewChat,
  onSwitchPresentation,
}: {
  surface: ChatSurface
  agentId: string | null
  agentOptions: readonly ConversationalAgentChoice[]
  hasOtherUnread?: boolean
  presentation: ChatPresentation
  isCreatingChat: boolean
  newChatError: string | null
  onSelectAgent: (agent: ConversationalAgentChoice) => void
  onNewChat: () => Promise<boolean> | void
  onSwitchPresentation: (next: ChatPresentation) => void
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const headerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!menuOpen && !pickerOpen) return
    const onPointerDown = (e: PointerEvent) => {
      if (headerRef.current?.contains(e.target as Node)) return
      setMenuOpen(false)
      setPickerOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false)
        setPickerOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpen, pickerOpen])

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
    <div ref={headerRef} className="conv-top-overlay" data-conv-surface={surface}>
      <div className="conv-top-left">
        <button
          type="button"
          className={`conv-circle-btn conv-picker-trigger${pickerOpen ? ' is-open' : ''}`}
          aria-expanded={pickerOpen}
          aria-label="Conversations"
          title="Conversations"
          onClick={() => { setPickerOpen(v => !v); setMenuOpen(false) }}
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
          </div>
        )}
      </div>

      {surface === 'canvas' && (
        <div className="conv-top-right">
          <div className="conv-menu-wrap">
            <button
              type="button"
              className={`conv-circle-btn${menuOpen ? ' is-open' : ''}`}
              aria-label="Conversation options"
              aria-expanded={menuOpen}
              onClick={() => { setMenuOpen(v => !v); setPickerOpen(false) }}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <circle cx="3.5" cy="8" r="1.25" />
                <circle cx="8" cy="8" r="1.25" />
                <circle cx="12.5" cy="8" r="1.25" />
              </svg>
            </button>
            {menuOpen && (
              <div className="conv-popover conv-options-popover" role="menu" aria-label="Conversation options">
                <div className="conv-segmented" role="group" aria-label="Chat view">
                  <button
                    type="button"
                    className={presentation === 'conversational' ? 'is-active' : ''}
                    aria-pressed={presentation === 'conversational'}
                    onClick={() => { onSwitchPresentation('conversational'); setMenuOpen(false) }}
                  >
                    Conversational
                  </button>
                  <button
                    type="button"
                    className={presentation === 'working' ? 'is-active' : ''}
                    aria-pressed={presentation === 'working'}
                    onClick={() => { onSwitchPresentation('working'); setMenuOpen(false) }}
                  >
                    Working
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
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
