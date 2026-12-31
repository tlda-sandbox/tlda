/**
 * The words that differ between the current pages of a TeX document and an old
 * build of them, as the server reads them off the rendered pages, and the
 * highlights that show them. Show diff and the divider stroke share a result.
 */
import { b64Vecs, createShapeId, type Editor, type TLShapeId } from 'tldraw'
import { getPageFilename } from './stores/pageUrlStore'
import { PAGE_GAP, PAGE_HEIGHT, TARGET_WIDTH } from './layoutConstants'
import type { DiffPageResult } from './historyPageProof'

/** Fractions of its page. `y` is the baseline and `h` the size of the type. */
interface Mark { page: number; x: number; w: number; y: number; h: number }
interface Side { pages: string[]; marks: Mark[]; figures: number[]; unreadable: { page: number; reason: string }[] }
/** `first` is the row of the old column its first page is on. */
type PrintedDiff = { absent: true } | { absent?: false; changes: { page: number; y: number }[]; current: Side; historical: Side & { first: number } }
/** One document among the pages on the canvas; `first` is the number of its first page there. */
export interface PrintedTarget { texBase: string; first: number; count: number }

export function printedTargets(pageCount: number): PrintedTarget[] {
  const targets: PrintedTarget[] = []
  for (let i = 0; i < pageCount; i++) {
    const texBase = getPageFilename(i)?.match(/^(.+)-page-\d+\.svg(?:\?.*)?$/)?.[1]
    if (!texBase) throw new Error(`Page ${i + 1} has no rendered file to compare`)
    const last = targets.at(-1)
    if (last?.texBase === texBase) last.count++
    else targets.push({ texBase, first: i + 1, count: 1 })
  }
  return targets
}

const results = new Map<string, Promise<PrintedDiff>>()

/** `build` identifies the pages on screen, so a new build is compared afresh. */
export function fetchPrintedDiff(project: string, version: string, texBase: string, build: string): Promise<PrintedDiff> {
  const key = JSON.stringify([project, version, texBase, build])
  const known = results.get(key)
  if (known) return known
  const url = `/api/projects/${encodeURIComponent(project)}/history/printed-diff?version=${version}&target=${encodeURIComponent(texBase)}`
  const result = fetch(url).then(async response => {
    const body = await response.json().catch(() => null)
    if (!response.ok) throw new Error(body?.error || `Comparing ${texBase} returned HTTP ${response.status}`)
    if (!body?.absent && !(Array.isArray(body?.current?.marks) && Array.isArray(body?.historical?.marks))) throw new Error(`Comparing ${texBase} returned no result`)
    return body as PrintedDiff
  })
  results.set(key, result)
  if (results.size > 20) results.delete(results.keys().next().value!)
  result.catch(() => { if (results.get(key) === result) results.delete(key) })
  return result
}

/** Each changed page of one document, with its highlights and the digest of the page they were measured on. */
export function printedPages(
  editor: Editor, pages: readonly { shapeId: TLShapeId }[], target: PrintedTarget, diff: PrintedDiff,
  columnX: number, shadowYOffset: number, triggerId: string, band?: { minY: number; maxY: number },
): DiffPageResult[] {
  if (diff.absent) return []
  const found: DiffPageResult[] = []
  for (const pane of ['current', 'historical'] as const) {
    const side = diff[pane]
    const first = pane === 'current' ? target.first : diff.historical.first
    for (const [i, sha256] of side.pages.entries()) {
      const page = first + i
      const marks = side.marks.filter(mark => mark.page === i + 1)
      if (!marks.length) continue
      const live = pane === 'current' && pages[page - 1] ? editor.getShape(pages[page - 1].shapeId) : null
      const top = live?.y ?? (page - 1) * (PAGE_HEIGHT + PAGE_GAP) + (pane === 'historical' ? shadowYOffset : 0)
      const left = live?.x ?? (pane === 'historical' ? columnX : 0)
      const shapes = marks
        .filter(({ y, h }) => !band || (top + y * PAGE_HEIGHT >= band.minY && top + (y - h) * PAGE_HEIGHT <= band.maxY))
        .map(({ x, w, y }) => ({
          id: createShapeId(`diff-${triggerId.replace(/[^A-Za-z0-9-]/g, '')}-${pane}-${page}-${Math.round(x * 1e5)}-${Math.round(y * 1e5)}`),
          type: 'highlight' as const,
          x: left + x * TARGET_WIDTH,
          y: top + y * PAGE_HEIGHT - 3,
          opacity: 0.5,
          isLocked: false,
          props: {
            segments: [{ type: 'free' as const, path: b64Vecs.encodePoints([{ x: 0, y: 0, z: 0.5 }, { x: Math.max(w * TARGET_WIDTH, 4), y: 0, z: 0.5 }]) }],
            color: pane === 'current' ? 'light-green' as const : 'light-red' as const,
            size: 's' as const, isComplete: true, isPen: false, scale: 1, scaleX: 1, scaleY: 1,
          },
          meta: { diffTrigger: triggerId, diffType: pane === 'current' ? 'addition' : 'deletion' },
        }))
      if (shapes.length) found.push({ pane, page, sha256, shapes })
    }
  }
  return found
}

/** One change, as a reader counts them, and the page it is on, numbered as on the canvas. */
export interface DiffChange { texBase: string; page: number; y: number }

export function printedChanges(target: PrintedTarget, diff: PrintedDiff): DiffChange[] {
  return diff.absent ? [] : diff.changes.map(({ page, y }) => ({ texBase: target.texBase, page: target.first + page - 1, y }))
}

/** Something the highlights cannot show: what it is, and the pages it is on, numbered as on the canvas. */
export interface DiffNote { says: string; pane?: 'current' | 'historical'; pages?: number[] }

/** What the highlights of one document cannot show. */
export function printedNotes(target: PrintedTarget, diff: PrintedDiff): DiffNote[] {
  if (diff.absent) return [{ says: `This version has no ${target.texBase}` }]
  const on = (pane: 'current' | 'historical', says: string, pages: number[]): DiffNote[] => {
    const first = pane === 'current' ? target.first : diff.historical.first
    return pages.length ? [{ says, pane, pages: pages.map(page => first + page - 1) }] : []
  }
  const unread = (pane: 'current' | 'historical') => diff[pane].unreadable.flatMap(({ page, reason }) => on(pane, `Couldn’t be compared (${reason})`, [page]))
  return [
    ...on('current', 'Figures new or changed', diff.current.figures),
    ...on('historical', 'Figures gone or changed', diff.historical.figures),
    ...unread('current'), ...unread('historical'),
  ]
}

/** One line for each kind of thing, with all its pages in order. */
export function gatherNotes(notes: readonly DiffNote[]): DiffNote[] {
  const lines = new Map<string, DiffNote>()
  for (const note of notes) {
    const key = JSON.stringify([note.pane, note.says]), line = lines.get(key)
    lines.set(key, line?.pages ? { ...line, pages: [...new Set([...line.pages, ...note.pages ?? []])].sort((a, b) => a - b) } : note)
  }
  return [...lines.values()]
}
