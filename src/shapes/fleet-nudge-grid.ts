export type FleetNudgeGridRect = {
  left: number
  right: number
  top: number
  bottom: number
}

export type FleetNudgeGridGuide = {
  axis: 'x' | 'y'
  line: number
  spanFrom: number
  spanTo: number
  highlighted?: boolean
}

export type FleetNudgeTakenLine = { axis: 'x' | 'y'; line: number } | null

export type FleetNudgeGridFeature = 'left' | 'right' | 'top' | 'bottom'

export type FleetNudgeGridMatch = FleetNudgeGridGuide & {
  delta: number
  feature: FleetNudgeGridFeature
}

const FEATURES_BY_AXIS = {
  x: ['left', 'right'],
  y: ['top', 'bottom'],
} as const satisfies Record<'x' | 'y', readonly FleetNudgeGridFeature[]>

/** Keep only guides that at least one currently moving edge can take. */
export function fleetNudgeGuidesForFeatures(
  guides: FleetNudgeGridGuide[],
  live: ReadonlySet<FleetNudgeGridFeature>,
): FleetNudgeGridGuide[] {
  const xIsLive = live.has('left') || live.has('right')
  const yIsLive = live.has('top') || live.has('bottom')
  return guides.filter(guide => guide.axis === 'x' ? xIsLive : yIsLive)
}

/** Find the closest moving edge to any of the supplied guide lines. */
export function closestFleetNudgeGuide(
  dragged: FleetNudgeGridRect,
  guides: FleetNudgeGridGuide[],
  axis: 'x' | 'y',
  live: ReadonlySet<FleetNudgeGridFeature>,
): FleetNudgeGridMatch | null {
  let closest: FleetNudgeGridMatch | null = null
  for (const guide of guides) {
    if (guide.axis !== axis) continue
    for (const feature of FEATURES_BY_AXIS[axis]) {
      if (!live.has(feature)) continue
      const match = { ...guide, feature, delta: guide.line - dragged[feature] }
      // Preserve the existing release behavior: an edge already on a line does
      // not hold the pointer there, while either edge approaching it can take it.
      if (match.delta === 0) continue
      if (closest === null || Math.abs(match.delta) < Math.abs(closest.delta)) closest = match
    }
  }
  return closest
}

function overlapSize(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0))
}

function sameBandOnY(a: FleetNudgeGridRect, b: FleetNudgeGridRect): boolean {
  return overlapSize(a.top, a.bottom, b.top, b.bottom) > Math.min(a.bottom - a.top, b.bottom - b.top) * 0.35
}

function sameBandOnX(a: FleetNudgeGridRect, b: FleetNudgeGridRect): boolean {
  return overlapSize(a.left, a.right, b.left, b.right) > Math.min(a.right - a.left, b.right - b.left) * 0.35
}

export function canMatchFleetPanelSize(type: string): boolean {
  return type === 'fleet-chat' || type === 'fleet-inbox' || type === 'fleet-agents' || type === 'fleet-search'
}

function panelGapEdge(dragged: FleetNudgeGridRect, panel: FleetNudgeGridRect, axis: 'x' | 'y', gap: number) {
  const [start, end] = FEATURES_BY_AXIS[axis]
  return dragged[start] > panel[start]
    ? { feature: start, line: panel[end] + gap }
    : { feature: end, line: panel[start] - gap }
}

export function fitPanelBeside(
  dragged: FleetNudgeGridRect, panel: FleetNudgeGridRect, axis: 'x' | 'y', gap: number,
  occupants: readonly FleetNudgeGridRect[],
) {
  const { feature, line } = panelGapEdge(dragged, panel, axis, gap)
  const w = panel.right - panel.left, h = panel.bottom - panel.top
  const x = axis === 'y' ? panel.left : feature === 'left' ? line : line - w
  const y = axis === 'x' ? panel.top : feature === 'top' ? line : line - h
  if (occupants.some(other => other.left < x + w && other.right > x && other.top < y + h && other.bottom > y)) return null
  return { rect: { x, y, w, h }, feature, line }
}

/** Beside an existing panel, leave the layout gap and align the ends if close.
 * A single neighbor suffices, even before there's a second gap to match. */
export function adjacentPanelNudge<T extends FleetNudgeGridRect>(
  dragged: FleetNudgeGridRect, candidates: readonly T[], gap: number, strength: number,
) {
  function along(axis: 'x' | 'y') {
    const [near, far] = FEATURES_BY_AXIS[axis === 'x' ? 'y' : 'x']
    const inBand = axis === 'x' ? sameBandOnY : sameBandOnX
    let shift: number | null = null
    let neighbor: T | null = null
    let align: number | null = null
    for (const panel of candidates) {
      if (!inBand(dragged, panel)) continue
      const { feature, line } = panelGapEdge(dragged, panel, axis, gap)
      const delta = line - dragged[feature]
      if (Math.abs(delta) > strength) continue
      if (shift === null || Math.abs(delta) < Math.abs(shift)) {
        shift = delta
        neighbor = panel
      }
      for (const edge of [near, far]) {
        const offset = panel[edge] - dragged[edge]
        if (Math.abs(offset) <= strength && (align === null || Math.abs(offset) < Math.abs(align))) align = offset
      }
    }
    return { shift, align, neighbor }
  }
  const x = along('x'), y = along('y')
  return { dx: x.shift ?? y.align ?? 0, dy: y.shift ?? x.align ?? 0, side: x.neighbor, vertical: y.neighbor }
}

/** Return every edge-alignment and equal-gap line available to the nudge matcher. */
export function completeFleetNudgeGuides(
  dragged: FleetNudgeGridRect,
  candidates: FleetNudgeGridRect[],
): FleetNudgeGridGuide[] {
  const guides = new Map<string, FleetNudgeGridGuide>()
  const add = (axis: 'x' | 'y', line: number, spanFrom: number, spanTo: number) => {
    const key = `${axis}:${line}`
    const current = guides.get(key)
    if (!current) {
      guides.set(key, { axis, line, spanFrom, spanTo })
      return
    }
    current.spanFrom = Math.min(current.spanFrom, spanFrom)
    current.spanTo = Math.max(current.spanTo, spanTo)
  }
  const allTop = [dragged.top, ...candidates.map(candidate => candidate.top)]
  const allBottom = [dragged.bottom, ...candidates.map(candidate => candidate.bottom)]
  const allLeft = [dragged.left, ...candidates.map(candidate => candidate.left)]
  const allRight = [dragged.right, ...candidates.map(candidate => candidate.right)]
  const verticalFrom = Math.min(...allTop)
  const verticalTo = Math.max(...allBottom)
  const horizontalFrom = Math.min(...allLeft)
  const horizontalTo = Math.max(...allRight)

  for (const candidate of candidates) {
    add('x', candidate.left, verticalFrom, verticalTo)
    add('x', candidate.right, verticalFrom, verticalTo)
    add('y', candidate.top, horizontalFrom, horizontalTo)
    add('y', candidate.bottom, horizontalFrom, horizontalTo)
  }

  const horizontalGaps = new Set<number>()
  const verticalGaps = new Set<number>()
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i]
      const b = candidates[j]
      if (sameBandOnY(a, b)) {
        const gap = Math.max(a.left, b.left) - Math.min(a.right, b.right)
        if (gap > 0) horizontalGaps.add(gap)
      }
      if (sameBandOnX(a, b)) {
        const gap = Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom)
        if (gap > 0) verticalGaps.add(gap)
      }
    }
  }
  for (const candidate of candidates) {
    if (sameBandOnY(dragged, candidate)) {
      for (const gap of horizontalGaps) {
        add('x', candidate.right + gap, verticalFrom, verticalTo)
        add('x', candidate.left - gap, verticalFrom, verticalTo)
      }
    }
    if (sameBandOnX(dragged, candidate)) {
      for (const gap of verticalGaps) {
        add('y', candidate.bottom + gap, horizontalFrom, horizontalTo)
        add('y', candidate.top - gap, horizontalFrom, horizontalTo)
      }
    }
  }
  return [...guides.values()]
}

/**
 * One list of lines from two sources, with a line named twice appearing once.
 *
 * The highlight pass keys on `axis:line`, so a duplicate would draw the same
 * hairline twice and both copies would light up — merge the spans instead, the
 * way `completeFleetNudgeGuides` already merges within its own set.
 */
export function mergeFleetNudgeGuides(
  base: FleetNudgeGridGuide[],
  extra: FleetNudgeGridGuide[],
): FleetNudgeGridGuide[] {
  const merged = new Map<string, FleetNudgeGridGuide>()
  for (const guide of [...base, ...extra]) {
    const key = `${guide.axis}:${guide.line}`
    const current = merged.get(key)
    if (!current) {
      merged.set(key, { ...guide })
      continue
    }
    current.spanFrom = Math.min(current.spanFrom, guide.spanFrom)
    current.spanTo = Math.max(current.spanTo, guide.spanTo)
  }
  return [...merged.values()]
}

export function highlightFleetNudgeGuides(
  guides: FleetNudgeGridGuide[],
  taken: FleetNudgeTakenLine[],
): FleetNudgeGridGuide[] {
  const highlighted = new Set(taken
    .filter((match): match is Exclude<FleetNudgeTakenLine, null> => match !== null)
    .map(match => `${match.axis}:${match.line}`))
  return guides.map(guide => ({
    ...guide,
    highlighted: highlighted.has(`${guide.axis}:${guide.line}`),
  }))
}

export type FleetSnappedEdges = {
  left: number | null
  right: number | null
  top: number | null
  bottom: number | null
}

export type FleetTouchResizeNudgeResult = {
  x: number
  y: number
  w: number
  h: number
  taken: FleetNudgeGridMatch[]
  snapped: FleetSnappedEdges
}

/**
 * Closest guide for a single moving edge within `threshold` (inclusive of
 * `delta === 0`, so an edge already sitting on a guide stays snapped and lit
 * while the opposite edge stretches during a 2-finger touch resize).
 */
function closestTouchEdgeMatch(
  dragged: FleetNudgeGridRect,
  guides: FleetNudgeGridGuide[],
  feature: FleetNudgeGridFeature,
  threshold: number,
): FleetNudgeGridMatch | null {
  const axis: 'x' | 'y' = feature === 'left' || feature === 'right' ? 'x' : 'y'
  let closest: FleetNudgeGridMatch | null = null
  for (const guide of guides) {
    if (guide.axis !== axis) continue
    const delta = guide.line - dragged[feature]
    if (Math.abs(delta) > threshold) continue
    if (closest === null || Math.abs(delta) < Math.abs(closest.delta)) {
      closest = { ...guide, feature, delta }
    }
  }
  return closest
}

function resolveTouchAxisEdges(
  start: number,
  end: number,
  startMatch: FleetNudgeGridMatch | null,
  endMatch: FleetNudgeGridMatch | null,
  minSize: number,
): {
  start: number
  size: number
  startTaken: FleetNudgeGridMatch | null
  endTaken: FleetNudgeGridMatch | null
} {
  const rawSize = Math.max(minSize, end - start)
  if (startMatch && endMatch) {
    const snappedStart = start + startMatch.delta
    const snappedEnd = end + endMatch.delta
    if (snappedEnd - snappedStart >= minSize) {
      return {
        start: snappedStart,
        size: snappedEnd - snappedStart,
        startTaken: startMatch,
        endTaken: endMatch,
      }
    }
    // Both edges matched lines closer than minSize: prefer the nearer snap if valid.
    const preferStart = Math.abs(startMatch.delta) <= Math.abs(endMatch.delta)
    const first = preferStart ? startMatch : endMatch
    const second = preferStart ? endMatch : startMatch
    for (const candidate of [first, second]) {
      const isStart = candidate === startMatch
      const nextStart = isStart ? start + candidate.delta : start
      const nextEnd = isStart ? end : end + candidate.delta
      if (nextEnd - nextStart >= minSize) {
        return {
          start: nextStart,
          size: nextEnd - nextStart,
          startTaken: isStart ? candidate : null,
          endTaken: isStart ? null : candidate,
        }
      }
    }
    return { start, size: rawSize, startTaken: null, endTaken: null }
  }
  if (startMatch) {
    const snappedStart = start + startMatch.delta
    if (end - snappedStart >= minSize) {
      return { start: snappedStart, size: end - snappedStart, startTaken: startMatch, endTaken: null }
    }
  }
  if (endMatch) {
    const snappedEnd = end + endMatch.delta
    if (snappedEnd - start >= minSize) {
      return { start, size: snappedEnd - start, startTaken: null, endTaken: endMatch }
    }
  }
  return { start, size: rawSize, startTaken: null, endTaken: null }
}

/**
 * Independent 4-edge snap resolver for 2-finger touch resize.
 *
 * Unlike mouse single-handle resize (which only checks the dragged handle's
 * edge), touch resize moves both edges on each axis — so `top` and `bottom`
 * (and `left` and `right`) are matched independently with alignment-over-gap
 * priority. When both edges on an axis are inside the capture zone and keep
 * `snappedEnd - snappedStart >= minSize`, both snap simultaneously and both
 * guides light up.
 */
export function resolveFleetTouchResizeNudge(input: {
  dragged: FleetNudgeGridRect
  candidates: FleetNudgeGridRect[]
  grid: FleetNudgeGridGuide[]
  threshold: number
  permanent?: FleetNudgeGridGuide[]
  minW?: number
  minH?: number
}): FleetTouchResizeNudgeResult {
  const { dragged, candidates, grid, threshold, permanent = [] } = input
  const minW = input.minW ?? 80
  const minH = input.minH ?? 60

  const alignmentX = new Set([
    ...candidates.flatMap(candidate => [candidate.left, candidate.right]),
    ...permanent.filter(guide => guide.axis === 'x').map(guide => guide.line),
  ])
  const alignmentY = new Set([
    ...candidates.flatMap(candidate => [candidate.top, candidate.bottom]),
    ...permanent.filter(guide => guide.axis === 'y').map(guide => guide.line),
  ])
  const alignmentGrid = grid.filter(guide => guide.axis === 'x'
    ? alignmentX.has(guide.line)
    : alignmentY.has(guide.line))

  const matchEdge = (feature: FleetNudgeGridFeature): FleetNudgeGridMatch | null => (
    closestTouchEdgeMatch(dragged, alignmentGrid, feature, threshold)
    ?? closestTouchEdgeMatch(dragged, grid, feature, threshold)
  )

  const xAxis = resolveTouchAxisEdges(dragged.left, dragged.right, matchEdge('left'), matchEdge('right'), minW)
  const yAxis = resolveTouchAxisEdges(dragged.top, dragged.bottom, matchEdge('top'), matchEdge('bottom'), minH)

  const taken = [xAxis.startTaken, xAxis.endTaken, yAxis.startTaken, yAxis.endTaken]
    .filter((match): match is FleetNudgeGridMatch => match !== null)

  return {
    x: xAxis.start,
    y: yAxis.start,
    w: xAxis.size,
    h: yAxis.size,
    taken,
    snapped: {
      left: xAxis.startTaken ? xAxis.startTaken.line : null,
      right: xAxis.endTaken ? xAxis.endTaken.line : null,
      top: yAxis.startTaken ? yAxis.startTaken.line : null,
      bottom: yAxis.endTaken ? yAxis.endTaken.line : null,
    },
  }
}
