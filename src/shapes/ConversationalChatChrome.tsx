import { useEffect, useMemo, useRef, useState } from 'react'
import {
  SIMULATED_MOVE_STEPS,
  type ChatPresentation,
  type ChatSurface,
  type MoveLifecycleState,
  type ProjectMoveChoice,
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
  canMoveProject,
  hostedReason,
  onSelectAgent,
  onNewChat,
  onSwitchPresentation,
  onOpenMoveSheet,
}: {
  surface: ChatSurface
  agentId: string | null
  agentOptions: readonly ConversationalAgentChoice[]
  hasOtherUnread?: boolean
  presentation: ChatPresentation
  isCreatingChat: boolean
  newChatError: string | null
  canMoveProject: boolean
  hostedReason: string | null
  onSelectAgent: (agent: ConversationalAgentChoice) => void
  onNewChat: () => Promise<boolean> | void
  onSwitchPresentation: (next: ChatPresentation) => void
  onOpenMoveSheet: () => void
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
                <div className="conv-popover-divider" />
                <button
                  type="button"
                  role="menuitem"
                  className="conv-popover-item"
                  disabled={!canMoveProject}
                  title={hostedReason || 'Move this agent into a project'}
                  onClick={() => {
                    setMenuOpen(false)
                    onOpenMoveSheet()
                  }}
                >
                  <span className="conv-popover-item-title">Move to project…</span>
                </button>
                {hostedReason && (
                  <div className="conv-popover-hint">{hostedReason}</div>
                )}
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

/**
 * In-capsule recording state matching familiar composer slots (#12623598):
 * - Left slot (same position as ＋): × cancels dictation and restores prior draft.
 * - Center: restrained live audio-level waveform + subtle timer (no live partial words).
 * - Right slot (distinct from ×): solid Stop/Finish commits into an editable draft.
 */
export function ConversationalDictationBar({
  levels,
  elapsedSec,
  statusKind,
  statusMessage,
  onStop,
  onCancel,
  onRetry,
}: {
  levels: readonly number[]
  elapsedSec: number
  statusKind: 'listening' | 'silence' | 'reconnecting' | 'error'
  statusMessage: string
  onStop: () => void
  onCancel: () => void
  onRetry: () => void
}) {
  const mins = Math.floor(elapsedSec / 60)
  const secs = String(elapsedSec % 60).padStart(2, '0')
  const showIssue = statusKind === 'silence' || statusKind === 'error' || statusKind === 'reconnecting'

  return (
    <div
      className={`conv-dictation-capsule is-${statusKind}`}
      role="region"
      aria-label="Voice dictation in progress"
      data-conv-dictation={statusKind}
    >
      {showIssue && (
        <div className="conv-dictation-issue" role="status" aria-live="polite">
          <span>{statusMessage}</span>
          <button type="button" className="conv-dict-retry-link" onClick={onRetry}>
            Retry
          </button>
        </div>
      )}

      <div className="conv-dictation-row">
        <button
          type="button"
          className="conv-slot-btn conv-dict-cancel-btn"
          onClick={onCancel}
          aria-label="Cancel dictation"
          title="Cancel and restore draft"
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>

        <div className="conv-level-trace" aria-hidden="true">
          {levels.map((v, idx) => {
            const pct = Math.max(12, Math.min(100, Math.round(v * 100)))
            const active = v > 0.08
            return (
              <span
                key={idx}
                className={`conv-level-bar${active ? ' is-active' : ''}`}
                style={{ height: `${pct}%` }}
              />
            )
          })}
        </div>

        <span className="conv-dictation-timer">{mins}:{secs}</span>

        <button
          type="button"
          className="conv-slot-btn conv-dict-finish-btn"
          onClick={onStop}
          aria-label="Finish dictation"
          title="Finish into editable draft"
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3.5 8.5L6.5 11.5L12.5 5" />
          </svg>
        </button>
      </div>
    </div>
  )
}

export function ConversationalDirectMoveCard({
  agentName,
  target,
  hostedReason,
  onConfirm,
  onDismiss,
}: {
  agentName: string
  target: ProjectMoveChoice
  hostedReason: string | null
  onConfirm: () => void
  onDismiss: () => void
}) {
  return (
    <div className="conv-direct-move-card" role="region" aria-label="Move agent to project">
      <div className="conv-direct-move-title">
        Move <strong>{agentName}</strong> to <strong>{target.title}</strong>?
      </div>
      <div className="conv-direct-move-desc">
        {hostedReason
          ? hostedReason
          : 'Keeps the same agent identity, transcript, unsent draft, and view. Restarts to bind workspace and re-clamp permissions. Simulated in this preview.'}
      </div>
      <div className="conv-direct-move-actions">
        <button type="button" className="conv-btn-secondary" onClick={onDismiss}>
          Dismiss
        </button>
        {!hostedReason && (
          <button type="button" className="conv-btn-primary" onClick={onConfirm}>
            Confirm move
          </button>
        )}
      </div>
    </div>
  )
}

export function ConversationalMoveSheet({
  open,
  agentName,
  agentId,
  presentation,
  projects,
  hostedReason,
  hasDraft,
  lifecycle,
  simulateFailure,
  onToggleSimulateFailure,
  onStartMove,
  onRetryMove,
  onClose,
}: {
  open: boolean
  agentName: string
  agentId: string | null
  presentation: ChatPresentation
  projects: readonly ProjectMoveChoice[]
  hostedReason: string | null
  hasDraft: boolean
  lifecycle: MoveLifecycleState
  simulateFailure: boolean
  onToggleSimulateFailure: (next: boolean) => void
  onStartMove: (target: ProjectMoveChoice) => void
  onRetryMove: () => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return projects
    return projects.filter(p => p.key.toLowerCase().includes(q) || p.title.toLowerCase().includes(q))
  }, [projects, query])

  if (!open && lifecycle.status === 'idle') return null

  return (
    <div className="conv-move-sheet" role="dialog" aria-label="Move agent to project">
      <div className="conv-move-sheet-head">
        <div>
          <div className="conv-move-sheet-title">Move {agentName || 'agent'} to a project</div>
          <div className="conv-move-sheet-sub">Simulated · no live project moves</div>
        </div>
        {lifecycle.status !== 'running' && (
          <button type="button" className="conv-text-btn" onClick={onClose} aria-label="Close move dialog">
            Close
          </button>
        )}
      </div>

      {hostedReason ? (
        <div className="conv-move-note">{hostedReason}</div>
      ) : lifecycle.status === 'idle' ? (
        <>
          <div className="conv-move-note">
            Keeps {agentId || agentName}, transcript, {hasDraft ? 'unsent draft, ' : ''}and {presentation} view. Restarts to rebind workspace and permissions.
          </div>
          <input
            type="search"
            className="conv-move-search"
            placeholder="Filter projects…"
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
          <div className="conv-move-project-list">
            {filtered.length === 0 ? (
              <div className="conv-popover-empty">No matching projects.</div>
            ) : filtered.slice(0, 12).map(proj => (
              <button
                key={proj.key}
                type="button"
                className="conv-move-project-row"
                onClick={() => onStartMove(proj)}
              >
                <span className="conv-move-project-title">{proj.title}</span>
                <span className="conv-move-project-key">{proj.key}</span>
              </button>
            ))}
          </div>
          <label className="conv-move-sim-toggle">
            <input
              type="checkbox"
              checked={simulateFailure}
              onChange={e => onToggleSimulateFailure(e.target.checked)}
            />
            <span>Simulate recoverable failure on next move</span>
          </label>
        </>
      ) : lifecycle.status === 'running' ? (
        <div className="conv-move-steps" aria-live="polite">
          <div className="conv-move-note">
            Moving <strong>{lifecycle.agentName}</strong> → <strong>{lifecycle.targetTitle}</strong>…
          </div>
          {SIMULATED_MOVE_STEPS.map((step, idx) => {
            const state = idx < lifecycle.stepIndex ? 'done' : idx === lifecycle.stepIndex ? 'active' : 'pending'
            return (
              <div key={step.id} className={`conv-move-step is-${state}`}>
                <span className="conv-move-step-dot" aria-hidden="true">
                  {state === 'done' ? '✓' : state === 'active' ? '•' : '○'}
                </span>
                <span>{step.label}</span>
              </div>
            )
          })}
        </div>
      ) : lifecycle.status === 'failed' ? (
        <div className="conv-move-result is-error" role="alert">
          <div className="conv-move-result-title">
            Move paused at: {SIMULATED_MOVE_STEPS[lifecycle.failedStepIndex]?.label}
          </div>
          <div className="conv-move-note">
            {lifecycle.error} <strong>{lifecycle.agentName}</strong> stayed in place{lifecycle.draftSnapshot ? ' with your unsent draft intact' : ''}.
          </div>
          <div className="conv-direct-move-actions">
            <button type="button" className="conv-btn-secondary" onClick={onClose}>Cancel</button>
            <button type="button" className="conv-btn-primary" onClick={onRetryMove}>Retry move</button>
          </div>
        </div>
      ) : (
        <div className="conv-move-result is-done" role="status">
          <div className="conv-move-result-title">
            {lifecycle.agentName} is ready in {lifecycle.targetTitle} (simulated)
          </div>
          <div className="conv-move-note">
            Same identity ({lifecycle.agentId}), transcript{lifecycle.draftSnapshot ? ', unsent draft' : ''}, and {lifecycle.presentation} view preserved.
          </div>
          <div className="conv-direct-move-actions">
            <button type="button" className="conv-btn-secondary" onClick={onClose}>Stay here</button>
            <a className="conv-btn-primary conv-link-btn" href={lifecycle.openUrl}>
              Open in {lifecycle.targetTitle}
            </a>
          </div>
        </div>
      )}
    </div>
  )
}
