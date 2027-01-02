// Where the narration card of a history copy sits, and how big it is. Distances
// are shares of the window, from the edges the card is nearer to: a longer card
// then grows away from them, and a turned or resized window keeps the place.

export type CardPlace = {
  from: { x: 'left' | 'right'; y: 'top' | 'bottom' }
  x: number
  y: number
  w: number
}
type Size = { w: number; h: number }
type Rect = Size & { left: number; top: number }

const EDGE = 8
/** What the clock bar takes at the bottom. */
const BAR = 64
const MIN_W = 180

/** Above the clock on the paper's side, large enough to read across a room. */
export function openingPlace(window: Size): CardPlace {
  const w = Math.max(window.w * 0.38, Math.min(420, window.w - 2 * EDGE))
  return { from: { x: 'right', y: 'bottom' }, x: 16 / window.w, y: 76 / window.h, w: w / window.w }
}

export function cardWidth(place: CardPlace, window: Size): number {
  return Math.min(Math.max(place.w * window.w, MIN_W), window.w - 2 * EDGE)
}

/** The words are a fixed share of the card's width, so they wrap the same at any size. */
export function cardFont(width: number): number { return width / 19 }

/** The card's rectangle, always wholly in the window and above the clock when it fits there. */
export function cardRect(place: CardPlace, height: number, window: Size): Rect {
  const w = cardWidth(place, window)
  const inside = (at: number, size: number, end: number) => Math.max(EDGE, Math.min(at, end - size))
  const x = place.x * window.w
  const y = place.y * window.h
  return {
    w,
    h: height,
    left: inside(place.from.x === 'left' ? x : window.w - x - w, w, window.w - EDGE),
    top: inside(place.from.y === 'top' ? y : window.h - y - height, height, window.h - BAR),
  }
}

/** The place of a rectangle, measured from the given edges, or from the nearer ones. */
export function placeOf(rect: Rect, window: Size, from?: CardPlace['from']): CardPlace {
  const edges = from ?? {
    x: rect.left + rect.w / 2 < window.w / 2 ? 'left' : 'right',
    y: rect.top + rect.h / 2 < window.h / 2 ? 'top' : 'bottom',
  }
  return {
    from: edges,
    x: (edges.x === 'left' ? rect.left : window.w - rect.left - rect.w) / window.w,
    y: (edges.y === 'top' ? rect.top : window.h - rect.top - rect.h) / window.h,
    w: rect.w / window.w,
  }
}

/** A corner dragged by (dx, dy): the opposite corner stays, and the card keeps its shape. */
export function resized(start: Rect, corner: CardPlace['from'], dx: number, dy: number, window: Size): CardPlace {
  const right = corner.x === 'right'
  const bottom = corner.y === 'bottom'
  const grow = Math.max((right ? dx : -dx) / start.w, (bottom ? dy : -dy) / start.h)
  // As big as the window allows from the corner that stays.
  const roomX = right ? window.w - EDGE - start.left : start.left + start.w - EDGE
  const roomY = bottom ? window.h - BAR - start.top : start.top + start.h - EDGE
  const scale = Math.max(MIN_W / start.w, Math.min(1 + grow, roomX / start.w, roomY / start.h))
  const w = start.w * scale
  const h = start.h * scale
  return placeOf({
    w, h,
    left: right ? start.left : start.left + start.w - w,
    top: bottom ? start.top : start.top + start.h - h,
  }, window, { x: right ? 'left' : 'right', y: bottom ? 'top' : 'bottom' })
}

export function readPlace(stored: string | null): CardPlace | null {
  try {
    const place = JSON.parse(stored ?? 'null') as CardPlace | null
    const numbers = place && [place.x, place.y, place.w].every(n => typeof n === 'number' && Number.isFinite(n))
    return place && numbers && ['left', 'right'].includes(place.from?.x) && ['top', 'bottom'].includes(place.from?.y) ? place : null
  } catch {
    return null
  }
}
