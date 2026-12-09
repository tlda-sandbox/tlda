import type { Box } from 'tldraw'
import type { SvgPage } from './types'

// The paper's Lean is read beside the paper: its sections go on the paper's
// own canvas page, to the right of it, instead of on a page of their own.
// Every other part keeps its own page. By default the column sits right beside
// the paper (the same gap the history column uses); when a history/compare
// column is open, it shifts just past that column so the two never overlap, and
// never at x = 0, where an iframe would lie over the paper and take its pointer
// events. Each section is a paper page's Lean: its top sits level with that
// page's top, unless the section above runs past it, in which case it starts
// just below.
export const BESIDE_PAPER_ROLE = 'paper-lean'
export const BESIDE_PAPER_GAP = 48

/** Each section's top: level with its page, below the section before it. */
export function stackBesidePaper(tops: (number | null)[], heights: number[], start: number): number[] {
  const ys: number[] = []
  let floor = start
  tops.forEach((top, i) => {
    const y = Math.max(top ?? floor, floor)
    ys.push(y)
    floor = y + heights[i] + BESIDE_PAPER_GAP
  })
  return ys
}

/** Where each section's top goes. Page sections stack from the paper's top
 *  as before; the Lean preamble sits above the paper, its bottom at the
 *  paper's top, so it pushes no page's Lean down. */
export function besidePaperTops(
  sections: { top: number | null; h: number; preamble: boolean }[],
  start: number,
): number[] {
  const column = sections.flatMap((section, i) => section.preamble ? [] : [i])
  const ys = stackBesidePaper(column.map(i => sections[i].top), column.map(i => sections[i].h), start)
  let above = start
  const tops = sections.map(() => start)
  column.forEach((i, k) => { tops[i] = ys[k] })
  for (let i = sections.length - 1; i >= 0; i--) {
    if (!sections[i].preamble) continue
    above -= sections[i].h + BESIDE_PAPER_GAP
    tops[i] = above
  }
  return tops
}

export const isLeanPreamble = (part: Pick<SvgPage, 'paperPage'>) => part.paperPage?.preamble === true

/** The top of the paper page a section is read beside, or null. */
export function paperPageTop(paper: SvgPage[], section: SvgPage['paperPage']): number | null {
  if (!section || section.page === null) return null
  const primary = paper[0]?.targetName
  const page = paper.find((p, index) => (p.targetName || primary) === section.target && (p.pageInTarget ?? index + 1) === section.page)
  return page ? page.bounds.y : null
}

export function besidePaperX(paper: SvgPage[], { compareColumnRight = null }: { compareColumnRight?: number | null } = {}) {
  const right = Math.max(...paper.map(page => page.bounds.x + page.bounds.w))
  const anchor = compareColumnRight !== null && Number.isFinite(compareColumnRight)
    ? Math.max(right, compareColumnRight)
    : right
  return anchor + BESIDE_PAPER_GAP
}

export function placeBesidePaper(
  parts: SvgPage[],
  paper: SvgPage[],
  paperPageId: string | null,
  options: { compareColumnRight?: number | null } = {},
): SvgPage[] {
  if (!paperPageId || !paper.length) return parts
  const sections = parts.filter(part => part.tldaRole === BESIDE_PAPER_ROLE)
  const x = besidePaperX(paper, options)
  const ys = besidePaperTops(sections.map(part => ({ top: paperPageTop(paper, part.paperPage), h: part.bounds.h, preamble: isLeanPreamble(part) })), paper[0].bounds.y)
  return parts.map(part => {
    const i = sections.indexOf(part)
    if (i < 0) return part
    // The bounds' own class: this module stays free of tldraw at runtime.
    const BoundsOf = part.bounds.constructor as new (x: number, y: number, w: number, h: number) => Box
    return { ...part, tldrawPageId: paperPageId, bounds: new BoundsOf(x, ys[i], part.bounds.w, part.bounds.h) }
  })
}
