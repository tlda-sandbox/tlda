// Match TLDraw's touch pinch classifier where possible:
//   not-sure -> resize/zoom after 24px finger-distance change
//   not-sure -> move/pan after 16px center movement
//   move/pan -> resize/zoom only after 64px finger-distance change
// See @tldraw/editor/src/lib/hooks/useGestureEvents.ts. Axis resistance is
// independent, but neither axis damps or gates the other after release.
export const MOVE_LOCK_ON = 16
export const RESIZE_LOCK_ON = 24
export const RESIZE_LOCK_AFTER_MOVE = 64
export const RESIZE_SNAP_RESISTANCE = 8

// Well-conditioned 2-finger touch resize constants.
// 1:1 physical finger spread per axis (no `w0 / sx0` amplification, no `< 8`
// isotropic fallback, no aspect-ratio coupling), paired with a 2-state per-axis
// directional hysteresis loop (`locked` elastic curve -> discrete break at
// `breakoutPx` -> 1:1 free -> stricter directional re-lock).
export const TOUCH_PIN_BREAKOUT_PX = 36

export const MIN_TOUCH_RESIZE_BREAKOUT_PX = 24
export const MAX_TOUCH_RESIZE_BREAKOUT_PX = 160
export const DEFAULT_TOUCH_RESIZE_BREAKOUT_PX = 64

export const MIN_TOUCH_RESIZE_RELOCK_PX = 24
export const MAX_TOUCH_RESIZE_RELOCK_PX = 160
export const DEFAULT_TOUCH_RESIZE_RELOCK_PX = 56

export const TOUCH_RESIZE_RELOCK_QUIET_DRIFT_PX = 8
export const TOUCH_RESIZE_RELOCK_JITTER_FLOOR_PX = 1.5
export const TOUCH_RESIZE_RELOCK_VEL_RATIO = 2.5

export interface TouchResizeCurveHandles {
  h1: { x: number; y: number }
  h2: { x: number; y: number }
}

// Default elastic snap-and-break curve on [0, 1] (0 = anchor, 1 = breakout):
// flat zero deadzone across 0..45% of breakout (absorbs accidental finger
// wobble completely), gentle elastic give through 85%, then breaks cleanly
// into 1:1 physical finger tracking at breakout.
export const DEFAULT_TOUCH_RESIZE_CURVE: TouchResizeCurveHandles = {
  h1: { x: 0.45, y: 0 },
  h2: { x: 0.85, y: 0.15 },
}

export const PAN_LOCK_INITIAL = 8    // px of (decayed) travel before the lock engages
export const PAN_BREAK_RATIO = 1.6   // off-axis must out-travel the locked axis by this to flip it
export const PAN_OFFAXIS_DAMP = 0.45 // residual off-axis fraction while locked (0 would be a hard lock)
export const PAN_AXIS_DECAY = 0.8    // per-move decay of the axis accumulators (recent-motion weighting)
export interface WmLaneStop<TLane extends string = string> {
	lane: TLane
	docLeftScreen: number
}

export function classifySoftGesture(input: {
  moveActive: boolean
  resizeActive: boolean
  travel: number
  spread: number
}) {
  let moveActive = input.moveActive
  let resizeActive = input.resizeActive

  if (!resizeActive) {
    if (!moveActive && input.spread > RESIZE_LOCK_ON) {
      resizeActive = true
    } else {
      if (input.travel > MOVE_LOCK_ON) moveActive = true
      if (moveActive && input.spread > RESIZE_LOCK_AFTER_MOVE) resizeActive = true
    }
  }

  // TLDraw's zooming pinch still dispatches center deltas. Once a HUD pinch has
  // committed to resize, translate by the finger center too so the pinch center
  // remains the user's fingers rather than the original shape point.
  if (resizeActive) moveActive = true

  return { moveActive, resizeActive }
}

/** A continuous sticky point: motion inside the resistance stays at the snap;
 * after it breaks, every further pixel produces one pixel of output. */
export function applyAxisResistance(delta: number, resistance: number): { delta: number; stuck: boolean } {
	const distance = Math.abs(delta)
	if (distance <= resistance) return { delta: 0, stuck: true }
	return { delta: Math.sign(delta) * (distance - resistance), stuck: false }
}

export function clampTouchResizeBreakoutPx(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return DEFAULT_TOUCH_RESIZE_BREAKOUT_PX
  return Math.max(MIN_TOUCH_RESIZE_BREAKOUT_PX, Math.min(MAX_TOUCH_RESIZE_BREAKOUT_PX, Math.round(parsed)))
}

export function clampTouchResizeRelockPx(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return DEFAULT_TOUCH_RESIZE_RELOCK_PX
  return Math.max(MIN_TOUCH_RESIZE_RELOCK_PX, Math.min(MAX_TOUCH_RESIZE_RELOCK_PX, Math.round(parsed)))
}

/**
 * Evaluate the elastic displacement (in screen px) while an axis is `locked`
 * inside `|deltaPx| < breakoutPx`. Output follows `curveFn(|deltaPx| / breakoutPx)`
 * clamped to `[0, 1]` so a flat bottom near 0 holds accidental wobble at exact 0
 * while heavier pulls feel elastic up to the breakout threshold.
 */
export function evaluateTouchResizeElasticPx(
  deltaPx: number,
  breakoutPx: number,
  curveFn: (t: number) => number,
): number {
  const abs = Math.abs(deltaPx)
  if (!(abs > 0) || !(breakoutPx > 0)) return 0
  const t = Math.max(0, Math.min(1, abs / breakoutPx))
  const raw = curveFn(t)
  const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0
  return Math.sign(deltaPx) * breakoutPx * clamped
}

export interface TouchResizeAxisHysteresis {
  locked: boolean
  anchorSpanPx: number
  anchorSizePage: number
  originStartPage: number
  originMidPage: number
  lastSpanPx: number
  quietSelfStartSpanPx: number
  quietPerpStartSpanPx: number
  quietSelfExcessPx: number
}

export interface TouchResizeHysteresisState {
  x: TouchResizeAxisHysteresis
  y: TouchResizeAxisHysteresis
}

export function createTouchResizeHysteresisState(input: {
  spanX: number
  spanY: number
  w: number
  h: number
  x: number
  y: number
  midPageX: number
  midPageY: number
  initialFreeAxis: 'x' | 'y' | null
}): TouchResizeHysteresisState {
  return {
    x: {
      locked: input.initialFreeAxis !== 'x',
      anchorSpanPx: input.spanX,
      anchorSizePage: input.w,
      originStartPage: input.x,
      originMidPage: input.midPageX,
      lastSpanPx: input.spanX,
      quietSelfStartSpanPx: input.spanX,
      quietPerpStartSpanPx: input.spanY,
      quietSelfExcessPx: 0,
    },
    y: {
      locked: input.initialFreeAxis !== 'y',
      anchorSpanPx: input.spanY,
      anchorSizePage: input.h,
      originStartPage: input.y,
      originMidPage: input.midPageY,
      lastSpanPx: input.spanY,
      quietSelfStartSpanPx: input.spanY,
      quietPerpStartSpanPx: input.spanX,
      quietSelfExcessPx: 0,
    },
  }
}

/**
 * Re-seat a single axis back into `locked` state at its exact current geometry
 * and finger span so subsequent perpendicular stretching produces zero jump and
 * absorbs off-axis wobble until the user deliberately pulls past breakout.
 */
export function relockTouchResizeAxis(
  spanPx: number,
  perpSpanPx: number,
  currentStartPage: number,
  currentSizePage: number,
  midPage: number,
): TouchResizeAxisHysteresis {
  return {
    locked: true,
    anchorSpanPx: spanPx,
    anchorSizePage: currentSizePage,
    originStartPage: currentStartPage,
    originMidPage: midPage,
    lastSpanPx: spanPx,
    quietSelfStartSpanPx: spanPx,
    quietPerpStartSpanPx: perpSpanPx,
    quietSelfExcessPx: 0,
  }
}

/**
 * Sync a free axis's hysteresis state after 4-edge guide snapping:
 * - When BOTH edges on the axis newly snap (e.g. top + bottom match a neighbor),
 *   re-lock the axis at the exact snapped geometry.
 * - When only ONE edge newly snaps (e.g. top snaps while stretching bottom),
 *   keep the axis 1:1 free so the opposite edge stretches without hitting a
 *   breakout deadzone, while re-seating the free baseline for zero step.
 */
export function syncTouchResizeAxisOnGuideSnap(input: {
  axis: TouchResizeAxisHysteresis
  prevStartSnapped: number | null
  prevEndSnapped: number | null
  startSnapped: number | null
  endSnapped: number | null
  spanPx: number
  perpSpanPx: number
  resolvedStartPage: number
  resolvedSizePage: number
  midPage: number
}): TouchResizeAxisHysteresis {
  const {
    axis,
    prevStartSnapped,
    prevEndSnapped,
    startSnapped,
    endSnapped,
    spanPx,
    perpSpanPx,
    resolvedStartPage,
    resolvedSizePage,
    midPage,
  } = input
  if (axis.locked) return axis
  const bothSnapped = startSnapped !== null && endSnapped !== null
  const wasBothSnapped = prevStartSnapped !== null && prevEndSnapped !== null
  const newlyDualSnapped = bothSnapped
    && (!wasBothSnapped || startSnapped !== prevStartSnapped || endSnapped !== prevEndSnapped)
  if (newlyDualSnapped) {
    return relockTouchResizeAxis(spanPx, perpSpanPx, resolvedStartPage, resolvedSizePage, midPage)
  }
  const newlySingleSnapped =
    (startSnapped !== null && startSnapped !== prevStartSnapped)
    || (endSnapped !== null && endSnapped !== prevEndSnapped)
  if (newlySingleSnapped) {
    return {
      ...axis,
      anchorSpanPx: spanPx,
      anchorSizePage: resolvedSizePage,
      originStartPage: resolvedStartPage,
      originMidPage: midPage,
      lastSpanPx: spanPx,
    }
  }
  return axis
}

export interface TouchResizeHysteresisStepInput {
  state: TouchResizeHysteresisState
  spanX: number
  spanY: number
  midPageX: number
  midPageY: number
  zoom: number
  breakoutPx: number
  relockPx: number
  curveFn: (t: number) => number
  minW?: number
  minH?: number
}

export interface TouchResizeHysteresisStepResult {
  state: TouchResizeHysteresisState
  x: number
  y: number
  w: number
  h: number
  lockedX: boolean
  lockedY: boolean
  brokeOutX: boolean
  brokeOutY: boolean
  relockedX: boolean
  relockedY: boolean
}

function stepSingleAxisHysteresis(input: {
  axis: TouchResizeAxisHysteresis
  selfSpan: number
  perpSpan: number
  selfStep: number
  perpStep: number
  midPage: number
  safeZoom: number
  breakoutPx: number
  relockPx: number
  curveFn: (t: number) => number
  minSize: number
}): {
  axis: TouchResizeAxisHysteresis
  start: number
  size: number
  brokeOut: boolean
  relocked: boolean
} {
  const { axis, selfSpan, perpSpan, selfStep, perpStep, midPage, safeZoom, breakoutPx, relockPx, curveFn, minSize } = input
  const deltaPx = selfSpan - axis.anchorSpanPx
  let locked = axis.locked
  let anchorSpanPx = axis.anchorSpanPx
  let anchorSizePage = axis.anchorSizePage
  let originStartPage = axis.originStartPage
  let originMidPage = axis.originMidPage
  let quietSelfStartSpanPx = axis.quietSelfStartSpanPx
  let quietPerpStartSpanPx = axis.quietPerpStartSpanPx
  let quietSelfExcessPx = axis.quietSelfExcessPx
  let brokeOut = false
  let relocked = false
  let size: number

  if (locked) {
    if (Math.abs(deltaPx) >= breakoutPx) {
      locked = false
      brokeOut = true
      quietSelfStartSpanPx = selfSpan
      quietPerpStartSpanPx = perpSpan
      quietSelfExcessPx = 0
      size = Math.max(minSize, anchorSizePage + deltaPx / safeZoom)
    } else {
      const elasticPx = evaluateTouchResizeElasticPx(deltaPx, breakoutPx, curveFn)
      size = Math.max(minSize, anchorSizePage + elasticPx / safeZoom)
    }
  } else {
    size = Math.max(minSize, anchorSizePage + deltaPx / safeZoom)
  }

  const start = originStartPage + (midPage - originMidPage) - (size - anchorSizePage) / 2

  if (!locked && !brokeOut) {
    const nextExcess = quietSelfExcessPx + Math.max(0, selfStep - TOUCH_RESIZE_RELOCK_JITTER_FLOOR_PX)
    const selfDrift = Math.abs(selfSpan - quietSelfStartSpanPx)
    const perpTravel = Math.abs(perpSpan - quietPerpStartSpanPx)
    const activelyPullingSelf = selfStep > TOUCH_RESIZE_RELOCK_JITTER_FLOOR_PX
      && perpStep < selfStep * TOUCH_RESIZE_RELOCK_VEL_RATIO

    if (selfDrift > TOUCH_RESIZE_RELOCK_QUIET_DRIFT_PX || nextExcess > TOUCH_RESIZE_RELOCK_QUIET_DRIFT_PX || activelyPullingSelf) {
      quietSelfStartSpanPx = selfSpan
      quietPerpStartSpanPx = perpSpan
      quietSelfExcessPx = 0
    } else {
      quietSelfExcessPx = nextExcess
      if (perpTravel >= relockPx && perpTravel >= TOUCH_RESIZE_RELOCK_VEL_RATIO * Math.max(1, selfDrift)) {
        locked = true
        relocked = true
        anchorSpanPx = selfSpan
        anchorSizePage = size
        originStartPage = start
        originMidPage = midPage
        quietSelfStartSpanPx = selfSpan
        quietPerpStartSpanPx = perpSpan
        quietSelfExcessPx = 0
      }
    }
  }

  return {
    axis: {
      locked,
      anchorSpanPx,
      anchorSizePage,
      originStartPage,
      originMidPage,
      lastSpanPx: selfSpan,
      quietSelfStartSpanPx,
      quietPerpStartSpanPx,
      quietSelfExcessPx,
    },
    start,
    size,
    brokeOut,
    relocked,
  }
}

/**
 * Advance the 2-axis physical touch-resize hysteresis model by one move frame.
 * Each axis independently runs a 2-state loop:
 *   - `locked`: elastic curve resistance on `|deltaPx| < breakoutPx`, breaking
 *     discretely into 1:1 physical finger tracking at `|deltaPx| >= breakoutPx`.
 *   - `free`: pure 1:1 physical finger spread (no aspect coupling, no `1 / sx0`
 *     amplification), staying free even inside `breakoutPx` until either a guide
 *     snap or sustained quiet perpendicular travel re-locks it with zero jump.
 */
export function stepTouchResizeHysteresis(input: TouchResizeHysteresisStepInput): TouchResizeHysteresisStepResult {
  const safeZoom = Number.isFinite(input.zoom) && input.zoom > 0 ? input.zoom : 1
  const breakoutPx = clampTouchResizeBreakoutPx(input.breakoutPx)
  const relockPx = clampTouchResizeRelockPx(input.relockPx)
  const minW = input.minW ?? 80
  const minH = input.minH ?? 60

  const stepDx = Math.abs(input.spanX - input.state.x.lastSpanPx)
  const stepDy = Math.abs(input.spanY - input.state.y.lastSpanPx)

  const rx = stepSingleAxisHysteresis({
    axis: input.state.x,
    selfSpan: input.spanX,
    perpSpan: input.spanY,
    selfStep: stepDx,
    perpStep: stepDy,
    midPage: input.midPageX,
    safeZoom,
    breakoutPx,
    relockPx,
    curveFn: input.curveFn,
    minSize: minW,
  })

  const ry = stepSingleAxisHysteresis({
    axis: input.state.y,
    selfSpan: input.spanY,
    perpSpan: input.spanX,
    selfStep: stepDy,
    perpStep: stepDx,
    midPage: input.midPageY,
    safeZoom,
    breakoutPx,
    relockPx,
    curveFn: input.curveFn,
    minSize: minH,
  })

  return {
    state: { x: rx.axis, y: ry.axis },
    x: rx.start,
    y: ry.start,
    w: rx.size,
    h: ry.size,
    lockedX: rx.axis.locked,
    lockedY: ry.axis.locked,
    brokeOutX: rx.brokeOut,
    brokeOutY: ry.brokeOut,
    relockedX: rx.relocked,
    relockedY: ry.relocked,
  }
}

export interface StickyEdgeAxisState {
  pinnedStart: number | null
  pinnedEnd: number | null
  pinFingerMin: number | null
  pinFingerMax: number | null
}

export interface StickyEdgeAxisInput extends StickyEdgeAxisState {
  rawStart: number
  rawSize: number
  fingerMin: number
  fingerMax: number
  breakoutPage: number
  minSize: number
}

export interface StickyEdgeAxisResult extends StickyEdgeAxisState {
  start: number
  size: number
}

/**
 * Keep a snapped edge softly pinned as the resize anchor on its axis so
 * spreading/pinching stretches the opposite edge cleanly without center-pivot
 * drift ripping the aligned edge off its guide. Releases naturally when the
 * finger anchoring that edge pulls past `breakoutPage`.
 */
export function resolveStickyEdgeAxis(input: StickyEdgeAxisInput): StickyEdgeAxisResult {
  let { pinnedStart, pinnedEnd, pinFingerMin, pinFingerMax } = input
  const breakout = Math.max(0, input.breakoutPage)

  if (pinnedStart !== null && pinFingerMin !== null && Math.abs(input.fingerMin - pinFingerMin) > breakout) {
    pinnedStart = null
    pinFingerMin = null
  }
  if (pinnedEnd !== null && pinFingerMax !== null && Math.abs(input.fingerMax - pinFingerMax) > breakout) {
    pinnedEnd = null
    pinFingerMax = null
  }

  if (pinnedStart !== null && pinnedEnd !== null) {
    const dualSize = pinnedEnd - pinnedStart
    if (dualSize >= input.minSize) {
      return { start: pinnedStart, size: dualSize, pinnedStart, pinnedEnd, pinFingerMin, pinFingerMax }
    }
    pinnedEnd = null
    pinFingerMax = null
  }

  if (pinnedStart !== null) {
    return {
      start: pinnedStart,
      size: Math.max(input.minSize, input.rawSize),
      pinnedStart,
      pinnedEnd: null,
      pinFingerMin,
      pinFingerMax: null,
    }
  }

  if (pinnedEnd !== null) {
    const size = Math.max(input.minSize, input.rawSize)
    return {
      start: pinnedEnd - size,
      size,
      pinnedStart: null,
      pinnedEnd,
      pinFingerMin: null,
      pinFingerMax,
    }
  }

  return {
    start: input.rawStart,
    size: Math.max(input.minSize, input.rawSize),
    pinnedStart: null,
    pinnedEnd: null,
    pinFingerMin: null,
    pinFingerMax: null,
  }
}

export function nearestLaneDocLeftScreen<TLane extends string>(
	docLeftScreen: number,
	stops: readonly WmLaneStop<TLane>[],
): WmLaneStop<TLane> {
	if (stops.length === 0) throw new Error('nearestLaneDocLeftScreen requires at least one lane stop')
	return stops.reduce((best, stop) =>
    Math.abs(stop.docLeftScreen - docLeftScreen) < Math.abs(best.docLeftScreen - docLeftScreen) ? stop : best,
  )
}
