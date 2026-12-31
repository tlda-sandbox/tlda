/**
 * The Edits column: beside the paper, at its width, only the places somebody
 * has proposed or made an edit to, each level with where the paper prints it.
 *
 * A place is one row until opened. Open, it shows the edits, whose each is and
 * why, each between the unchanged sentences before and after it so both splices
 * can be read. The paper's own text isn't repeated: it is beside the column,
 * marked there (editsHighlight.ts), except on a phone, where the column covers
 * it. Old versions, and what an edit replaced, are folded into one line. `Use
 * this` puts an edit in the paper, and then the place says so, with Put back.
 *
 * One switch over the column (EditsMarks.tsx) says how a change is shown: the
 * new text with what is new marked, as Show diff does, or with what went
 * crossed out in it too.
 *
 * The edits show first and old versions join their folded line after, since
 * they take longer to read. Nothing already showing moves for them, and an open
 * place holds still: what else arrives waits behind a quiet button
 * (docs/ui-stillness.md).
 *
 * The column has the handle every side-by-side column has, made with it and
 * before anything is fetched (docs/side-by-side-columns.md). The column is
 * drawn in the canvas's own layer, so it pans and zooms with the paper at every
 * viewport size; it is this tab's alone and nothing of it is synced. Its handle
 * carries the column's width, so Lean and the margins keep clear of it.
 */
import MarkdownIt from 'markdown-it'
import { createPortal } from 'react-dom'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { createShapeId, useValue, type Editor, type TLShapeId } from 'tldraw'
import { CUT_HERE, highlightNew, inlineDiff, plainType, TYPE } from '../../shared/compare-text.mjs'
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
import { ribbonForTyping } from '../ribbonInteraction'
import { approvedAfter, replacing, type Known } from '../typedApproval'
import { boxesOnCanvas, SlotHighlight, type CanvasRect, type CanvasTarget } from './editsHighlight'
import { htmlPageLayoutSignature, isHtmlEditsDocument, locateHtmlSlotsOnCanvas, primaryHtmlPageShapes } from './editsHtmlPlacement'
import { draftGuardMessage, evaluateAppliedRenderReceipt, isAppliedSlot, isLeftSlot, isPendingSlot, editsAndOlder, isSimple, nextEditsSlotIndex, rankedBy, rankNotes, replacedBy, selectEditsNavSlots, stackRows, updatesBetween, withVersions } from './editsSlots'
import { useEditsMarks } from './EditsMarks'
import { publishEditsSummaryFromSlots, refreshEditsSummary } from './editsSummaryStore'
import { clearPendingEditsSlot, OPEN_EDITS_SLOT_EVENT, peekPendingEditsSlot, requestOpenEditsSlot } from './openEditsSlot'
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
import { AwayMarker } from './AwayMarker'

export { requestOpenEditsSlot }

const SLOT_GAP = 10
const REFETCH_MS = 150
const INTERACTIVE_TARGET = 'button, input, textarea, select, a, label'

// Agents write the reasons and proposals shown here: no HTML of theirs is rendered.
const md = new MarkdownIt({ html: false, breaks: false, linkify: false })

const PRINTED: Record<string, string> = { [TYPE.boldOn]: '<b>', [TYPE.boldOff]: '</b>', [TYPE.italicOn]: '<i>', [TYPE.italicOff]: '</i>' }
const printedType = (html: string) => html.replace(/[\uE001-\uE004]/g, mark => PRINTED[mark])

/** Readable text as inline HTML: KaTeX with the paper's macros, a paragraph break kept as a break. */
function inline(text: string): string {
  if (!text.trim()) return ''
  return printedType(renderMarkdownMathWith(text, false, md).trim()
    .replace(/^<p>/, '').replace(/<\/p>$/, '').replace(/<\/p>\s*<p>/g, '<br><br>'))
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

/** The text of a version, marked against the paper the way the reader chose. */
function MarkedText({ option, live, tone }: { option: PassageOption; live: PassageOption | null; tone: 'was' | 'new' }) {
  const marks = useEditsMarks()
  const html = useMemo(() => {
    const against = live && option !== live && live.readable.trim() ? live.readable : null
    // Crossing out a rewrite leaves nothing readable, so that is highlighted too.
    const marked = against && ((marks === 'cross-out' && inlineDiff(against, option.readable)) || highlightNew(against, option.readable))
    return inline(marked || option.readable).replaceAll(CUT_HERE, '<span class="edits-col__cut">Words cut here</span>')
  }, [option, live, marks])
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
  madeOnRevision: string | null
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
  const renderedRef = useRef(renderedRevision)
  renderedRef.current = renderedRevision

  const liveSource = slot.options.find(o => o.is_live)?.source?.trim() ?? ''
  useEffect(() => {
    const cur = appliedRef.current
    if (!cur) return
    if (!cur.settled) {
      const verdict = evaluateAppliedRenderReceipt({
        submittedRevision: cur.submittedRevision,
        renderedRevision,
        renderedRevisionAtApply: cur.renderedRevisionAtApply,
        madeOnRevision: cur.madeOnRevision,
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

  /** Puts the option in the paper. Answers the version that saved it, or null when nothing was. */
  const apply = useCallback(async (option: PassageOption): Promise<string | null> => {
    const openDraft = openEditorDraftForFile(projectName, slot.file)
    if (openDraft) {
      setApplied(null)
      setStates(now => ({ ...now, [option.option_id]: { error: draftGuardMessage(slot.file, openDraft) } }))
      return null
    }
    setApplied(null)
    setStates(now => ({ ...now, [option.option_id]: { busy: true } }))
    try {
      const put = () => fetch(api(projectName, '/passage'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: slot.file, passage: option.passage ?? slot.anchor_source, next: option.source, slot_id: slot.slot_id, option_id: option.option_id }),
      })
      let response = await put()
      // An edit before this one is still building and nothing is written yet.
      while (response.status === 409 && (await response.clone().json().catch(() => null))?.status === 'busy') response = await put()
      const body = await readJson<{ written?: boolean; revision?: string | null; made_on?: string; status?: string; error?: string }>(response, 'Putting this version in the paper')
      if (body.written === false) throw new Error(body.error || 'Nothing was written.')
      const submittedRevision = typeof body.revision === 'string' && body.revision.trim() ? body.revision.trim() : null
      setApplied({
        optionId: option.option_id,
        source: option.source,
        submittedRevision,
        renderedRevisionAtApply: renderedRef.current,
        madeOnRevision: body.made_on ?? null,
        reverted: option.kind === 'previous',
        settled: false,
      })
      setStates(now => ({ ...now, [option.option_id]: { building: true } }))
      refreshEditsSummary(projectName)
      onApplied()
      return submittedRevision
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
      return null
    }
  }, [projectName, slot, onApplied])
  return { states, applied, apply }
}

/** Where the passage an edit replaces is in its file, if every sentence it is part of is approved. */
function approvedPlace(known: Known, passage: string): { from: number; to: number } | null {
  const from = known.text.indexOf(passage.trim())
  if (from < 0 || known.text.indexOf(passage.trim(), from + 1) >= 0) return null
  const to = from + passage.trim().length
  const on = known.sentences.filter(([a, b]) => a < to && b > from)
  return on.length && on.every(([, , approved]) => approved) ? { from, to } : null
}

/**
 * Approving an edit that has been used. It can be where the text it replaced
 * was approved. What the reader approves is the version that using it saved,
 * so a press that comes before the save is done waits for it.
 */
function useApprove(projectName: string, slot: PassageSlot, open: boolean, optionsRevision: string | null) {
  const ribbon = useMemo(() => ribbonForTyping(projectName, slot.file), [projectName, slot.file])
  // As it was before the edit was used, which is what says whether it was approved.
  const before = useRef<{ known: Known; passage: string } | null>(null)
  const saving = useRef<Promise<string | null> | null>(null)
  const [can, setCan] = useState(false)
  const [approved, setApproved] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const passage = slot.anchor_source
  useEffect(() => {
    if (!open) { before.current = null; saving.current = null; setCan(false); setApproved(null); setError(null); return }
    if (saving.current || !optionsRevision || slot.stale) return
    let current = true
    ribbon.read(optionsRevision).then(known => {
      if (!current || saving.current) return
      before.current = known && approvedPlace(known, passage) ? { known, passage } : null
      setCan(!!before.current)
    }, () => { if (current && !saving.current) { before.current = null; setCan(false) } })
    return () => { current = false }
  }, [open, optionsRevision, passage, ribbon, slot.stale])
  const used = (saved: Promise<string | null>) => { saving.current = saved; setApproved(null); setError(null) }
  const putBack = (option: PassageOption) => {
    for (const { option_id } of slot.options) ribbon.takeOff(`${slot.slot_id}/${option_id}`)
    ribbon.takeOff(`${slot.slot_id}/${option.option_id}`)
    if (approved) ribbon.takeOff(`${slot.slot_id}/${approved}`)
    before.current = null; saving.current = null
    setCan(false); setApproved(null); setError(null)
  }
  const approve = async (option: PassageOption) => {
    const was = before.current, place = was && approvedPlace(was.known, was.passage)
    if (!was || !place || !saving.current || approved) return
    setApproved(option.option_id); setError(null)
    try {
      const revision = await saving.current
      // It wasn't saved, and the edit says so itself.
      if (!revision) { setApproved(null); return }
      const now = await ribbon.read(revision)
      const steps = now && replacing(was.known.text, place, option.source.trim(), now.text)
      const sentences = now && steps ? approvedAfter(was.known, now, steps) : []
      if (!sentences.length) throw new Error('Not approved — the paper changed here while this was being saved.')
      ribbon.approve(revision, sentences, `${slot.slot_id}/${option.option_id}`)
    } catch (failure) {
      setApproved(null)
      setError(reportUiError({ surface: 'edits', action: 'approve-passage', error: failure, context: { project: projectName, file: slot.file, slotId: slot.slot_id, optionId: option.option_id } }))
    }
  }
  return { can, approved, error, used, putBack, approve }
}

/** The one spot that uses an edit and then approves it. It is as wide as the wider word whatever it holds, so nothing beside it moves. */
function UseSpot({ option, isIn, canApprove, onUse, onApprove }: { option: PassageOption; isIn: boolean; canApprove: boolean; onUse: (option: PassageOption) => void; onApprove?: (option: PassageOption) => void }) {
  const says = !isIn ? 'Use this' : canApprove ? 'Approve' : null
  return (
    <span className="edits-col__spot">
      {['Use this', 'Approve'].map(word => <span key={word} className="edits-col__use edits-col__spot-room" aria-hidden="true">{word}</span>)}
      {says && <button type="button" className="edits-col__use" onClick={() => isIn ? onApprove?.(option) : onUse(option)}>{says}</button>}
    </span>
  )
}

function PutBack({ option, state, onUse }: { option: PassageOption; state: UseState | undefined; onUse: (option: PassageOption) => void }) {
  const saving = Boolean(state?.busy || state?.building)
  return <button type="button" className="edits-col__use edits-col__use--revert edits-col__put-back" aria-disabled={saving} aria-busy={saving || undefined} onClick={() => { if (!saving) onUse(option) }}>Put back</button>
}

function OptionCard({ slot, option, live, state, left = false, onUse, onLeave, isIn = false, approval, room }: {
  slot: PassageSlot
  option: PassageOption
  live: PassageOption | null
  state: UseState | undefined
  left?: boolean
  onUse: (option: PassageOption) => void
  onLeave?: (option: PassageOption, left: boolean) => void
  /** Used here just now: its words are the paper's, or are on their way there. */
  isIn?: boolean
  approval?: ReturnType<typeof useApprove>
  /** How high its text was before it was used, which it keeps. */
  room?: { current: number }
}) {
  const ranked = rankedBy(option), notes = rankNotes(option)
  const whyHtml = useMemo(() => (option.why ? inline(option.why) : ''), [option.why])
  const text = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (room && !isIn && text.current) room.current = parseFloat(getComputedStyle(text.current).height) })
  return (
    <div className={`edits-col__option${option.superseded_by ? ' edits-col__option--superseded' : ''}${isIn ? ' edits-col__option--in' : ''}`} data-option-id={option.option_id}>
      <div className="edits-col__header">
        <span className="edits-col__label">{option.is_live ? 'In the paper now' : option.kind === 'previous' ? 'Before that edit' : option.label}</span>
        {option.kind === 'previous' && !option.is_live ? <PutBack option={option} state={state} onUse={onUse} /> : !option.is_live && <UseSpot option={option} isIn={isIn} canApprove={!!approval?.can && !approval.approved} onUse={onUse} onApprove={approval?.approve} />}
        {(onLeave || isIn) && <span className="edits-col__spot" style={isIn ? { visibility: 'hidden' } : undefined}>
          {['Leave it', 'Bring back'].map(word => <span key={word} className="edits-col__use edits-col__spot-room" aria-hidden="true">{word}</span>)}
          <button type="button" className="edits-col__use edits-col__use--revert" onClick={() => onLeave?.(option, !left)}>{left ? 'Bring back' : 'Leave it'}</button>
        </span>}
        {option.superseded_by && <span className="edits-col__note">earlier draft</span>}
        {ranked && <span className="edits-col__ranked" title={notes || undefined}>{ranked}</span>}
        <span className="edits-col__why" dangerouslySetInnerHTML={{ __html: whyHtml }} />
      </div>
      {(state?.error || (isIn && approval?.error)) && <div className="edits-col__error edits-col__action-error" role="alert">{state?.error || approval?.error}</div>}
      <div ref={text} style={isIn && room?.current ? { minHeight: room.current } : undefined}><Splice slot={slot} option={option} live={isIn ? null : live} /></div>
    </div>
  )
}

/** The way back from an edit that is in the paper. That it is there says the edit is in. */
function InPaper({ slot, applied, states, onUse, quiet = false, keep = false }: { slot: PassageSlot; applied: { reverted: boolean } | null; states: Record<string, UseState>; onUse: (option: PassageOption) => void; quiet?: boolean; keep?: boolean }) {
  const previous = replacedBy(slot)
  const isIn = applied ? !applied.reverted : isAppliedSlot(slot) || slot.live_is_applied === true
  // Open, its place is kept, so that nothing gives way when it appears.
  if (!isIn || !previous) return keep ? <span className="edits-col__in-paper edits-col__spot-room" aria-hidden="true"><span className="edits-col__use">Put back</span></span> : null
  const state = states[previous.option_id]
  return (
    <span className={`edits-col__in-paper${quiet ? ' edits-col__in-paper--quiet' : ''}`}>
      {state?.error && <span className="edits-col__error" role="alert">{state.error}</span>}
      <PutBack option={previous} state={state} onUse={onUse} />
    </span>
  )
}

function Critique({ projectName, slot, several }: { projectName: string; slot: PassageSlot; several: boolean }) {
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
        type="text" value={message} placeholder={several ? 'None of these: say what’s wrong' : 'Say what’s wrong'} aria-label="Say what’s wrong"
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
  /** Old versions of the passage, as they arrive. */
  versions: PassageOption[]
  /** The column is over the paper, so the paper's text can't be read beside it. */
  coversPaper: boolean
  renderedRevision: string | null
  optionsRevision: string | null
  open: boolean
  navFocused: boolean
  updates: number
  onToggle: () => void
  onShowUpdates: () => void
  onApplied: () => void
  onFocus: (focused: boolean) => void
  /** An edit was used here, or put back. */
  onUsed: (used: boolean) => void
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

function SlotView({ projectName, slot, versions, coversPaper, renderedRevision, optionsRevision, open, navFocused, updates, onToggle, onShowUpdates, onApplied, onFocus, onUsed }: SlotViewProps) {
  const { live, edits, left, superseded } = editsAndOlder(slot)
  // The open place holds still, and its old versions are folded: they can join it.
  const older = [...editsAndOlder(slot).older.filter(option => option.kind !== 'version'), ...versions]
  const { states, applied, apply } = useUseThis(projectName, slot, renderedRevision, optionsRevision, onApplied)
  const approval = useApprove(projectName, slot, open, optionsRevision)
  const room = useRef(0)
  const [showOlder, setShowOlder] = useState(false)
  // What was used or left here stays as it was until the reader goes on.
  const [decided, setDecided] = useState<PassageOption | null>(null)
  useEffect(() => {
    if (!open) { setShowOlder(false); setDecided(null) }
  }, [open])
  const [leaveError, setLeaveError] = useState<string | null>(null)
  const leave = async (option: PassageOption, leaving: boolean) => {
    setLeaveError(null)
    try {
      await readJson(await fetch(api(projectName, `/passage-options/${encodeURIComponent(slot.slot_id)}/leave`), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ option_id: option.option_id, left: leaving }),
      }), leaving ? 'Leaving it' : 'Bringing it back')
      setDecided(leaving ? option : null)
      onApplied()
    } catch (error) {
      setLeaveError(reportUiError({ surface: 'edits', action: 'leave-edit', error, context: { project: projectName, file: slot.file, slotId: slot.slot_id } }))
    }
  }
  const settled = applied?.settled ? { reverted: applied.reverted } : null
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
    const back = option.kind === 'previous'
    setDecided(back ? null : option)
    onUsed(!back)
    const saved = apply(option)
    if (back) approval.putBack(option)
    else approval.used(saved)
  }, [projectName, slot.file, apply, approval, onUsed])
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
    'data-slot-state': slot.stale ? 'stale' : pending ? 'pending' : durableApplied ? 'applied' : 'other',
    onPointerEnter: () => onFocus(true), onPointerLeave: () => onFocus(false),
    onPointerDown: onBodyPointerDown, onPointerUp: onBodyPointerUp, onClick: onBodyClick,
  }
  // Approved, or with nothing there to approve, Put back is all that is left and is quiet too.
  const inPaper = !slot.stale && <InPaper slot={slot} applied={settled} states={states} onUse={guardedApply} quiet={!decided || !approval.can || !!approval.approved} keep={open} />
  const blocked = draftBlockError && <div className="edits-col__error edits-col__draft-guard" role="alert">{draftBlockError}</div>

  if (!open) {
    const snippet = (edits[0] ?? live ?? slot.options[0])?.readable ?? slot.readable
    return (
      <div className={`edits-col__slot edits-col__slot--closed${statusClass}${navFocused ? ' edits-col__slot--focused' : ''}`} {...events}>
        {blocked}
        <div className="edits-col__line">
          <button type="button" className="edits-col__summary" {...explicitButtonEvents} aria-expanded={false}>
            {edits.length > 0 && <span className="edits-col__pill">{count(edits.length, 'edit')}</span>}
            <span className="edits-col__snippet" dangerouslySetInnerHTML={{ __html: inline(snippet) }} />
            {slot.top_attribution && <span className="edits-col__ranked">{slot.top_attribution}</span>}
          </button>
          {inPaper}
        </div>
      </div>
    )
  }
  const card = (option: PassageOption) => <OptionCard key={option.option_id} slot={slot} option={option} live={live} state={states[option.option_id]} onUse={guardedApply} />
  const state = decided ? states[decided.option_id] : undefined
  // Used, not left: from the press on, unless it couldn't be saved.
  const isIn = !!decided && !left.some(option => option.option_id === decided.option_id) && !state?.error
  const done = isIn && !edits.some(option => option.option_id !== decided.option_id)
  const edit = (option: PassageOption) => <OptionCard key={option.option_id} slot={slot} option={option} live={live} state={states[option.option_id]} left={left.includes(option)} onUse={guardedApply} onLeave={slot.stale ? undefined : leave}
    isIn={isIn && option.option_id === decided.option_id} approval={approval} room={room} />
  // Used, it is the paper's own text now, still marked against what it replaced.
  const used = isIn && ![...edits, ...left].some(option => option.option_id === decided.option_id)
  // Alone in the place, what was left is what it was opened for.
  const leftOnly = !edits.length && left.length > 0
  const names = [...(leftOnly ? [] : left.map(option => `${option.label}, left as is`)), ...older.filter(option => !used || option !== replacedBy(slot)).map(option => option.kind === 'previous' ? 'before that edit' : option.label), ...(superseded.length ? [count(superseded.length, 'earlier draft')] : [])]
  return (
    <div className={`edits-col__slot edits-col__slot--open${statusClass}${done ? ' edits-col__slot--in' : ''}`} {...events}>
      <div className="edits-col__line">
        <button type="button" className="edits-col__close" {...explicitButtonEvents} aria-expanded>
          {edits.length || used ? count(edits.length + (used ? 1 : 0), 'edit') : leftOnly ? 'Left as is' : 'No edits waiting'}{slot.top_attribution ? ` · ${slot.top_attribution}` : ''}{slot.stale ? ' · the paper has changed here since' : ''}
        </button>
        {names.length > 0 && (
          <button type="button" className="edits-col__earlier-toggle" aria-expanded={showOlder} onClick={() => setShowOlder(shown => !shown)}>
            {showOlder ? 'Hide' : 'Also'}: {names.join(', ')}
          </button>
        )}
        {inPaper}
      </div>
      {blocked}
      {leaveError && <div className="edits-col__error edits-col__action-error" role="alert">{leaveError}</div>}
      {coversPaper && live && card(live)}
      {(leftOnly && !used ? left : edits).map(edit)}
      {used && <OptionCard key={decided.option_id} slot={slot} option={{ ...decided, is_live: false }} live={null} state={state} onUse={guardedApply} onLeave={slot.stale ? undefined : leave} isIn approval={approval} room={room} />}
      {showOlder && !leftOnly && left.map(edit)}
      {showOlder && [...older, ...superseded].map(card)}
      {(edits.length > 0 || used) && <div style={done ? { visibility: 'hidden' } : undefined}><Critique projectName={projectName} slot={slot} several={edits.length > 1} /></div>}
      {updates > 0 && !(isIn && (state?.busy || state?.building)) && <button type="button" className="edits-col__updates" onClick={onShowUpdates}>+{updates} new {updates === 1 ? 'update' : 'updates'} — Show</button>}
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
  // Rows wait until it is known where they go, rather than starting at the top and moving.
  const [located, setLocated] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [htmlLocateTick, setHtmlLocateTick] = useState(0)
  const generation = useRef(0)
  const refetch = useCallback(async () => {
    const mine = ++generation.current
    try {
      const read = async (params: Record<string, string>) =>
        readJson<PassageOptionsResponse>(await fetch(api(projectName, `/passage-options?${new URLSearchParams({ includeSuperseded: '1', type: '1', ...params })}`)), 'Reading the edits')
      const options = await read({ versions })
      if (mine !== generation.current) return
      const found = Array.isArray(options?.slots) ? options.slots : []
      setSlots(before => withVersions(found, before ?? []))
      setOptionsRevision(typeof options?.revision === 'string' && options.revision.trim() ? options.revision.trim() : null)
      publishEditsSummaryFromSlots(projectName, options?.revision ?? null, found)
      setLoadError(null)
      if (!found.length) { setPlacements({}); setLocated(true); return }
      // The tagged versions are named by another machine and read one by one.
      if (!versions) {
        void read({}).then(full => {
          if (mine === generation.current && full?.revision === options.revision) setSlots(now => now && withVersions(now, full.slots ?? []))
        }, error => { reportUiError({ surface: 'edits', action: 'load-versions', error, context: { project: projectName } }) })
      }
      // HTML / Quarto / Markdown documents locate slots directly from rendered
      // iframe `data-source-line` / `line-N` anchors — never hit TeX-only
      // `POST /history/passage-boxes`, which returns HTTP 409 without TeX targets.
      if (htmlDoc) {
        setPlacements({})
        setHtmlLocateTick(t => t + 1)
        setLocated(true)
        return
      }
      const located = await readJson<{ slots: Record<string, SlotPlacement> }>(await fetch(api(projectName, '/history/passage-boxes'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slots: found.map(({ slot_id, file, line, readable, target }) => ({ slot_id, file, line, readable: plainType(readable), ...(target ? { target } : {}) })) }),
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
            const known = prior && prior.error === undefined ? prior : undefined
            // Between a Use this and its save the words are looked for without their
            // line, and can be found where they are also printed.
            next[slot.slot_id] = fresh && fresh.error === undefined && !(slot.stale && known) ? fresh : known ?? fresh
          }
          return next
        })
        setLocated(true)
      }
    } catch (error) {
      if (mine === generation.current) {
        setLocated(true)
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
  // Edits made to words that have changed since have no place on the page: they
  // are one line under the rest.
  const [showStale, setShowStale] = useState(false)
  const [showLeft, setShowLeft] = useState(false)
  const fresh = useMemo(() => (slots ?? []).filter(slot => (!slot.stale && !isLeftSlot(slot)) || slot.slot_id === openId), [slots, openId])
  const leftSlots = useMemo(() => (slots ?? []).filter(slot => isLeftSlot(slot) && slot.slot_id !== openId), [slots, openId])
  const staleSlots = useMemo(() => (slots ?? []).filter(slot => slot.stale && slot.slot_id !== openId), [slots, openId])
  const ordered = useMemo(() => stackRows((located ? fresh : []).map(slot => ({ id: slot.slot_id, slot, anchor: places.get(slot.slot_id)?.anchor })), heights, SLOT_GAP, slotStartTop),
    [located, fresh, places, heights, slotStartTop])

  // Clear stale navigation focus if its slot disappears after a rebuild/edit.
  useEffect(() => {
    if (navFocusId && !ordered.some(row => row.slot.slot_id === navFocusId)) {
      setNavFocusId(null)
    }
  }, [ordered, navFocusId])

  // A row's place depends on the heights above it, so none shows until all are known.
  const measured = ordered.every(row => heights[row.slot.slot_id] !== undefined)
  const [settled, setSettled] = useState(false)
  if (located && measured && !settled) setSettled(true)

  // Level with the reader, for what is said while there is nothing to be level with.
  const wordsInView = !settled || !fresh.length
  const inView = useValue('edits-in-view', () => {
    if (!wordsInView) return 0
    const view = editor.getViewportPageBounds()
    return Math.round(view.y + view.h * 0.3 - position.yOffset)
  }, [editor, wordsInView, position.yOffset])
  // On a phone the column is over the paper, not beside it.
  const coversPaper = useValue('edits-covers-paper', () => editor.getViewportScreenBounds().w < 640, [editor])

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

  /** Opens a place and brings it, and the paper with it, level with the reader. */
  const goToRow = useCallback((target: (typeof navRows)[number]) => {
    const slot = target.slot, vp = editor.getViewportPageBounds()
    const colTop = positionRef.current.yOffset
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
    // Across, the view stays where it is when the column is already in it.
    const seen = Math.min(vp.maxX, left + colWidth) - Math.max(vp.x, left)
    const targetX = seen > colWidth * 0.8 ? vp.center.x : vp.w > colWidth * 1.5 ? left - RAIL_GAP : left + colWidth / 2
    recordPlaceDeparture(editor)
    beginJump(editor).centerOnPoint({ x: targetX, y: targetY })
    void navigateEditorFromColumn(
      { surface: 'side-column', projectName, file: slot.file, line: slot.line },
      { explicit: false },
    )
  }, [editor, projectName])

  const stepToSlot = useCallback((delta: -1 | 0 | 1) => {
    const list = navRowsRef.current
    if (!list.length) return
    const vp = editor.getViewportPageBounds()
    const colTop = positionRef.current.yOffset
    const tops = list.map(row => colTop + row.top)
    const targetIdx = nextEditsSlotIndex(tops, currentNavIndexRef.current, delta, vp.y + vp.h / 2)
    if (targetIdx === null) return
    if (list[targetIdx]) goToRow(list[targetIdx])
  }, [editor, goToRow])

  // Which way the edits are that aren't on the screen, as the paper itself says it (DocumentEdgeButton.tsx).
  const away = useValue('edits-away', () => {
    if (!active || !settled) return null
    const view = editor.getViewportPageBounds(), zoom = editor.getZoomLevel(), screen = editor.getViewportScreenBounds()
    const left = Math.max(view.x, position.x), right = Math.min(view.maxX, position.x + width)
    if ((right - left) * zoom < 120) return null
    const top = view.y + 48 / zoom, bottom = view.maxY - 56 / zoom
    const on = (row: (typeof navRows)[number]) => position.yOffset + row.top
    const above = navRows.filter(row => on(row) + (heights[row.slot.slot_id] ?? 0) < top), below = navRows.filter(row => on(row) > bottom)
    return { x: Math.round(screen.x + ((left + right) / 2 - view.x) * zoom), above, below }
  }, [editor, active, settled, navRows, heights, position, width])
  const marker = (way: 'above' | 'below') => {
    const rows = away?.[way]
    if (!away || !rows?.length) return null
    const nearest = way === 'above' ? rows[rows.length - 1] : rows[0]
    const edits = rows.reduce((sum, row) => sum + Math.max(1, editsAndOlder(row.slot).edits.length), 0)
    return (
      <AwayMarker way={way} x={away.x} onClick={() => goToRow(nearest)}>{count(edits, 'edit')} {way}</AwayMarker>
    )
  }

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
  // Used, it no longer waits for anybody, so the paper stops pointing at it.
  const [usedId, setUsedId] = useState<string | null>(null)
  const focusedRects = focusedId && !(focusedId === usedId && focusedId === openId) ? places.get(focusedId)?.rects : undefined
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
  const slotView = (slot: PassageSlot) => {
    const open = openId === slot.slot_id
    const shown = open && held ? held : slot
    return (
        <SlotView
          projectName={projectName} slot={shown} versions={slot.options.filter(option => option.kind === 'version')} coversPaper={coversPaper} renderedRevision={renderedRevision} optionsRevision={optionsRevision}
          open={open} navFocused={navFocusId === slot.slot_id} updates={open ? updates : 0}
          onToggle={() => toggle(slot)} onShowUpdates={showUpdates} onApplied={() => applied(slot.slot_id)}
          onFocus={focused => setHoverId(now => focused ? slot.slot_id : now === slot.slot_id ? null : now)}
          onUsed={used => setUsedId(used ? slot.slot_id : null)}
        />
    )
  }
  const slotViews = ordered.map(({ slot, top }) => (
    <div
      key={slot.slot_id} data-slot-id={slot.slot_id} data-editor-linked={editorLinkedSlotId === slot.slot_id ? 'true' : undefined} ref={rowRef(slot.slot_id)}
      className={`edits-col__place${editorLinkedSlotId === slot.slot_id ? ' edits-col__place--editor-linked' : ''}`} style={{ top, visibility: settled ? undefined : 'hidden' }} {...own}
    >{slotView(slot)}</div>
  ))
  const lastRow = ordered.at(-1)
  const showStaleLine = settled && staleSlots.length + leftSlots.length > 0
  const hint = loadError ? null
    : !settled ? 'Looking for edits…'
      : slots && !fresh.length ? (staleSlots.length + leftSlots.length ? 'No current edits' : 'No edits in this paper')
        : null
  const errorBanner: ReactNode = loadError ? (
    <div ref={errorElRef} className="edits-col__empty edits-col__error-banner" role="alert" data-edits-error="true">
      <span className="edits-col__error">{loadError}</span>
      <button type="button" className="edits-col__use edits-col__retry" onClick={() => void refetch()}>Retry</button>
    </div>
  ) : null

  const layer = editor.getContainer().querySelector('.tl-html-layer.tl-shapes')
  if (!layer) return null
  return <>{marker('above')}{marker('below')}{createPortal(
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
      {hint && (
        <div className="edits-col__place" style={{ top: inView }} {...own}>
          <div className="edits-col__empty" role="status">{hint}</div>
        </div>
      )}
      {slotViews}
      {showStaleLine && (
        <div className="edits-col__place" style={{ top: lastRow ? lastRow.top + (heights[lastRow.slot.slot_id] ?? 24) + SLOT_GAP * 3 : inView + 26 }} {...own}>
          {leftSlots.length > 0 && <div className="edits-col__slot">
            <button type="button" className="edits-col__earlier-toggle" aria-expanded={showLeft} onClick={() => setShowLeft(shown => !shown)}>{leftSlots.length} left as is</button>
          </div>}
          {showLeft && leftSlots.map(slot => <div key={slot.slot_id} data-slot-id={slot.slot_id}>{slotView(slot)}</div>)}
          {staleSlots.length > 0 && <div className="edits-col__slot">
            <button type="button" className="edits-col__earlier-toggle" aria-expanded={showStale} onClick={() => setShowStale(shown => !shown)}>
              {count(staleSlots.length, 'older edit')} no longer {staleSlots.length === 1 ? 'matches' : 'match'} the paper
            </button>
          </div>}
          {showStale && staleSlots.map(slot => <div key={slot.slot_id} data-slot-id={slot.slot_id}>{slotView(slot)}</div>)}
        </div>
      )}
    </div>,
    layer,
  )}</>
}
