import { useCallback, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { ANCHORED_BOTTOM_TOLERANCE_PX, ANCHORED_FOLLOW_OFF_TOLERANCE_PX } from './shapes/anchoredBottomEps.mjs'
import {
  anchorChatScrollPosition,
  anchoredTailTop,
  chatScrollStartOf,
  chatScrollStoreKey,
  decideScrollRestore,
  nextEarlierChatHistoryWindow,
  readChatScrollState,
  shouldPrefetchEarlierChatHistory,
  writeChatScrollState,
  CHAT_SCROLL_STORE_VERSION,
} from './shapes/chatViewportAnchor.mjs'
import {
  DEFAULT_INPUT_ATTRIBUTION_MS,
  DEFAULT_MOMENTUM_CONTINUATION_MS,
  captureStraddleSubBlockAnchor,
  captureVisiblePassages,
  clampScrollGestureTop,
  classifyRowHeightDelta,
  cssHeightFromRowRect,
  detectCssScale,
  isReboundFromBottom,
  isScrollInputAttributed,
  measureCssScale,
  resolveRekeyedPassage,
  resolveStraddleSubBlock,
  rowHasTrackableSubBlocks,
  shouldClampOffTailViewportResize,
} from './shapes/anchoredScrollPhysics.mjs'
import { createReversalDetector, createEngageWatcher } from './shapes/chatScrollDetectors.mjs'
import { decideGestureFollowIntent } from './shapes/chatGestureFollowIntent.mjs'
import './MessageList.css'

// The scroller's own position means nothing: the content moves by how far it
// changes. So it sits in the middle of a long empty stretch, with room to scroll
// either way. Not too long: Chrome keeps the position in a 32-bit float, which at
// 10,000,000 px holds only whole pixels, and a slow scroll stood still or went
// up to four times too far. At 500,000 px it holds thirty-seconds of one.
const ANCHORED_SENSOR_HEIGHT = 1_000_000
export const ANCHORED_SENSOR_MID = ANCHORED_SENSOR_HEIGHT / 2
// Writing the position can cut a glide short, so it goes back to the middle when
// the reader has paused, once it has drifted this far. Only somebody who scrolls
// 450,000 px without a pause reaches the edge, where it has to go back at once.
const ANCHORED_SENSOR_DRIFT = 50_000
const ANCHORED_SENSOR_PAUSE_MS = 500
const ANCHORED_SENSOR_EDGE = 50_000
const atSensorEdge = (top: number) => top < ANCHORED_SENSOR_EDGE || top > ANCHORED_SENSOR_HEIGHT - ANCHORED_SENSOR_EDGE
const hasDrifted = (top: number) => Math.abs(top - ANCHORED_SENSOR_MID) > ANCHORED_SENSOR_DRIFT
const ANCHORED_ESTIMATED_ROW_HEIGHT = 80
const ANCHORED_OVERSCAN_PX = 800
// How often the paint probe may measure. It reads the DOM, so it is throttled
// rather than run per render: a burst of arrivals must not turn the detector
// into its own performance complaint.
const ANCHORED_PAINT_PROBE_MS = 5_000

// How long after a press a row's growth counts as the reader's doing: long
// enough for a click to expand a card and its contents to lay out.
const ROW_ACTED_WINDOW_MS = 1_500

function anchoredFollowPin(_currentTop: number, nextTailTop: number, _viewportHeight: number): number {
  // The chat is held from the bottom, as chats usually are. While following,
  // the newest message's bottom stays on the panel's bottom exactly, both
  // ways, so no gap can open below it: no blank strip, no whiteout. The
  // one-sided pin this replaces left a gap to avoid a bounce when the
  // thinking row shrank; that row now keeps one height (ThinkingStatus), and
  // growth the reader causes keeps its top instead (reconcileRowHeights).
  return nextTailTop
}
// Follow intent is direction-driven, with two radii from
// anchoredBottomEps.mjs. The TIGHT radius arms and commits departures: any
// deliberate upward scroll past it leaves follow, so a 30px read is a
// departure no matter how close to the tail it sits. The WIDE radius serves
// arrivals — a downward gesture reaching it is bottom-bound and re-engages —
// plus the go-to-bottom button. Arrival used to take the tight radius too
// (9/29), which stranded every downward glide that stopped 6px short with
// follow off and the button hidden, until the reader scrolled up and down
// again. One radius could not serve both: at 1px for everything, telemetry
// showed follow flipping off on 29-40px excursions during a live exchange,
// stranding arrivals until the reader nudged back to within 5px; at 40px for
// everything, deliberate 30px scrolls up still read as "at the bottom" and
// the next arrival yanked the reader back. So direction of motion decides,
// not distance. The 9/29 yank was list-driven re-engage, which no longer
// exists — only the reader's hand re-engages now, so the wide arrival radius
// cannot yank a dwelling reader (see setModelTop). The 250ms settle below
// gives an ordinary bounce a chance to return on its own before a departure
// commits: a genuine departure (the reader stops to read) easily outlasts
// it; a settle bounce never does. Reuses the 250ms settle convention used by
// the chat panel's explicitScrollInputTimerRef.
const ANCHORED_FOLLOW_OFF_SETTLE_MS = 250
// How recent a wheel must be to be the one that moved the list. A wheel scrolls
// the list within a frame, so this only has to cover one scroll event.
const ANCHORED_WHEEL_ATTRIBUTION_MS = 150
// How recent wheel, touch, key or pointer input on the list must be for a
// native scroll to be the reader's. A scroll with none is layout: the browser
// clamping scrollTop to a maximum that a one-frame resize (the composer
// emptying on send, a row measuring shorter) made smaller.
const ANCHORED_INPUT_ATTRIBUTION_MS = DEFAULT_INPUT_ATTRIBUTION_MS
const ANCHORED_MOMENTUM_CONTINUATION_MS = DEFAULT_MOMENTUM_CONTINUATION_MS

type AnchoredUpScroll = {
  at: number
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  prevSensorTop: number
  nativeMax: number
  clampGuard: 'no-scroll-height' | 'max-not-below-sensor' | 'raw-off-max'
  input: {
    wheelAgeMs: number | null
    wheelDeltaX: number | null
    wheelGestureOwner: 'chat' | null
    touchAgeMs: number | null
    keyAgeMs: number | null
    pointerAgeMs: number | null
    pointerMoveAgeMs: number | null
    momentumAgeMs: number | null
    pointerHeld: boolean
    touchHeld: boolean
    collapseLanding: boolean
  }
}
// Both reads here force synchronous layout — `getComputedStyle` flushes style,
// `clientHeight` flushes layout — and the caller runs this inside a
// ResizeObserver callback, which is the textbook way to thrash: the browser has
// just finished laying out, hands you the geometry, and we throw it away to ask
// for it again. Against the 6,511-node chat DOM that measured ~13ms a call and
// ~18% of the app's CPU.
//
// So this is now the SLOW path, used only where there is no observer entry to
// read — attaching the scroller. `anchoredGeometryFromEntry` below is the one
// that runs on every resize.
const anchoredPadding = (el: HTMLElement) => {
  const style = getComputedStyle(el)
  const paddingTop = Number.parseFloat(style.paddingTop) || 0
  const bottom = Number.parseFloat(style.paddingBottom) || 0
  const clearance = Number.parseFloat(style.getPropertyValue('--chat-end-clearance')) || 0
  return { total: paddingTop + bottom, bottom, clearance }
}
type AnchoredPadding = ReturnType<typeof anchoredPadding>

const anchoredViewportGeometry = (el: HTMLElement) => {
  const padding = anchoredPadding(el)
  return { viewportHeight: Math.max(0, el.clientHeight - padding.total), padding }
}

// The same geometry, taken from what the observer was already given.
//
// `contentBoxSize` IS clientHeight minus padding, which is exactly
// viewportHeight — no measurement needed. The split between padding at
// each edge and the space for floating controls is read once and kept.
//
// Kept HONESTLY rather than assumed: the entry carries the border box too, and
// border-minus-content is padding plus border. When that total changes — a zoom,
// a theme that restyles the container — the cached split is stale and is
// re-read. When it has not changed, neither has the padding, and nothing is
// measured. The alternative was halving the total on the assumption that
// `4px 0` stays symmetric, which is true today and is not a thing to depend on.
const anchoredGeometryFromEntry = (
  el: HTMLElement,
  entry: ResizeObserverEntry,
  cache: AnchoredPadding,
) => {
  const contentHeight = entry.contentBoxSize?.[0]?.blockSize ?? entry.contentRect.height
  const borderHeight = entry.borderBoxSize?.[0]?.blockSize
  if (borderHeight == null) return anchoredViewportGeometry(el)
  const total = Math.max(0, borderHeight - contentHeight)
  const padding = Math.abs(cache.total - total) < 0.5 ? cache : anchoredPadding(el)
  return { viewportHeight: Math.max(0, contentHeight), padding }
}

type MessageListItem = { key: string | number }

type ReplySpace = { key: string; height: number }

// Space below a sent message belongs to the transcript. Subsequent rows
// consume it in place. It never changes their starts or adds a footer row.
function contentHeight(keys: readonly string[], heights: Map<string, number>, space?: ReplySpace, starts?: Map<string, number>) {
  let total = 0
  let minimum = 0
  for (const key of keys) {
    starts?.set(key, total)
    total += heights.get(key) ?? ANCHORED_ESTIMATED_ROW_HEIGHT
    if (key === space?.key) minimum = total + space.height
  }
  return Math.max(total, minimum)
}

export type MessageListWheelIntent = (
  deltaY: number, deltaMode: number, deltaX: number, owner?: 'chat', clampedDown?: boolean
) => void

export type MessageListPaint = {
  blankPx: number
  viewportHeight: number
  contentHeight: number
  paintedRows: number
  itemCount: number
  modelTop: number
}

// Same fields, same values: the row it renders is the same row.
function sameMessageListItem(a: MessageListItem, b: MessageListItem): boolean {
  if (a === b) return true
  const aKeys = Object.keys(a)
  if (aKeys.length !== Object.keys(b).length) return false
  for (const field of aKeys) {
    if ((a as Record<string, unknown>)[field] !== (b as Record<string, unknown>)[field]) return false
  }
  return true
}

export type MessageListHandle = {
  scrollToTail: () => void
  isAtTail: () => boolean
  shouldPreserveScroll: () => boolean
  // Put a row at the top of the view; false when that row is not loaded.
  scrollToKey: (key: string) => boolean
}

type MessageListProps<T extends MessageListItem> = {
  ref?: React.Ref<MessageListHandle>
  items: readonly T[]
  replySpace?: ReplySpace
  maximized?: boolean
  className?: string
  style?: React.CSSProperties
  resetKey: string
  // Persist this list's scroll anchor across reload under this panel id, and
  // restore to it on the next mount instead of landing at the tail. Omitted
  // means no persistence: current behaviour exactly.
  persistKey?: string | null
  renderItem: (item: T) => React.ReactNode
  itemClassName?: (item: T) => string
  // A control the reader activated should expand under their hand.
  isRowAction?: (target: Element, followingTail: boolean) => boolean
  prepareRow?: (row: HTMLDivElement) => void
  onLayoutChange?: (scroller: HTMLDivElement | null) => void
  onPaint?: (sample: MessageListPaint) => void
  onScrollAnomaly?: (message: string, data: Record<string, unknown>) => void
  // Return true if a page was requested. A changed boundary re-arms paging
  // even if none of the fetched records produced visible rows.
  onStartReached?: (window: number, readerPull?: boolean) => boolean
  initialHistoryWindow?: number
  // Where the held scrollback ends (the oldest event the buffer holds, whether
  // or not it renders). A change means an older page arrived.
  historyBoundary?: string | null
  onTailWindowChange?: (keys: readonly string[] | null, start: number) => void
  onTailModeChange?: (followingTail: boolean, detail: Record<string, unknown>) => void
  onAtBottomChange?: (atBottom: boolean) => void
  // The Roomy arrow reports content beyond the window. Its reserved
  // space still counts for scrolling, following and restoring a position.
  reportLastRow?: boolean
  setScroller?: (el: HTMLDivElement | null) => void
  // Open at this row instead of the tail: a mini chat's peeled message.
  homeKey?: string | null
}

function browserLocalStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

/**
 * A bottom-following window over keyed rows. The caller owns row contents
 * and history. Keep keys stable across pages and change resetKey when the
 * conversation changes.
 */
export function MessageList<T extends MessageListItem>({
  ref,
  items,
  replySpace: reserved,
  maximized = false,
  className,
  style,
  resetKey,
  persistKey = null,
  renderItem,
  itemClassName,
  isRowAction,
  prepareRow,
  onLayoutChange,
  onPaint,
  onScrollAnomaly,
  onStartReached,
  initialHistoryWindow = 100,
  historyBoundary = null,
  onTailWindowChange,
  onTailModeChange,
  onAtBottomChange,
  reportLastRow = false,
  setScroller,
  homeKey = null,
}: MessageListProps<T>) {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const sliceRef = useRef<HTMLDivElement | null>(null)
  // Use the tall sensor for zoom measurements. offsetHeight rounds to whole
  // CSS pixels, so a fractional viewport can skew a long prepend by many px.
  const sensorRef = useRef<HTMLDivElement | null>(null)
  // The sensor's native bottom, in sensor scrollTop: where the model reaches
  // the tail. See syncSensorExtent.
  const sensorMaxRef = useRef(ANCHORED_SENSOR_HEIGHT)
  const heightByKeyRef = useRef<Map<string, number>>(new Map())
  const rowElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  // Rows reconcileRowHeights must measure on its next pass; see there.
  const dirtyRowKeysRef = useRef<Set<string>>(new Set())
  const measureAllRowsRef = useRef(true)
  const lastViewportHeightRef = useRef<number | null>(null)
  const lastRowItemsRef = useRef<Map<string, T>>(new Map())
  const modelTopRef = useRef(0)
  const tailEpsRef = useRef(ANCHORED_BOTTOM_TOLERANCE_PX)
  const departEpsRef = useRef(ANCHORED_FOLLOW_OFF_TOLERANCE_PX)
  const sensorTopRef = useRef(ANCHORED_SENSOR_MID)
  const tailModeRef = useRef(true)
  const lastWheelRef = useRef<{ at: number, deltaY: number, deltaMode: number, deltaX: number, owner?: 'chat' } | null>(null)
  // Touch and keys move the scroller without a wheel. Recorded like the wheel
  // so a follow-off snapshot shows whether any input preceded it.
  const lastTouchRef = useRef<{ at: number } | null>(null)
  const lastKeyRef = useRef<{ at: number, key: string } | null>(null)
  // A pointer pressed on the list (a scrollbar drag among them) is input for
  // as long as it is held, however long it rests before moving. On iOS, native
  // touch scrolling fires pointercancel immediately, so touchHeldRef tracks the
  // finger independently and lastUserScrollAtRef keeps momentum glides attributed.
  const lastPointerAtRef = useRef<number | null>(null)
  const lastPointerMoveAtRef = useRef<number | null>(null)
  const pointerHeldRef = useRef(false)
  const touchHeldRef = useRef(false)
  const lastReboundAtRef = useRef<number | null>(null)
  const lastUserScrollAtRef = useRef(0)
  const collapseLandingTopRef = useRef<number | null>(null)
  // Lazily captured visible sub-block anchor for the single row straddling
  // modelTop while off-tail. Used so bottom appends to a tall live activity
  // card shift modelTop by 0px while growth above the reader's eyes shifts
  // modelTop by the exact pixel movement of the visible sub-block.
  const straddleAnchorRef = useRef<{ rowKey: string; modelTop: number; entries: { held?: boolean }[]; rekeyed?: boolean } | null>(null)
  // What the last upward native scroll saw, and the copy kept when one arms a
  // departure. A follow-off snapshot is taken after the settle, when the sensor
  // extent has been re-synced, so it cannot show a clamp; this keeps the
  // arming event's own geometry and why the clamp guard let it through.
  const lastUpScrollRef = useRef<AnchoredUpScroll | null>(null)
  const departureScrollRef = useRef<AnchoredUpScroll | null>(null)
  const followOffSettleTimerRef = useRef(0)
  // True while a departure is armed but not yet committed. The geometry/
  // resize effects and the new-content effect below re-sync modelTopRef to
  // tailTop() whenever they think we're still following — correct once a
  // departure is real, but during the settle window it would erase the very
  // position the timer needs to see and silently cancel every debounced
  // follow-off before it can fire.
  const pendingDepartureRef = useRef(false)
  // The row whose fold control the reader last pressed, and when. Growth the reader causes
  // (expanding a card, opening a thread) grows down from the row's top, the
  // way it does on a page; everything else that changes size while following
  // keeps the newest message on the panel's bottom.
  const rowActedRef = useRef<{ key: string, at: number, prepend: boolean } | null>(null)
  // Opening a row can take the list off the bottom without a scroll.
  // Only closing that same row before the reader moves can undo it.
  const openedAtTailRef = useRef<string | null>(null)
  // When the reader last shortened a row while scrolled up, until
  // landReaderShrink has checked whether that left the last line too high.
  const readerShrankAtRef = useRef(0)
  // The two scroll-failure detectors (the tab must name the bug itself).
  // useState initializers hold the pure step machines from
  // chatScrollDetectors.mjs — stable per mount, never set, never rendered;
  // the machinery below feeds them write-only and the sampling effect emits.
  // Record-only: nothing here is read for control flow.
  const [reversalDetector] = useState(() => createReversalDetector())
  const [engageWatcher] = useState(() => createEngageWatcher())
  const emitChatScrollDetector = useCallback((msg: string, data: Record<string, unknown>) => {
    if (!onScrollAnomaly) return
    const rounded: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(data)) {
      rounded[key] = typeof value === 'number' ? Math.round(value * 10) / 10 : value
    }
    onScrollAnomaly(msg, rounded)
  }, [onScrollAnomaly])
  const didStartReachRef = useRef(false)
  const persistThrottleRef = useRef(0)
  const pendingPersistRef = useRef<Record<string, unknown> | null>(null)
  const didAdoptScrollRestoreRef = useRef(false)
  const pendingScrollRestoreRef = useRef<Record<string, unknown> | null>(null)
  const earlierHistoryWindowRef = useRef(initialHistoryWindow)
  const previousResetKeyRef = useRef(resetKey)
  const previousKeysRef = useRef<string[]>([])
  const [heightVersion, setHeightVersion] = useState(0)
  const [scrollVersion, setScrollVersion] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)
  const [endClearance, setEndClearance] = useState(0)
  // The gap after the last row counts toward the space reserved on Send.
  const replySpace = useMemo(() => reserved && endClearance
    ? { key: reserved.key, height: Math.max(0, reserved.height - endClearance) }
    : reserved, [reserved, endClearance])
  const applyPadding = useCallback(({ bottom, clearance }: AnchoredPadding) => {
    // A line can still be visible under the arrow. Scrolling it there
    // must still leave follow mode, with the same tolerance as before.
    const slack = bottom - clearance
    tailEpsRef.current = ANCHORED_BOTTOM_TOLERANCE_PX + slack
    departEpsRef.current = ANCHORED_FOLLOW_OFF_TOLERANCE_PX + slack
    setEndClearance(clearance)
  }, [])
  // The last height apply() was handed, kept across that effect's re-creations
  // so a real resize can be told from a re-measure. NaN until the first pass.
  const appliedViewportHeightRef = useRef(Number.NaN)
  const itemKeys = useMemo(() => items.map(item => String(item.key)), [items])
  const itemByKey = useMemo(() => new Map(items.map(item => [String(item.key), item])), [items])
  const itemKeySignature = useMemo(() => itemKeys.join('\u0001'), [itemKeys])

  const geometry = useMemo(() => {
    const starts = new Map<string, number>()
    const total = contentHeight(itemKeys, heightByKeyRef.current, replySpace, starts)
    return { starts, total }
  }, [heightVersion, itemKeys, replySpace])
  const geometryStartsRef = useRef(geometry.starts)
  geometryStartsRef.current = geometry.starts

  // While following, choose the mounted rows from the model's bottom. A
  // fold can move the DOM bottom before ResizeObserver updates the model.
  // Using that DOM position to choose rows would unmount the footer, pin
  // to the estimate, mount the footer again and repeat before paint.
  const tailWindowTop = Math.max(0, geometry.total - viewportHeight)
  // Protect the tail and the screen above it, matching the prefetch threshold.
  useLayoutEffect(() => {
    if (!onTailWindowChange || viewportHeight <= 0) return
    const cutoff = tailWindowTop - viewportHeight
    let start = itemKeys.length - 1
    while (start >= 0 && (geometry.starts.get(itemKeys[start]) ?? Infinity) >= cutoff) start--
    onTailWindowChange(itemKeys, start)
  }, [geometry, onTailWindowChange, itemKeys, tailWindowTop, viewportHeight])
  useLayoutEffect(() => () => onTailWindowChange?.(null, -1), [onTailWindowChange])
  const effectiveWindowTop = tailModeRef.current && !pendingDepartureRef.current
    ? tailWindowTop
    : Math.min(modelTopRef.current, tailWindowTop)
  const visibleStart = Math.max(0, effectiveWindowTop - ANCHORED_OVERSCAN_PX)
  const visibleEnd = effectiveWindowTop + viewportHeight + ANCHORED_OVERSCAN_PX
  const visibleItems = items.filter(item => {
    const key = String(item.key)
    const rowTop = geometry.starts.get(key) ?? 0
    const rowBottom = rowTop + (heightByKeyRef.current.get(key) ?? ANCHORED_ESTIMATED_ROW_HEIGHT)
    return rowBottom >= visibleStart && rowTop <= visibleEnd
  })
  const visibleItemKeySignature = visibleItems.map(item => String(item.key)).join('\u0001')

  // Rows render in flow at true heights; the model sums live ONLY in these
  // two spacers. A wrong estimate then shifts the rendered window uniformly
  // instead of warping rows against each other, and measuring a visible row
  // moves a spacer rather than repainting its neighbors. An empty window
  // means modelTop ran past the end (see the transient noted in
  // reconcileRowHeights), so the whole model stacks above.
  const firstVisibleKey = visibleItems.length ? String(visibleItems[0].key) : null
  const lastVisibleKey = visibleItems.length ? String(visibleItems[visibleItems.length - 1].key) : null
  const topSpacerHeight = firstVisibleKey
    ? (geometry.starts.get(firstVisibleKey) ?? 0)
    : (modelTopRef.current >= geometry.total ? geometry.total : 0)
  const lastVisibleBottom = lastVisibleKey
    ? (geometry.starts.get(lastVisibleKey) ?? 0)
      + (heightByKeyRef.current.get(lastVisibleKey) ?? ANCHORED_ESTIMATED_ROW_HEIGHT)
    : topSpacerHeight
  const bottomSpacerHeight = Math.max(0, geometry.total - lastVisibleBottom)
  // A chat shorter than the panel sits at its bottom and grows upward, as a
  // chat does, instead of filling from the top with new rows dropping down.
  // Every row of a short chat is rendered and so measured, which makes
  // geometry.total its true height. At the panel's height this is zero, so
  // crossing into a scrolling chat moves nothing.
  const leadSpace = Math.max(0, viewportHeight - geometry.total)

  // Content updates recreate itemKeys even when the tail row is unchanged.
  // Depending on that array re-runs the viewport effect, forcing layout and
  // another render in every chat panel. Only the last key is read here.
  // Cache the last row's flow box across repeated tailTop() reads (commits,
  // syncSensorExtent, reversalDetector, onScroll, persist) as long as nothing
  // that can move flow inside `.fleet-chat-anchored-slice` has changed.
  const lastItemKey = itemKeys[itemKeys.length - 1]
  const lastItemKeyRef = useRef(lastItemKey)
  lastItemKeyRef.current = lastItemKey

  // Pre-commit straddle capture: ONLY when off-tail AND the single row
  // straddling modelTop is about to mutate its content in this render, capture
  // its visible sub-block anchor while the pre-mutation DOM is still intact.
  // Zero DOM reads while tail-following, on unchanged renders, or for plain rows.
  if ((!tailModeRef.current || pendingDepartureRef.current) && rowElsRef.current.size > 0) {
    const curTop = modelTopRef.current
    for (const item of visibleItems) {
      const key = String(item.key)
      const rowTop = geometry.starts.get(key) ?? 0
      const rowH = heightByKeyRef.current.get(key) ?? ANCHORED_ESTIMATED_ROW_HEIGHT
      if (rowTop < curTop - 0.5 && rowTop + rowH > curTop + 0.5) {
        const prevItem = lastRowItemsRef.current.get(key)
        if (prevItem && !sameMessageListItem(prevItem, item)) {
          const existing = straddleAnchorRef.current
          if (!existing || existing.rowKey !== key || Math.abs(existing.modelTop - curTop) > 0.5) {
            const rowEl = rowElsRef.current.get(key)
            if (rowEl && rowHasTrackableSubBlocks(rowEl)) {
              const entries = captureStraddleSubBlockAnchor(rowEl, curTop - rowTop, measureCssScale(sensorRef.current))
              straddleAnchorRef.current = entries ? { rowKey: key, modelTop: curTop, entries } : null
            }
          }
        }
        break
      }
      if (rowTop >= curTop - 0.5) break
    }
  }
  const commitSeqRef = useRef(0)
  const lastRowBoxCacheRef = useRef<{
    row: HTMLDivElement
    topSpacerHeight: number
    visibleSig: string
    viewportHeight: number
    commitSeq: number
    top: number
    height: number
  } | null>(null)
  const tailTop = useCallback((nextViewportHeight = viewportHeight, includeReplySpace = true) => {
    // While measurements are suspended, the window and its bottom must
    // both use geometry.total. A folded row can otherwise move the last
    // row out of the window, then the estimate brings it straight back.
    const lastRow = !document.hidden && lastItemKey ? rowElsRef.current.get(lastItemKey) : null
    let renderedLastRowTop = Number.NaN
    let renderedLastRowHeight = Number.NaN
    if (lastRow) {
      const cached = lastRowBoxCacheRef.current
      if (
        cached
        && cached.row === lastRow
        && cached.topSpacerHeight === topSpacerHeight
        && cached.visibleSig === visibleItemKeySignature
        && cached.viewportHeight === viewportHeight
      ) {
        renderedLastRowTop = cached.top
        renderedLastRowHeight = cached.height
      } else {
        // Rows lay out in flow inside the slice, so the last row's offsetTop IS
        // its slice coordinate — honest by construction, no estimate in it. The
        // slice is the offsetParent (position: absolute), so no chain to walk.
        renderedLastRowTop = lastRow.offsetTop
        // A mounted row in a hidden panel has no measurable bottom.
        renderedLastRowHeight = lastRow.offsetHeight || Number.NaN
        if (Number.isFinite(renderedLastRowTop) && Number.isFinite(renderedLastRowHeight)) {
          lastRowBoxCacheRef.current = {
            row: lastRow,
            topSpacerHeight,
            visibleSig: visibleItemKeySignature,
            viewportHeight,
            commitSeq: commitSeqRef.current,
            top: renderedLastRowTop,
            height: renderedLastRowHeight,
          }
        }
      }
    }
    // The first paint uses the mounted rows before their heights enter
    // the model. Apply the same minimum there, in unscaled CSS pixels.
    const sent = includeReplySpace && lastRow && replySpace && rowElsRef.current.get(replySpace.key)
    if (sent && replySpace && sent.offsetHeight) {
      renderedLastRowHeight = Math.max(renderedLastRowHeight,
        sent.offsetTop + sent.offsetHeight + replySpace.height - renderedLastRowTop)
    }
    return anchoredTailTop({
      renderedLastRowTop,
      renderedLastRowHeight,
      viewportHeight: nextViewportHeight,
      fallbackTotal: geometry.total,
    })
  }, [geometry.total, lastItemKey, topSpacerHeight, viewportHeight, visibleItemKeySignature, replySpace])

  const lastReportedAtBottomRef = useRef<{ fn: (atBottom: boolean) => void, value: boolean } | null>(null)
  const syncAtBottom = useCallback((tail?: number) => {
    if (!onAtBottomChange) return
    const resolvedTail = reportLastRow && replySpace ? tailTop(viewportHeight, false) : tail ?? tailTop()
    const next = reportLastRow
      ? (tailModeRef.current && !pendingDepartureRef.current) || resolvedTail - modelTopRef.current <= departEpsRef.current + endClearance
      : Math.abs(modelTopRef.current - resolvedTail) <= tailEpsRef.current
    const prev = lastReportedAtBottomRef.current
    if (prev && prev.fn === onAtBottomChange && prev.value === next) return
    lastReportedAtBottomRef.current = { fn: onAtBottomChange, value: next }
    onAtBottomChange(next)
  }, [onAtBottomChange, reportLastRow, replySpace, tailTop, viewportHeight, endClearance])

  const clampTop = useCallback((top: number) => Math.max(0, Math.min(top, tailTop())), [tailTop])

  const scrollSnapshot = useCallback((requestedTop: number, nextTop: number, site: string | null = null) => {
    const el = scrollerRef.current
    const style = el ? getComputedStyle(el) : null
    const lastKey = itemKeys[itemKeys.length - 1]
    const lastRow = lastKey ? rowElsRef.current.get(lastKey) : null
    const slice = sliceRef.current
    const wheel = lastWheelRef.current
    const touch = lastTouchRef.current
    const key = lastKeyRef.current
    const departure = departureScrollRef.current
    const now = Date.now()
    return {
      site,
      requestedTop,
      modelTop: nextTop,
      tailTop: tailTop(),
      bottomDistance: tailTop() - nextTop,
      clamped: Math.abs(requestedTop - nextTop) > 0.5,
      sensorTop: el?.scrollTop ?? null,
      sensorReferenceTop: sensorTopRef.current,
      clientHeight: el?.clientHeight ?? null,
      scrollHeight: el?.scrollHeight ?? null,
      viewportHeight,
      paddingTop: style?.paddingTop ?? null,
      paddingBottom: style?.paddingBottom ?? null,
      borderTopWidth: style?.borderTopWidth ?? null,
      borderBottomWidth: style?.borderBottomWidth ?? null,
      overflowAnchor: style?.overflowAnchor ?? null,
      sliceTransform: slice ? getComputedStyle(slice).transform : null,
      lastRowTop: lastRow?.offsetTop ?? null,
      lastRowHeight: lastRow?.offsetHeight ?? null,
      wheelDeltaX: wheel?.deltaX ?? null,
      wheelDeltaY: wheel?.deltaY ?? null,
      wheelDeltaMode: wheel?.deltaMode ?? null,
      wheelAgeMs: wheel ? now - wheel.at : null,
      wheelGestureOwner: wheel?.owner ?? null,
      touchAgeMs: touch ? now - touch.at : null,
      key: key?.key ?? null,
      keyAgeMs: key ? now - key.at : null,
      departureScroll: departure ? {
        scrollTop: departure.scrollTop,
        scrollHeight: departure.scrollHeight,
        clientHeight: departure.clientHeight,
        prevSensorTop: departure.prevSensorTop,
        nativeMax: departure.nativeMax,
        clampGuard: departure.clampGuard,
        ageMs: now - departure.at,
        input: departure.input,
      } : null,
    }
  }, [itemKeys, tailTop, viewportHeight])

  // Keep one rendered viewport ahead of the reader. Event count cannot tell
  // us how much scroll distance a page bought, so each prepended page is
  // measured here; a short page triggers another request with a doubled
  // window, while clearing the floor resets the next guess to the normal page.
  const prefetchEarlierHistory = useCallback((top: number) => {
    // The buffer still trims to the live tail during the departure settle.
    // A fast older-page reply would be discarded without moving its boundary.
    if (pendingDepartureRef.current && tailModeRef.current) return
    const prefetching = shouldPrefetchEarlierChatHistory({ top, viewportHeight })
    if (!prefetching) {
      didStartReachRef.current = false
      earlierHistoryWindowRef.current = initialHistoryWindow
    }
    if (prefetching && !didStartReachRef.current) {
      didStartReachRef.current = true
      if (onStartReached?.(earlierHistoryWindowRef.current)) {
        earlierHistoryWindowRef.current = nextEarlierChatHistoryWindow(
          earlierHistoryWindowRef.current,
          initialHistoryWindow,
        )
      }
    }
  }, [initialHistoryWindow, onStartReached, viewportHeight])

  const setTailMode = useCallback((next: boolean, getDetail: () => Record<string, unknown>, requestedEarlier = false) => {
    if (tailModeRef.current === next) return
    tailModeRef.current = next
    onTailModeChange?.(next, getDetail())
    if (!next && !requestedEarlier) {
      // The buffer can now retain history. Re-arm even if a reply fetched
      // before departure was trimmed and therefore never moved its boundary.
      didStartReachRef.current = false
      prefetchEarlierHistory(modelTopRef.current)
    }
  }, [onTailModeChange, prefetchEarlierHistory])

  const setModelTop = useCallback((nextTop: number, opts?: { forceTail?: boolean, fromGesture?: boolean, gestureDown?: boolean, gestureUp?: boolean, horizontalPan?: boolean, pinDown?: boolean, clampToTail?: boolean }) => {
    const prevTop = modelTopRef.current
    // pinDown is the commit-effect's arrival pin: following holds the
    // newest message's bottom on the panel's bottom (anchoredFollowPin).
    // Off-tail anchor preservation passes clampToTail: false so shrinking or
    // disappearing rows below the reader never pull the visible content.
    const boundedNext = opts?.clampToTail === false ? Math.max(0, nextTop) : clampTop(nextTop)
    const top = opts?.pinDown ? anchoredFollowPin(prevTop, boundedNext, viewportHeight) : boundedNext
    modelTopRef.current = top
    // One tail read for the whole decision, so the direction below compares
    // like with like even while content grows underneath the gesture.
    const tail = tailTop()
    // Signed distances above the tail. Negative is past the bottom, which is
    // still the bottom — the tests treat it as arrived, never departed.
    const prevBottom = tail - prevTop
    const newBottom = tail - top
    const getDetail = () => scrollSnapshot(nextTop, modelTopRef.current)
    if (opts?.forceTail) {
      if (followOffSettleTimerRef.current) {
        window.clearTimeout(followOffSettleTimerRef.current)
        followOffSettleTimerRef.current = 0
      }
      pendingDepartureRef.current = false
      setTailMode(true, getDetail)
      engageWatcher.reset()
    } else if (opts?.fromGesture) {
      if (!opts.horizontalPan) openedAtTailRef.current = null
      reversalDetector.noteGesture()
      // Direction of motion decides follow intent, not distance. List-driven
      // moves (arrival anchors, measurement, restore) preserve intent; only
      // the reader's hand changes it, plus the explicit jump above.
      //
      // Arrival and departure take different radii. A downward gesture
      // that reaches the WIDE region is bottom-bound and re-engages: making
      // the reader land within 5px (9/29) stranded every glide that stopped
      // 6px short — follow off, jump button hidden inside the wide radius,
      // arrivals piling below an unmoving viewport — and the only recovery
      // was to scroll back up and down again. The 9/29 yank this tightness
      // was protecting against cannot come back through here: that yank was
      // LIST-DRIVEN re-engage (any anchor or reconcile move inside 40px
      // silently re-followed a dwelling reader), and no list-driven move
      // reaches this branch. A reader parked 30px up sits still, so no
      // gesture arrives and no arrival yanks them; only their own downward
      // hand re-engages. The decision lives in chatGestureFollowIntent.mjs
      // (unit-tested): the hand's direction, not the model's displacement,
      // since a clamp or tail growth between samples can invert displacement
      // under a steady push.
      const gestureIntent = decideGestureFollowIntent({
        newBottom,
        prevBottom,
        tailEps: tailEpsRef.current,
        departEps: departEpsRef.current,
        following: tailModeRef.current,
        gestureDown: opts?.gestureDown === true,
        gestureUp: opts?.gestureUp === true,
        settleArmed: followOffSettleTimerRef.current !== 0,
        horizontalPan: opts?.horizontalPan === true,
      })
      if (gestureIntent === 'engage') {
        // Moving down into the bottom region: re-engage. A momentum glide
        // that stops short OUTSIDE the region is not an arrival and stays
        // off; one that reaches it was bottom-bound.
        if (followOffSettleTimerRef.current) {
          window.clearTimeout(followOffSettleTimerRef.current)
          followOffSettleTimerRef.current = 0
        }
        pendingDepartureRef.current = false
        // The gesture may stop partway through the footer. Pin the slice
        // now, even if the rendered window stays the same until an arrival.
        modelTopRef.current = anchoredFollowPin(top, tail, viewportHeight)
        setTailMode(true, getDetail)
      } else if (gestureIntent === 'arm-departure') {
        // Moving up past the tight radius while following: arm a departure.
        // The settle gives an ordinary bounce a chance to return on its own
        // before it counts as leaving; only staying away commits.
        pendingDepartureRef.current = true
        departureScrollRef.current = lastUpScrollRef.current
        followOffSettleTimerRef.current = window.setTimeout(() => {
          followOffSettleTimerRef.current = 0
          pendingDepartureRef.current = false
          if (!tailModeRef.current) return
          // Returning gestures and explicit tail jumps cancel this timer above.
          // If it survives, commit the departure: row-size compensation can
          // put the model past the tail geometry captured when it was armed,
          // without the reader returning to the bottom.
          setTailMode(false, () => scrollSnapshot(modelTopRef.current, modelTopRef.current, 'gesture'))
        }, ANCHORED_FOLLOW_OFF_SETTLE_MS)
      }
      // After the re-engage decision above, so a re-engaging sample resets
      // the dwell instead of feeding it.
      const engageEvt = engageWatcher.noteGestureSample({
        inRegion: newBottom <= tailEpsRef.current,
        following: tailModeRef.current,
        newBottom,
      })
      if (engageEvt) emitChatScrollDetector('tail-engage-failure', { ...engageEvt, tailEpsPx: tailEpsRef.current })
    }
    syncAtBottom(tail)
    if (!straddleAnchorRef.current?.rekeyed) prefetchEarlierHistory(modelTopRef.current)
    setScrollVersion(version => version + 1)
  }, [clampTop, emitChatScrollDetector, engageWatcher, prefetchEarlierHistory, reversalDetector, scrollSnapshot, setTailMode, syncAtBottom, tailTop, viewportHeight])

  // An older page re-arms the request. The latch above also resets when the
  // first rendered row changes, but a page can hold only events the panel
  // does not render (agent diagnostics in a human's chat, quiet DM traffic):
  // the rows stay the same, the latch stayed set, and a reader at the top could
  // never ask for anything older again. The boundary moves whatever renders.
  //
  // The FIRST boundary counts too. A panel opened on a filter whose buffer is
  // empty has no boundary when it mounts, so its mount-time request had
  // nothing to ask from; the first page then gives it one, and if that page
  // does not fill the viewport (a short DM, or rows that do not render) the
  // panel must keep paging from there rather than wait for a gesture that a
  // list with nothing to scroll can never produce.
  const previousHistoryBoundaryRef = useRef(historyBoundary)
  const isHistoryArrival = useEffectEvent(() => historyBoundary && historyBoundary !== previousHistoryBoundaryRef.current)
  useEffect(() => {
    // A replacement beyond overscan mounts on the scroll render. Wait for
    // its measured position before deciding whether another page is needed.
    if (straddleAnchorRef.current?.rekeyed) return
    const previous = previousHistoryBoundaryRef.current
    previousHistoryBoundaryRef.current = historyBoundary
    if (!historyBoundary || previous === historyBoundary) return
    didStartReachRef.current = false
    prefetchEarlierHistory(modelTopRef.current)
  }, [historyBoundary, prefetchEarlierHistory, scrollVersion])

  // The sensor ends where the model reaches the tail, so the reader's own
  // scrolling stops at the newest message natively: the browser's ordinary
  // edge (and its elastic bounce on a phone) instead of a scroll past the tail
  // that onScroll then had to undo. Undoing it wrote scrollTop on every scroll
  // event of a touch drag and its momentum glide, the one writer the scroll
  // model forbids (docs/chat-rendering.md, "Who owns the scroll position"):
  // the compositor painted the content past the bottom, the write snapped it
  // back, and that write was itself a scroll event -- the high-frequency
  // vibration with doubled text seen on a phone at the bottom of a chat.
  //
  // A free gesture moves sensorTop and modelTop together, so the extent holds
  // through it and is rewritten only when the model or the tail moves without
  // the hand. The gap is never negative, so a model past the tail (rows
  // shrinking below an off-tail reader) never clamps the native position
  // under the reader.
  //
  // The height is exact. Rounded up, the native range ran a pixel or two past
  // the tail, and a push into the bottom left the newest message resting that
  // far too high. It is compared as the number written, not read back from
  // style.height, which Chrome serializes at this size as `1.00006e+07px`.
  const sensorHeightRef = useRef<{ el: HTMLDivElement, height: number } | null>(null)
  const syncSensorExtent = useCallback((nextViewportHeight = viewportHeight) => {
    const tail = tailTop(nextViewportHeight)
    const max = sensorTopRef.current + Math.max(0, tail - modelTopRef.current)
    sensorMaxRef.current = max
    const sensor = sensorRef.current
    const height = max + nextViewportHeight
    const written = sensorHeightRef.current
    if (sensor && (written?.el !== sensor || written.height !== height)) {
      sensorHeightRef.current = { el: sensor, height }
      sensor.style.height = `${height}px`
    }
    return tail
  }, [tailTop, viewportHeight])

  // Place the slice at the current sensor and model positions now, rather than
  // on the render a frame later.
  const syncSlice = useCallback((nextViewportHeight = viewportHeight) => {
    const slice = sliceRef.current
    if (!slice) return
    const total = contentHeight(itemKeys, heightByKeyRef.current, replySpace)
    slice.style.transform = `translateY(${sensorTopRef.current - modelTopRef.current + Math.max(0, nextViewportHeight - total)}px)`
    onLayoutChange?.(scrollerRef.current)
  }, [itemKeys, viewportHeight, onLayoutChange, replySpace])

  const sensorInputsRef = useRef<unknown[] | null>(null)
  const inCommitPhaseRef = useRef(false)
  const pendingRecenterRef = useRef<HTMLDivElement | null>(null)
  const pendingSliceSyncRef = useRef(false)
  const actedGrowthInCommitRef = useRef(false)

  // First layout effect of every commit: marks the read phase so sensor/slice
  // DOM writes wait until all read effects finish (no read-after-write thrash).
  useLayoutEffect(() => {
    commitSeqRef.current += 1
    inCommitPhaseRef.current = true
    actedGrowthInCommitRef.current = false
    if (dirtyRowKeysRef.current.size > 0 || measureAllRowsRef.current) {
      lastRowBoxCacheRef.current = null
    }
  })

  const recenterTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(recenterTimerRef.current), [])
  const writeRecenteredSensor = useCallback((el: HTMLDivElement) => {
    // Never write scrollTop while a finger or pointer owns the scroller;
    // keep the slice and sensor extent synced without interrupting touch/momentum.
    if (touchHeldRef.current || pointerHeldRef.current) {
      const tail = syncSensorExtent()
      syncSlice()
      return tail
    }
    clearTimeout(recenterTimerRef.current)
    sensorTopRef.current = ANCHORED_SENSOR_MID
    const tail = syncSensorExtent()
    if (Math.abs(el.scrollTop - ANCHORED_SENSOR_MID) > 0.5) {
      el.scrollTop = ANCHORED_SENSOR_MID
    }
    const slice = sliceRef.current
    if (slice) {
      const total = contentHeight(itemKeys, heightByKeyRef.current, replySpace)
      slice.style.transform = `translateY(${ANCHORED_SENSOR_MID - modelTopRef.current + Math.max(0, viewportHeight - total)}px)`
    }
    onLayoutChange?.(el)
    return tail
  }, [itemKeys, syncSensorExtent, syncSlice, viewportHeight, onLayoutChange, replySpace])

  const recenterSensor = useCallback((el: HTMLDivElement) => {
    if (inCommitPhaseRef.current) {
      pendingRecenterRef.current = el
      return
    }
    writeRecenteredSensor(el)
  }, [writeRecenteredSensor])
  // Always the latest one: a timer set before messages arrived has to place the
  // list with them in it.
  const latestRecenterRef = useRef(recenterSensor)
  useLayoutEffect(() => { latestRecenterRef.current = recenterSensor }, [recenterSensor])
  const recenterWhenPaused = useCallback(function whenPaused() {
    const el = scrollerRef.current
    if (!el || !hasDrifted(sensorTopRef.current)) return
    // A finger resting on the list can move again without lifting.
    if (touchHeldRef.current || pointerHeldRef.current) recenterTimerRef.current = setTimeout(whenPaused, ANCHORED_SENSOR_PAUSE_MS)
    else latestRecenterRef.current(el)
  }, [])

  const scrollToTail = useCallback(() => {
    // Explicit jump to the bottom must read live DOM flow geometry, never a
    // cached last-row box that may predate an async fold/status/DOM mutation.
    lastRowBoxCacheRef.current = null
    setModelTop(tailTop(), { forceTail: true })
    const el = scrollerRef.current
    if (el) recenterSensor(el)
  }, [recenterSensor, setModelTop, tailTop])

  const isAtTail = useCallback(() => {
    lastRowBoxCacheRef.current = null
    return Math.abs(modelTopRef.current - tailTop()) <= tailEpsRef.current
  }, [tailTop])

  const scrollToKey = useCallback((key: string) => {
    const heightOf = (k: string) => heightByKeyRef.current.get(k) ?? ANCHORED_ESTIMATED_ROW_HEIGHT
    const start = chatScrollStartOf(itemKeys, heightOf, key)
    if (start === null || !Number.isFinite(start) || start < 0) return false
    openedAtTailRef.current = null
    const top: number = start
    setModelTop(top)
    setTailMode(false, () => scrollSnapshot(top, modelTopRef.current, 'jump-to-message'))
    return true
  }, [itemKeys, scrollSnapshot, setModelTop, setTailMode])

  // Remember a logical row and offset across the temporary index view. Sensor
  // scrollTop alone is meaningless here: the list recentres the sensor.
  const beforeMaximize = useRef<{ resetKey: string; anchor: ReturnType<typeof anchorChatScrollPosition>; anchorHeight?: number } | null>(null)
  useLayoutEffect(() => {
    if (!maximized && !beforeMaximize.current) return
    const heightOf = (k: string) => heightByKeyRef.current.get(k) ?? ANCHORED_ESTIMATED_ROW_HEIGHT
    if (maximized) {
      if (!beforeMaximize.current) {
        const following = tailModeRef.current && !pendingDepartureRef.current
        const anchor = following ? null : anchorChatScrollPosition(itemKeys, heightOf, modelTopRef.current)
        beforeMaximize.current = { resetKey, anchor, anchorHeight: anchor ? heightByKeyRef.current.get(anchor.anchorKey) : undefined }
      }
      return
    }
    const saved = beforeMaximize.current
    beforeMaximize.current = null
    if (!saved || saved.resetKey !== resetKey) return
    if (!saved.anchor) {
      scrollToTail()
      return
    }
    // The offset was taken inside the anchor row at the width the panel
    // returns to. While maximized the row was measured at another width, and
    // measured back at this one it would count as growth above the reader
    // and push the reader down. Its height at this width is the one it had.
    if (saved.anchorHeight !== undefined && heightByKeyRef.current.get(saved.anchor.anchorKey) !== saved.anchorHeight) {
      heightByKeyRef.current.set(saved.anchor.anchorKey, saved.anchorHeight)
      setHeightVersion(version => version + 1)
    }
    const start = chatScrollStartOf(itemKeys, heightOf, saved.anchor.anchorKey)
    if (start === null) return
    const top = start + saved.anchor.anchorOffset
    setModelTop(top, { clampToTail: false })
    setTailMode(false, () => scrollSnapshot(top, modelTopRef.current, 'anchor-restore'))
  }, [maximized, itemKeys, resetKey, scrollSnapshot, scrollToTail, setModelTop, setTailMode])

  useImperativeHandle(ref, () => ({
    scrollToTail,
    isAtTail,
    shouldPreserveScroll: () => !tailModeRef.current || pendingDepartureRef.current || pendingScrollRestoreRef.current !== null,
    scrollToKey,
  }), [isAtTail, scrollToTail, scrollToKey])

  useEffect(() => () => {
    if (followOffSettleTimerRef.current) window.clearTimeout(followOffSettleTimerRef.current)
  }, [])

  const followClampedWheelRef = useRef<((el: HTMLDivElement) => void) | null>(null)
  useLayoutEffect(() => {
    followClampedWheelRef.current = el => {
      if (tailModeRef.current || touchHeldRef.current || pointerHeldRef.current || collapseLandingTopRef.current !== null) return
      const nativeTop = el.scrollTop
      if (Math.abs(nativeTop - sensorTopRef.current) > 0.5) return
      if (Math.abs(nativeTop - (el.scrollHeight - el.clientHeight)) > 0.5) return
      if (viewportHeight <= 0 || Math.abs(anchoredViewportGeometry(el).viewportHeight - viewportHeight) > 1) return

      // A wheel absorbed by the native edge emits no scroll event. Recheck
      // the live last row in case growth has moved the bottom since measurement.
      lastRowBoxCacheRef.current = null
      const tail = tailTop()
      if (!lastRowBoxCacheRef.current || modelTopRef.current <= tail + 0.5) return
      setModelTop(tail, { fromGesture: true, gestureDown: true })
      syncSlice()
      syncSensorExtent()
    }
  }, [setModelTop, syncSensorExtent, syncSlice, tailTop, viewportHeight])

  const setScrollerRef = useCallback((el: HTMLDivElement | null) => {
    // CanvasClipPanel's own wheel-capture handler (a capture-phase ancestor
    // listener) claims wheel events over a chat log rendered inside the Fleet
    // HUD before they ever bubble to our onWheel below — capture runs
    // top-down, so an ancestor always wins the race, and it must
    // stopImmediatePropagation to keep that same wheel from also panning/
    // zooming the HUD's camera. It still has to move this element itself, so
    // it writes scrollTop directly and needs a way to tell us that was real
    // wheel input. `fleet-user-scroll` used to be that way and nothing has
    // ever listened for it (docs/chat-rendering.md errata). This DOM-attached
    // callback is the real one — anyone holding this exact node, without a
    // React ref into this instance, can call it.
    const anchoredEl = scrollerRef.current as (HTMLDivElement & {
      __tldaNoteWheelIntent?: MessageListWheelIntent | null
      __tldaNoteCollapseLanding?: ((top: number | null) => void) | null
    }) | null
    if (anchoredEl) {
      anchoredEl.__tldaNoteWheelIntent = null
      anchoredEl.__tldaNoteCollapseLanding = null
    }
    collapseLandingTopRef.current = null
    scrollerRef.current = el
    setScroller?.(el)
    if (el) {
      sensorTopRef.current = ANCHORED_SENSOR_MID
      el.scrollTop = ANCHORED_SENSOR_MID
      const { viewportHeight: nextHeight, padding } = anchoredViewportGeometry(el)
      applyPadding(padding)
      setViewportHeight(nextHeight)
      const decorated = el as HTMLDivElement & {
        __tldaNoteWheelIntent?: MessageListWheelIntent
        __tldaNoteCollapseLanding?: (top: number | null) => void
      }
      decorated.__tldaNoteWheelIntent = (deltaY, deltaMode, deltaX, owner, clampedDown) => {
        lastWheelRef.current = { at: Date.now(), deltaY, deltaMode, deltaX, owner }
        if (clampedDown) followClampedWheelRef.current?.(el)
      }
      decorated.__tldaNoteCollapseLanding = top => {
        lastRowBoxCacheRef.current = null
        collapseLandingTopRef.current = top
      }
    }
  }, [setScroller, applyPadding])

  // One ResizeObserver per scroller element, kept across the effect below. The
  // effect re-runs whenever tailTop()'s identity changes — after every row
  // measurement — and used to re-measure the scroller with getComputedStyle and
  // clientHeight and construct a fresh observer each time, whose first callback
  // applied and rendered once more. In a busy tab that path was a forced style
  // and layout per arrival in every mounted panel. Between resizes the scroller's
  // height is the one the observer last reported, so the re-run applies that.
  const scrollerObservationRef = useRef<{
    el: HTMLElement
    observer: ResizeObserver
    height: number
    padding: AnchoredPadding
  } | null>(null)
  const applyViewportRef = useRef<(nextHeight: number, padding: AnchoredPadding) => void>(() => {})
  useEffect(() => () => {
    scrollerObservationRef.current?.observer.disconnect()
    scrollerObservationRef.current = null
  }, [])

  const applyViewport = useCallback((nextHeight: number, padding: AnchoredPadding) => {
    const el = scrollerRef.current
    if (!el) return
    applyPadding(padding)
    const previousHeight = appliedViewportHeightRef.current
    const viewportResized = Number.isFinite(previousHeight) && Math.abs(nextHeight - previousHeight) > 0.5
    appliedViewportHeightRef.current = nextHeight
    // A taller scroller has already clamped scrollTop: the layout that grew
    // it ran before this callback. The clamp's scroll event comes later, and
    // when it comes after this render has rewritten the sensor for the new
    // height, onScroll can no longer tell it from a scroll up and arms a
    // departure. Take the clamped position as the sensor's here, so that
    // event carries no movement. Layout is clean inside the observer, so the
    // read costs nothing.
    if (viewportResized && nextHeight > previousHeight) {
      const nativeTop = el.scrollTop
      if (nativeTop < sensorTopRef.current - 0.5) sensorTopRef.current = nativeTop
    }
    setViewportHeight(nextHeight)
    const nextTailTop = tailTop(nextHeight)
    const previousTop = modelTopRef.current
    if (tailModeRef.current && !pendingDepartureRef.current) {
      modelTopRef.current = viewportResized ? nextTailTop : anchoredFollowPin(modelTopRef.current, nextTailTop, nextHeight)
    } else if (viewportResized) {
      // Off-tail viewport resize (e.g. mobile URL bar or composer resize):
      // never clamp against an unmeasured 80px-per-row estimate when the tail
      // row is not rendered, and never clamp under an active touch/momentum scroll.
      const tailRendered = !!lastItemKeyRef.current && rowElsRef.current.has(lastItemKeyRef.current)
      const inputActive = touchHeldRef.current || pointerHeldRef.current
        || (lastUserScrollAtRef.current > 0 && Date.now() - lastUserScrollAtRef.current < ANCHORED_MOMENTUM_CONTINUATION_MS)
      if (shouldClampOffTailViewportResize({ nextTailTop, tailRendered, inputActive })) {
        modelTopRef.current = Math.max(0, Math.min(modelTopRef.current, nextTailTop))
      }
    }
    if (viewportResized || Math.abs(modelTopRef.current - previousTop) > 0.5) {
      if (!inCommitPhaseRef.current) {
        syncSlice(nextHeight)
        syncSensorExtent(nextHeight)
      }
      setScrollVersion(version => version + 1)
    } else if (!inCommitPhaseRef.current) {
      // Width-only or padding resize outside a commit can move tailTop without
      // changing viewportHeight or modelTop; keep sensorMax and atBottom synced.
      syncSensorExtent(nextHeight)
    }
    syncAtBottom(nextTailTop)
    onLayoutChange?.(el)
  }, [syncAtBottom, syncSensorExtent, syncSlice, tailTop, onLayoutChange, applyPadding])
  applyViewportRef.current = applyViewport

  useLayoutEffect(() => {
    const el = scrollerRef.current
    if (!el) {
      scrollerObservationRef.current?.observer.disconnect()
      scrollerObservationRef.current = null
      return
    }
    let observed = scrollerObservationRef.current
    if (observed?.el !== el) {
      observed?.observer.disconnect()
      // A new scroller has no entry to read yet, so it measures once.
      const initial = anchoredViewportGeometry(el)
      const observation = {
        el,
        observer: new ResizeObserver(entries => {
          const entry = entries[entries.length - 1]
          if (!entry) return
          lastRowBoxCacheRef.current = null
          const next = anchoredGeometryFromEntry(el, entry, observation.padding)
          observation.height = next.viewportHeight
          observation.padding = next.padding
          applyViewportRef.current(next.viewportHeight, next.padding)
        }),
        height: initial.viewportHeight,
        padding: initial.padding,
      }
      observation.observer.observe(el)
      scrollerObservationRef.current = observed = observation
      applyViewportRef.current(observed.height, observed.padding)
    }
  })

  useLayoutEffect(() => {
    const wasReset = previousResetKeyRef.current !== resetKey
    const previousKeys = previousKeysRef.current
    previousResetKeyRef.current = resetKey
    previousKeysRef.current = itemKeys
    if (wasReset) {
      // The scroller survives a filter change. A glide from the old chat
      // must not seed another departure. Keep physical holds so we still
      // avoid writing scrollTop under a finger until it lifts.
      lastWheelRef.current = null
      lastTouchRef.current = null
      lastKeyRef.current = null
      lastPointerAtRef.current = null
      lastPointerMoveAtRef.current = null
      lastUserScrollAtRef.current = 0
      lastReboundAtRef.current = null
      lastUpScrollRef.current = null
      departureScrollRef.current = null
      collapseLandingTopRef.current = null
      rowActedRef.current = null
      openedAtTailRef.current = null
      readerShrankAtRef.current = 0
    }
    if (previousKeys.length && itemKeys[0] !== previousKeys[0]) didStartReachRef.current = false
    // A persisted scroll anchor is adopted once per mount and stays pending
    // until it restores or is abandoned: the first population regularly
    // precedes the synced filter and the row the anchor names, so refusing
    // once would burn the restore on mount settling. A pending restore retries
    // on every population while the reader sits where the mount put them; the
    // reader moving off, or a genuine filter change, abandons it.
    if (persistKey && !didAdoptScrollRestoreRef.current) {
      didAdoptScrollRestoreRef.current = true
      if (previousKeys.length === 0) {
        const adopted = readChatScrollState(browserLocalStorage(), chatScrollStoreKey(persistKey))
        if (adopted && adopted.tail !== true) pendingScrollRestoreRef.current = adopted
        else if (homeKey) pendingScrollRestoreRef.current = { v: CHAT_SCROLL_STORE_VERSION, home: true, anchorKey: homeKey, anchorOffset: 0, tail: false }
      }
    }
    const pendingRestore = persistKey ? pendingScrollRestoreRef.current : null
    if (pendingRestore?.home && !resetKey) {
      scrollToTail()
      return
    }
    if (pendingRestore) {
      const heightOf = (key: string) => heightByKeyRef.current.get(key) ?? ANCHORED_ESTIMATED_ROW_HEIGHT
      // Still-at-tail is read from follow state, not geometry: calling
      // tailTop() here would need it in the effect deps, and it churns on
      // every re-measure — re-running this effect mid-settle re-pins the list
      // to the tail on every scroll. Following with no departure pending is
      // exactly "the reader sits where the mount put them".
      const atTail = tailModeRef.current && !pendingDepartureRef.current
      const decision = decideScrollRestore({
        // A home anchor is for whatever filter the mini chat has; the first
        // population often precedes the synced filter, so it takes the current one.
        saved: pendingRestore.home ? { ...pendingRestore, filterKey: resetKey } : pendingRestore,
        resetKey,
        atTail,
        startOf: (key: string) => chatScrollStartOf(itemKeys, heightOf, key),
      })
      if (decision.action === 'restore' && decision.top != null) {
        const { anchorKey, anchorOffset } = pendingRestore
        if (typeof anchorKey === 'string' && typeof anchorOffset === 'number' && !heightByKeyRef.current.has(anchorKey)) {
          // On a cold mount the default height can put this offset past the
          // anchor. Measurement then treats the anchor's growth as entirely
          // above the viewport and carries the reader into a different row.
          const row = rowElsRef.current.get(anchorKey)
          const measuredHeight = row && cssHeightFromRowRect(row, row.getBoundingClientRect(), detectCssScale(sensorRef.current))
          const estimatedHeight = Math.max(ANCHORED_ESTIMATED_ROW_HEIGHT, anchorOffset + 1)
          heightByKeyRef.current.set(anchorKey, measuredHeight && measuredHeight > 0 ? measuredHeight : estimatedHeight)
          setHeightVersion(version => version + 1)
        }
        setModelTop(decision.top, { clampToTail: false })
        // setModelTop arms the follow-off settle timer, but the reader was
        // already away from the tail before the reload — commit that now,
        // or a live arrival inside the settle window yanks back to the tail.
        setTailMode(false, () => scrollSnapshot(decision.top as number, modelTopRef.current, 'reload-restore'))
        pendingScrollRestoreRef.current = null
        if (scrollerRef.current) recenterSensor(scrollerRef.current)
        return
      }
      if (decision.action === 'hold') {
        scrollToTail()
        return
      }
      pendingScrollRestoreRef.current = null
    }
    // An armed-but-uncommitted departure (the follow-off settle window) is NOT
    // following for this purpose. The reader has moved and the rendered
    // position already reflects it; scrollToTail here would yank them back to
    // the tail and silently cancel the departure, so under a steady stream of
    // arrivals follow-off can never commit and scrolling up feels like
    // fighting the list. The resize and reconcile paths already respect
    // pendingDepartureRef for exactly this reason. Take the anchor path
    // instead so arrivals hold the reader's content still; the settle timer
    // commits follow-off if they stay away, and a return to the bottom
    // re-engages follow through setModelTop.
    if (wasReset || previousKeys.length === 0) {
      scrollToTail()
      return
    }
    // Arrival while following: the newest message's bottom goes to the
    // panel's bottom (anchoredFollowPin). Mount/reset above and the jump
    // button and go-to-tail loop use scrollToTail, which lands the same place.
    if (tailModeRef.current && !pendingDepartureRef.current) {
      lastRowBoxCacheRef.current = null
      const nextTail = tailTop()
      reversalDetector.noteCommit('arrival', nextTail - modelTopRef.current)
      setModelTop(nextTail, { forceTail: true, pinDown: true })
      const commitScroller = scrollerRef.current
      if (commitScroller) {
        // Sync the slice and sensor extent without touching scrollTop. Going
        // back to the middle waits for a pause (onScroll).
        pendingSliceSyncRef.current = true
      }
      return
    }
    const oldTop = modelTopRef.current
    const prevStarts: { key: string, start: number }[] = []
    let anchorIndex = -1
    let anchorOffset = 0
    let cursor = 0
    for (let i = 0; i < previousKeys.length; i++) {
      const key = previousKeys[i]
      const h = heightByKeyRef.current.get(key) ?? ANCHORED_ESTIMATED_ROW_HEIGHT
      prevStarts.push({ key, start: cursor })
      if (anchorIndex < 0 && cursor + h > oldTop) {
        anchorIndex = i
        anchorOffset = oldTop - cursor
      }
      cursor += h
    }
    if (anchorIndex < 0 && prevStarts.length > 0) {
      // oldTop can sit past sum(previousKeys) when a row below the reader
      // shrunk without clamping modelTop. Anchor to the last prior row rather
      // than defaulting to previousKeys[0] and jumping to the top of history.
      anchorIndex = prevStarts.length - 1
      anchorOffset = oldTop - prevStarts[anchorIndex].start
    }
    let nextAnchoredTop = oldTop
    if (anchorIndex >= 0) {
      const anchorKey = prevStarts[anchorIndex].key
      const directStart = geometry.starts.get(anchorKey)
      if (directStart !== undefined) {
        nextAnchoredTop = directStart + anchorOffset
      } else {
        const previousKeySet = new Set(previousKeys)
        const prevNeighborKey = anchorIndex > 0 ? prevStarts[anchorIndex - 1].key : null
        const prevNeighborIdx = prevNeighborKey !== null ? itemKeys.indexOf(prevNeighborKey) : -1
        const candidateIdx = anchorIndex === 0 ? 0 : (prevNeighborIdx >= 0 ? prevNeighborIdx + 1 : -1)
        let candidateKey = candidateIdx >= 0 && candidateIdx < itemKeys.length ? itemKeys[candidateIdx] : null
        const passage = straddleAnchorRef.current
        if (anchorIndex === 0 && passage?.rowKey === anchorKey && isHistoryArrival()) {
          // Older rows can precede the expanded group. Temporarily aim at
          // the end of the new prefix so even a distant group gets measured.
          const survivor = itemKeys.findIndex(key => previousKeySet.has(key))
          const key = itemKeys[(survivor < 0 ? itemKeys.length : survivor) - 1]
          if (key) {
            candidateKey = key
            straddleAnchorRef.current = { ...passage, rowKey: key, rekeyed: true }
          }
        }
        const replacementStart = candidateKey && !previousKeySet.has(candidateKey)
          ? geometry.starts.get(candidateKey)
          : undefined
        if (replacementStart !== undefined && straddleAnchorRef.current?.rekeyed) {
          nextAnchoredTop = replacementStart
        } else if (candidateKey && replacementStart !== undefined) {
          // In-place re-key (e.g. optimistic tmp row bound to its db id): carry
          // the measured height onto the replacement key so geometry and
          // reconcileRowHeights never double-adjust or flash an 80px estimate.
          const oldAnchorHeight = heightByKeyRef.current.get(anchorKey)
          if (oldAnchorHeight !== undefined && !heightByKeyRef.current.has(candidateKey)) {
            heightByKeyRef.current.set(candidateKey, oldAnchorHeight)
            setHeightVersion(version => version + 1)
          }
          nextAnchoredTop = replacementStart + anchorOffset
        } else {
          // Pure removal of the anchor row: if a surviving row below it exists,
          // preserve that row's screen offset; otherwise (trailing row cleared)
          // anchor off the nearest surviving predecessor above.
          let anchored = false
          for (let k = anchorIndex + 1; k < prevStarts.length; k++) {
            const survNextStart = geometry.starts.get(prevStarts[k].key)
            if (survNextStart !== undefined) {
              nextAnchoredTop = Math.max(0, survNextStart - (prevStarts[k].start - oldTop))
              anchored = true
              break
            }
          }
          if (!anchored) {
            for (let j = anchorIndex - 1; j >= 0; j--) {
              const survPrevStart = geometry.starts.get(prevStarts[j].key)
              if (survPrevStart !== undefined) {
                nextAnchoredTop = survPrevStart + (oldTop - prevStarts[j].start)
                break
              }
            }
          }
        }
      }
    }
    setModelTop(nextAnchoredTop, { clampToTail: false })
    // Hands-off strand check: an arrival that finds the reader in the bottom
    // region but off follow means arrivals piling below an unmoving
    // viewport. The pending-departure gate inside keeps an armed departure
    // from reporting as a failure.
    const pileEvt = engageWatcher.noteArrivalWhileOff({
      bottomDistance: tailTop() - modelTopRef.current,
      eps: tailEpsRef.current,
      pendingDeparture: pendingDepartureRef.current,
      commitKind: 'arrival',
    })
    if (pileEvt) emitChatScrollDetector('tail-engage-failure', { ...pileEvt, tailEpsPx: tailEpsRef.current })
  }, [itemKeySignature, resetKey, persistKey])

  // Persist the reader's anchor so a reload lands where they were. Runs after
  // scroll renders (geometryVersion moves on every setModelTop) and after new
  // content, throttled; pagehide flushes the trailing write. Skipped while the
  // list is empty so a mount never overwrites a good record with the tail.
  useEffect(() => {
    if (!persistKey || itemKeys.length === 0) return
    const heightOf = (key: string) => heightByKeyRef.current.get(key) ?? ANCHORED_ESTIMATED_ROW_HEIGHT
    const atBottom = Math.abs(modelTopRef.current - tailTop()) <= tailEpsRef.current
    const anchor = atBottom ? null : anchorChatScrollPosition(itemKeys, heightOf, modelTopRef.current)
    const state = anchor
      ? { v: CHAT_SCROLL_STORE_VERSION, filterKey: resetKey, tail: false, ...anchor }
      : { v: CHAT_SCROLL_STORE_VERSION, filterKey: resetKey, tail: true }
    pendingPersistRef.current = state
    const now = Date.now()
    if (now - persistThrottleRef.current < 500) return
    persistThrottleRef.current = now
    pendingPersistRef.current = null
    writeChatScrollState(browserLocalStorage(), chatScrollStoreKey(persistKey), state)
  }, [heightVersion, scrollVersion, itemKeySignature, resetKey, persistKey, tailTop])

  useEffect(() => {
    if (!persistKey) return
    const flush = () => {
      if (!pendingPersistRef.current) return
      writeChatScrollState(browserLocalStorage(), chatScrollStoreKey(persistKey), pendingPersistRef.current)
      pendingPersistRef.current = null
    }
    window.addEventListener('pagehide', flush)
    return () => window.removeEventListener('pagehide', flush)
  }, [persistKey])

  // Collapsing a row near the end can leave too little below it to fill the
  // panel. The reader asked for that, so bring the last line down to the
  // panel's bottom and follow again. If the last line is still below the
  // bottom, their place holds. Content that shrinks by itself never comes here.
  const landReaderShrink = useCallback(() => {
    if (!readerShrankAtRef.current) return false
    if (Date.now() - readerShrankAtRef.current > ROW_ACTED_WINDOW_MS) {
      readerShrankAtRef.current = 0
      return false
    }
    // The collapse's own scroll is still to come, or the last row is about to
    // mount: keep the request for the pass that follows.
    if (collapseLandingTopRef.current !== null) return false
    if (!lastItemKey || !rowElsRef.current.has(lastItemKey)) return false
    readerShrankAtRef.current = 0
    if (tailModeRef.current && !pendingDepartureRef.current) return false
    const tail = tailTop()
    if (modelTopRef.current < tail - 0.5) return false
    setModelTop(tail, { forceTail: true })
    return true
  }, [lastItemKey, setModelTop, tailTop])

  // Re-measure the rendered rows that may have changed and absorb the difference.
  //
  // Called from two places, and it must be both. The layout effect below covers
  // a height change that came WITH a render. `rowSizeObserverRef` covers one
  // that did not, which is the larger half: a thread card's body arriving, the
  // expand/collapse control writing `style.display` directly, a nested React
  // root re-rendering on its own schedule, an image resolving its intrinsic
  // size. docs/chat-rendering.md § "Row height changes after measurement"
  // enumerates them and says the ResizeObserver is what reacts to them — that
  // observer watched Virtuoso's item list and went away with Virtuoso in
  // ba3031d23, so between then and now nothing did.
  //
  // It measures only the rows that can have changed: a row element that was
  // just attached, a row whose item changed, and a row the observer reported
  // (`dirtyRowKeysRef`), or every rendered row when the viewport height moved. A
  // row that is none of those has the height it had when it was last measured,
  // because any change to it fires `rowSizeObserverRef`. Measuring every rendered
  // row on every pass was 27–29% of the samples taken during canvas pans in one
  // profile, re-reading heights it already had.
  // Rows drawn from inside the size observer's report, to be watched after it.
  const rowsToWatchRef = useRef<Set<HTMLDivElement> | null>(null)
  const undrawnRowInView = useCallback(() => {
    const top = modelTopRef.current
    let start = 0
    for (const key of itemKeys) {
      if (start >= top + viewportHeight - 0.5) return false
      const end = start + (heightByKeyRef.current.get(key) ?? ANCHORED_ESTIMATED_ROW_HEIGHT)
      if (end > top + 0.5 && !rowElsRef.current.has(key)) return true
      start = end
    }
    return false
  }, [itemKeys, viewportHeight])
  const reconcileRowHeights = useCallback((observedHeights?: ReadonlyMap<string, number>, deferDomWrites = false, forceTailSync = false) => {
    const dirty = dirtyRowKeysRef.current
    const measureAll = measureAllRowsRef.current
    if (!measureAll && dirty.size === 0 && !forceTailSync) return
    const measured: Array<[string, number]> = []
    const preReadRects = new Map<string, DOMRect>()
    let detectedScale: number | null | undefined
    const getDetectedScale = () => {
      if (detectedScale === undefined) detectedScale = detectCssScale(sensorRef.current)
      return detectedScale
    }
    const rows: Iterable<[string, HTMLDivElement]> = measureAll
      ? rowElsRef.current
      : [...dirty].flatMap(key => {
          const row = rowElsRef.current.get(key)
          return row ? [[key, row] as [string, HTMLDivElement]] : []
        })
    for (const [key, row] of rows) {
      // Prefer ResizeObserver's already-computed borderBoxSize (unscaled CSS px,
      // zero forced reflow); when falling back to getBoundingClientRect() during
      // commit measurement, normalize from viewport px to CSS px so zoomed
      // canvases never introduce fake (1 - zoom) * h diffs against ResizeObserver.
      let nextHeight = observedHeights?.get(key)
      if (nextHeight === undefined) {
        const rect = row.getBoundingClientRect()
        preReadRects.set(key, rect)
        nextHeight = cssHeightFromRowRect(row, rect, getDetectedScale())
      }
      // Not measurable (detached, display:none, a hidden panel): dropped, not
      // retried. Each row is observed (rowSizeObserverRef), and the observer
      // reports it when it gets a size. Kept dirty "for the next pass", every
      // such row was measured and KaTeX-fitted again on every activity tick,
      // which locked the tab.
      if (typeof nextHeight !== 'number' || !Number.isFinite(nextHeight) || nextHeight <= 0) continue
      measured.push([key, nextHeight])
    }
    measureAllRowsRef.current = false
    dirty.clear()
    let topAdjustment = 0
    let strictlyAboveAdjustment = 0
    let fallbackTop: number | undefined
    let changed = false
    let actedGrowth = false
    let reconciledStraddle: { key: string; oldRowTop: number; passage?: { held?: boolean } } | null = null
    let modelTop = modelTopRef.current
    const offTail = !tailModeRef.current || pendingDepartureRef.current
    let liveStarts: Map<string, number> | null = null
    const getLiveStarts = () => {
      if (!liveStarts) {
        liveStarts = new Map<string, number>()
        let liveCursor = 0
        for (const itemKey of itemKeys) {
          liveStarts.set(itemKey, liveCursor)
          liveCursor += heightByKeyRef.current.get(itemKey) ?? ANCHORED_ESTIMATED_ROW_HEIGHT
        }
      }
      return liveStarts
    }
    // The prefix end is only a mounting hint. A completion can fold into
    // an earlier row across intervening activity. Base all height deltas on
    // the actual owner's start, including changes to rows before it.
    const pending = straddleAnchorRef.current
    const rekeyedPassage = offTail && pending?.rekeyed ? resolveRekeyedPassage(sliceRef.current, pending.entries) : null
    if (pending && rekeyedPassage) {
      const owner = rekeyedPassage.element.closest('[data-chat-item-key]')
      const key = owner?.getAttribute('data-chat-item-key')
      if (key && key !== pending.rowKey && rowElsRef.current.get(key) === owner && measured.some(([k]) => k === key)) {
        pending.rowKey = key
        modelTop = getLiveStarts().get(key) ?? modelTop
      }
    }
    for (const [key, nextHeight] of measured) {
      const previousHeight = heightByKeyRef.current.get(key) ?? ANCHORED_ESTIMATED_ROW_HEIGHT
      const heightChanged = Math.abs(nextHeight - previousHeight) > 0.5
      // Even when outer row height is unchanged (e.g. +80px above the reader
      // and -80px below in the same semantic refresh), a dirty straddling row
      // must still reconcile its anchored visible sub-block independently.
      const hasStraddleAnchor = offTail && straddleAnchorRef.current?.rowKey === key
      if (!heightChanged && !hasStraddleAnchor) continue
      const rowTop = getLiveStarts().get(key) ?? geometryStartsRef.current.get(key) ?? 0
      const acted = rowActedRef.current
      const pressed = !!acted && acted.key === key && Date.now() - acted.at < ROW_ACTED_WINDOW_MS
      // A prepend grows toward the start of the chat. Tail follow already
      // does this. Away from the tail, move the window by the inserted height.
      if (pressed && nextHeight > previousHeight) {
        if (acted.prepend) {
          if (offTail) topAdjustment += nextHeight - previousHeight
          rowActedRef.current = null
        } else actedGrowth = true
      }
      if (pressed && offTail && nextHeight < previousHeight - 0.5) readerShrankAtRef.current = Date.now()
      // Physical law ("sheet of paper behind a fixed window"):
      //   1. Strictly above viewport top: grows/shrinks upward (+delta).
      //   2. Starts at or below viewport top: grows/shrinks downward (0).
      //   3. Single straddling row: shifts ONLY by how much the visible
      //      sub-block at the viewport top actually moved inside the row
      //      (0px for bottom appends; exact +delta for above-window growth,
      //      even when net outer height delta is 0).
      // The row the reader just pressed is exempt so it expands under their hand.
      let rowAdj = 0
      if (offTail && !pressed) {
        const rowBottom = rowTop + previousHeight
        const straddles = rowTop < modelTop - 0.5 && rowBottom > modelTop + 0.5
        let straddleDelta = 0
        const anchor = straddleAnchorRef.current?.rowKey === key ? straddleAnchorRef.current : null
        if (straddles || anchor?.rekeyed) {
          reconciledStraddle = { key, oldRowTop: rowTop }
          const rowEl = rowElsRef.current.get(key)
          if (anchor && rowEl) {
            const match = anchor.rekeyed && !rekeyedPassage ? null : resolveStraddleSubBlock(
              rowEl,
              anchor.entries,
              getDetectedScale() ?? 1,
              preReadRects.get(key) ?? null,
              anchor.rekeyed ? rekeyedPassage : null,
            )
            if (match) {
              straddleDelta = match.delta
              reconciledStraddle.passage = match.passage
            } else if (anchor.rekeyed) {
              fallbackTop = anchor.modelTop
              reconciledStraddle = null
            }
          }
        }
        if (anchor?.rekeyed) {
          // We aimed at the row start. Restore the old offset inside it plus
          // only the displacement of the passage, even at offset zero.
          rowAdj = anchor.modelTop + straddleDelta
          straddleAnchorRef.current = null
          changed = true
        } else rowAdj = classifyRowHeightDelta({
          rowTop,
          previousHeight,
          nextHeight,
          modelTop,
          pressed,
          straddleDelta,
        })
        topAdjustment += rowAdj
        if (rowBottom <= modelTop + 0.5) strictlyAboveAdjustment += rowAdj
      }
      if (!heightChanged && Math.abs(rowAdj) <= 0.5) continue
      if (heightChanged) heightByKeyRef.current.set(key, nextHeight)
      changed = true
    }
    if (!changed && !forceTailSync) return
    if (
      !deferDomWrites
      || forceTailSync
      || (lastRowBoxCacheRef.current && lastRowBoxCacheRef.current.commitSeq !== commitSeqRef.current)
    ) {
      lastRowBoxCacheRef.current = null
    }
    // Whose position is preserved never depends on where the growth happened: a
    // row that grew ABOVE the reader moves everything below it down by the
    // difference, so modelTop absorbs exactly that much and the visible content
    // does not move. The invariant is that nothing on your screen changes when
    // new messages arrive, only the distance you have to scroll; here it is
    // applied to growth instead of arrival.
    //
    // Nothing here writes `scrollTop`. It moves the MODEL, which the slice
    // transform follows on the next render, so it cannot fight a momentum
    // glide and is not a claimant in the re-entrancy map.
    // Following holds the newest message's bottom on the panel's bottom
    // (anchoredFollowPin), except for growth the reader just caused, which
    // keeps the row's top so it grows down (rowActedRef).
    if (tailModeRef.current && !pendingDepartureRef.current) {
      if (actedGrowth) {
        if (deferDomWrites) actedGrowthInCommitRef.current = true
        // Grown down from where it was: the view holds, and if the row now
        // runs past the panel the reader is no longer at the bottom.
        if (tailTop() - modelTopRef.current > departEpsRef.current) {
          setTailMode(false, () => scrollSnapshot(modelTopRef.current, modelTopRef.current, 'row-expanded'))
        }
      } else {
        modelTopRef.current = anchoredFollowPin(modelTopRef.current, tailTop(), viewportHeight)
      }
    }
    else {
      modelTopRef.current = fallbackTop ?? Math.max(0, modelTop + topAdjustment)
      // After a prepend the viewport edge can intersect an older sibling just
      // above the passage. Keep the match across delayed card resizes until the
      // reader scrolls. Otherwise refresh from the current edge as usual.
      if (reconciledStraddle) {
        const sRow = rowElsRef.current.get(reconciledStraddle.key)
        const nextRowTop = reconciledStraddle.oldRowTop + strictlyAboveAdjustment
        const nextOffsetInRow = modelTopRef.current - nextRowTop
        if (reconciledStraddle.passage) {
          straddleAnchorRef.current = {
            rowKey: reconciledStraddle.key, modelTop: modelTopRef.current, entries: [reconciledStraddle.passage],
          }
        } else if (sRow && nextOffsetInRow > 0.5 && rowHasTrackableSubBlocks(sRow)) {
          const refreshed = captureStraddleSubBlockAnchor(sRow, nextOffsetInRow, getDetectedScale() ?? 1)
          straddleAnchorRef.current = refreshed
            ? { rowKey: reconciledStraddle.key, modelTop: modelTopRef.current, entries: refreshed }
            : null
        } else {
          straddleAnchorRef.current = null
        }
      } else if (strictlyAboveAdjustment && straddleAnchorRef.current?.modelTop === modelTop) {
        // A separate row changed the model origin, not the reader's position
        // within this row. Don't let the scroll effect replace the passage.
        straddleAnchorRef.current.modelTop = modelTopRef.current
      }
      // Inside a commit the layout effect below does this, after measurement.
      if (!deferDomWrites) landReaderShrink()
    }
    // The frame that grew the row is the frame that must show the correction.
    // Inside a commit, defer the slice transform write to the commit's single
    // write phase so subsequent read effects (reversalDetector, paintProbe)
    // never read after a write. Outside a commit (ResizeObserver), place now.
    if (deferDomWrites) {
      pendingSliceSyncRef.current = true
    } else {
      const slice = sliceRef.current
      if (slice) {
        const total = contentHeight(itemKeys, heightByKeyRef.current, replySpace)
        slice.style.transform = `translateY(${sensorTopRef.current - modelTopRef.current + Math.max(0, viewportHeight - total)}px)`
      }
      const tail = syncSensorExtent()
      syncAtBottom(tail)
      onLayoutChange?.(scrollerRef.current)
      // Folding a card taller than the overscan brings rows into view that are
      // not drawn. This runs before the paint and the next render after it, so
      // their place was painted blank for a frame or more. Draw them now.
      if (undrawnRowInView()) {
        const drawn = new Set<HTMLDivElement>()
        rowsToWatchRef.current = drawn
        try {
          flushSync(() => setHeightVersion(version => version + 1))
        } finally {
          rowsToWatchRef.current = null
        }
        // The commit has measured them. Watching one from inside the observer's
        // own report is a loop the browser raises as a page error.
        requestAnimationFrame(() => {
          for (const row of drawn) if (row.isConnected) rowSizeObserverRef.current?.observe(row, { box: 'border-box' })
        })
        return
      }
    }
    setHeightVersion(version => version + 1)
    // clampTop is deliberately no longer a dependency: this path no longer
    // clamps. It is still the right thing on scroll and on viewport resize.
  }, [tailTop, viewportHeight, setTailMode, scrollSnapshot, itemKeys, syncAtBottom, syncSensorExtent, onLayoutChange, landReaderShrink, undrawnRowInView, replySpace])

  // A render changes a row's height only through a row that is new (marked in
  // its ref callback), an item that changed, or a new viewport height. Items
  // arrive as fresh objects on every rebuild of the list, so a changed item is
  // one whose fields differ, not one whose identity does.
  useLayoutEffect(() => {
    if (lastViewportHeightRef.current !== viewportHeight) {
      lastViewportHeightRef.current = viewportHeight
      measureAllRowsRef.current = true
      lastRowBoxCacheRef.current = null
    }
    const previous = lastRowItemsRef.current
    const next = new Map<string, T>()
    for (const key of rowElsRef.current.keys()) {
      const item = itemByKey.get(key)
      if (!item) continue
      const before = previous.get(key)
      if (before && !sameMessageListItem(before, item)) {
        dirtyRowKeysRef.current.add(key)
        lastRowBoxCacheRef.current = null
      }
      next.set(key, item)
    }
    lastRowItemsRef.current = next
    // A hidden tab paints nothing: the marks wait, and are measured once it is shown.
    if (document.hidden) return
    const keysToFit = measureAllRowsRef.current
      ? rowElsRef.current.keys()
      : dirtyRowKeysRef.current.values()
    for (const key of keysToFit) {
      const rowEl = rowElsRef.current.get(key)
      if (rowEl) prepareRow?.(rowEl)
    }
    reconcileRowHeights(undefined, true)
  }, [items, itemByKey, visibleItemKeySignature, viewportHeight, reconcileRowHeights, prepareRow])
  useEffect(() => {
    const onVisible = () => {
      if (document.hidden) return
      for (const key of dirtyRowKeysRef.current) {
        const rowEl = rowElsRef.current.get(key)
        if (rowEl) prepareRow?.(rowEl)
      }
      // A fold can precede its ResizeObserver report without changing an
      // item. Refresh the mounted window once before pinning to the DOM.
      // forceTailSync also drops the cached bottom if no height changed.
      measureAllRowsRef.current = true
      reconcileRowHeightsRef.current(undefined, false, true)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [prepareRow])

  // After measurement, preserve an off-tail reader's position as long as any
  // content remains visible. Only a rendered last row can prove that a collapse
  // or removal left the entire list above the viewport.
  useLayoutEffect(() => {
    if (actedGrowthInCommitRef.current) return
    if (landReaderShrink()) pendingSliceSyncRef.current = true
    const following = tailModeRef.current && !pendingDepartureRef.current
    if (!following && (document.hidden || viewportHeight <= 0 || !lastItemKey || !rowElsRef.current.has(lastItemKey))) return
    const previousTop = modelTopRef.current
    const tail = tailTop()
    if (!following && previousTop < tail + viewportHeight) return
    const nextTop = following ? anchoredFollowPin(previousTop, tail, viewportHeight) : tail
    if (Math.abs(nextTop - previousTop) > 0.5) {
      modelTopRef.current = nextTop
      pendingSliceSyncRef.current = true
      setScrollVersion(version => version + 1)
    }
  }, [tailTop, viewportHeight, heightVersion, itemKeySignature, lastItemKey])

  // Reversal-detector sampling. heightVersion and scrollVersion move on every
  // setModelTop, viewport apply, and reconcile, so this hears of every move
  // whatever path made it, including the direct ref writes that bypass
  // setModelTop. It samples once per frame, after the paint: a new row lands at
  // its estimated height and is measured before the browser paints, and
  // sampling between the two reported a jump nobody saw. Record-only.
  const reversalFrameRef = useRef(0)
  const reversalTaskRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const sampleReversalRef = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    sampleReversalRef.current = () => {
      const evt = reversalDetector.noteSample({
        top: modelTopRef.current,
        tail: tailTop(),
        following: tailModeRef.current,
      })
      if (evt) emitChatScrollDetector('arrival-reversal', evt)
    }
  }, [emitChatScrollDetector, reversalDetector, tailTop])
  useLayoutEffect(() => {
    if (reversalFrameRef.current) return
    // The frame callback runs before the paint; a task it queues runs after.
    reversalFrameRef.current = requestAnimationFrame(() => {
      reversalTaskRef.current = setTimeout(() => {
        reversalFrameRef.current = 0
        sampleReversalRef.current()
      })
    })
  }, [heightVersion, scrollVersion])
  useEffect(() => () => {
    cancelAnimationFrame(reversalFrameRef.current)
    clearTimeout(reversalTaskRef.current)
    reversalFrameRef.current = 0
  }, [])

  // Sample the DOM after the commit's layout effects have positioned the slice.
  // During a history trim the rows and model top can change before the slice
  // moves, so a layout-phase read would report that intermediate geometry.
  const paintProbeAtRef = useRef(0)
  useEffect(() => {
    if (!onPaint || document.hidden) return
    const el = scrollerRef.current
    if (!el || itemKeys.length === 0) return
    const now = Date.now()
    if (now - paintProbeAtRef.current < ANCHORED_PAINT_PROBE_MS) return
    paintProbeAtRef.current = now
    const scroller = el.getBoundingClientRect()
    if (!(scroller.height > 0)) return
    let lastRow: HTMLDivElement | null = null
    for (let i = itemKeys.length - 1; i >= 0 && !lastRow; i--) lastRow = rowElsRef.current.get(itemKeys[i]) ?? null
    const contentBottom = lastRow ? lastRow.getBoundingClientRect().bottom : scroller.top
    let painted = 0
    for (const row of rowElsRef.current.values()) {
      const r = row.getBoundingClientRect()
      if (r.bottom > scroller.top && r.top < scroller.bottom) painted++
    }
    onPaint({
      blankPx: Math.max(0, scroller.bottom - contentBottom),
      viewportHeight: scroller.height,
      contentHeight: geometry.total,
      paintedRows: painted,
      itemCount: itemKeys.length,
      modelTop: modelTopRef.current,
    })
  }, [itemKeySignature, heightVersion, viewportHeight, resetKey, persistKey, onPaint])

  // Single consolidated WRITE phase at the end of every commit: writes
  // sensor.style.height, el.scrollTop (if recentering), and slice.style.transform
  // only after all commit reads have finished.
  useLayoutEffect(() => {
    inCommitPhaseRef.current = false
    actedGrowthInCommitRef.current = false
    const recenterEl = pendingRecenterRef.current
    pendingRecenterRef.current = null
    const sliceDirty = pendingSliceSyncRef.current
    pendingSliceSyncRef.current = false
    if (recenterEl) {
      const tail = writeRecenteredSensor(recenterEl)
      sensorInputsRef.current = [sensorRef.current, sensorTopRef.current, modelTopRef.current, viewportHeight, heightVersion, scrollVersion, itemKeySignature, geometry.total]
      syncAtBottom(tail)
      return
    }
    const inputs = [sensorRef.current, sensorTopRef.current, modelTopRef.current, viewportHeight, heightVersion, scrollVersion, itemKeySignature, geometry.total]
    const previous = sensorInputsRef.current
    if (!previous || inputs.some((value, i) => !Object.is(value, previous[i]))) {
      sensorInputsRef.current = inputs
      const tail = syncSensorExtent()
      syncAtBottom(tail)
      onLayoutChange?.(scrollerRef.current)
    }
    if (sliceDirty) syncSlice()
  })

  // One observer over the ROWS, not over the list.
  //
  // The Virtuoso-era observer watched the item list, and docs/chat-rendering.md
  // § "The ResizeObserver cannot attribute a resize" is about exactly that: a
  // firing said the total height changed and nothing about which row or why,
  // leaving "a row grew after measurement" indistinguishable from "a row was
  // rendered for the first time during a scroll". Observing each row removes
  // that ambiguity — reconcileRowHeights compares each reported row against its
  // own recorded height, so a first render is a row it has no height for yet and a
  // growth is a row whose height moved.
  //
  // Reconciled inside the callback, not deferred to the next frame: the
  // observer delivers every row that changed in one callback, after layout and
  // before paint, so this is the one moment a correction lands in the same
  // frame as the growth. Deferred, the grown row painted first, unanchored.
  // The observer is built once and outlives every reconcileRowHeights identity,
  // so it reads the current one through a ref rather than capturing the first.
  const reconcileRowHeightsRef = useRef(reconcileRowHeights)
  reconcileRowHeightsRef.current = reconcileRowHeights
  const rowSizeObserverRef = useRef<ResizeObserver | null>(null)
  if (!rowSizeObserverRef.current && typeof ResizeObserver !== 'undefined') {
    rowSizeObserverRef.current = new ResizeObserver((entries) => {
      const observedHeights = new Map<string, number>()
      let lastRowBoxStale = false
      for (const entry of entries) {
        const key = (entry.target as HTMLElement).getAttribute('data-chat-item-key')
        if (key === null || rowElsRef.current.get(key) !== entry.target) continue
        const blockSize = entry.borderBoxSize?.[0]?.blockSize
        if (typeof blockSize === 'number' && Number.isFinite(blockSize) && blockSize > 0) {
          const prev = heightByKeyRef.current.get(key)
          if (
            key === lastItemKeyRef.current
            && lastRowBoxCacheRef.current
            && Math.abs(blockSize - lastRowBoxCacheRef.current.height) > 0.5
          ) {
            lastRowBoxStale = true
          }
          // Skip no-op initial observations when the commit already measured this height.
          if (prev !== undefined && Math.abs(blockSize - prev) <= 0.5) continue
          observedHeights.set(key, blockSize)
        }
        dirtyRowKeysRef.current.add(key)
      }
      if (dirtyRowKeysRef.current.size === 0 && !lastRowBoxStale) return
      lastRowBoxCacheRef.current = null
      reconcileRowHeightsRef.current(observedHeights, false, lastRowBoxStale)
    })
  }

  useEffect(() => () => {
    rowSizeObserverRef.current?.disconnect()
  }, [])

  // Post-paint straddle anchor capture: runs after layout is already clean
  // (zero forced reflow), strictly when off-tail and a multi-block row
  // straddles modelTop, so async ResizeObserver mutations inside that row
  // know the pre-mutation position of the visible sub-block.
  useEffect(() => {
    if (tailModeRef.current && !pendingDepartureRef.current) {
      straddleAnchorRef.current = null
      return
    }
    const existing = straddleAnchorRef.current
    if (existing?.rekeyed) return
    const curTop = modelTopRef.current
    // A layout measurement can move the model before this render's estimated
    // row starts catch up. Keep its measured passage until the reader moves.
    if (existing?.entries[0]?.held && rowElsRef.current.has(existing.rowKey)
      && Math.abs(existing.modelTop - curTop) <= 0.5) return
    let found: { key: string; rowTop: number; rowEl: HTMLDivElement } | null = null
    for (const [key, rowEl] of rowElsRef.current) {
      const rowTop = geometryStartsRef.current.get(key)
      if (rowTop === undefined) continue
      const rowH = heightByKeyRef.current.get(key) ?? ANCHORED_ESTIMATED_ROW_HEIGHT
      if (rowTop < curTop - 0.5 && rowTop + rowH > curTop + 0.5) {
        found = { key, rowTop, rowEl }
        break
      }
    }
    if (!found || !rowHasTrackableSubBlocks(found.rowEl)) {
      straddleAnchorRef.current = null
      return
    }
    if (existing && existing.rowKey === found.key && Math.abs(existing.modelTop - curTop) <= 0.5) return
    const entries = captureStraddleSubBlockAnchor(found.rowEl, curTop - found.rowTop, measureCssScale(sensorRef.current))
    straddleAnchorRef.current = entries ? { rowKey: found.key, modelTop: curTop, entries } : null
  }, [scrollVersion, heightVersion, itemKeySignature, viewportHeight])

  // One stable ref callback for every row, detached through its cleanup. A
  // fresh callback each render made React detach and re-attach every row on
  // every render: each row was unobserved and observed again, and a new
  // observation reports its size, so every render re-measured every row.
  const attachRow = useCallback((el: HTMLDivElement) => {
    const key = el.getAttribute('data-chat-item-key') ?? ''
    const previous = rowElsRef.current.get(key)
    if (previous && previous !== el) rowSizeObserverRef.current?.unobserve(previous)
    if (previous !== el) {
      dirtyRowKeysRef.current.add(key)
      lastRowBoxCacheRef.current = null
    }
    rowElsRef.current.set(key, el)
    // Watched individually, so a growth reports which row grew.
    if (rowsToWatchRef.current) rowsToWatchRef.current.add(el)
    else rowSizeObserverRef.current?.observe(el, { box: 'border-box' })
    return () => {
      if (rowElsRef.current.get(key) === el) {
        // The first row can disappear when an older page joins its group.
        // Only a visible passage with a unique identity can cross that rekey.
        const top = modelTopRef.current
        if ((!tailModeRef.current || pendingDepartureRef.current) && key === previousKeysRef.current[0]
          && top < (heightByKeyRef.current.get(key) ?? 0)) {
          const cached = straddleAnchorRef.current
          const entries = cached?.rowKey === key && Math.abs(cached.modelTop - top) <= 0.5
            ? cached.entries
            : captureStraddleSubBlockAnchor(el, Math.max(1, top), measureCssScale(sensorRef.current))
          const visible = captureVisiblePassages(sliceRef.current, el, entries, top, lastViewportHeightRef.current ?? 0)
          straddleAnchorRef.current = visible ? { rowKey: key, modelTop: top, entries: visible } : null
        }
        rowElsRef.current.delete(key)
        lastRowBoxCacheRef.current = null
      }
      rowSizeObserverRef.current?.unobserve(el)
    }
  }, [])

  const onScroll = useCallback(() => {
    const el = scrollerRef.current
    if (!el) return
    const rawSensorTop = el.scrollTop
    const collapseLandingTop = collapseLandingTopRef.current
    collapseLandingTopRef.current = null
    const fromCollapse = collapseLandingTop !== null && Math.abs(rawSensorTop - collapseLandingTop) <= 1
    // Past the native bottom is the elastic overscroll of a touch browser,
    // which reports it and then brings it back by itself. Before treating it
    // as overscroll, verify against live last-row flow geometry so a stale
    // sensorMax never clamps sensorTopRef behind el.scrollTop and snaps the
    // footer back up on the next render/tick.
    let overscrolled = rawSensorTop > sensorMaxRef.current + 0.5
    if (overscrolled) {
      lastRowBoxCacheRef.current = null
      const liveTail = tailTop()
      if (liveTail > modelTopRef.current + 0.5) {
        const nextMax = sensorTopRef.current + (liveTail - modelTopRef.current)
        if (nextMax > sensorMaxRef.current + 0.5) {
          sensorMaxRef.current = nextMax
          overscrolled = rawSensorTop > sensorMaxRef.current + 0.5
        }
      }
    }
    const nextSensorTop = Math.min(rawSensorTop, sensorMaxRef.current)
    // scrollTop increases as you move down the list, so nextSensorTop minus the
    // previous value is positive going down and modelTop must increase with it.
    // Subtracting the other way detaches the content from the finger — and only
    // away from the tail, because the tail branch below pins to
    // geometry.total - viewportHeight and never reads this delta. That is why
    // it looked correct at the bottom for hours.
    const prevSensorTop = sensorTopRef.current
    const delta = nextSensorTop - prevSensorTop
    // The pause timer starts again with every scroll, so it only runs out after one.
    clearTimeout(recenterTimerRef.current)
    if (hasDrifted(nextSensorTop)) recenterTimerRef.current = setTimeout(recenterWhenPaused, ANCHORED_SENSOR_PAUSE_MS)
    // A smaller step waits for the next one: taken as handled, it would be undone
    // the next time the content is placed, and a slow scroll would go nowhere.
    if (Math.abs(delta) > 0.5) {
      sensorTopRef.current = nextSensorTop
      // When the scroller grows taller (e.g. composer shrinks back to one line
      // after sending a multi-line message, or a panel is resized taller) while
      // the sensor ends at the tail, the browser synchronously clamps scrollTop
      // to the smaller `scrollHeight - clientHeight` and fires a scroll event
      // before ResizeObserver runs. That negative delta is layout clamping, not
      // an upward user gesture: absorb it into the slice transform without
      // arming departure or moving the model.
      const gestureDown = delta > 0.5
      const gestureUp = delta < -0.5
      const now = Date.now()
      const lastUserScrollAt = lastUserScrollAtRef.current
      const fromInput = isScrollInputAttributed({
        now,
        pointerHeld: pointerHeldRef.current && lastPointerAtRef.current !== null,
        touchHeld: touchHeldRef.current && lastTouchRef.current !== null,
        lastWheelAt: lastWheelRef.current?.at ?? null,
        lastTouchAt: lastTouchRef.current?.at ?? null,
        lastKeyAt: lastKeyRef.current?.at ?? null,
        lastPointerMoveAt: lastPointerMoveAtRef.current,
        lastUserScrollAt,
        inputWindowMs: ANCHORED_INPUT_ATTRIBUTION_MS,
        momentumWindowMs: ANCHORED_MOMENTUM_CONTINUATION_MS,
      })
      if (fromInput) lastUserScrollAtRef.current = now
      let upScrollHeight = 0
      let upClientHeight = 0
      let nativeMax = 0
      if (gestureUp) {
        upScrollHeight = el.scrollHeight
        upClientHeight = el.clientHeight
        nativeMax = Math.max(0, upScrollHeight - upClientHeight)
        if (upScrollHeight > 0 && nativeMax < prevSensorTop - 0.5 && Math.abs(rawSensorTop - nativeMax) <= 1.5) {
          sensorMaxRef.current = nativeMax
          syncSlice()
          if (atSensorEdge(nextSensorTop)) recenterSensor(el)
          return
        }
        // The same clamp when the resize that caused it has already been
        // undone: the geometry read here no longer shows it, but nothing the
        // reader did moved the list. Hold the content the same way.
        if (!fromInput && !fromCollapse && tailModeRef.current) {
          syncSlice()
          if (atSensorEdge(nextSensorTop)) recenterSensor(el)
          return
        }
        // Safari taking the list back while the hand pushes down. Keep
        // following, hold the content at the end, and end the sensor where the
        // browser put it, so the next push has nothing to spring back from.
        if (!fromCollapse && tailModeRef.current && !pendingDepartureRef.current && isReboundFromBottom({
          now,
          wheel: lastWheelRef.current,
          lastTouchAt: lastTouchRef.current?.at ?? null,
          lastKeyAt: lastKeyRef.current?.at ?? null,
          touchHeld: touchHeldRef.current,
          pointerHeld: pointerHeldRef.current,
          lastReboundAt: lastReboundAtRef.current,
          wheelWindowMs: ANCHORED_WHEEL_ATTRIBUTION_MS,
          continuationMs: ANCHORED_MOMENTUM_CONTINUATION_MS,
        })) {
          if (lastReboundAtRef.current === null || now - lastReboundAtRef.current >= ANCHORED_MOMENTUM_CONTINUATION_MS) {
            emitChatScrollDetector('bottom-rebound-held', {
              from: prevSensorTop, to: nextSensorTop, nativeMax, wheelAgeMs: lastWheelRef.current ? now - lastWheelRef.current.at : null,
            })
          }
          lastReboundAtRef.current = now
          syncSlice()
          syncSensorExtent()
          if (atSensorEdge(nextSensorTop)) recenterSensor(el)
          return
        }
      }
      const previousTop = modelTopRef.current
      // On an upward scroll, never clamp down to a shrunk tailTop (which can
      // sit below previousTop after off-tail content below the reader shrank);
      // move smoothly up by `delta`. Downward scrolls clamp at tailTop.
      const nextTop = clampScrollGestureTop({
        previousTop,
        delta,
        tailTop: gestureUp ? Number.POSITIVE_INFINITY : tailTop(),
        gestureUp,
      })
      // Native scroll movement is his hand (wheel, trackpad, touch, and the
      // momentum glides that continue them) — the one caller besides the
      // explicit jump that may change follow intent.
      if (gestureUp) {
        const age = (at: number | null | undefined) => at == null ? null : now - at
        lastUpScrollRef.current = {
          at: now,
          scrollTop: rawSensorTop,
          scrollHeight: upScrollHeight,
          clientHeight: upClientHeight,
          prevSensorTop,
          nativeMax,
          // The first clamp-guard condition this scroll failed.
          clampGuard: upScrollHeight <= 0 ? 'no-scroll-height'
            : nativeMax >= prevSensorTop - 0.5 ? 'max-not-below-sensor'
              : 'raw-off-max',
          input: {
            wheelAgeMs: age(lastWheelRef.current?.at),
            wheelDeltaX: lastWheelRef.current?.deltaX ?? null,
            wheelGestureOwner: lastWheelRef.current?.owner ?? null,
            touchAgeMs: age(lastTouchRef.current?.at),
            keyAgeMs: age(lastKeyRef.current?.at),
            pointerAgeMs: age(lastPointerAtRef.current),
            pointerMoveAgeMs: age(lastPointerMoveAtRef.current),
            momentumAgeMs: lastUserScrollAt > 0 ? age(lastUserScrollAt) : null,
            pointerHeld: pointerHeldRef.current,
            touchHeld: touchHeldRef.current,
            collapseLanding: fromCollapse,
          },
        }
      }
      // A sideways trackpad pan over the list carries a small vertical drift,
      // and the scroll it causes is not the reader leaving the bottom.
      const wheel = lastWheelRef.current
      const horizontalPan = !!wheel && Date.now() - wheel.at < ANCHORED_WHEEL_ATTRIBUTION_MS
        && Math.abs(wheel.deltaX) > Math.abs(wheel.deltaY)
      if (gestureUp && !fromCollapse) readerShrankAtRef.current = 0
      if (Math.abs(nextTop - previousTop) > 0.5) {
        setModelTop(nextTop, { fromGesture: true, gestureDown, gestureUp, horizontalPan, clampToTail: !gestureUp })
        // The native scroll only moved by delta. Apply the remaining
        // distance to the footer before the browser can paint that gap.
        if (gestureDown && modelTopRef.current > nextTop + 0.5) {
          syncSlice()
          syncSensorExtent()
        }
      } else if (gestureDown) {
        // Fully clamped at the tail, which the native bottom now prevents
        // except when the tail moved up since the extent was written. Hold the
        // content where it is by moving the slice with the sensor, and end the
        // sensor here; never write scrollTop under the hand. A downward push
        // against the tail edge is still bottom-bound intent: without it the
        // reader parked at the edge with follow off could never re-engage.
        setModelTop(previousTop, { fromGesture: true, gestureDown, gestureUp })
        syncSlice()
        syncSensorExtent()
      } else {
        // A full buffer can render less than one screen. There is then no
        // distance to scroll to leave the tail, or to re-arm a failed read.
        // Leave the tail only if there is a page to retain.
        if (gestureUp && fromInput && !horizontalPan && !pendingDepartureRef.current
          && onStartReached?.(initialHistoryWindow, true)) {
          setTailMode(false, () => scrollSnapshot(previousTop, previousTop, 'gesture'), true)
        }
        // Hold the content by moving the slice with the sensor, as at the tail;
        // never write scrollTop under the hand. Recentring here wrote it on
        // every other scroll event of a touch drag, and a chat shorter than its
        // panel vibrated 20px under the finger. The sensor drifts up instead,
        // and goes back to the middle once they pause.
        syncSlice()
        syncSensorExtent()
      }
    } else if (overscrolled && !tailModeRef.current) {
      // Pushing into the bottom edge moves nothing natively; the overscroll is
      // the push, and it re-engages as a clamped downward gesture did.
      setModelTop(modelTopRef.current, { fromGesture: true, gestureDown: true, gestureUp: false })
    }
    if (fromCollapse && landReaderShrink()) {
      syncSlice()
      syncSensorExtent()
    }
    if (atSensorEdge(nextSensorTop)) recenterSensor(el)
  }, [emitChatScrollDetector, initialHistoryWindow, landReaderShrink, onStartReached, recenterSensor, recenterWhenPaused, scrollSnapshot, setModelTop, setTailMode, syncSensorExtent, syncSlice, tailTop])

  function noteRowAction(target: EventTarget | null) {
    const element = target as Element | null
    rowActedRef.current = null
    if (!element || !isRowAction?.(element, tailModeRef.current && !pendingDepartureRef.current)) return
    const key = element.closest('[data-chat-item-key]')?.getAttribute('data-chat-item-key')
    if (key) rowActedRef.current = { key, at: Date.now(), prepend: !!element.closest('[data-grow-up]') }
  }

  function endTouch() {
    touchHeldRef.current = false
    if (lastTouchRef.current) lastTouchRef.current = { at: Date.now() }
  }

  return (
    <div
      ref={setScrollerRef}
      className={['fleet-chat-log', 'fleet-chat-log-anchored', className].filter(Boolean).join(' ')}
      data-chat-tail-pinned={tailModeRef.current && !pendingDepartureRef.current ? '' : undefined}
      style={style}
      onWheel={(event) => {
        lastWheelRef.current = { at: Date.now(), deltaY: event.deltaY, deltaMode: event.deltaMode, deltaX: event.deltaX }
      }}
      onTouchStartCapture={() => {
        touchHeldRef.current = true
        lastTouchRef.current = { at: Date.now() }
      }}
      onTouchMoveCapture={() => { lastTouchRef.current = { at: Date.now() } }}
      onTouchEndCapture={endTouch}
      onTouchCancelCapture={endTouch}
      onKeyDownCapture={(event) => { lastKeyRef.current = { at: Date.now(), key: event.key } }}
      onPointerDownCapture={event => {
        noteRowAction(event.target)
        if (pointerHeldRef.current) return
        const { pointerId, clientX, clientY } = event
        lastPointerAtRef.current = Date.now()
        lastPointerMoveAtRef.current = null
        pointerHeldRef.current = true
        let moved = false
        const move = (pointer: PointerEvent) => {
          if (pointer.pointerId !== pointerId) return
          if (!moved) moved = Math.hypot(pointer.clientX - clientX, pointer.clientY - clientY) >= 1
          if (!moved) return
          lastPointerAtRef.current = Date.now()
          lastPointerMoveAtRef.current = lastPointerAtRef.current
        }
        const release = (pointer: PointerEvent) => {
          if (pointer.pointerId !== pointerId) return
          pointerHeldRef.current = false
          if (lastPointerAtRef.current !== null) {
            lastPointerAtRef.current = Date.now()
            if (moved) lastPointerMoveAtRef.current = lastPointerAtRef.current
          }
          window.removeEventListener('pointermove', move, true)
          window.removeEventListener('pointerup', release, true)
          window.removeEventListener('pointercancel', release, true)
        }
        window.addEventListener('pointermove', move, { capture: true, passive: true })
        window.addEventListener('pointerup', release, true)
        window.addEventListener('pointercancel', release, true)
      }}
      onClickCapture={event => {
        // The remnant landing already positions this row. Keyboard activation
        // needs the same exemption from row-height compensation as a press.
        if (event.detail === 0) noteRowAction(event.target)
        const toggle = (event.target as Element).closest('[data-follow-on-collapse]')
        if (!toggle) return
        const key = rowActedRef.current?.key
        if (toggle.getAttribute('aria-expanded') === 'false') {
          openedAtTailRef.current = tailModeRef.current && !pendingDepartureRef.current && key ? key : null
        } else if (key && openedAtTailRef.current === key) {
          // Restore intent before layout. An answer in the same commit can
          // leave the folded row just short of the end, hiding the answer.
          openedAtTailRef.current = null
          rowActedRef.current = null
          setTailMode(true, () => scrollSnapshot(modelTopRef.current, modelTopRef.current, 'row-collapsed'))
        }
      }}
      onScroll={onScroll}
    >
      {/* The height here is only the mount value React never rewrites;
          syncSensorExtent owns it from the first layout. */}
      <div ref={sensorRef} className="fleet-chat-scroll-sensor" style={{ height: ANCHORED_SENSOR_HEIGHT }}>
        <div
          ref={sliceRef}
          className="fleet-chat-anchored-slice"
          style={{ transform: `translateY(${sensorTopRef.current - modelTopRef.current + leadSpace}px)` }}
        >
          <div className="fleet-chat-anchored-spacer" data-anchor-spacer="top" style={{ height: `${topSpacerHeight}px` }} />
          {visibleItems.map(item => {
            const key = String(item.key)
            return (
              <div
                key={key}
                ref={attachRow}
                className={['chat-row-wrap', itemClassName?.(item)].filter(Boolean).join(' ')}
                data-chat-item-key={key}
              >
                {renderItem(item)}
              </div>
            )
          })}
          <div className="fleet-chat-anchored-spacer" data-anchor-spacer="bottom" style={{ height: `${bottomSpacerHeight}px` }} />
        </div>
      </div>
    </div>
  )
}
