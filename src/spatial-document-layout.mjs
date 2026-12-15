import { READING_TOP_MARGIN_PX } from './readingPosition.ts'

function rectGap(a, b) {
  const dx = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w), 0)
  const dy = Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h), 0)
  return Math.hypot(dx, dy)
}

export function horizontalSpatialDocumentPoint(source, occupied, size, worldGap) {
  let x = source.x + source.w + worldGap
  const y = source.y
  while (occupied.some(other => rectGap({ x, y, ...size }, other) < worldGap)) {
    x = Math.max(...occupied.map(other => other.x + other.w)) + worldGap
  }
  return { x, y }
}

// Measure from the nearest edge on a visible centerline. A tall paper's
// center can be farther away than the center of a different column.
export function documentEdgeButton(documents, viewport, zoom) {
  let button = null
  let nearest = Infinity
  for (const { bounds } of documents) {
    const x = bounds.x + bounds.w / 2 - viewport.x
    if (x <= 0 || x >= viewport.w) continue
    const above = viewport.y - (bounds.y + bounds.h)
    const below = bounds.y - (viewport.y + viewport.h)
    const gap = Math.max(above, below)
    if (gap < 0) return null
    if (gap < nearest) {
      nearest = gap
      const margin = READING_TOP_MARGIN_PX / zoom
      button = {
        x: x * zoom,
        direction: above >= 0 ? 'up' : 'down',
        cameraY: above >= 0 ? viewport.h - margin - (bounds.y + bounds.h) : margin - bounds.y,
      }
    }
  }
  return button
}
