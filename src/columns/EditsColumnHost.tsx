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
 * drawn in the canvas's own layer, so it pans and zooms with the paper; it is
 * this tab's alone and nothing of it is synced. Its handle carries the
 * column's width, so Lean and the margins keep clear of it. Under 640px wide it is a sheet
 * over the bottom of the screen instead.
 */
import MarkdownIt from 'markdown-it'
import { createPortal } from 'react-dom'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { createShapeId, type Editor } from 'tldraw'
import { inlineDiff, markNew } from '../../shared/compare-text.mjs'
import { STORE_HTTP } from '../activeConfig'
import { getDeviceId, getHumanId, isDeviceReady, subscribe, whenDeviceReady } from '../fleet/fleet-data.mjs'
import { ColumnHandle, RAIL_GAP } from '../hooks/columnHandle'
import { PAGE_HEIGHT, TARGET_WIDTH } from '../layoutConstants'
import type { SvgPage } from '../loaders/types'
import { printedTargets } from '../printedDiff'
import { listenToProjectEvents } from '../projectEvents'
import { renderMarkdownMathWith } from '../renderMarkdownMath'
import { createPageColumnHandleSurfaceRequest, pageColumnHandleShapeMeta } from '../wm/page-column-surface'
import { requestManagedSurface } from '../wm/managed-surfaces'
import { boxesOnCanvas, SlotHighlight, type CanvasRect, type CanvasTarget } from './editsHighlight'
import { isSimple, rankedBy, rankNotes, splitOptions, stackRows, updatesBetween } from './editsSlots'
import type { EditsColumnHostProps, PassageOption, PassageOptionsResponse, PassageSlot, SlotPlacement } from './types'
import './EditsColumnHost.css'

const SLOT_GAP = 10
const PHONE = '(max-width: 639px)'
const REFETCH_MS = 150
const OPEN_SLOT_EVENT = 'tlda:open-edits-slot'

let pendingOpenSlot: { projectName: string; slotId: string } | null = null

/** Ask an open (or mounting) Edits column for `projectName` to expand `slotId`. */
export function requestOpenEditsSlot(projectName: string, slotId: string) {
  pendingOpenSlot = { projectName, slotId }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OPEN_SLOT_EVENT, { detail: { projectName, slotId } }))
  }
}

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

/** Where the paper is on the canvas. */
function paperExtent(pages: readonly SvgPage[]) {
  if (!pages.length) return { top: 0, height: PAGE_HEIGHT }
  const top = Math.min(...pages.map(page => page.bounds.y)), bottom = Math.max(...pages.map(page => page.bounds.y + page.bounds.h))
  return { top, height: bottom - top }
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

type UseState = { busy?: boolean; error?: string | null; done?: boolean }

function useUseThis(projectName: string, slot: PassageSlot, onApplied: () => void) {
  const [states, setStates] = useState<Record<string, UseState>>({})
  const apply = useCallback(async (option: PassageOption) => {
    setStates(now => ({ ...now, [option.option_id]: { busy: true } }))
    try {
      const response = await fetch(api(projectName, '/passage'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: slot.file, passage: slot.anchor_source, next: option.source, slot_id: slot.slot_id, option_id: option.option_id }),
      })
      const body = await readJson<{ written?: boolean; error?: string }>(response, 'Putting this version in the paper')
      if (body.written === false) throw new Error(body.error || 'Nothing was written.')
      setStates(now => ({ ...now, [option.option_id]: { done: true } }))
      onApplied()
    } catch (error) {
      const status = (error as { status?: number }).status
      const message = error instanceof Error ? error.message : String(error)
      setStates(now => ({ ...now, [option.option_id]: { error: status === 409 ? message || 'This passage has changed since. Nothing was written.' : message } }))
    }
  }, [projectName, slot, onApplied])
  return { states, apply }
}

function UseButton({ option, state, onUse, label = 'Use this' }: { option: PassageOption; state: UseState | undefined; onUse: (option: PassageOption) => void; label?: string }) {
  return (
    <span className="edits-col__act">
      <button type="button" className="edits-col__use" disabled={state?.busy} onClick={() => onUse(option)}>{label}</button>
      {state?.done && <span className="edits-col__note">In the paper</span>}
      {state?.error && <span className="edits-col__error" role="alert">{state.error}</span>}
    </span>
  )
}

function OptionCard({ slot, option, live, state, onUse }: { slot: PassageSlot; option: PassageOption; live: PassageOption | null; state: UseState | undefined; onUse: (option: PassageOption) => void }) {
  const ranked = rankedBy(option), notes = rankNotes(option)
  const whyHtml = useMemo(() => (option.why ? inline(option.why) : ''), [option.why])
  return (
    <div className={option.superseded_by ? 'edits-col__option edits-col__option--superseded' : 'edits-col__option'} data-option-id={option.option_id}>
      <div className="edits-col__header">
        <span className="edits-col__label">{option.is_live ? 'In paper now' : option.label}</span>
        {option.superseded_by && <span className="edits-col__note">earlier draft</span>}
        {ranked && <span className="edits-col__ranked" title={notes || undefined}>{ranked}</span>}
        {!option.is_live && <UseButton option={option} state={state} onUse={onUse} />}
      </div>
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
      setState({ error: error instanceof Error ? error.message : String(error) })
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
  open: boolean
  updates: number
  onToggle: () => void
  onShowUpdates: () => void
  onApplied: () => void
  onFocus: (focused: boolean) => void
}

function SlotView({ projectName, slot, open, updates, onToggle, onShowUpdates, onApplied, onFocus }: SlotViewProps) {
  const { live, others, superseded } = splitOptions(slot)
  const { states, apply } = useUseThis(projectName, slot, onApplied)
  const [showEarlier, setShowEarlier] = useState(false)
  useEffect(() => { if (!open) setShowEarlier(false) }, [open])
  const events = { onPointerEnter: () => onFocus(true), onPointerLeave: () => onFocus(false) }

  if (!open && isSimple(slot)) {
    const other = others[0]
    return (
      <div className="edits-col__slot edits-col__slot--simple" {...events}>
        <div className="edits-col__row">
          <span className="edits-col__who">{other.label}</span>
          <MarkedText option={other} live={live} tone={other.kind === 'applied' ? 'new' : 'was'} />
          <UseButton option={other} state={states[other.option_id]} onUse={apply} label={`Use ${other.label}`} />
        </div>
      </div>
    )
  }
  if (!open) {
    const snippet = (live ?? slot.options[0])?.readable ?? slot.readable
    return (
      <div className="edits-col__slot edits-col__slot--closed" {...events}>
        <button type="button" className="edits-col__summary" onClick={onToggle} aria-expanded={false}>
          <span className="edits-col__snippet" dangerouslySetInnerHTML={{ __html: inline(snippet) }} />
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
    <div className="edits-col__slot edits-col__slot--open" {...events}>
      <button type="button" className="edits-col__close" onClick={onToggle} aria-expanded>
        {shown.length} options{slot.top_attribution ? ` · ${slot.top_attribution}` : ''}
      </button>
      {shown.map(option => <OptionCard key={option.option_id} slot={slot} option={option} live={live} state={states[option.option_id]} onUse={apply} />)}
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
            <OptionCard key={option.option_id} slot={slot} option={option} live={live} state={states[option.option_id]} onUse={apply} />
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

const usePhone = () => {
  const [phone, setPhone] = useState(() => typeof window !== 'undefined' && window.matchMedia(PHONE).matches)
  useEffect(() => {
    const query = window.matchMedia(PHONE), change = () => setPhone(query.matches)
    query.addEventListener('change', change)
    return () => query.removeEventListener('change', change)
  }, [])
  return phone
}

export function EditsColumnHost({ editor, projectName, document, column, openVersionRefs, wholeDocDiffVisible, onColumnDragPosition, onClose }: EditsColumnHostProps) {
  const pages = document.pages
  const width = column.width || TARGET_WIDTH
  const [position, setPosition] = useState({ x: column.x, yOffset: column.yOffset })
  const positionRef = useRef(position)
  positionRef.current = position
  useEffect(() => { setPosition({ x: column.x, yOffset: column.yOffset }) }, [column.x, column.yOffset])
  const widthRef = useRef(width)
  widthRef.current = width
  const dragRef = useRef(onColumnDragPosition)
  dragRef.current = onColumnDragPosition
  const owner = useOwner()
  const phone = usePhone()

  // The handle, before anything is fetched. Rail on the column's left, as the history column's.
  const handleRef = useRef<ColumnHandle | null>(null)
  useLayoutEffect(() => {
    if (!owner || phone) return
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
  }, [editor, projectName, column.id, owner, phone])
  useEffect(() => { handleRef.current?.moveTo(position.x - RAIL_GAP) }, [position.x])

  const extent = useMemo(() => paperExtent(pages), [pages])

  // What the server holds for this paper.
  const versions = openVersionRefs.join(',')
  const [slots, setSlots] = useState<PassageSlot[] | null>(null)
  const [placements, setPlacements] = useState<Record<string, SlotPlacement>>({})
  const [loadError, setLoadError] = useState<string | null>(null)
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
      setLoadError(null)
      if (!found.length) { setPlacements({}); return }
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
      if (mine === generation.current) setLoadError(error instanceof Error ? error.message : String(error))
    }
  }, [projectName, versions])
  useEffect(() => {
    void refetch()
    let timer: ReturnType<typeof setTimeout> | undefined
    const soon = () => { clearTimeout(timer); timer = setTimeout(() => void refetch(), REFETCH_MS) }
    const stop = listenToProjectEvents({
      onOpen: soon,
      onEvent: event => {
        if (event.name !== projectName) return
        // New options or votes; or a new build, which moves what is printed where.
        if (event.type === 'passage-options-changed' || event.type === 'doc-arrived') soon()
      },
    })
    return () => { clearTimeout(timer); stop() }
  }, [projectName, refetch])

  // An open place holds what it showed when opened until the reader asks for more.
  const [openId, setOpenId] = useState<string | null>(null)
  const [held, setHeld] = useState<PassageSlot | null>(null)
  const latestOpen = slots?.find(slot => slot.slot_id === openId)
  const updates = held ? updatesBetween(held, latestOpen) : 0
  const toggle = (slot: PassageSlot) => {
    if (openId === slot.slot_id) { setOpenId(null); setHeld(null) } else { setOpenId(slot.slot_id); setHeld(slot) }
  }
  const openRequestedSlot = useCallback((slotId: string) => {
    const match = slots?.find(slot => slot.slot_id === slotId)
    if (!match) return false
    setOpenId(match.slot_id)
    setHeld(match)
    if (pendingOpenSlot?.projectName === projectName && pendingOpenSlot.slotId === slotId) pendingOpenSlot = null
    return true
  }, [projectName, slots])
  useEffect(() => {
    if (pendingOpenSlot?.projectName === projectName) openRequestedSlot(pendingOpenSlot.slotId)
    const onRequest = (event: Event) => {
      const detail = (event as CustomEvent<{ projectName?: string; slotId?: string }>).detail
      if (detail?.projectName === projectName && detail.slotId) openRequestedSlot(detail.slotId)
    }
    window.addEventListener(OPEN_SLOT_EVENT, onRequest)
    return () => window.removeEventListener(OPEN_SLOT_EVENT, onRequest)
  }, [projectName, openRequestedSlot])
  const showUpdates = () => { if (latestOpen) setHeld(latestOpen); else { setOpenId(null); setHeld(null) } }
  // The reader's own Use this: wait until the server's accepted revision has
  // settled (not a transient stale read mid-commit) before updating the open
  // slot, so context sentences and live state stay intact.
  const awaitingOwn = useRef(false)
  const applied = useCallback(() => { awaitingOwn.current = true; void refetch() }, [refetch])
  useEffect(() => {
    if (!openId || !latestOpen) return
    if (awaitingOwn.current) {
      if (latestOpen.stale) {
        const retry = setTimeout(() => void refetch(), 400)
        return () => clearTimeout(retry)
      }
      awaitingOwn.current = false
      setHeld(latestOpen)
      return
    }
    if (held?.stale && !latestOpen.stale) setHeld(latestOpen)
  }, [slots, openId, latestOpen, held?.stale, refetch])

  // Rows level with the paper, each below the one before when they would meet.
  const targets = useMemo(() => canvasTargets(pages), [pages])
  const places = useMemo(() => {
    const result = new Map<string, { rects: CanvasRect[]; anchor: number }>()
    for (const slot of slots ?? []) {
      const place = placeSlot(editor, pages, targets, placements[slot.slot_id])
      if (place) result.set(slot.slot_id, place)
    }
    return result
  }, [editor, pages, targets, placements, slots])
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
  const ordered = useMemo(() => stackRows((slots ?? []).map(slot => ({ id: slot.slot_id, slot, anchor: places.get(slot.slot_id)?.anchor })), heights, SLOT_GAP, extent.top),
    [slots, places, heights, extent.top])

  // The exact span on the paper while a place is focused.
  const [hoverId, setHoverId] = useState<string | null>(null)
  const highlight = useMemo(() => new SlotHighlight(editor, column.id), [editor, column.id])
  const focusedId = openId ?? hoverId
  const focusedRects = focusedId ? places.get(focusedId)?.rects : undefined
  useEffect(() => {
    if (focusedRects?.length) highlight.show(focusedRects, wholeDocDiffVisible)
    else highlight.clear()
  }, [highlight, focusedRects, wholeDocDiffVisible])
  useEffect(() => () => highlight.clear(), [highlight])

  // Pointer presses in the column are the column's: not the start of a selection on the canvas.
  const own = {
    onPointerDown: (event: ReactPointerEvent) => event.stopPropagation(),
    onPointerUp: (event: ReactPointerEvent) => event.stopPropagation(),
    onDoubleClick: (event: ReactMouseEvent) => event.stopPropagation(),
  }
  const slotViews = (asSheet: boolean) => ordered.map(({ slot, top }) => {
    const open = openId === slot.slot_id
    const shown = open && held ? held : slot
    return (
      <div
        key={slot.slot_id} data-slot-id={slot.slot_id} ref={rowRef(slot.slot_id)}
        className="edits-col__place" style={asSheet ? undefined : { top }} {...own}
      >
        <SlotView
          projectName={projectName} slot={shown} open={open} updates={open ? updates : 0}
          onToggle={() => toggle(slot)} onShowUpdates={showUpdates} onApplied={applied}
          onFocus={focused => setHoverId(now => focused ? slot.slot_id : now === slot.slot_id ? null : now)}
        />
      </div>
    )
  })
  const quiet: ReactNode = loadError
    ? <div className="edits-col__empty edits-col__error">{loadError}</div>
    : slots && !slots.length
      ? <div className="edits-col__empty">Other versions of a passage show here once someone compares one, or a version you have open differs from the paper.</div>
      : null

  if (phone) {
    // Render directly inside .bottom-panels (not portaled out of its stacking
    // context) so .shadow-scrubber-container (z-index: 500) stays above the
    // sheet (z-index: 400) and mode/column controls remain reachable on phones.
    return (
      <div className="edits-col edits-col--sheet" data-edits-column={column.id} {...own}>
        <div className="edits-col__sheet-bar">
          <span>Edits</span>
          <button type="button" className="edits-col__use" onClick={onClose} aria-label="Close Edits">×</button>
        </div>
        <div className="edits-col__sheet-body">{quiet}{slotViews(true)}</div>
      </div>
    )
  }

  const layer = editor.getContainer().querySelector('.tl-html-layer.tl-shapes')
  if (!layer) return null
  return createPortal(
    <div className="edits-col edits-col--canvas" data-edits-column={column.id} style={{ left: position.x, top: position.yOffset, width, minHeight: Math.max(extent.height, 1) }}>
      {quiet && <div className="edits-col__place" style={{ top: extent.top }} {...own}>{quiet}</div>}
      {slotViews(false)}
    </div>,
    layer,
  )
}
