export const RIBBON_LANE_X = -6
export const RIBBON_LANE_WIDTH = 6
export const RIBBON_HIT_WIDTH_PX = 14

// The others' stripes, outside the reader's own: up to two at this pitch, and
// more of them in the same space.
const STRIPE_PITCH = 6
const STRIPES_AT_FULL_WIDTH = 2

/** Stripe `n` of `count`, counted outwards from the reader's own: how far left of the ribbon it starts, and its width. */
export function ribbonStripe(n: number, count: number): { left: number; width: number } {
  const pitch = STRIPE_PITCH * Math.min(1, STRIPES_AT_FULL_WIDTH / count)
  return { left: -pitch * (n + 1), width: pitch * 2 / 3 }
}

/** How far the others' stripes reach left of the ribbon. */
export const ribbonStripesWidth = (count: number) => STRIPE_PITCH * Math.min(count, STRIPES_AT_FULL_WIDTH)

export function ribbonHitWidthScreen(renderedLaneWidth: number): number {
  return Math.max(renderedLaneWidth, RIBBON_HIT_WIDTH_PX)
}

export function ribbonPageHitStrip(zoom: number): { minX: number; maxX: number } {
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1
  const maxX = RIBBON_LANE_X + RIBBON_LANE_WIDTH
  return {
    minX: maxX - Math.max(RIBBON_LANE_WIDTH, RIBBON_HIT_WIDTH_PX / safeZoom),
    maxX,
  }
}
