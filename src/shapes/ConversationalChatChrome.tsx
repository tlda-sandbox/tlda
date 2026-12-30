import { useEffect, useMemo, useRef, useState } from 'react'
import {
  SIMULATED_MOVE_STEPS,
  type ChatPresentation,
  type ChatSurface,
  type MoveLifecycleState,
  type ProjectMoveChoice,
  type SimulatedMovedAgentRecord,
} from '../fleet/conversationalMode'

export interface ConversationalAgentChoice {
  id: string
  name: string
  project?: string | null
  status?: string
  hosted?: boolean
}

export interface ConversationalDetailItem {
  key: string
  label: string
  text: string
  time: string
}

export function ConversationalHeader({
  surface,
  agentName,
  agentId,
  agentOptions,
  movedRecord,
  presentation,
  isCreatingChat,
  newChatError,
  canMoveProject,
  hostedReason,
  browseSidebarOpen = false,
  onToggleBrowseSidebar,
  onSelectAgent,
  onNewChat,
  onSwitchPresentation,
  onOpenMoveSheet,
  onJumpToProjects,
  onExitTrial,
}: {
  surface: ChatSurface
  agentName: string
  agentId: string | null
  agentOptions: readonly ConversationalAgentChoice[]
  movedRecord: SimulatedMovedAgentRecord | null
  presentation: ChatPresentation
  isCreatingChat: boolean
  newChatError: string | null
  canMoveProject: boolean
  hostedReason: string | null
  browseSidebarOpen?: boolean
  onToggleBrowseSidebar?: () => void
  onSelectAgent: (agent: ConversationalAgentChoice) => void
  onNewChat: () => void
  onSwitchPresentation: (next: ChatPresentation) => void
  onOpenMoveSheet: () => void
  onJumpToProjects?: () => void
  onExitTrial?: () => void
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

  return (
    <div ref={headerRef} className="conv-header" data-conv-surface={surface}>
      <div className="conv-header-left">
        {surface === 'index' && onToggleBrowseSidebar && !browseSidebarOpen && (
          <button
            type="button"
            className="conv-icon-btn conv-sidebar-open-btn"
            aria-label="Show sidebar"
            title="Show sidebar"
            onClick={() => {
              setMenuOpen(false)
              setPickerOpen(false)
              onToggleBrowseSidebar()
            }}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="2" y="2.5" width="12" height="11" rx="2" />
              <line x1="6" y1="2.5" x2="6" y2="13.5" />
            </svg>
          </button>
        )}
        <button
          type="button"
          className="conv-agent-btn"
          aria-expanded={pickerOpen}
          aria-label={`Current agent: ${agentName || 'Choose agent'}`}
          onClick={() => { setPickerOpen(v => !v); setMenuOpen(false) }}
        >
          <span className="conv-agent-name">{agentName || 'Select agent'}</span>
          {movedRecord && (
            <span className="conv-moved-pill" title={`Simulated move to ${movedRecord.targetTitle}`}>
              {movedRecord.targetProject}
            </span>
          )}
          <span className="conv-caret" aria-hidden="true">▾</span>
        </button>
        {pickerOpen && (
          <div className="conv-popover conv-agent-popover" role="menu" aria-label="Switch conversation">
            <div className="conv-popover-label">Conversations</div>
            <div className="conv-agent-list">
              {agentOptions.length === 0 && (
                <div className="conv-popover-empty">No agents loaded yet.</div>
              )}
              {agentOptions.slice(0, 14).map(opt => (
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
                  {opt.project && <span className="conv-popover-item-meta">{opt.project}</span>}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="conv-header-right">
        {!browseSidebarOpen && (
          <button
            type="button"
            className="conv-new-chat-btn"
            disabled={isCreatingChat}
            onClick={() => {
              setMenuOpen(false)
              setPickerOpen(false)
              onNewChat()
            }}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
              <path d="M8 3v10M3 8h10" />
            </svg>
            <span>{isCreatingChat ? 'Starting…' : 'New Chat'}</span>
          </button>
        )}

        {surface === 'index' && onJumpToProjects && !browseSidebarOpen && (
          <button
            type="button"
            className="conv-jump-projects-btn"
            onClick={onJumpToProjects}
            title="Scroll down to existing project index"
          >
            <span>Projects</span>
            <span aria-hidden="true">↓</span>
          </button>
        )}

        <div className="conv-menu-wrap">
          <button
            type="button"
            className={`conv-icon-btn${menuOpen ? ' is-open' : ''}`}
            aria-label="Conversation options"
            aria-expanded={menuOpen}
            onClick={() => { setMenuOpen(v => !v); setPickerOpen(false) }}
          >
            <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <circle cx="3.5" cy="8" r="1.25" />
              <circle cx="8" cy="8" r="1.25" />
              <circle cx="12.5" cy="8" r="1.25" />
            </svg>
          </button>
          {menuOpen && (
            <div className="conv-popover conv-options-popover" role="menu" aria-label="Conversation options">
              <div className="conv-popover-label">Presentation</div>
              <div className="conv-segmented" role="group" aria-label="Chat presentation">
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
                {hostedReason && <span className="conv-popover-item-meta">Hosted</span>}
              </button>
              {hostedReason && (
                <div className="conv-popover-hint">{hostedReason}</div>
              )}
              {surface === 'index' && onExitTrial && (
                <>
                  <div className="conv-popover-divider" />
                  <button
                    type="button"
                    role="menuitem"
                    className="conv-popover-item conv-popover-subtle"
                    onClick={() => { setMenuOpen(false); onExitTrial() }}
                  >
                    <span className="conv-popover-item-title">Return to standard index</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {newChatError && (
        <div className="conv-inline-banner conv-inline-banner-error" role="alert">
          {newChatError}
        </div>
      )}
    </div>
  )
}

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
          <div className="conv-details-drawer-head">
            <span>Background activity ({details.length})</span>
            <button type="button" className="conv-text-btn" onClick={onToggleDetails}>Hide</button>
          </div>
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

      <div className="conv-activity-bar" role="status" aria-live="polite">
        <div className="conv-activity-left">
          {isBusy ? (
            <>
              <span className="conv-pulse-dot" aria-hidden="true" />
              <span className="conv-activity-label">{statusLabel || 'Thinking…'}</span>
            </>
          ) : (
            <span className="conv-activity-label conv-activity-idle">
              {details.length} {details.length === 1 ? 'background step' : 'background steps'} hidden
            </span>
          )}
        </div>
        <div className="conv-activity-actions">
          {details.length > 0 && (
            <button
              type="button"
              className={`conv-details-btn${detailsOpen ? ' is-open' : ''}`}
              aria-expanded={detailsOpen}
              onClick={onToggleDetails}
            >
              Details ({details.length})
            </button>
          )}
          {isBusy && (
            <button
              type="button"
              className="conv-stop-btn"
              onClick={onStop}
              aria-label="Stop response"
            >
              <span className="conv-stop-square" aria-hidden="true" />
              <span>Stop</span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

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
  const showRetry = statusKind === 'silence' || statusKind === 'error' || statusKind === 'reconnecting'

  return (
    <div
      className={`conv-dictation-bar is-${statusKind}`}
      role="region"
      aria-label="Voice dictation in progress"
      data-conv-dictation={statusKind}
    >
      <div className="conv-dictation-top">
        <div className="conv-level-trace" aria-hidden="true">
          {levels.map((v, idx) => {
            const pct = Math.max(8, Math.min(100, Math.round(v * 100)))
            return (
              <span
                key={idx}
                className="conv-level-bar"
                style={{ height: `${pct}%` }}
              />
            )
          })}
        </div>
        <span className="conv-dictation-timer">{mins}:{secs}</span>
      </div>

      <div className="conv-dictation-bottom">
        <div className="conv-dictation-status" role="status" aria-live="polite">
          {statusMessage}
        </div>
        <div className="conv-dictation-controls">
          <button type="button" className="conv-dict-cancel-btn" onClick={onCancel}>
            Cancel
          </button>
          {showRetry && (
            <button type="button" className="conv-dict-retry-btn" onClick={onRetry}>
              Retry
            </button>
          )}
          <button type="button" className="conv-dict-stop-btn" onClick={onStop}>
            Stop
          </button>
        </div>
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
          : 'Keeps the same agent identity, transcript, unsent draft, and presentation. Restarts to bind workspace and re-clamp permissions to your authority. Simulated in this trial — no live moves.'}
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
          <div className="conv-move-sheet-badge">Simulated in trial · no live project moves</div>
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
            Same agent ({agentId || agentName}) · preserves history, {hasDraft ? 'unsent draft, ' : ''}and <strong>{presentation}</strong> presentation. Restart is required so the daemon can rebind workspace directory and re-clamp permissions.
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
            <span>Simulate recoverable failure on next move (verify zero duplication + retry)</span>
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
            {lifecycle.error} <strong>{lifecycle.agentName}</strong> stayed in place — zero duplicate agents, zero duplicate messages{lifecycle.draftSnapshot ? ', and your unsent draft is intact' : ''}.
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
            Verified destination · same identity ({lifecycle.agentId}), transcript{lifecycle.draftSnapshot ? ', unsent draft' : ''}, and <strong>{lifecycle.presentation}</strong> presentation preserved.
          </div>
          <div className="conv-direct-move-actions">
            <button type="button" className="conv-btn-secondary" onClick={onClose}>Stay here</button>
            <a className="conv-btn-primary conv-link-btn" href={lifecycle.openUrl}>
              Open in {lifecycle.targetTitle} →
            </a>
          </div>
        </div>
      )}
    </div>
  )
}
