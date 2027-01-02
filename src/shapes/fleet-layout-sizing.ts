import { adjacentPanelNudge, fitPanelBeside } from './fleet-nudge-grid'

export const FLEET_CHAT_VIEWPORT_INSET_PX = 8
export const FLEET_HUD_DEFAULT_TOP_PAD_PX = 80
export const FLEET_HUD_PHONE_DEFAULT_TOP_PAD_PX = FLEET_HUD_DEFAULT_TOP_PAD_PX - 16
export const FLEET_HUD_VIEWPORT_FRAME_TOP_PX = 20

export type FleetLayoutViewportSize = { w: number; h: number }

type Point = { x: number; y: number }
type PanelRect = Point & FleetLayoutViewportSize

// Test the opening in screen pixels. The panel above or below supplies both
// sides. A neighboring column can supply the top or bottom of the stack.
export function fitPanelOpening(
  pointer: Point, free: PanelRect, panels: readonly (PanelRect & { matchSize?: boolean })[],
  gap: number, strength: number, top: number, bottom: number,
): PanelRect {
  if (!strength || panels.some(p => pointer.x >= p.x && pointer.x <= p.x + p.w &&
    pointer.y >= p.y && pointer.y <= p.y + p.h)) return free
  const candidates = panels.filter(p => pointer.x >= p.x - strength && pointer.x <= p.x + p.w + strength)
  const distance = (p: PanelRect) => Math.max(p.y - pointer.y, pointer.y - p.y - p.h)
    + Math.abs(p.x + p.w / 2 - pointer.x) / 2
  candidates.sort((a, b) => distance(a) - distance(b))
  for (const column of candidates) {
    const across = panels.filter(p => p.x < column.x + column.w && p.x + p.w > column.x)
    const above = across.filter(p => p.y + p.h <= pointer.y).sort((a, b) => b.y + b.h - a.y - a.h)[0]
    const below = across.filter(p => p.y >= pointer.y).sort((a, b) => a.y - b.y)[0]
    const adjacent = panels.filter(p => Math.min(Math.abs(p.x - column.x - column.w - gap),
      Math.abs(column.x - p.x - p.w - gap)) <= strength)
    const y = above ? above.y + above.h + gap : adjacent.length ? Math.min(...adjacent.map(p => p.y)) : top
    const end = below ? below.y - gap : adjacent.length ? Math.max(...adjacent.map(p => p.y + p.h)) : bottom
    if (end - y < 120 || column.w < 160 || pointer.y < y - strength || pointer.y > end + strength) continue
    if (across.some(p => p.y < end && p.y + p.h > y)) continue
    return { x: column.x, y, w: column.w, h: end - y }
  }
  const edges = (r: PanelRect & { matchSize?: boolean }) => ({
    left: r.x, right: r.x + r.w, top: r.y, bottom: r.y + r.h, matchSize: r.matchSize,
  })
  const bounds = panels.map(edges)
  const dragged = edges(free)
  const { dx, dy, side } = adjacentPanelNudge(dragged, bounds, gap, strength)
  const placed = { ...free, x: free.x + dx, y: free.y + dy }
  if (!side) return placed
  if (side.matchSize) {
    const fit = fitPanelBeside(dragged, side, 'x', gap, bounds)
    if (fit) return fit.rect
  }

  // Follow the shared edge up and down through the contiguous stack. A
  // separate stack farther along the same line does not extend this one.
  const edge = placed.x >= side.right ? 'right' : 'left'
  const stack = bounds.filter(p => Math.abs(p[edge] - side[edge]) < 1).sort((a, b) => a.top - b.top)
  let first = stack.indexOf(side), last = first
  while (first > 0 && stack[first].top - stack[first - 1].bottom <= gap + strength) first--
  while (last + 1 < stack.length && stack[last + 1].top - stack[last].bottom <= gap + strength) last++
  const y = stack[first].top, end = stack[last].bottom
  if (end - y < 120 || bounds.some(p => p.left < placed.x + placed.w && p.right > placed.x &&
      p.top < end && p.bottom > y)) return placed
  return { ...placed, y, h: end - y }
}

/** Moves a panel so all of it is on screen, and shrinks it only if the screen is smaller. */
export function fitPanelOnScreen(rect: PanelRect, screen: FleetLayoutViewportSize): PanelRect {
  const inset = FLEET_CHAT_VIEWPORT_INSET_PX
  const w = Math.min(rect.w, screen.w - 2 * inset)
  const h = Math.min(rect.h, screen.h - 2 * inset)
  return {
    x: Math.min(Math.max(rect.x, inset), screen.w - inset - w),
    y: Math.min(Math.max(rect.y, inset), screen.h - inset - h),
    w,
    h,
  }
}

export function projectedDocumentSpan(
  pageToScreen: (point: { x: number; y: number }) => { x: number; y: number },
  bounds: { minLeft: number; minTop: number; maxRight: number; maxBottom: number },
  axis: 'x' | 'y',
): number {
  const near = pageToScreen({ x: bounds.minLeft, y: bounds.minTop })[axis]
  const far = axis === 'x'
    ? pageToScreen({ x: bounds.maxRight, y: bounds.minTop }).x
    : pageToScreen({ x: bounds.minLeft, y: bounds.maxBottom }).y
  return Math.abs(far - near)
}

/** Creation-time width of the normal column nearest the document. */
export function adaptiveInnerColumnWidth({
  viewportWidth,
  marginGap,
  preferredWidth,
  minimumWidth,
  documentWidth,
}: {
  viewportWidth: number
  marginGap: number
  preferredWidth: number
  minimumWidth: number
  documentWidth: number
}): number {
  const preferred = Math.max(1, Math.round(preferredWidth))
  const minimum = Math.min(preferred, Math.max(1, Math.round(minimumWidth)))
  const available = Math.floor(viewportWidth - documentWidth - marginGap)

  // Below the minimum, preserve the configured column. Existing horizontal
  // interaction then exposes the document and layout one at a time.
  return available >= minimum ? Math.min(preferred, available) : preferred
}

/**
 * The viewport a layout is sized against, in the same units the HUD draws in.
 *
 * `visualViewport` is measured in VISUAL pixels: it divides by the pinch-zoom
 * scale, so a session zoomed out to 0.53 reports a viewport nearly twice the
 * screen. The HUD draws its panels at 1:1 in LAYOUT pixels — that is what keeps
 * them legible at any canvas zoom — so sizing a layout from the raw visual
 * viewport mixes two unit systems, and the layout comes out scaled by 1/scale
 * against the screen it has to fit on.
 *
 * Multiplying the scale back out reconciles them and keeps the reason
 * visualViewport is read at all: when the on-screen keyboard shrinks the visible
 * area the scale is 1, so the shrunken height still comes through.
 *
 * One iPad had a layout of 2722x1098 where the same code produces 1430x584 at
 * scale 1 — 1.90 and 1.88 times too big, one factor on both axes, which is a
 * zoom rather than a different screen.
 */
export function currentVisibleViewportSize(): FleetLayoutViewportSize | null {
  if (typeof window === 'undefined') return null
  const vv = window.visualViewport
  const scale = Number(vv?.scale) || 1
  const w = Number(vv?.width ? vv.width * scale : window.innerWidth || 0)
  const h = Number(vv?.height ? vv.height * scale : window.innerHeight || 0)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  return { w, h }
}

export function singleChatViewportPanelSize(
  viewport: FleetLayoutViewportSize,
  topPad = FLEET_HUD_DEFAULT_TOP_PAD_PX,
): FleetLayoutViewportSize {
  const inset = FLEET_CHAT_VIEWPORT_INSET_PX
  const availableW = Math.max(1, Math.round(viewport.w - inset * 2))
  const availableH = Math.max(1, Math.round(viewport.h - topPad - FLEET_HUD_VIEWPORT_FRAME_TOP_PX - inset))
  const h = availableH
  const w = Math.min(availableW, h)
  return { w, h }
}
