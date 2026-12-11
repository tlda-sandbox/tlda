import type { Editor, TLShape, TLShapeId } from 'tldraw'
import { paperLeanAnchor } from '../shared/paper-lean-anchor.mjs'
import { describeHtmlIframeLayout, htmlIframeElements, whenHtmlIframeLoaded } from './htmlIframeRegistry'
import { ANCHOR_RESOLVE_TIMEOUT_MS } from './html-page-navigation-helpers'
import { getPaperLeanPlacement, getPaperLeanSections, revealPaperLeanForEditor } from './paperLeanVisibility'
import type { SvgPage } from './loaders/types'
import type { LeanCheck, ReadingEntry } from './leanReading'
import { isLeanVerificationDocView } from './shapes/docViewTarget'
import { ANNOTATION_VIEWER_CLOSED_EVENT } from './wm/annotation-viewer-surface'
import { getNavigateToAnchor } from './stores/anchorIndex'
import { PDF_HEIGHT } from './layoutConstants'

export const PAPER_LEAN_URL_RE = /-paper-lean\//
/** How much of a Paper ⇄ Lean section a reader needs in view to read it. */
const PAPER_LEAN_READ_WIDTH = 600

const CHECK_PRIORITY: Record<LeanCheck['status'], number> = {
  checked: 5,
  partial: 4,
  stale: 3,
  'check-failed': 2,
  'not-checked': 1,
}

export const CHECK_BADGE: Partial<Record<LeanCheck['status'], string>> = {
  checked: '✓',
  partial: '◐',
  stale: '↻',
  'check-failed': '✗',
}

export interface CollapsedLeanLink {
  label: string
  entry: ReadingEntry
  blockIndex: number
  point: { x: number; y: number }
  checkStatus: LeanCheck['status'] | null
  count: number
}

/**
 * When a paper has the readable Paper ⇄ Lean column beside it, collapse all
 * per-block Lean entries for the same label on a page into one clean margin
 * link that jumps into that label's entry in the column.
 */
export function collapsePaperLeanLinks(
  entries: ReadingEntry[],
  points: ({ x: number; y: number } | null)[],
): CollapsedLeanLink[] {
  const byLabel = new Map<string, Array<{ entry: ReadingEntry; index: number; point: { x: number; y: number } | null }>>()
  entries.forEach((entry, index) => {
    const group = byLabel.get(entry.label) ?? []
    group.push({ entry, index, point: points[index] ?? null })
    byLabel.set(entry.label, group)
  })
  const collapsed: CollapsedLeanLink[] = []
  for (const [label, group] of byLabel) {
    // Prefer whole-claim (no part) and higher-priority check status as the primary entry.
    const sorted = [...group].sort((a, b) => {
      const aWhole = a.entry.part ? 0 : 1
      const bWhole = b.entry.part ? 0 : 1
      if (aWhole !== bWhole) return bWhole - aWhole
      const aPrio = a.entry.check ? CHECK_PRIORITY[a.entry.check.status] ?? 0 : 0
      const bPrio = b.entry.check ? CHECK_PRIORITY[b.entry.check.status] ?? 0 : 0
      if (aPrio !== bPrio) return bPrio - aPrio
      return a.index - b.index
    })
    const primary = sorted[0]
    // Pick an in-page anchor point (never a negative y off the top of the page).
    const validPoints = group.filter((g): g is { entry: ReadingEntry; index: number; point: { x: number; y: number } } =>
      g.point !== null && g.point.y >= 0)
    const chosenPoint = (primary.point && primary.point.y >= 0)
      ? primary.point
      : validPoints.sort((a, b) => a.point.y - b.point.y)[0]?.point ?? group.find(g => g.point !== null)?.point ?? null
    if (!chosenPoint) continue
    let bestStatus: LeanCheck['status'] | null = null
    let bestPrio = 0
    for (const g of group) {
      const status = g.entry.check?.status
      if (!status) continue
      const prio = CHECK_PRIORITY[status] ?? 0
      if (prio > bestPrio) { bestPrio = prio; bestStatus = status }
    }
    collapsed.push({
      label,
      entry: primary.entry,
      blockIndex: primary.index,
      point: chosenPoint,
      checkStatus: bestStatus,
      count: group.length,
    })
  }
  return collapsed.sort((a, b) => a.point.y - b.point.y)
}

export function paperLeanSection(sections: readonly SvgPage[], target: string, label: string): SvgPage | undefined {
  const has = (section: SvgPage) => section.paperLeanEntries?.some(entry => entry.target === target && entry.label === label)
  // A declaration an item's Lean declares is also in the preamble when other
  // results name it: its place beside its page comes first.
  return sections.find(section => section.paperPage?.page != null && has(section)) ?? sections.find(has)
}

function pulseHeadingElement(el: HTMLElement) {
  // A declaration inside an item's Lean is marked on its own line.
  const target = (el.closest('h1,h2,h3,h4,.line') as HTMLElement | null) || el
  const prevBg = target.style.backgroundColor
  const prevTransition = target.style.transition
  const prevRadius = target.style.borderRadius
  target.style.transition = 'background-color 0.2s ease'
  target.style.backgroundColor = 'rgba(255, 201, 64, 0.45)'
  target.style.borderRadius = '4px'
  window.setTimeout(() => {
    target.style.transition = 'background-color 0.9s ease'
    target.style.backgroundColor = prevBg
    window.setTimeout(() => {
      target.style.transition = prevTransition
      target.style.borderRadius = prevRadius
    }, 950)
  }, 1100)
}

function offsetTopInDoc(el: HTMLElement): number {
  let y = 0
  let node: HTMLElement | null = el
  while (node) {
    y += node.offsetTop || 0
    node = node.offsetParent as HTMLElement | null
  }
  return y
}

function declarationExtent(element: HTMLElement) {
  const heading = element.closest<HTMLElement>('h3') ?? element
  const top = offsetTopInDoc(heading)
  let end = heading
  // The first code block is the statement shown up front. Later blocks can
  // include proof material or elaborated types.
  for (let sibling = heading.nextElementSibling as HTMLElement | null; sibling; sibling = sibling.nextElementSibling as HTMLElement | null) {
    if (sibling.matches('h1,h2,h3,h4,details')) break
    if (sibling.matches('pre')) { end = sibling; break }
  }
  // The statement itself, below the heading and the variables in force: the
  // line a paper item is read level with.
  const statement = end === heading ? top : offsetTopInDoc(end)
  if (end.nextElementSibling?.matches('.lean-alias-body')) end = end.nextElementSibling as HTMLElement
  return { top, statement, height: Math.max(60, offsetTopInDoc(end) + (end.offsetHeight || 0) - top) }
}

function findEntry(section: SvgPage, target: string, label: string, frame = htmlIframeElements.get(section.shapeId)): HTMLElement | undefined {
  const doc = frame?.contentDocument
  if (!doc) return undefined
  const anchor = paperLeanAnchor(label)
  return Array.from(doc.querySelectorAll<HTMLElement>('[data-lean-label]')).find(el =>
    el.id === anchor && el.dataset.leanLabel === label && (el.dataset.leanTarget ?? section.paperPage?.target) === target,
  )
}

export function hintPaperLeanEntry(editor: Editor, target: string, label: string): (() => void) | undefined {
  const section = paperLeanSection(getPaperLeanSections(editor), target, label)
  if (!section) return
  const viewport = editor.getViewportScreenBounds()
  const frames = editor.getContainer().ownerDocument.querySelectorAll<HTMLIFrameElement>(
    `[data-shape-id="${CSS.escape(section.shapeId)}"] iframe`,
  )
  const clear: Array<() => void> = []
  for (const frame of frames) {
    const heading = findEntry(section, target, label, frame)?.closest<HTMLElement>('h3')
    if (!heading) continue
    const local = heading.getBoundingClientRect()
    const outer = frame.getBoundingClientRect()
    const clip = frame.closest('.clip-panel-canvas')?.getBoundingClientRect()
    const scale = outer.width / frame.offsetWidth
    if (!local.height || !scale ||
        outer.left + local.right * scale <= Math.max(viewport.minX, clip?.left ?? outer.left) ||
        outer.left + local.left * scale >= Math.min(viewport.maxX, clip?.right ?? outer.right) ||
        outer.top + local.bottom * scale <= Math.max(viewport.minY, clip?.top ?? outer.top) ||
        outer.top + local.top * scale >= Math.min(viewport.maxY, clip?.bottom ?? outer.bottom)) continue
    const oldOutline = heading.style.outline
    const oldOffset = heading.style.outlineOffset
    heading.style.outline = '2px solid #cb920c'
    heading.style.outlineOffset = '-2px'
    clear.push(() => { heading.style.outline = oldOutline; heading.style.outlineOffset = oldOffset })
  }
  if (clear.length) return () => clear.forEach(restore => restore())
}

const pendingJumps = new WeakMap<Editor, () => void>()

export async function showPaperLeanDependency(
  editor: Editor,
  panel: TLShape,
  target: string,
  label: string,
  onError: (message: string) => void,
): Promise<void> {
  const section = paperLeanSection(getPaperLeanSections(editor), target, label)
  if (!section) {
    onError(`Paper ⇄ Lean could not locate ${label} for ${target} at ${new Date().toISOString()}.`)
    return
  }

  pendingJumps.get(editor)?.()
  pendingJumps.delete(editor)
  const write = (top: number, title: string) => {
    if (editor.isDisposed) return
    const shape = editor.getShape(panel.id)
    if (!shape || !isLeanVerificationDocView(shape)) return
    editor.run(() => {
      if (shape.isLocked) editor.updateShape({ id: shape.id, type: shape.type, isLocked: false })
      editor.updateShape({
        id: shape.id, type: shape.type,
        props: { targetShapeId: section.shapeId, label, yTop: top, yBottom: 0, title },
      } as Parameters<Editor['updateShape']>[0])
    }, { history: 'ignore' })
  }
  let element = findEntry(section, target, label)
  if (!element) {
    const waiting = whenHtmlIframeLoaded(section.shapeId, '')
    const timeout = setTimeout(waiting.dispose, ANCHOR_RESOLVE_TIMEOUT_MS)
    pendingJumps.set(editor, waiting.dispose)
    try {
      write(0, label)
      const loaded = await waiting.loaded
      if (pendingJumps.get(editor) !== waiting.dispose || editor.isDisposed || !editor.getShape(panel.id)) return
      element = loaded ? findEntry(section, target, label) : undefined
    } finally {
      clearTimeout(timeout)
      waiting.dispose()
      if (pendingJumps.get(editor) === waiting.dispose) pendingJumps.delete(editor)
    }
  }
  if (!element) {
    onError(`DocView could not show ${label} at ${new Date().toISOString()}: ${describeHtmlIframeLayout(htmlIframeElements.get(section.shapeId))}.`)
    return
  }
  const heading = element.closest<HTMLElement>('h3') ?? element
  write(offsetTopInDoc(heading), heading.textContent?.trim() || label)
}

/**
 * Where a column item or preamble definition is on the canvas, for showing
 * it in a viewer: its declaration, from its heading to its first code block.
 * Waits for the section's frame to load when it has not; never moves the
 * camera.
 */
export async function paperLeanEntryBounds(
  editor: Editor,
  target: string,
  label: string,
  onError: (message: string) => void,
): Promise<{ shapeId: TLShapeId; title: string; bounds: { x: number; y: number; w: number; h: number }; release?: () => void } | null> {
  const section = paperLeanSection(getPaperLeanSections(editor), target, label)
  if (!section) {
    onError(`Paper ⇄ Lean could not locate ${label} for ${target} at ${new Date().toISOString()}.`)
    return null
  }
  let element = findEntry(section, target, label)
  if (!element) {
    const waiting = whenHtmlIframeLoaded(section.shapeId, '')
    const timeout = setTimeout(waiting.dispose, ANCHOR_RESOLVE_TIMEOUT_MS)
    try {
      element = (await waiting.loaded) ? findEntry(section, target, label) : undefined
    } finally {
      clearTimeout(timeout)
      waiting.dispose()
    }
  }
  const shapeBounds = editor.getShapePageBounds(section.shapeId)
  if (!element || !shapeBounds) {
    onError(`Paper ⇄ Lean could not show ${label} at ${new Date().toISOString()}: ${describeHtmlIframeLayout(htmlIframeElements.get(section.shapeId))}.`)
    return null
  }
  const release = openFoldsInPlace(editor, element, htmlIframeElements.get(section.shapeId), shapeBounds.w)
  // Read after the column may have moved to keep the reader's place.
  const placed = editor.getShapePageBounds(section.shapeId) ?? shapeBounds
  const extent = declarationExtent(element)
  const heading = element.closest<HTMLElement>('h3') ?? element
  return {
    shapeId: section.shapeId as TLShapeId,
    title: heading.textContent?.trim() || label,
    bounds: { x: placed.x, y: placed.y + extent.top, w: placed.w, h: extent.height },
    ...(release ? { release } : {}),
  }
}

// Folds opened in the column for viewers, by their outermost fold: how many
// viewers still show something inside, and whether the column moved for them.
type FoldHold = { count: number; folds: HTMLDetailsElement[]; outer: HTMLDetailsElement; moved: boolean; scale: number }
const foldHolds = new WeakMap<HTMLDetailsElement, FoldHold>()

/**
 * Open the closed folds an entry sits in (a result's local preamble), so it
 * can be shown, without moving what the reader is reading. A fold opened in
 * the column grows its section, and everything below it moved down under the
 * reader (3,687 px on a real paper). The fold's growth is measured in the
 * same task it opens in, and this tab's reading offset moves the column up by
 * it before anything paints: the content above the fold moves up out of
 * view, and the reader's block stays where it was painted. The returned
 * release closes those folds again, if they are still open, and moves the
 * column back, once every viewer showing something inside them has closed; a
 * fold the reader had open is left as it was.
 */
function openFoldsInPlace(editor: Editor, element: HTMLElement, frame: HTMLIFrameElement | undefined, shapeWidth: number): (() => void) | undefined {
  const ancestors: HTMLDetailsElement[] = []
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent.tagName === 'DETAILS') ancestors.push(parent as HTMLDetailsElement)
  }
  // Another viewer already opened these folds: this one shares them.
  let hold = ancestors.map(fold => foldHolds.get(fold)).find(Boolean)
  if (hold) hold.count++
  else {
    const folds = ancestors.filter(fold => !fold.open)
    if (!folds.length) return undefined
    const outer = folds[folds.length - 1]
    // Frame pixels to canvas units.
    const scale = frame?.offsetWidth ? shapeWidth / frame.offsetWidth : 1
    const closedHeight = outer.getBoundingClientRect().height
    for (const fold of folds) fold.open = true
    const grown = (outer.getBoundingClientRect().height - closedHeight) * scale
    const moved = grown > 0 && getPaperLeanPlacement(editor)?.moveBy(0, -grown) === true
    hold = { count: 1, folds, outer, moved, scale }
    for (const fold of folds) foldHolds.set(fold, hold)
  }
  const held = hold
  let released = false
  return () => {
    if (released) return
    released = true
    if (--held.count > 0) return
    for (const fold of held.folds) foldHolds.delete(fold)
    const open = held.folds.filter(fold => fold.isConnected && fold.open)
    // The reader closed it, or a rebuild replaced the page: what they see
    // is theirs, and nothing is moved back.
    if (!open.length) return
    const openHeight = held.outer.getBoundingClientRect().height
    for (const fold of open) fold.open = false
    const shrunk = (openHeight - held.outer.getBoundingClientRect().height) * held.scale
    if (held.moved && shrunk > 0) getPaperLeanPlacement(editor)?.moveBy(0, shrunk)
  }
}

const releasesByViewer = new Map<string, () => void>()
let releasesListening = false

/** Run `release` when the viewer `surfaceId` closes, or another viewer replaces it. */
export function releaseWhenViewerCloses(surfaceId: string, release: () => void) {
  releasesByViewer.get(surfaceId)?.()
  releasesByViewer.set(surfaceId, release)
  if (releasesListening || typeof window === 'undefined') return
  releasesListening = true
  window.addEventListener(ANNOTATION_VIEWER_CLOSED_EVENT, event => {
    const id = (event as CustomEvent<{ surfaceId?: string }>).detail?.surfaceId
    const run = id ? releasesByViewer.get(id) : undefined
    if (!id || !run) return
    releasesByViewer.delete(id)
    run()
  })
}

/**
 * Link from a position in the paper into the corresponding item in the
 * readable Paper ⇄ Lean column, bringing paper and Lean cleanly into
 * side-by-side view without spawning a separate floating card.
 */
export async function jumpToPaperLeanEntry(
  editor: Editor,
  {
    target,
    label,
    paperShapeId,
    paperOffsetX,
    paperOffsetY,
    keepCamera = false,
    onError,
  }: {
    target: string
    label: string
    paperShapeId?: TLShapeId
    /** Where on the paper page the clicked item is printed. */
    paperOffsetX?: number
    paperOffsetY?: number
    /** Only the column moves, by the reading offset: the view never pans or
     *  zooms, and when the column cannot be brought level, `onError` says why. */
    keepCamera?: boolean
    onError?: (message: string) => void
  },
): Promise<boolean> {
  const previousJump = pendingJumps.get(editor)
  pendingJumps.delete(editor)
  previousJump?.()
  const section = paperLeanSection(getPaperLeanSections(editor), target, label)
  const initialBounds = section && editor.getShapePageBounds(section.shapeId)
  if (!section || !initialBounds) {
    onError?.(`Paper ⇄ Lean could not locate ${label} for ${target} on the canvas at ${new Date().toISOString()}.`)
    return false
  }
  revealPaperLeanForEditor(editor)

  const paperBounds = paperShapeId ? editor.getShapePageBounds(paperShapeId) : null
  const paperY = paperBounds ? paperBounds.y + (paperOffsetY ?? 0) : null
  const paperX = paperBounds && paperOffsetX !== undefined ? paperBounds.x + paperOffsetX : null
  const placement = paperBounds && getPaperLeanPlacement(editor)
  const keepPaperInPlace = (x: number, width: number, y: number, height: number, level?: number) => {
    if (!placement || !paperBounds || paperY === null) return false
    const vp = editor.getViewportPageBounds()
    const left = Math.max(vp.minX, placement.minimumX())
    const right = vp.maxX - width
    const columnFits = x >= vp.minX && x <= right && (x >= left || x + width <= paperBounds.x)
    if (paperY < vp.minY || paperY >= vp.maxY) return false
    if (keepCamera && !columnFits) {
      // The column comes across to the paper's side of the screen, as far as
      // its reading width allows, and level with the passage; the view stays.
      const readWidth = Math.min(width, PAPER_LEAN_READ_WIDTH)
      const leanX = x >= left && x + readWidth <= vp.maxX ? x : Math.max(left, Math.min(vp.maxX - readWidth, x))
      if (level !== undefined) return placement.moveBy(leanX - x, paperY - level)
      const lastTop = vp.maxY - Math.min(height, vp.h)
      return placement.moveBy(leanX - x, (y >= vp.minY && y <= lastTop ? y : Math.max(vp.minY, Math.min(lastTop, paperY))) - y)
    }
    if (!columnFits && left > right) {
      // The whole column does not fit beside the paper on screen. The view
      // goes across, and only across, as little as brings the column's
      // reading width into view, if the printed item stays on screen; the
      // column then comes level with the item. Centring on the column
      // instead moved the view up or down the paper and off the item.
      // A column saved right of its place beside the paper first comes back
      // toward that place, as far as its reading width needs and never left
      // of it: a reader's saved offset must not decide whether the item stays
      // on screen.
      const readWidth = Math.min(width, PAPER_LEAN_READ_WIDTH)
      const leanX = x + readWidth > vp.maxX ? Math.min(x, Math.max(placement.minimumX(), vp.maxX - readWidth)) : x
      const readRight = leanX + readWidth
      let across = readRight > vp.maxX ? readRight - vp.maxX : leanX < vp.minX ? leanX - vp.minX : 0
      // Where the item would leave the screen, the view stays: the column is
      // still level with it, beside the paper, and the paper never moves.
      if (paperX !== null && (paperX < vp.minX + across || paperX >= vp.maxX + across)) across = 0
      if (across) {
        const camera = editor.getCamera()
        editor.setCamera({ ...camera, x: camera.x - across })
      }
      if (level !== undefined) return placement.moveBy(leanX - x, paperY - level)
      const lastTop = vp.maxY - Math.min(height, vp.h)
      return placement.moveBy(leanX - x, (y >= vp.minY && y <= lastTop ? y : Math.max(vp.minY, Math.min(lastTop, paperY))) - y)
    }

    const leanX = columnFits ? x : Math.max(left, Math.min(right, x))
    // A located statement is read level with the printed item; what heads it
    // (its title, the variables in force) sits above.
    if (level !== undefined) return placement.moveBy(leanX - x, paperY - level)
    const lastTop = vp.maxY - Math.min(height, vp.h)
    const leanY = y >= vp.minY && y <= lastTop ? y : Math.max(vp.minY, Math.min(lastTop, paperY))
    return placement.moveBy(leanX - x, leanY - y)
  }

  let element = findEntry(section, target, label)
  if (!element) {
    const waiting = whenHtmlIframeLoaded(section.shapeId, '')
    const timeout = setTimeout(waiting.dispose, ANCHOR_RESOLVE_TIMEOUT_MS)
    pendingJumps.set(editor, waiting.dispose)
    try {
      // Bring the section into the viewport so its iframe mounts. Only the
      // loaded frame can locate a declaration inside a folded proof.
      const viewport = editor.getViewportPageBounds()
      const x = initialBounds.x + Math.min(260, initialBounds.w) / 2
      const y = initialBounds.y + Math.min(120, initialBounds.h) / 2
      if ((x < viewport.minX || x > viewport.maxX || y < viewport.minY || y > viewport.maxY) &&
        !keepPaperInPlace(initialBounds.x, initialBounds.w, initialBounds.y, Math.min(120, initialBounds.h)) && !keepCamera) {
        editor.centerOnPoint({ x, y }, { animation: { duration: 220 } })
      }
      const loaded = await waiting.loaded
      if (pendingJumps.get(editor) !== waiting.dispose || editor.isDisposed || !getPaperLeanSections(editor).includes(section)) return false
      if (!loaded) {
        onError?.(`Paper ⇄ Lean could not open ${label} in ${section.file}. Observed at ${new Date().toISOString()}: ${describeHtmlIframeLayout(htmlIframeElements.get(section.shapeId))}.`)
        return false
      }
      element = findEntry(section, target, label)
    } finally {
      clearTimeout(timeout)
      waiting.dispose()
      if (pendingJumps.get(editor) === waiting.dispose) pendingJumps.delete(editor)
    }
  }
  if (!element) {
    onError?.(`Paper ⇄ Lean loaded ${section.file} at ${new Date().toISOString()} without the published entry for ${label}.`)
    return false
  }
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent.tagName === 'DETAILS') (parent as HTMLDetailsElement).open = true
  }
  const bounds = editor.getShapePageBounds(section.shapeId)
  if (!bounds) return false
  const leanX = bounds.x
  const leanW = bounds.w
  const leanY = bounds.y + offsetTopInDoc(element)
  const extent = declarationExtent(element)
  if (keepPaperInPlace(leanX, leanW, bounds.y + extent.top, extent.height, bounds.y + extent.statement)) {
    pulseHeadingElement(element)
    return true
  }
  if (keepCamera) {
    const vp = editor.getViewportPageBounds()
    onError?.(paperY === null
      ? `Paper ⇄ Lean found ${label} but no paper page to bring it beside (at ${new Date().toISOString()}).`
      : paperY < vp.minY || paperY >= vp.maxY
        ? `The passage is at y ${Math.round(paperY)}, off screen (view ${Math.round(vp.minY)}–${Math.round(vp.maxY)}), so ${label} was not moved beside it (at ${new Date().toISOString()}).`
        : `Paper ⇄ Lean could not move the column beside the passage for ${label} (at ${new Date().toISOString()}).`)
    return false
  }

  const vp = editor.getViewportPageBounds()
  const leanReadWidth = Math.min(260, leanW, vp.w)
  const leanVisible = vp
    && leanX + leanReadWidth <= vp.maxX
    && leanX >= vp.minX
    && leanY >= vp.minY
    && leanY <= vp.maxY - 60

  if (!leanVisible) {
    // Frame the midpoint between the paper's right half and the Lean column's left
    // half so both remain readable side by side. When jumping from one Paper ⇄ Lean
    // section to another (no paperShapeId), preserve the current horizontal framing
    // if the column is already horizontally in view.
    const horizontalOk = leanX + leanReadWidth <= vp.maxX && leanX >= vp.minX
    const besidePaper = paperBounds
      ? (paperBounds.x + paperBounds.w * 0.55 + (leanX + Math.min(leanW, 600) * 0.45)) / 2
      : null
    const focusX = besidePaper !== null
      ? Math.max(leanX + leanReadWidth - vp.w / 2, Math.min(besidePaper, leanX + vp.w / 2))
      : horizontalOk
        ? (vp.minX + vp.maxX) / 2
        : leanX + Math.min(leanW, 600) * 0.25
    const offset = paperOffsetY ?? 0
    const focusY = paperBounds && Math.abs(leanY - (paperBounds.y + offset)) < 240
      ? (leanY + paperBounds.y + offset) / 2 + 80
      : leanY + 120
    editor.centerOnPoint({ x: focusX, y: focusY }, { animation: { duration: 220 } })
  }

  pulseHeadingElement(element)
  return true
}

/** The `[->lean:…]` link an annotation carries: its column label. */
export const LEAN_PAIR_PREFIX = 'lean:'

/**
 * An authored pairing followed: a note anchored to a printed passage links a
 * column entry (`[->lean:<qualified>]`, or a paper item's label). The entry's
 * statement comes level with the passage by this tab's reading offset; the
 * view and the paper stay where they are. The passage is the canvas point
 * the note's source anchor resolves to now, so following the link again after
 * other reading or a rebuild brings the same pairing back.
 */
export async function alignPaperLeanEntryWithPassage(
  editor: Editor,
  { label, passage, onError }: { label: string; passage: { x?: number; y: number }; onError: (message: string) => void },
): Promise<boolean> {
  const sections = getPaperLeanSections(editor)
  const owners = sections.flatMap(section => (section.paperLeanEntries ?? []).filter(entry => entry.label === label))
  if (!owners.length) {
    onError(sections.length
      ? `No Paper ⇄ Lean entry is labelled ${label} in the ${sections.length} column sections on this canvas (at ${new Date().toISOString()}).`
      : `This canvas has no Paper ⇄ Lean column to show ${label} in (at ${new Date().toISOString()}).`)
    return false
  }
  // The paper page the passage is printed on.
  const page = editor.getCurrentPageShapes().find(shape => {
    if ((shape.type as string) !== 'svg-page') return false
    const bounds = editor.getShapePageBounds(shape.id)
    return !!bounds && passage.y >= bounds.minY && passage.y < bounds.maxY
  })
  const bounds = page && editor.getShapePageBounds(page.id)
  if (!page || !bounds) {
    onError(`The passage linked to ${label} is at canvas y ${Math.round(passage.y)}, on no paper page here (at ${new Date().toISOString()}).`)
    return false
  }
  return jumpToPaperLeanEntry(editor, {
    target: owners[0].target,
    label,
    paperShapeId: page.id,
    paperOffsetY: passage.y - bounds.y,
    ...(passage.x !== undefined ? { paperOffsetX: passage.x - bounds.x } : {}),
    keepCamera: true,
    onError,
  })
}

/**
 * An author's pairing followed from the column ("printed at p. N", from a
 * `-- printed at:` line in the Lean): the declaration comes level with the
 * place the paper prints it. Where that place is on screen, only the column
 * moves. Where it is not, the view slides up or down the paper so that place
 * comes to where the declaration is read now, and the declaration stays where
 * the reader is looking: the paper is brought to it.
 */
export async function alignPaperLeanEntryWithPrinted(
  editor: Editor,
  { label, target, page, y, onError }: { label: string; target: string; page: number; y: number; onError: (message: string) => void },
): Promise<boolean> {
  const sheet = getPaperLeanPlacement(editor)?.paperPage?.(target, page)
  const bounds = sheet && editor.getShapePageBounds(sheet.shapeId)
  if (!bounds) {
    onError(`${label} is printed on p. ${page} of ${target}, a page this canvas does not hold (at ${new Date().toISOString()}).`)
    return false
  }
  const passage = bounds.y + y * bounds.h / PDF_HEIGHT
  const vp = editor.getViewportPageBounds()
  if (passage < vp.minY || passage >= vp.maxY) {
    const section = paperLeanSection(getPaperLeanSections(editor), target, label) ??
      getPaperLeanSections(editor).find(s => s.paperLeanEntries?.some(entry => entry.label === label))
    const element = section && findEntry(section, section.paperLeanEntries?.find(entry => entry.label === label)?.target ?? target, label)
    const sectionBounds = section && editor.getShapePageBounds(section.shapeId)
    const statement = element && sectionBounds ? sectionBounds.y + declarationExtent(element).statement : null
    // Where the declaration is read now, or the middle of the view.
    const readAt = statement !== null && statement >= vp.minY && statement < vp.maxY ? statement - vp.minY : vp.h / 2
    const camera = editor.getCamera()
    editor.setCamera({ ...camera, y: camera.y - (passage - readAt - vp.minY) })
  }
  return alignPaperLeanEntryWithPassage(editor, { label, passage: { y: passage }, onError })
}

/**
 * Click/Enter handler inside Paper ⇄ Lean sections: a name or "Uses" chip
 * (`[data-lean-jump-label]`) shows the item or definition it names, as a
 * link in the paper does. Nothing in a section opens a Lean file: the Lean is read on the
 * canvas and is never edited from it.
 */
/**
 * A paper item the column has no entry for (`[data-paper-label]`, a
 * definition's "printed as (A.3) · p. 44") is shown where the paper prints
 * it, by the navigator a `\ref` click inside the paper uses: the passage in
 * the reader's reference view, with no camera or column movement. When the
 * paper cannot show it, `onError` says what is known.
 */
export function showPaperPlace(link: HTMLElement, onError: (message: string) => void): boolean {
  const { paperLabel: label = '', paperTarget: target = '', paperName: name = label, paperPage: page = '' } = link.dataset
  const navigate = getNavigateToAnchor()
  const printed = `${name} is printed on ${page ? `p. ${page} of ` : ''}${target}`
  if (!navigate) {
    onError(`${printed}; no paper is open on this canvas to show it (at ${new Date().toISOString()}).`)
    return false
  }
  if (navigate(label, label, target || undefined)) return true
  onError(`${printed}; the paper on this canvas resolved no label ${label} for ${target} (at ${new Date().toISOString()}).`)
  return false
}

export function attachPaperLeanSourceClick(
  root: Document | HTMLElement,
  onJumpLabel?: (target: string, page: number, label: string, fromLabel: string, link: HTMLElement) => void,
  onHintLabel?: (target: string, label: string) => (() => void) | undefined,
  onPaperError?: (message: string) => void,
  onPrintedAt?: (link: HTMLElement) => void,
) {
  const useChip = (target: EventTarget | null) =>
    (target as Element | null)?.closest?.<HTMLElement>('[data-lean-jump-label]')
  const activate = (target: EventTarget | null, event: Event) => {
    // An author's "printed at p. N": the declaration comes level with that place.
    const printedAt = (target as Element | null)?.closest?.<HTMLElement>('[data-printed-at]')
    if (printedAt && onPrintedAt) {
      event.preventDefault()
      event.stopImmediatePropagation()
      onPrintedAt(printedAt)
      return
    }
    const paper = (target as Element | null)?.closest?.<HTMLElement>('[data-paper-label]')
    if (paper?.dataset.paperLabel && onPaperError) {
      event.preventDefault()
      event.stopImmediatePropagation()
      showPaperPlace(paper, onPaperError)
      return
    }
    const jumpEl = useChip(target)
    const label = jumpEl?.dataset.leanJumpLabel
    if (!jumpEl || !label || !onJumpLabel) return
    event.preventDefault()
    event.stopImmediatePropagation()
    onJumpLabel(jumpEl.dataset.leanJumpTarget || '', Number(jumpEl.dataset.leanJumpPage) || 0, label, jumpEl.dataset.leanFrom || '', jumpEl)
  }
  const onClick = (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey) return
    activate(event.target, event)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    activate(event.target, event)
  }
  let clearHint: (() => void) | undefined
  let hintedChip: HTMLElement | null | undefined
  const setHint = (target: EventTarget | null) => {
    const chip = useChip(target)
    if (chip === hintedChip) return
    clearHint?.()
    hintedChip = chip
    const label = chip?.dataset.leanJumpLabel
    clearHint = label ? onHintLabel?.(chip?.dataset.leanJumpTarget || '', label) : undefined
  }
  const onHintIn = (event: Event) => setHint(event.target)
  const onHintOut = (event: MouseEvent | FocusEvent) => setHint(event.relatedTarget)
  // A section's document, or the definition card drawn over the canvas for it.
  const doc = root as Document
  doc.addEventListener('click', onClick, true)
  doc.addEventListener('keydown', onKeyDown, true)
  doc.addEventListener('pointerover', onHintIn)
  doc.addEventListener('pointerout', onHintOut)
  doc.addEventListener('focusin', onHintIn)
  doc.addEventListener('focusout', onHintOut)
  return () => {
    clearHint?.()
    doc.removeEventListener('click', onClick, true)
    doc.removeEventListener('keydown', onKeyDown, true)
    doc.removeEventListener('pointerover', onHintIn)
    doc.removeEventListener('pointerout', onHintOut)
    doc.removeEventListener('focusin', onHintIn)
    doc.removeEventListener('focusout', onHintOut)
  }
}
