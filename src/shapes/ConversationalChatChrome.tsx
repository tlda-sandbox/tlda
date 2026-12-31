import { useEffect, useMemo, useRef, useState } from 'react'
import {
  projectFrozenPickerOptions,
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
 * - Top-left: soft circular open-stroke TLDA speech-bubble thread-picker
 *   trigger, with at most ONE small static dot when unread messages for the
 *   user exist in OTHER threads (never counts, routine activity, or motion).
 *   `New Chat` lives inside this picker.
 * - Top-right (index surface): owned exclusively by TLDA's existing Settings
 *   button (`.index-settings-btn`), with Working/Conversational toggle inside.
 * - Top-right (canvas surface only): matching unobtrusive circular options button.
 */
export function ConversationalHeader({
  surface,
  agentId,
  agentOptions,
  optionsLoading = false,
  hasOtherUnread = false,
  presentation,
  isCreatingChat,
  newChatError,
  onSelectAgent,
  onNewChat,
  onSwitchPresentation,
  onOpenPicker,
  onFindAgents,
}: {
  surface: ChatSurface
  agentId: string | null
  agentOptions: readonly ConversationalAgentChoice[]
  optionsLoading?: boolean
  hasOtherUnread?: boolean
  presentation: ChatPresentation
  isCreatingChat: boolean
  newChatError: string | null
  onSelectAgent: (agent: ConversationalAgentChoice) => void
  onNewChat: () => Promise<boolean> | void
  onSwitchPresentation: (next: ChatPresentation) => void
  onOpenPicker?: () => void
  /** Agents whose name contains this text, whether or not this person has talked to them. */
  onFindAgents: (text: string) => Promise<ConversationalAgentChoice[]>
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [frozenPickerSnapshot, setFrozenPickerSnapshot] = useState<readonly ConversationalAgentChoice[] | null>(null)
  const loadingPrefixRef = useRef<readonly ConversationalAgentChoice[]>([])
  const headerRef = useRef<HTMLDivElement>(null)
  const [findText, setFindText] = useState('')
  const [found, setFound] = useState<{ text: string; agents: ConversationalAgentChoice[] | null } | null>(null)
  const finding = findText.trim()

  useEffect(() => {
    if (!pickerOpen) { setFindText(''); setFound(null) }
  }, [pickerOpen])
  useEffect(() => {
    if (!finding) return
    let live = true
    const timer = setTimeout(() => {
      onFindAgents(finding)
        .then(agents => { if (live) setFound({ text: finding, agents }) })
        .catch(() => { if (live) setFound({ text: finding, agents: null }) })
    }, 150)
    return () => { live = false; clearTimeout(timer) }
  }, [finding, onFindAgents])

  useEffect(() => {
    if (!menuOpen && !pickerOpen) return
    const onPointerDown = (e: PointerEvent) => {
      if (headerRef.current?.contains(e.target as Node)) return
      setMenuOpen(false)
      setPickerOpen(false)
      setFrozenPickerSnapshot(null)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return
      // Otherwise the chat takes it, and interrupts the agent.
      e.preventDefault()
      e.stopPropagation()
      setMenuOpen(false)
      setPickerOpen(false)
      setFrozenPickerSnapshot(null)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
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

  // If the picker was opened while recents were still loading, keep any unread
  // rows already shown in place at the top, append the recents below once when
  // they arrive, and freeze that order until close (#12673236).
  useEffect(() => {
    if (!pickerOpen || optionsLoading || frozenPickerSnapshot !== null) return
    const prefix = loadingPrefixRef.current
    const seen = new Set(prefix.map(o => o.id))
    const merged = [...prefix, ...orderedOptions.filter(o => !seen.has(o.id))]
    setFrozenPickerSnapshot(merged)
  }, [pickerOpen, optionsLoading, frozenPickerSnapshot, orderedOptions])

  const displayedOptions = useMemo(() => {
    if (!pickerOpen) return orderedOptions
    if (frozenPickerSnapshot !== null) {
      return projectFrozenPickerOptions(frozenPickerSnapshot, agentOptions)
    }
    return projectFrozenPickerOptions(loadingPrefixRef.current, agentOptions)
  }, [pickerOpen, frozenPickerSnapshot, agentOptions, orderedOptions])

  // Names in the list match as you type; the rest follow from the server.
  const shownOptions = useMemo(() => {
    if (!finding) return displayedOptions.slice(0, 30)
    const near = displayedOptions.filter(opt => opt.name.toLowerCase().includes(finding.toLowerCase()))
    const seen = new Set(near.map(opt => opt.id))
    const others = found?.text === finding ? found.agents || [] : []
    return [...near, ...others.filter(opt => !seen.has(opt.id))].slice(0, 30)
  }, [displayedOptions, finding, found])
  const findSettled = found?.text === finding
  const pick = (opt: ConversationalAgentChoice) => {
    onSelectAgent(opt)
    setPickerOpen(false)
    setFrozenPickerSnapshot(null)
  }

  return (
    <div ref={headerRef} className="conv-top-overlay" data-conv-surface={surface}>
      <div className="conv-top-left">
        <button
          type="button"
          className={`conv-circle-btn conv-picker-trigger${pickerOpen ? ' is-open' : ''}`}
          aria-expanded={pickerOpen}
          aria-label="Conversations"
          title="Conversations"
          onClick={() => {
            const next = !pickerOpen
            setPickerOpen(next)
            setMenuOpen(false)
            if (next) {
              if (optionsLoading) {
                loadingPrefixRef.current = orderedOptions
                setFrozenPickerSnapshot(null)
              } else {
                loadingPrefixRef.current = []
                setFrozenPickerSnapshot(orderedOptions)
              }
              onOpenPicker?.()
            } else {
              loadingPrefixRef.current = []
              setFrozenPickerSnapshot(null)
            }
          }}
        >
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 4h10a2 2 0 0 1 2 2v6.2a2 2 0 0 1-2 2H8.2L4 17V6a2 2 0 0 1 2-2Z" />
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
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <path d="M8 3v10M3 8h10" />
              </svg>
            </button>
            {newChatError && (
              <div className="conv-popover-error" role="alert">{newChatError}</div>
            )}
            <div className="conv-popover-divider" />
            <input
              type="search"
              className="conv-find-agent"
              placeholder="Find an agent"
              aria-label="Find an agent"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={findText}
              onChange={e => setFindText(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && finding && shownOptions[0]) pick(shownOptions[0])
              }}
            />
            <div className="conv-agent-list">
              {!finding && displayedOptions.length === 0 && !optionsLoading && (
                <div className="conv-popover-empty">No conversations yet.</div>
              )}
              {finding && !findSettled && shownOptions.length === 0 && (
                <div className="conv-popover-empty">Looking…</div>
              )}
              {finding && findSettled && !found?.agents && (
                <div className="conv-popover-empty">Couldn’t search just now.</div>
              )}
              {finding && findSettled && found?.agents && shownOptions.length === 0 && (
                <div className="conv-popover-empty">No agent by that name.</div>
              )}
              {shownOptions.map(opt => (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={opt.id === agentId}
                  className={`conv-popover-item${opt.id === agentId ? ' is-active' : ''}`}
                  onClick={() => pick(opt)}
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
                <circle cx="3.5" cy="8" r="1.15" />
                <circle cx="8" cy="8" r="1.15" />
                <circle cx="12.5" cy="8" r="1.15" />
              </svg>
            </button>
            {menuOpen && (
              <div className="conv-popover conv-options-popover" role="menu" aria-label="Conversation options">
                <div className="conv-segmented" role="group" aria-label="Chat view">
                  <button
                    type="button"
                    className={presentation === 'working' ? 'is-active' : ''}
                    aria-pressed={presentation === 'working'}
                    onClick={() => { onSwitchPresentation('working'); setMenuOpen(false) }}
                  >
                    Working
                  </button>
                  <button
                    type="button"
                    className={presentation === 'conversational' ? 'is-active' : ''}
                    aria-pressed={presentation === 'conversational'}
                    onClick={() => { onSwitchPresentation('conversational'); setMenuOpen(false) }}
                  >
                    Conversational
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
 * Quiet per-turn fold-out disclosure rendered inside the chat history directly
 * beneath the turn its tool/activity details belong to — never bolted onto the
 * top of the composer as a footer row.
 */
export function ConversationalTurnDetails({
  details,
}: {
  details: readonly ConversationalDetailItem[]
}) {
  const [open, setOpen] = useState(false)
  if (details.length === 0) return null

  return (
    <div className="conv-turn-details">
      <button
        type="button"
        className={`conv-details-disclosure${open ? ' is-open' : ''}`}
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        <span>Details</span>
        <svg
          className="conv-details-chevron"
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 3.5L10.5 8L6 12.5" />
        </svg>
      </button>
      {open && (
        <div className="conv-details-drawer" role="region" aria-label="Turn details">
          <div className="conv-details-list">
            {details.slice(-20).map(item => (
              <div key={item.key} className="conv-detail-row">
                <span className="conv-detail-label">{item.label}</span>
                <span className="conv-detail-text">{item.text}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

export interface ConversationalTargetNotice {
  message: string
  actionLabel?: string
  actionDisabled?: boolean
  onAction?: () => void
  statusText?: string | null
}

/**
 * Quiet fixed-height trailing transcript status row inside `<MessageList />`.
 * Reserves constant vertical breathing room so starting/stopping "Thinking"
 * never shifts or resizes the reading stream. Stop lives in the composer's
 * Send slot (never a bouncing footer bar). Also renders a single plain muted
 * line if the active agent is offline or hit a usage limit.
 */
export function ConversationalTurnStatus({
  statusLabel,
  isBusy,
  trailingDetails,
  targetNotice,
}: {
  statusLabel: string | null
  isBusy: boolean
  trailingDetails: readonly ConversationalDetailItem[]
  targetNotice?: ConversationalTargetNotice | null
}) {
  const [open, setOpen] = useState(false)
  // Hold trailing Details back while the agent is actively working so the first
  // tool step arriving mid-turn never inserts a new row or shifts text already
  // on screen (#12653717). They appear cleanly once the turn settles/replies.
  const hasTrailing = !isBusy && trailingDetails.length > 0

  return (
    <div
      className={`conv-turn-status${isBusy ? ' is-busy' : ''}`}
      role={isBusy || targetNotice ? 'status' : undefined}
      aria-live={isBusy || targetNotice ? 'polite' : undefined}
    >
      <div className="conv-turn-status-row">
        {isBusy && (
          <span className="conv-activity-label">{statusLabel || 'Thinking'}</span>
        )}
        {!isBusy && targetNotice && (
          <span className="conv-target-notice">
            <span>{targetNotice.message}</span>
            {targetNotice.actionLabel && targetNotice.onAction && (
              <button
                type="button"
                className="conv-target-notice-action"
                disabled={targetNotice.actionDisabled}
                onClick={targetNotice.onAction}
              >
                {targetNotice.actionLabel}
              </button>
            )}
            {targetNotice.statusText && (
              <span className="conv-target-notice-detail">({targetNotice.statusText})</span>
            )}
          </span>
        )}
      </div>
      {hasTrailing && (
        <div className="conv-turn-trailing-details">
          <button
            type="button"
            className={`conv-details-disclosure${open ? ' is-open' : ''}`}
            aria-expanded={open}
            onClick={() => setOpen(v => !v)}
          >
            <span>Details</span>
            <svg
              className="conv-details-chevron"
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M6 3.5L10.5 8L6 12.5" />
            </svg>
          </button>
          {open && (
            <div className="conv-details-drawer" role="region" aria-label="Activity details">
              <div className="conv-details-list">
                {trailingDetails.slice(-20).map(item => (
                  <div key={item.key} className="conv-detail-row">
                    <span className="conv-detail-label">{item.label}</span>
                    <span className="conv-detail-text">{item.text}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

const TRACE_BAR_WEIGHTS = [0.28, 0.42, 0.58, 0.76, 0.92, 1.0, 0.92, 0.76, 0.58, 0.42, 0.28]
const REST_BAR_SCALE = 0.16

/**
 * Calm, stationary, zero-jitter, zero-countdown in-capsule voice dictation state:
 * - Left slot (same position as `+`): `×` cancels dictation and restores prior draft.
 * - Center: 11 stationary center-weighted bars driven via direct DOM refs + heavy
 *   EMA damping (zero sideways scroll, zero React re-renders, zero ticking timer,
 *   zero partial words, completely still low baseline when silent or starting).
 *   Genuine failures replace the center bars in place without resizing the capsule.
 * - Right slot (same position as Send): `✓` finishes into an editable draft.
 */
export function ConversationalDictationBar({
  subscribeLevel,
  statusKind,
  statusMessage,
  canRetry = true,
  onStop,
  onCancel,
  onRetry,
  onResume,
}: {
  subscribeLevel: (cb: (level: number) => void) => () => void
  statusKind: 'starting' | 'listening' | 'paused' | 'reconnecting' | 'error'
  statusMessage: string
  canRetry?: boolean
  onStop: () => void
  onCancel: () => void
  onRetry: () => void
  onResume: () => void
}) {
  const barRefs = useRef<(HTMLSpanElement | null)[]>([])
  const targetLevelRef = useRef(0)

  const showPaused = statusKind === 'paused'
  const showIssue = statusKind === 'error' || statusKind === 'reconnecting'

  useEffect(() => {
    if (showPaused || showIssue) return
    targetLevelRef.current = 0
    const unsub = subscribeLevel((raw: number) => {
      const clamped = Math.max(0, Math.min(1, Number.isFinite(raw) ? raw : 0))
      targetLevelRef.current = clamped < 0.03 ? 0 : Math.sqrt(clamped)
    })

    let rafId = 0
    let ema = 0
    let lastPaint = 0
    const tick = (now: number) => {
      rafId = window.requestAnimationFrame(tick)
      // Heavily damped ~180ms smoothing so voice levels breathe gently in place
      // without jittering or shifting sideways.
      ema = ema * 0.88 + targetLevelRef.current * 0.12
      if (ema < 0.004 && targetLevelRef.current === 0) ema = 0
      if (now - lastPaint < 50) return
      lastPaint = now

      for (let i = 0; i < TRACE_BAR_WEIGHTS.length; i++) {
        const el = barRefs.current[i]
        if (!el) continue
        const w = TRACE_BAR_WEIGHTS[i]
        const wave = ema > 0.01
          ? 0.88 + 0.12 * Math.sin(now * 0.0045 + i * 0.65)
          : 1
        const scale = Math.max(REST_BAR_SCALE, Math.min(0.92, REST_BAR_SCALE + ema * w * wave * 0.76))
        el.style.transform = `scaleY(${scale.toFixed(3)})`
        el.style.opacity = ema > 0.03 ? (0.34 + 0.34 * w).toFixed(2) : '0.24'
      }
    }
    rafId = window.requestAnimationFrame(tick)
    return () => {
      unsub()
      window.cancelAnimationFrame(rafId)
    }
  }, [subscribeLevel, showPaused, showIssue])

  return (
    <div
      className={`conv-dictation-capsule is-${statusKind}`}
      role="region"
      aria-label="Voice dictation in progress"
      data-conv-dictation={statusKind}
    >
      <div className="conv-dictation-row">
        <button
          type="button"
          className="conv-slot-btn conv-dict-cancel-btn"
          onClick={onCancel}
          aria-label="Cancel dictation"
          title="Cancel and restore draft"
        >
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
            <path d="M5.5 5.5l9 9M14.5 5.5l-9 9" />
          </svg>
        </button>

        {showPaused ? (
          <button
            type="button"
            className="conv-dictation-resume-btn"
            onClick={onResume}
          >
            {statusMessage || 'Paused. Tap to continue'}
          </button>
        ) : showIssue ? (
          <div className="conv-dictation-issue-inline" role="status" aria-live="polite">
            <span className="conv-dictation-issue-text">{statusMessage}</span>
            {canRetry && (
              <>
                <span className="conv-dictation-issue-sep" aria-hidden="true">·</span>
                <button type="button" className="conv-dict-retry-link" onClick={onRetry}>
                  Retry
                </button>
              </>
            )}
          </div>
        ) : (
          <div className="conv-level-trace" aria-hidden="true">
            {TRACE_BAR_WEIGHTS.map((_, idx) => (
              <span
                key={idx}
                ref={el => { barRefs.current[idx] = el }}
                className="conv-level-bar"
              />
            ))}
          </div>
        )}

        <button
          type="button"
          className="conv-slot-btn conv-dict-finish-btn"
          onClick={onStop}
          aria-label="Finish dictation"
          title="Finish into editable draft"
        >
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4.5 10.5L8.25 14.25L15.5 6.25" />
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
          : 'Keeps the same agent identity, transcript, unsent draft, and view. Restarts to bind workspace and re-clamp permissions.'}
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
            {lifecycle.agentName} is ready in {lifecycle.targetTitle}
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
