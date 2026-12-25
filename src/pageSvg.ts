// The page's own SVG inside a paper page shape. The shape also holds chrome
// with its own icons (the document download button, 24×24 and textless),
// which comes first in the DOM: `querySelector('svg')` finds the icon.
export const PAGE_SVG = '.svg-page-content svg'

/**
 * The left and right edges of a page's text, as fractions of the page's width.
 *
 * Measured from what each text draws. A paragraph is one <text> with a <tspan>
 * per line, so its getComputedTextLength() is all its lines end to end, and a
 * line can start left of the element's own x. The viewBox seldom starts at 0.
 */
export function pageTextColumn(svg: SVGSVGElement): { left: number; right: number } | null {
  const page = svg.viewBox?.baseVal
  if (!page?.width) return null
  let left = Infinity, right = -Infinity
  for (const text of svg.querySelectorAll<SVGTextElement>('text')) {
    if (text.closest('defs')) continue
    let box: DOMRect
    try { box = text.getBBox() } catch { continue } // not rendered
    if (!(box.width > 0)) continue
    left = Math.min(left, box.x)
    right = Math.max(right, box.x + box.width)
  }
  return left < right ? { left: (left - page.x) / page.width, right: (right - page.x) / page.width } : null
}

// A mounted page container can still be waiting for its SVG. Count the
// artwork separately from controls, and exclude replicas in clip panels.
// DOM presence alone cannot tell us whether the browser painted the ink.
export function visiblePaperInk(doc: Document, pageIds: ReadonlySet<string>, viewport: { x: number; y: number; w: number; h: number }) {
  let pages = 0, nodes = 0, emptyPageContainers = 0
  for (const content of doc.querySelectorAll('.svg-page-content')) {
    const id = content.closest('[data-shape-id]')?.getAttribute('data-shape-id')
    if (!id || !pageIds.has(id) || content.closest('[data-viewport-id]')) continue
    const rect = content.getBoundingClientRect()
    if (rect.right <= viewport.x || rect.left >= viewport.x + viewport.w ||
        rect.bottom <= viewport.y || rect.top >= viewport.y + viewport.h) continue
    const svg = content.querySelector('svg')
    if (!svg) {
      emptyPageContainers++
      continue
    }
    pages++
    nodes += svg.querySelectorAll('path,use,text,tspan').length
  }
  return { pages, nodes, emptyPageContainers }
}
