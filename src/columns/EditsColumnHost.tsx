/**
 * The Edits column: beside the paper, at its width, only the places where
 * there is more than one version of a passage, each level with where the
 * paper prints it.
 *
 * A place with one other version (what was submitted, say) is a quiet line:
 * that version with what differs marked, and `Use` it. A place with several
 * is one row until opened; open, it shows every version in its ranked order,
 * each between the unchanged sentence before and after it so both splices can
 * be read, under a header of facts only: whose it is, who ranked it, and the
 * writer's own reason. `Use this` puts a version in the paper, and the one it
 * replaces stays in the place to put back the same way.
 *
 * Focusing a place marks on the paper the exact words a `Use this` replaces
 * (editsHighlight.ts). An open place holds still: what arrives while it is
 * open waits behind a quiet button (docs/ui-stillness.md).
 *
 * The column has the handle every side-by-side column has, made with it and
 * before anything is fetched (docs/side-by-side-columns.md). The column is
 * drawn in the canvas's own layer, so it pans and zooms with the paper at every
 * viewport size; it is this tab's alone and nothing of it is synced. Its handle
 * carries the column's width, so Lean and the margins keep clear of it.
 */
import MarkdownIt from 'markdown-it'
import { createPortal } from 'react-dom'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { createShapeId, useValue, type Editor, type TLShapeId } from 'tldraw'
import { inlineDiff, markNew } from '../../shared/compare-text.mjs'
import { STORE_HTTP } from '../activeConfig'
import { beginJump } from '../canvasJump'
import { getDeviceId, getHumanId, isDeviceReady, subscribe, whenDeviceReady } from '../fleet/fleet-data.mjs'
import { ColumnHandle, RAIL_GAP } from '../hooks/columnHandle'
import { htmlIframeElements } from '../htmlIframeRegistry'
import { PAGE_HEIGHT, TARGET_WIDTH } from '../layoutConstants'
import { reportUiError } from '../lib/reportUiError'
import type { SvgPage } from '../loaders/types'
import { recordPlaceDeparture } from '../placeStack'
import { printedTargets } from '../printedDiff'
import { listenToProjectEvents } from '../projectEvents'
import { renderMarkdownMathWith } from '../renderMarkdownMath'
import { openEditorDraftForFile } from '../sourceEditorJump'
import { createPageColumnHandleSurfaceRequest, pageColumnHandleShapeMeta } from '../wm/page-column-surface'
import { requestManagedSurface } from '../wm/managed-surfaces'
import { boxesOnCanvas, SlotHighlight, type CanvasRect, type CanvasTarget } from './editsHighlight'
import { htmlPageLayoutSignature, isHtmlEditsDocument, locateHtmlSlotsOnCanvas, primaryHtmlPageShapes } from './editsHtmlPlacement'
import { draftGuardMessage, evaluateAppliedRenderReceipt, isAppliedSlot, isPendingSlot, isSimple, nextEditsSlotIndex, rankedBy, rankNotes, selectEditsNavSlots, splitOptions, stackRows, updatesBetween } from './editsSlots'
import { publishEditsSummaryFromSlots, refreshEditsSummary } from './editsSummaryStore'
import { clearPendingEditsSlot, OPEN_EDITS_SLOT_EVENT, peekPendingEditsSlot, requestOpenEditsSlot } from './openEditsSlot'
import { useSyncExternalStore } from 'react'
import {
  activeEditorLinkedEditsSlotId,
  blockingEditorDraftMessage,
  createColumnExplicitClickGate,
  getColumnEditorSyncVersion,
  navigateEditorFromColumn,
  subscribeColumnEditorSync,
} from './columnEditorSync'
import type { EditsColumnHostProps, PassageOption, PassageOptionsResponse, PassageSlot, SlotPlacement } from './types'
import './EditsColumnHost.css'

export { requestOpenEditsSlot }

const SLOT_GAP = 10
const REFETCH_MS = 150
const INTERACTIVE_TARGET = 'button, input, textarea, select, a, label'

// Agents write the reasons and proposals shown here: no HTML of theirs is rendered.
const md = new MarkdownIt({ html: false, breaks: false, linkify: false })

/** Readable text as inline HTML: KaTeX with the paper's macros, a paragraph break kept as a break. */
function inline(text: string): string {
  if (!text.trim()) return ''
  return renderMarkdownMathWith(text, false, md).trim()
    .replace(/^<p>/, '').replace(/<\/p>$/, '').replace(/<\/p>\s*<p>/g, '<br><br>')
}

const api = (project: string, path: string) => `${STORE_HTTP}/api/projects/${encodeURIComponent(project)}${path}`

async function readJson<T>(response: Response, doing: string): Promise<T> {
  const body = await response.json().catch(() => null)
  if (!response.ok) throw Object.assign(new Error(body?.error || `${doing} returned HTTP ${response.status}`), { status: response.status })
  return body as T
}

/** Where the paper is on the canvas (live shape bounds win so dynamically resized HTML pages stay covered). */
function paperExtent(editor: Editor, pages: readonly SvgPage[]) {
  if (!pages.length) return { top: 0, height: PAGE_HEIGHT }
  let top = Infinity
  let bottom = -Infinity
  for (const page of pages) {
    const shape = editor.getShape(page.shapeId)
    const y = shape?.y ?? page.bounds.y
    const h = (shape?.props as { h?: number } | undefined)?.h ?? page.bounds.h
    if (y < top) top = y
    if (y + h > bottom) bottom = y + h
  }
  return Number.isFinite(top) && Number.isFinite(bottom)
    ? { top, height: Math.max(bottom - top, PAGE_HEIGHT) }
    : { top: 0, height: PAGE_HEIGHT }
}

function canvasTargets(pages: readonly SvgPage[]): CanvasTarget[] {
  try { return printedTargets(pages.length) } catch { return [] }
}

/** A slot's printed span on the canvas, and the height its row starts at (before the reader's drag). */
function placeSlot(editor: Editor, pages: readonly SvgPage[], targets: readonly CanvasTarget[], placement: SlotPlacement | undefined) {
  if (!placement || placement.error !== undefined) return null
  const rects = boxesOnCanvas(editor, pages, targets, placement.target, placement.boxes)
  if (rects.length) return { rects, anchor: rects[0].y }
  // No boxes: the place of its source line.
  const first = targets.find(t => t.texBase === placement.target)?.first ?? (targets.length === 0 ? 1 : null)
  const page = first === null ? undefined : pages[first + placement.page - 2]
  if (!page) return null
  const shape = editor.getShape(page.shapeId)
  const top = shape?.y ?? page.bounds.y, height = (shape?.props as { h?: number } | undefined)?.h ?? PAGE_HEIGHT
  return { rects: [] as CanvasRect[], anchor: top + placement.anchorY * height }
}

/** The text of a version, with inline cuts and additions marked against the paper. */
function MarkedText({ option, live, tone }: { option: PassageOption; live: PassageOption | null; tone: 'was' | 'new' }) {
  const html = useMemo(() => {
    const marked = live && option !== live && live.readable.trim()
      ? (inlineDiff(live.readable, option.readable) ?? markNew(option.readable, [live.readable]))
      : null
    return inline(marked ?? option.readable)
  }, [option, live])
  return <span className={`edits-col__text edits-col__text--${tone}`} dangerouslySetInnerHTML={{ __html: html || '<em>Cut.</em>' }} />
}

/** A version between the unchanged sentences either side of it. */
function Splice({ slot, option, live }: { slot: PassageSlot; option: PassageOption; live: PassageOption | null }) {
  const before = useMemo(() => inline(slot.context_before_readable), [slot.context_before_readable])
  const after = useMemo(() => inline(slot.context_after_readable), [slot.context_after_readable])
  const tone = option.kind === 'proposal' || option.kind === 'applied' ? 'new' : 'was'
  return (
    <div className="edits-col__splice">
      {before && <><span className="edits-col__context" dangerouslySetInnerHTML={{ __html: before }} />{' '}</>}
      <MarkedText option={option} live={live} tone={tone} />
      {after && <>{' '}<span className="edits-col__context" dangerouslySetInnerHTML={{ __html: after }} /></>}
    </div>
  )
}

type UseState = { busy?: boolean; building?: boolean; error?: string | null; done?: boolean }

interface AppliedConfirmation {
  optionId: string
  source: string
  submittedRevision: string | null
  renderedRevisionAtApply: string | null
  reverted: boolean
  settled: boolean
}

function useUseThis(
  projectName: string,
  slot: PassageSlot,
  renderedRevision: string | null,
  optionsRevision: string | null,
  onApplied: () => void,
) {
  const [states, setStates] = useState<Record<string, UseState>>({})
  // Keep confirmation attached to the newly live option after `refetch()` flips
  // `is_live` (when the server promotes the applied text to `option_id: 'live'`),
  // settling ONLY once the accepted revision (or a successor containing the text)
  // is actually rendered on the paper.
  const [applied, setApplied] = useState<AppliedConfirmation | null>(null)
  const appliedRef = useRef(applied)
  appliedRef.current = applied

  const liveSource = slot.options.find(o => o.is_live)?.source?.trim() ?? ''
  useEffect(() => {
    const cur = appliedRef.current
    if (!cur) return
    if (!cur.settled) {
      const verdict = evaluateAppliedRenderReceipt({
        submittedRevision: cur.submittedRevision,
        renderedRevision,
        renderedRevisionAtApply: cur.renderedRevisionAtApply,
        optionsRevision,
        appliedSource: cur.source,
        liveSource,
        slotStale: Boolean(slot.stale),
      })
      if (verdict === 'rendered') {
        setApplied({ ...cur, settled: true })
        setStates(now => {
          if (!now[cur.optionId]) return now
          const next = { ...now }
          delete next[cur.optionId]
          return next
        })
      } else if (verdict === 'superseded') {
        setApplied(null)
        setStates(now => ({
          ...now,
          [cur.optionId]: { error: 'Not applied — the paper changed before this edit finished building.' },
        }))
      }
      return
    }
    // Clear settled confirmation if an external edit later replaces the live text.
    if (liveSource && liveSource !== cur.source.trim()) {
      setApplied(null)
    }
  }, [liveSource, slot, renderedRevision, optionsRevision])

  const apply = useCallback(async (option: PassageOption) => {
    const openDraft = openEditorDraftForFile(projectName, slot.file)
    if (openDraft) {
      setApplied(null)
      setStates(now => ({ ...now, [option.option_id]: { error: draftGuardMessage(slot.file, openDraft) } }))
      return
    }
    setApplied(null)
    setStates(now => ({ ...now, [option.option_id]: { busy: true } }))
    try {
      const response = await fetch(api(projectName, '/passage'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: slot.file, passage: slot.anchor_source, next: option.source, slot_id: slot.slot_id, option_id: option.option_id }),
      })
      const body = await readJson<{ written?: boolean; revision?: string | null; status?: string; error?: string }>(response, 'Putting this version in the paper')
      if (body.written === false) throw new Error(body.error || 'Nothing was written.')
      const submittedRevision = typeof body.revision === 'string' && body.revision.trim() ? body.revision.trim() : null
      setApplied({
        optionId: option.option_id,
        source: option.source,
        submittedRevision,
        renderedRevisionAtApply: renderedRevision,
        reverted: option.kind === 'previous',
        settled: false,
      })
      setStates(now => ({ ...now, [option.option_id]: { building: true } }))
      refreshEditsSummary(projectName)
      onApplied()
    } catch (error) {
      const status = (error as { status?: number }).status
      const rawMessage = error instanceof Error ? error.message : String(error)
      const message = status === 409 ? (rawMessage || 'This passage has changed since. Nothing was written.') : rawMessage
      reportUiError({
        surface: 'edits',
        action: option.kind === 'previous' ? 'revert-passage' : 'apply-passage',
        error,
        context: { project: projectName, file: slot.file, slotId: slot.slot_id, optionId: option.option_id, ...(status ? { status } : {}) },
      })
      setStates(now => ({ ...now, [option.option_id]: { error: message } }))
    }
  }, [projectName, slot, renderedRevision, onApplied])
  return { states, applied, apply }
}

function UseButton({
  option,
  state,
  settledConfirmation,
  durableApplied,
  onUse,
  label,
}: {
  option: PassageOption
  state: UseState | undefined
  settledConfirmation?: { reverted: boolean } | null
  durableApplied?: boolean
  onUse: (option: PassageOption) => void
  label?: string
}) {
  const isRevert = option.kind === 'previous'
  const restingLabel = label ?? (isRevert ? 'Revert' : 'Use this')
  const isPending = Boolean(state?.busy || state?.building)
  const buttonText = state?.busy
    ? (isRevert ? 'Reverting…' : 'Applying…')
    : state?.building
      ? 'Saved, building…'
      : state?.done
        ? (isRevert ? 'Reverted ✓' : 'Applied ✓')
        : restingLabel
  return (
    <span className="edits-col__act">
      <button
        type="button"
        className={`edits-col__use${isRevert ? ' edits-col__use--revert' : ''}${isPending ? ' edits-col__use--busy' : ''}${state?.done ? ' edits-col__use--done' : ''}`}
        disabled={Boolean(isPending || state?.done)}
        aria-busy={isPending ? true : undefined}
        data-building={state?.building ? 'true' : undefined}
        onClick={() => onUse(option)}
      >{buttonText}</button>
      {settledConfirmation && (
        <span className="edits-col__applied" role="status" data-applied-confirmation="true">
          {settledConfirmation.reverted ? '✓ Reverted · in paper now' : '✓ Applied · in paper now'}
        </span>
      )}
      {!settledConfirmation && durableApplied && (
        <span className="edits-col__applied edits-col__applied--settled" data-applied-settled="true">
          ✓ Applied
        </span>
      )}
    </span>
  )
}

function OptionCard({
  slot,
  option,
  live,
  state,
  recentlyApplied,
  durableApplied,
  onUse,
}: {
  slot: PassageSlot
  option: PassageOption
  live: PassageOption | null
  state: UseState | undefined
  recentlyApplied?: { reverted: boolean } | null
  durableApplied?: boolean
  onUse: (option: PassageOption) => void
}) {
  const ranked = rankedBy(option), notes = rankNotes(option)
  const whyHtml = useMemo(() => (option.why ? inline(option.why) : ''), [option.why])
  const liveApplied = option.is_live && (Boolean(recentlyApplied) || Boolean(durableApplied))
  return (
    <div
      className={`edits-col__option${option.superseded_by ? ' edits-col__option--superseded' : ''}${liveApplied ? ' edits-col__option--applied' : ''}`}
      data-option-id={option.option_id}
      data-applied-confirmation={liveApplied ? 'true' : undefined}
    >
      <div className="edits-col__header">
        {liveApplied
          ? (
            <span className="edits-col__applied" role="status">
              {recentlyApplied?.reverted ? '✓ Reverted · in paper now' : '✓ Applied · in paper now'}
            </span>
          )
          : <span className="edits-col__label">{option.is_live ? 'In paper now' : option.label}</span>}
        {option.superseded_by && <span className="edits-col__note">earlier draft</span>}
        {ranked && <span className="edits-col__ranked" title={notes || undefined}>{ranked}</span>}
        {!option.is_live && <UseButton option={option} state={state} onUse={onUse} />}
      </div>
      {state?.error && <div className="edits-col__error edits-col__action-error" role="alert">{state.error}</div>}
      {whyHtml && <div className="edits-col__why" dangerouslySetInnerHTML={{ __html: whyHtml }} />}
      <Splice slot={slot} option={option} live={live} />
    </div>
  )
}

function Critique({ projectName, slot }: { projectName: string; slot: PassageSlot }) {
  const [message, setMessage] = useState('')
  const [state, setState] = useState<{ busy?: boolean; sent?: boolean; error?: string }>({})
  const send = async () => {
    const text = message.trim()
    if (!text || state.busy) return
    setState({ busy: true })
    try {
      await readJson(await fetch(api(projectName, `/passage-options/${encodeURIComponent(slot.slot_id)}/critique`), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: text }),
      }), 'Sending')
      setMessage('')
      setState({ sent: true })
    } catch (error) {
      const errorMessage = reportUiError({
        surface: 'edits',
        action: 'send-critique',
        error,
        context: { project: projectName, file: slot.file, slotId: slot.slot_id },
      })
      setState({ error: errorMessage })
    }
  }
  return (
    <form className="edits-col__critique" onSubmit={event => { event.preventDefault(); void send() }}>
      <input
        type="text" value={message} placeholder="None of these: say what's wrong" aria-label="None of these"
        onChange={event => { setMessage(event.target.value); if (state.sent || state.error) setState({}) }}
        onKeyDown={event => event.stopPropagation()}
      />
      <button type="submit" className="edits-col__use" disabled={!message.trim() || state.busy}>Send</button>
      <span className="edits-col__note">{state.sent ? 'Sent' : ''}</span>
      {state.error && <span className="edits-col__error" role="alert">{state.error}</span>}
    </form>
  )
}

interface SlotViewProps {
  projectName: string
  slot: PassageSlot
  renderedRevision: string | null
  optionsRevision: string | null
  open: boolean
  navFocused: boolean
  updates: number
  onToggle: () => void
  onShowUpdates: () => void
  onApplied: () => void
  onFocus: (focused: boolean) => void
}

function SlotView({ projectName, slot, renderedRevision, optionsRevision, open, navFocused, updates, onToggle, onShowUpdates, onApplied, onFocus }: SlotViewProps) {
  const { live, others, superseded } = splitOptions(slot)
  const { states, applied, apply } = useUseThis(projectName, slot, renderedRevision, optionsRevision, onApplied)
  const [showEarlier, setShowEarlier] = useState(false)
  useEffect(() => {
    if (!open) setShowEarlier(false)
  }, [open])
  const settledConfirmation = applied?.settled ? { reverted: applied.reverted } : null
  const pending = isPendingSlot(slot)
  const durableApplied = isAppliedSlot(slot)
  const [draftBlockError, setDraftBlockError] = useState<string | null>(null)
  const syncTick = useSyncExternalStore(subscribeColumnEditorSync, getColumnEditorSyncVersion, getColumnEditorSyncVersion)
  const activeDraftBlock = useMemo(() => {
    void syncTick
    return blockingEditorDraftMessage(projectName, slot.file)
  }, [projectName, slot.file, syncTick])
  useEffect(() => {
    if (!activeDraftBlock && draftBlockError) setDraftBlockError(null)
  }, [activeDraftBlock, draftBlockError])
  const guardedApply = useCallback((option: PassageOption) => {
    const blocked = blockingEditorDraftMessage(projectName, slot.file)
    if (blocked) {
      setDraftBlockError(blocked)
      return
    }
    setDraftBlockError(null)
    void apply(option)
  }, [projectName, slot.file, apply])
  const statusClass = slot.stale
    ? ' edits-col__slot--stale'
    : (!pending && durableApplied ? ' edits-col__slot--settled' : '')
  const buttonGateRef = useRef<ReturnType<typeof createColumnExplicitClickGate> | null>(null)
  if (!buttonGateRef.current) buttonGateRef.current = createColumnExplicitClickGate()
  const bodyGateRef = useRef<ReturnType<typeof createColumnExplicitClickGate> | null>(null)
  if (!bodyGateRef.current) bodyGateRef.current = createColumnExplicitClickGate()
  const hasNonCollapsedSelection = () => {
    const sel = typeof window !== 'undefined' ? window.getSelection() : null
    return Boolean(sel && !sel.isCollapsed)
  }
  const navigateSlotSource = (explicit: boolean, alternate = false) => {
    void navigateEditorFromColumn(
      { surface: 'side-column', projectName, file: slot.file, line: slot.line },
      { explicit, alternate },
    )
  }
  const explicitButtonEvents = {
    onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
      buttonGateRef.current!.onPointerDown(event)
      if (event.metaKey || event.ctrlKey) {
        event.preventDefault()
      }
    },
    onPointerUp: (event: ReactPointerEvent<HTMLButtonElement>) => {
      const verdict = buttonGateRef.current!.onPointerUp(event, hasNonCollapsedSelection())
      if (verdict.action === 'explicit-jump') {
        event.preventDefault()
        navigateSlotSource(true, verdict.shiftKey)
      }
    },
    onClick: (event: ReactMouseEvent<HTMLButtonElement>) => {
      const verdict = buttonGateRef.current!.onClick(event, hasNonCollapsedSelection())
      if (verdict.action === 'suppressed') {
        event.preventDefault()
        return
      }
      if (verdict.action === 'explicit-jump') {
        event.preventDefault()
        navigateSlotSource(true, verdict.shiftKey)
        return
      }
      onToggle()
    },
  }
  const onBodyPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    const target = event.target as Element | null
    if (target?.closest(INTERACTIVE_TARGET)) return
    bodyGateRef.current!.onPointerDown(event)
  }
  const onBodyPointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    const target = event.target as Element | null
    if (target?.closest(INTERACTIVE_TARGET)) return
    const verdict = bodyGateRef.current!.onPointerUp(event, hasNonCollapsedSelection())
    if (verdict.action === 'explicit-jump') {
      event.preventDefault()
      navigateSlotSource(true, verdict.shiftKey)
    }
  }
  const onBodyClick = (event: ReactMouseEvent<HTMLElement>) => {
    const target = event.target as Element | null
    if (target?.closest(INTERACTIVE_TARGET)) return
    const verdict = bodyGateRef.current!.onClick(event, hasNonCollapsedSelection())
    if (verdict.action === 'suppressed') {
      event.preventDefault()
      return
    }
    if (verdict.action === 'explicit-jump') {
      event.preventDefault()
      navigateSlotSource(true, verdict.shiftKey)
    } else if (!open && isSimple(slot)) {
      navigateSlotSource(false)
    }
  }
  const events = {
    onPointerEnter: () => onFocus(true),
    onPointerLeave: () => onFocus(false),
    onPointerDown: onBodyPointerDown,
    onPointerUp: onBodyPointerUp,
    onClick: onBodyClick,
  }

  if (!open && isSimple(slot)) {
    const other = others[0]
    return (
      <div
        className={`edits-col__slot edits-col__slot--simple${statusClass}${navFocused ? ' edits-col__slot--focused' : ''}`}
        data-slot-state={slot.stale ? 'stale' : pending ? 'pending' : durableApplied ? 'applied' : 'other'}
        {...events}
      >
        {draftBlockError && <div className="edits-col__error edits-col__draft-guard" role="alert">{draftBlockError}</div>}
        <div className="edits-col__row">
          <span className="edits-col__who">{other.label}</span>
          <MarkedText option={other} live={live} tone={other.kind === 'applied' ? 'new' : 'was'} />
          <UseButton
            option={other}
            state={states[other.option_id]}
            settledConfirmation={settledConfirmation}
            durableApplied={durableApplied}
            onUse={guardedApply}
            label={other.kind === 'previous' ? 'Revert' : `Use ${other.label}`}
          />
        </div>
        {states[other.option_id]?.error && (
          <div className="edits-col__error edits-col__action-error" role="alert">{states[other.option_id]?.error}</div>
        )}
      </div>
    )
  }
  if (!open) {
    const snippet = (live ?? slot.options[0])?.readable ?? slot.readable
    return (
      <div
        className={`edits-col__slot edits-col__slot--closed${statusClass}${navFocused ? ' edits-col__slot--focused' : ''}`}
        data-slot-state={slot.stale ? 'stale' : pending ? 'pending' : durableApplied ? 'applied' : 'other'}
        {...events}
      >
        <button
          type="button"
          className="edits-col__summary"
          {...explicitButtonEvents}
          aria-expanded={false}
        >
          <span className="edits-col__snippet" dangerouslySetInnerHTML={{ __html: inline(snippet) }} />
          {slot.stale && <span className="edits-col__stale-pill">Passage changed</span>}
          {!slot.stale && settledConfirmation && (
            <span className="edits-col__applied" role="status" data-applied-confirmation="true">
              {settledConfirmation.reverted ? '✓ Reverted' : '✓ Applied'}
            </span>
          )}
          {!slot.stale && !settledConfirmation && durableApplied && (
            <span className="edits-col__applied edits-col__applied--settled" data-applied-settled="true">✓ Applied</span>
          )}
          <span className="edits-col__pill">{others.length + (live ? 1 : 0)} options</span>
          {slot.top_attribution && <span className="edits-col__ranked">{slot.top_attribution}</span>}
        </button>
      </div>
    )
  }
  const shown = slot.rankings.length > 0
    ? slot.options.filter(option => !option.superseded_by)
    : [...(live ? [live] : []), ...others]
  return (
    <div
      className={`edits-col__slot edits-col__slot--open${statusClass}`}
      data-slot-state={slot.stale ? 'stale' : pending ? 'pending' : durableApplied ? 'applied' : 'other'}
      {...events}
    >
      <button
        type="button"
        className="edits-col__close"
        {...explicitButtonEvents}
        aria-expanded
      >
        {shown.length} options{slot.top_attribution ? ` · ${slot.top_attribution}` : ''}{slot.stale ? ' · Passage changed' : ''}
      </button>
      {draftBlockError && <div className="edits-col__error edits-col__draft-guard" role="alert">{draftBlockError}</div>}
      {shown.map(option => (
        <OptionCard
          key={option.option_id}
          slot={slot}
          option={option}
          live={live}
          state={states[option.option_id]}
          recentlyApplied={settledConfirmation}
          durableApplied={durableApplied}
          onUse={guardedApply}
        />
      ))}
      {superseded.length > 0 && (
        <div className="edits-col__earlier">
          <button
            type="button"
            className="edits-col__earlier-toggle"
            aria-expanded={showEarlier}
            onClick={() => setShowEarlier(v => !v)}
          >
            {showEarlier ? 'Hide' : 'Show'} {superseded.length} earlier {superseded.length === 1 ? 'draft' : 'drafts'}
          </button>
          {showEarlier && superseded.map(option => (
            <OptionCard key={option.option_id} slot={slot} option={option} live={live} state={states[option.option_id]} onUse={guardedApply} />
          ))}
        </div>
      )}
      <Critique projectName={projectName} slot={slot} />
      {updates > 0 && <button type="button" className="edits-col__updates" onClick={onShowUpdates}>+{updates} new {updates === 1 ? 'update' : 'updates'} — Show</button>}
    </div>
  )
}

/** Each viewer's own owner for the handle's surface, once the app knows who they are. */
function useOwner() {
  const read = () => isDeviceReady() && getHumanId() && getDeviceId() ? { userId: getHumanId() as string, deviceId: getDeviceId() as string } : null
  const [owner, setOwner] = useState(read)
  useEffect(() => {
    if (owner) return
    const check = () => { const now = read(); if (now) setOwner(now) }
    void whenDeviceReady().then(check)
    return subscribe('identity', null, check)
  }, [owner])
  return owner
}

export function EditsColumnHost({ editor, projectName, document, column, openVersionRefs, wholeDocDiffVisible, onColumnDragPosition, onFocus, onNavigationChange }: EditsColumnHostProps) {
  const pages = document.pages
  const width = column.width || TARGET_WIDTH
  const active = column.active
  const [position, setPosition] = useState({ x: column.x, yOffset: column.yOffset })
  const positionRef = useRef(position)
  positionRef.current = position
  useEffect(() => { setPosition({ x: column.x, yOffset: column.yOffset }) }, [column.x, column.yOffset])
  const widthRef = useRef(width)
  widthRef.current = width
  const dragRef = useRef(onColumnDragPosition)
  dragRef.current = onColumnDragPosition
  const owner = useOwner()

  // The handle, before anything is fetched — at every viewport size, whenever
  // this column is active in its lane (docs/side-by-side-columns.md).
  const handleRef = useRef<ColumnHandle | null>(null)
  useLayoutEffect(() => {
    if (!owner || !active) return
    const columnKey = `edits-${projectName}-${column.id}`
    const handle = new ColumnHandle(editor, {
      id: createShapeId(`edits-col-handle-${column.id}`),
      // sideColumnWidth: the column's whole width is kept clear (besidePaperRestack.ts) with no rows in it yet.
      meta: bounds => ({ ...pageColumnHandleShapeMeta(requestManagedSurface(window, createPageColumnHandleSurfaceRequest({ columnKey, bounds, owner, source: columnKey }))), sideColumnWidth: widthRef.current }),
      onDrag: (dx, dy) => {
        const now = positionRef.current, next = { x: now.x + dx, yOffset: now.yOffset + dy }
        positionRef.current = next
        handle.moveTo(next.x - RAIL_GAP)
        setPosition(next)
        dragRef.current(next.x, next.yOffset)
      },
    })
    handle.create(positionRef.current.x - RAIL_GAP)
    handleRef.current = handle
    return () => { handle.destroy(); handleRef.current = null }
  }, [editor, projectName, column.id, owner, active])
  useEffect(() => { handleRef.current?.moveTo(position.x - RAIL_GAP) }, [position.x])

  const htmlDoc = isHtmlEditsDocument(document)
  const htmlLayoutSig = useValue(
    'edits-html-layout-signature',
    () => (htmlDoc ? htmlPageLayoutSignature(editor) : ''),
    [editor, htmlDoc],
  )
  const extent = useMemo(() => paperExtent(editor, pages), [editor, pages, htmlLayoutSig])

  // Live rendered paper revision from `shape:doc-version--sentinel`, used so
  // `✓ Applied · in paper now` settles only once the accepted revision renders.
  const renderedRevision = useValue(
    'edits-rendered-revision',
    () => {
      const record = editor.store.get('shape:doc-version--sentinel' as TLShapeId) as { props?: { sourceRevision?: unknown } } | undefined
      return typeof record?.props?.sourceRevision === 'string' && record.props.sourceRevision.trim()
        ? record.props.sourceRevision.trim()
        : null
    },
    [editor],
  )

  // What the server holds for this paper.
  const versions = openVersionRefs.join(',')
  const [slots, setSlots] = useState<PassageSlot[] | null>(null)
  const [optionsRevision, setOptionsRevision] = useState<string | null>(null)
  const [placements, setPlacements] = useState<Record<string, SlotPlacement>>({})
  const [loadError, setLoadError] = useState<string | null>(null)
  const [htmlLocateTick, setHtmlLocateTick] = useState(0)
  const generation = useRef(0)
  const refetch = useCallback(async () => {
    const mine = ++generation.current
    try {
      const params = new URLSearchParams({ includeSuperseded: '1' })
      if (versions) params.set('versions', versions)
      const options = await readJson<PassageOptionsResponse>(await fetch(api(projectName, `/passage-options?${params}`)), 'Reading the edits')
      if (mine !== generation.current) return
      const found = Array.isArray(options?.slots) ? options.slots : []
      setSlots(found)
      setOptionsRevision(typeof options?.revision === 'string' && options.revision.trim() ? options.revision.trim() : null)
      publishEditsSummaryFromSlots(projectName, options?.revision ?? null, found)
      setLoadError(null)
      if (!found.length) { setPlacements({}); return }
      // HTML / Quarto / Markdown documents locate slots directly from rendered
      // iframe `data-source-line` / `line-N` anchors — never hit TeX-only
      // `POST /history/passage-boxes`, which returns HTTP 409 without TeX targets.
      if (htmlDoc) {
        setPlacements({})
        setHtmlLocateTick(t => t + 1)
        return
      }
      const located = await readJson<{ slots: Record<string, SlotPlacement> }>(await fetch(api(projectName, '/history/passage-boxes'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slots: found.map(({ slot_id, file, line, readable, target }) => ({ slot_id, file, line, readable, ...(target ? { target } : {}) })) }),
      }), 'Finding the passages on the page')
      if (mine === generation.current) {
        const incoming = located?.slots ?? {}
        // Keep a slot's last known page position while a rebuild is catching up
        // to a `Use this` edit, so an open slot never jumps to the top of the page.
        setPlacements(prev => {
          const next: Record<string, SlotPlacement> = {}
          for (const slot of found) {
            const fresh = incoming[slot.slot_id]
            const prior = prev[slot.slot_id]
            next[slot.slot_id] = fresh && fresh.error === undefined ? fresh : (prior && prior.error === undefined ? prior : fresh)
          }
          return next
        })
      }
    } catch (error) {
      if (mine === generation.current) {
        const message = reportUiError({
          surface: 'edits',
          action: htmlDoc ? 'load-slots' : 'load-slots-or-boxes',
          error,
          context: { project: projectName, format: document.format ?? null },
        })
        setLoadError(message)
      }
    }
  }, [projectName, versions, htmlDoc, document.format])
  useEffect(() => {
    void refetch()
    let timer: ReturnType<typeof setTimeout> | undefined
    const soon = () => { clearTimeout(timer); timer = setTimeout(() => void refetch(), REFETCH_MS) }
    const stop = listenToProjectEvents({
      onOpen: soon,
      onEvent: event => {
        if (event.name !== projectName) return
        // New options or votes; accepted source revision advancing (`sync-changed`),
        // a version commit, or a new build moving what is printed where.
        if (
          event.type === 'passage-options-changed'
          || event.type === 'sync-changed'
          || event.type === 'version-committed'
          || event.type === 'doc-arrived'
        ) soon()
      },
    })
    return () => { clearTimeout(timer); stop() }
  }, [projectName, refetch])

  // Refetch when the rendered document's sentinel revision advances so pending
  // `"Saved, building…"` receipts settle promptly once the build renders.
  const lastRenderedRef = useRef<string | null>(renderedRevision)
  useEffect(() => {
    if (renderedRevision && renderedRevision !== lastRenderedRef.current) {
      lastRenderedRef.current = renderedRevision
      void refetch()
    } else {
      lastRenderedRef.current = renderedRevision
    }
  }, [renderedRevision, refetch])

  // An open place holds what it showed when opened until the reader asks for more.
  const [openId, setOpenId] = useState<string | null>(null)
  const [navFocusId, setNavFocusId] = useState<string | null>(null)
  const [held, setHeld] = useState<PassageSlot | null>(null)
  const latestOpen = slots?.find(slot => slot.slot_id === openId)
  const updates = held ? updatesBetween(held, latestOpen) : 0
  const toggle = (slot: PassageSlot) => {
    if (openId === slot.slot_id) {
      setOpenId(null)
      setHeld(null)
      setNavFocusId(now => (now === slot.slot_id ? null : now))
    } else {
      setOpenId(slot.slot_id)
      setHeld(slot)
      setNavFocusId(slot.slot_id)
      void navigateEditorFromColumn(
        { surface: 'side-column', projectName, file: slot.file, line: slot.line },
        { explicit: false },
      )
    }
  }
  const openRequestedSlot = useCallback((slotId: string) => {
    const match = slots?.find(slot => slot.slot_id === slotId)
    if (!match) return false
    setOpenId(match.slot_id)
    setHeld(match)
    setNavFocusId(match.slot_id)
    clearPendingEditsSlot(projectName, slotId)
    return true
  }, [projectName, slots])
  useEffect(() => {
    const pendingId = peekPendingEditsSlot(projectName)
    if (pendingId) openRequestedSlot(pendingId)
    const onRequest = (event: Event) => {
      const detail = (event as CustomEvent<{ projectName?: string; slotId?: string }>).detail
      if (detail?.projectName === projectName && detail.slotId) openRequestedSlot(detail.slotId)
    }
    window.addEventListener(OPEN_EDITS_SLOT_EVENT, onRequest)
    return () => window.removeEventListener(OPEN_EDITS_SLOT_EVENT, onRequest)
  }, [projectName, openRequestedSlot])
  const showUpdates = () => { if (latestOpen) setHeld(latestOpen); else { setOpenId(null); setHeld(null) } }
  // The reader's own Use this / Revert: wait until the server's accepted revision
  // has settled (not a transient stale read mid-commit) for BOTH open slots and
  // closed simple Revert rows, so context sentences and live/reverted status stay true.
  const awaitingOwn = useRef<{ slotId: string; tries: number } | null>(null)
  const applied = useCallback((slotId: string) => {
    awaitingOwn.current = { slotId, tries: 0 }
    void refetch()
  }, [refetch])
  useEffect(() => {
    const pending = awaitingOwn.current
    if (pending) {
      const target = slots?.find(slot => slot.slot_id === pending.slotId)
      if (target?.stale && pending.tries < 10) {
        pending.tries++
        const retry = setTimeout(() => void refetch(), 400)
        return () => clearTimeout(retry)
      }
      awaitingOwn.current = null
      if (openId && latestOpen && openId === pending.slotId) {
        setHeld(latestOpen)
        return
      }
    }
    if (openId && latestOpen && held?.stale && !latestOpen.stale) setHeld(latestOpen)
  }, [slots, openId, latestOpen, held?.stale, refetch])

  // Rows level with the paper, each below the one before when they would meet.
  const targets = useMemo(() => (htmlDoc ? [] : canvasTargets(pages)), [pages, htmlDoc])
  const lastHtmlPlacesRef = useRef<Map<string, { rects: CanvasRect[]; anchor: number }>>(new Map())
  const places = useMemo(() => {
    if (htmlDoc) {
      const fresh = locateHtmlSlotsOnCanvas(editor, slots ?? [])
      // Preserve last known HTML slot position while a Quarto iframe reloads after Use this.
      const merged = new Map<string, { rects: CanvasRect[]; anchor: number }>()
      for (const slot of slots ?? []) {
        const found = fresh.get(slot.slot_id) ?? lastHtmlPlacesRef.current.get(slot.slot_id)
        if (found) merged.set(slot.slot_id, found)
      }
      lastHtmlPlacesRef.current = merged
      return merged
    }
    const result = new Map<string, { rects: CanvasRect[]; anchor: number }>()
    for (const slot of slots ?? []) {
      const place = placeSlot(editor, pages, targets, placements[slot.slot_id])
      if (place) result.set(slot.slot_id, place)
    }
    return result
  }, [editor, pages, targets, placements, slots, htmlDoc, htmlLayoutSig, htmlLocateTick])

  // On HTML/Quarto pages, re-run placement when iframes finish loading or lay out
  // if any slots are still waiting for their rendered block anchor.
  useEffect(() => {
    if (!htmlDoc || !active || !slots?.length) return
    const unplaced = slots.some(slot => !places.has(slot.slot_id))
    const bump = () => setHtmlLocateTick(t => t + 1)
    const cleanups: Array<() => void> = []
    for (const shape of primaryHtmlPageShapes(editor)) {
      const iframe = htmlIframeElements.get(shape.id)
      if (!iframe) continue
      iframe.addEventListener('load', bump)
      cleanups.push(() => iframe.removeEventListener('load', bump))
    }
    const timers: Array<ReturnType<typeof setTimeout>> = []
    if (unplaced) {
      timers.push(setTimeout(bump, 250))
      timers.push(setTimeout(bump, 900))
    }
    return () => {
      for (const stop of cleanups) stop()
      for (const t of timers) clearTimeout(t)
    }
  }, [editor, htmlDoc, active, slots, places, htmlLayoutSig])

  const [errorHeight, setErrorHeight] = useState(0)
  const errorElRef = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const el = errorElRef.current
    if (!loadError || !el) { setErrorHeight(0); return }
    const measure = () => setErrorHeight(el.offsetHeight)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [loadError])

  const [heights, setHeights] = useState<Record<string, number>>({})
  const observer = useRef<ResizeObserver | null>(null)
  const rows = useRef(new Map<string, HTMLElement>())
  useEffect(() => {
    // offsetHeight: layout pixels, before the canvas's scale, in the same unit as the tops.
    observer.current = new ResizeObserver(entries => setHeights(now => {
      let next = now
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.slotId, h = (entry.target as HTMLElement).offsetHeight
        if (id && next[id] !== h) next = { ...next, [id]: h }
      }
      return next
    }))
    for (const element of rows.current.values()) observer.current.observe(element)
    return () => observer.current?.disconnect()
  }, [])
  // One ref callback per row, so a render doesn't stop and restart watching it.
  const rowRefs = useRef(new Map<string, (element: HTMLElement | null) => void>())
  const rowRef = (id: string) => {
    let ref = rowRefs.current.get(id)
    if (!ref) rowRefs.current.set(id, ref = (element: HTMLElement | null) => {
      const before = rows.current.get(id)
      if (before === element) return
      if (before) observer.current?.unobserve(before)
      if (element) { rows.current.set(id, element); observer.current?.observe(element) } else rows.current.delete(id)
    })
    return ref
  }
  const slotStartTop = extent.top + (loadError ? Math.max(errorHeight, 28) + SLOT_GAP : 0)
  const ordered = useMemo(() => stackRows((slots ?? []).map(slot => ({ id: slot.slot_id, slot, anchor: places.get(slot.slot_id)?.anchor })), heights, SLOT_GAP, slotStartTop),
    [slots, places, heights, slotStartTop])

  // Clear stale navigation focus if its slot disappears after a rebuild/edit.
  useEffect(() => {
    if (navFocusId && !ordered.some(row => row.slot.slot_id === navFocusId)) {
      setNavFocusId(null)
    }
  }, [ordered, navFocusId])

  const { navRows, pendingCount, totalCount } = useMemo(() => selectEditsNavSlots(ordered), [ordered])
  const activeNavId = openId ?? navFocusId
  const currentNavIndex = useMemo(() => {
    if (!activeNavId || !navRows.length) return null
    const idx = navRows.findIndex(row => row.slot.slot_id === activeNavId)
    return idx >= 0 ? idx : null
  }, [navRows, activeNavId])

  const navRowsRef = useRef(navRows)
  navRowsRef.current = navRows
  const currentNavIndexRef = useRef(currentNavIndex)
  currentNavIndexRef.current = currentNavIndex
  const heightsRef = useRef(heights)
  heightsRef.current = heights

  const stepToSlot = useCallback((delta: -1 | 0 | 1) => {
    const list = navRowsRef.current
    if (!list.length) return
    const vp = editor.getViewportPageBounds()
    const colTop = positionRef.current.yOffset
    const tops = list.map(row => colTop + row.top)
    const targetIdx = nextEditsSlotIndex(tops, currentNavIndexRef.current, delta, vp.y + vp.h / 2)
    if (targetIdx === null) return
    const target = list[targetIdx]
    if (!target) return
    const slot = target.slot
    if (isSimple(slot)) {
      setOpenId(null)
      setHeld(null)
      setNavFocusId(slot.slot_id)
    } else {
      setNavFocusId(slot.slot_id)
      setOpenId(slot.slot_id)
      setHeld(slot)
    }
    const rowHeight = heightsRef.current[slot.slot_id] ?? 80
    const left = positionRef.current.x
    const colWidth = widthRef.current
    const targetY = colTop + target.top + Math.min(rowHeight / 2, 120)
    const targetX = vp.w > colWidth * 1.5 ? left - RAIL_GAP : left + colWidth / 2
    recordPlaceDeparture(editor)
    beginJump(editor).centerOnPoint({ x: targetX, y: targetY })
    void navigateEditorFromColumn(
      { surface: 'side-column', projectName, file: slot.file, line: slot.line },
      { explicit: false },
    )
  }, [editor, projectName])

  const navChangeRef = useRef(onNavigationChange)
  navChangeRef.current = onNavigationChange
  const navCount = navRows.length
  const navDisplayIndex = currentNavIndex !== null ? currentNavIndex + 1 : null
  useEffect(() => {
    if (!active || navCount === 0) {
      navChangeRef.current?.(null)
      return
    }
    navChangeRef.current?.({
      count: navCount,
      currentIndex: navDisplayIndex,
      pendingCount,
      totalCount,
      step: stepToSlot,
    })
  }, [active, navCount, navDisplayIndex, pendingCount, totalCount, stepToSlot])
  useEffect(() => () => navChangeRef.current?.(null), [])

  // The exact span on the paper while a place is focused (or passively matched by the settled editor cursor when Follow ↳ is on).
  const [hoverId, setHoverId] = useState<string | null>(null)
  const syncVersion = useSyncExternalStore(subscribeColumnEditorSync, getColumnEditorSyncVersion, getColumnEditorSyncVersion)
  const editorLinkedSlotId = useMemo(() => {
    void syncVersion
    return active ? activeEditorLinkedEditsSlotId(projectName, slots) : null
  }, [active, projectName, slots, syncVersion])
  const highlight = useMemo(() => new SlotHighlight(editor, column.id), [editor, column.id])
  const focusedId = active ? (openId ?? navFocusId ?? hoverId ?? editorLinkedSlotId) : null
  const focusedRects = focusedId ? places.get(focusedId)?.rects : undefined
  useEffect(() => {
    if (active && focusedRects?.length) highlight.show(focusedRects, wholeDocDiffVisible)
    else highlight.clear()
  }, [active, highlight, focusedRects, wholeDocDiffVisible])
  useEffect(() => () => highlight.clear(), [highlight])

  // Mouse presses select text inside the column instead of starting a canvas
  // marquee; touch presses on prose pass through so panning and pinch-zoom work
  // naturally on tablets and phones, while interactive controls stay owned here.
  const own = {
    onPointerDown: (event: ReactPointerEvent) => {
      onFocus?.()
      const interactive = event.target instanceof Element && !!event.target.closest(INTERACTIVE_TARGET)
      if (event.pointerType !== 'touch' || interactive) event.stopPropagation()
    },
    onPointerUp: (event: ReactPointerEvent) => {
      const interactive = event.target instanceof Element && !!event.target.closest(INTERACTIVE_TARGET)
      if (event.pointerType !== 'touch' || interactive) event.stopPropagation()
    },
    onDoubleClick: (event: ReactMouseEvent) => event.stopPropagation(),
  }
  const slotViews = ordered.map(({ slot, top }) => {
    const open = openId === slot.slot_id
    const shown = open && held ? held : slot
    const isEditorLinked = editorLinkedSlotId === slot.slot_id
    return (
      <div
        key={slot.slot_id} data-slot-id={slot.slot_id} data-editor-linked={isEditorLinked ? 'true' : undefined} ref={rowRef(slot.slot_id)}
        className={`edits-col__place${isEditorLinked ? ' edits-col__place--editor-linked' : ''}`} style={{ top }} {...own}
      >
        <SlotView
          projectName={projectName} slot={shown} renderedRevision={renderedRevision} optionsRevision={optionsRevision}
          open={open} navFocused={navFocusId === slot.slot_id} updates={open ? updates : 0}
          onToggle={() => toggle(slot)} onShowUpdates={showUpdates} onApplied={() => applied(slot.slot_id)}
          onFocus={focused => setHoverId(now => focused ? slot.slot_id : now === slot.slot_id ? null : now)}
        />
      </div>
    )
  })
  const showEmpty = !loadError && Boolean(slots && !slots.length)
  const errorBanner: ReactNode = loadError ? (
    <div ref={errorElRef} className="edits-col__empty edits-col__error-banner" role="alert" data-edits-error="true">
      <span className="edits-col__error">{loadError}</span>
      <button type="button" className="edits-col__use edits-col__retry" onClick={() => void refetch()}>Retry</button>
    </div>
  ) : null

  const layer = editor.getContainer().querySelector('.tl-html-layer.tl-shapes')
  if (!layer) return null
  return createPortal(
    <div
      className="edits-col edits-col--canvas"
      data-edits-column={column.id}
      data-column-active={active ? 'true' : 'false'}
      style={{
        left: position.x,
        top: position.yOffset,
        width,
        minHeight: Math.max(extent.height, 1),
        ...(active ? undefined : { display: 'none' }),
      }}
    >
      {errorBanner && <div className="edits-col__place edits-col__place--banner" style={{ top: extent.top }} {...own}>{errorBanner}</div>}
      {showEmpty && (
        <div className="edits-col__place" style={{ top: extent.top }} {...own}>
          <div className="edits-col__empty">Other versions of a passage show here once someone compares one, or a version you have open differs from the paper.</div>
        </div>
      )}
      {slotViews}
    </div>,
    layer,
  )
}
