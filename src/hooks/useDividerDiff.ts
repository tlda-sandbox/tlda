/**
 * useDividerDiff — triggers a word-level diff when the user draws a highlight
 * on the vertical column divider between the current and shadow history columns.
 *
 * Detection: a newly created highlight shape whose x-range overlaps the gap zone
 * between the two columns ([columnX - OLD_PAGE_GAP, columnX]).
 *
 * On hit:
 *  1. Recolor the trigger highlight to 'light-blue' (diff-active indicator, still erasable)
 *  2. Highlight the words that differ in that band, on both sides
 *  3. Track shapeIds keyed by trigger shape id — erasing the trigger removes results
 */

import { inThisTab } from './columnHandle'
import { useEffect, useRef } from 'react'
import type { Editor, TLShapeId } from 'tldraw'
import { TARGET_WIDTH } from '../layoutConstants'
import { diffHtmlPages } from '../htmlCompare'
import { fetchPrintedDiff, printedPages, printedTargets } from '../printedDiff'
import { displayedPublication } from './useWholeDocumentDiff'

const OLD_PAGE_GAP = 48   // canvas units gap between main and shadow column

/**
 * Erasing a divider stroke removes the diff it produced, whether or not a
 * comparison is open and whether or not this session drew it: the results
 * carry their trigger's id.
 */
function useDiffCascade(editorRef: React.MutableRefObject<Editor | null>) {
  useEffect(() => {
    let unsub: (() => void) | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    const attach = () => {
      const editor = editorRef.current
      if (!editor) { timer = setTimeout(attach, 500); return }
      unsub = editor.store.listen(({ changes }) => {
        const removed = Object.keys(changes.removed)
        if (removed.length === 0) return
        const gone = new Set(removed)
        const toDelete = editor.getCurrentPageShapes()
          .filter((s: any) => s.meta?.diffTrigger && gone.has(String(s.meta.diffTrigger)))
          .map(s => s.id)
        if (toDelete.length === 0) return
        // Can't write inside a store listener.
        setTimeout(() => {
          const live = toDelete.filter(id => editor.getShape(id))
          if (live.length) editor.run(() => editor.deleteShapes(live), { history: 'ignore' })
        }, 0)
      })
    }
    attach()
    return () => {
      if (timer) clearTimeout(timer)
      unsub?.()
    }
  }, [editorRef])
}

export function useDividerDiff(
  editorRef: React.MutableRefObject<Editor | null>,
  projectName: string,
  activeHash: string | null,
  pages: readonly { shapeId: TLShapeId }[],
  columnX: number,
  shadowYOffset = 0,
  /** Changes when the editor becomes available: History opened from a link picks its version before that. */
  editorMounted = 0,
  columnId?: string,
) {
  // Map: trigger shape id → result shape ids (for cascade delete)
  const resultMapRef = useRef<Map<string, string[]>>(new Map())
  useDiffCascade(editorRef)

  useEffect(() => {
    if (!activeHash || !projectName || !columnX) return
    const editor = editorRef.current
    if (!editor) return

    // Compute actual gap: find right edge of main document pages
    const mainPages = pages.map(p => editor.getShape(p.shapeId)).filter(p => p !== undefined)
    let mainRightEdge = 0
    for (const p of mainPages) {
      const b = editor.getShapePageBounds(p.id)
      if (b && b.x + b.w > mainRightEdge) mainRightEdge = b.x + b.w
    }
    const gapLeft = Math.max(mainRightEdge, columnX - OLD_PAGE_GAP)
    const gapRight = columnX
    const resultMap = resultMapRef.current

    const unsub = editor.store.listen(({ changes }) => {
      // Detect new highlight shapes drawn in the gap zone
      for (const record of Object.values(changes.added)) {
        const shape = record as any
        if (shape.type !== 'highlight') continue
        // A diff's own results are highlights too; never treat one as a trigger.
        if (shape.meta?.diffTrigger) continue

        const bounds = editor.getShapePageBounds(shape.id as any)
        if (!bounds || bounds.w < 5) continue   // skip pen-down (zero-size) events

        // Does this shape's x-range overlap the gap zone?
        const shapeRight = bounds.x + bounds.w
        if (shapeRight < gapLeft - 20 || bounds.x > gapRight + 20) continue

        // It's a divider hit — trigger the diff (async, fire-and-forget)
        triggerDiff(editor, shape, bounds, projectName, activeHash, columnX, shadowYOffset, resultMap, pages, columnId)
      }

    })

    return unsub
  }, [editorRef, projectName, activeHash, pages, columnX, shadowYOffset, editorMounted, columnId])
}

async function triggerDiff(
  editor: Editor,
  shape: any,
  bounds: { x: number; y: number; w: number; h: number },
  projectName: string,
  hash: string,
  columnX: number,
  shadowYOffset: number,
  resultMap: Map<string, string[]>,
  pages: readonly { shapeId: TLShapeId }[],
  columnId?: string,
) {
  const hlTop = bounds.y
  const hlBottom = bounds.y + Math.max(bounds.h, 4) // at least 4px tall
  const overlaps = (s: any) => {
    const b = editor.getShapePageBounds(s.id)
    return !!b && b.y <= hlBottom && b.y + b.h >= hlTop
  }
  // An HTML page and its old render beside it: diff the words in the band.
  const mainPages = pages.map(p => editor.getShape(p.shapeId)).filter(p => p !== undefined)
  const htmlCurrent = mainPages.find(s => String(s.type) === 'html-page' && 'source' in s.props && s.props.source && overlaps(s))
  if (htmlCurrent) {
    const oldPattern = new RegExp(`^shape:col-\\d+-shadow-${hash.slice(0, 7)}-p\\d+$`)
    const htmlOld = (editor.getCurrentPageShapes() as any[])
      .find((s: any) => s.type === 'html-page' && (!columnId || s.id.startsWith(`shape:col-${columnId}-`)) && oldPattern.test(s.id as string) && overlaps(s))
    if (!htmlOld) return
    const triggerShapeId = shape.id as any
    setTimeout(() => {
      if (!editor.getShape(triggerShapeId)) return
      editor.updateShape({ id: triggerShapeId, type: 'highlight', props: { color: 'light-blue' } })
      try {
        const records = diffHtmlPages(editor, htmlCurrent.id, htmlOld.id, String(shape.id), { minY: hlTop, maxY: hlBottom })
        if (records.length) inThisTab(editor, () => editor.createShapes(records as any))
        resultMap.set(shape.id as string, records.map(r => r.id as string))
      } catch (e) {
        console.error('[divider-diff] html', e)
        editor.updateShape({ id: triggerShapeId, type: 'highlight', props: { color: 'violet' } })
      }
    }, 0)
    return
  }

  // Find main column page shapes to determine which page the highlight covers
  const mainShapes = mainPages
    .filter(s => String(s.type) === 'svg-page' && s.x < columnX - TARGET_WIDTH / 2)
    .sort((a: any, b: any) => a.y - b.y)

  if (mainShapes.length === 0) return

  // Find which main page the highlight's y-range overlaps
  let targetPage: any = null
  for (const ps of mainShapes) {
    if (!('h' in ps.props)) continue
    const psBottom = ps.y + ps.props.h
    if (ps.y <= hlBottom && psBottom >= hlTop) {
      targetPage = ps
      break
    }
  }
  if (!targetPage) return

  const pageNum: number = (targetPage.props as any).pageIndex + 1

  // Mark trigger as diff-active (teal color, still erasable).
  // Deferred: can't write to the store synchronously inside a store.listen callback.
  const shapeId = shape.id as any
  setTimeout(() => {
    if (editor.getShape(shapeId)) {
      editor.updateShape({ id: shapeId, type: 'highlight', props: { color: 'light-blue' } })
    }
  }, 0)

  try {
    const target = printedTargets(pages.length).find(({ first, count }) => pageNum >= first && pageNum < first + count)
    if (!target) throw new Error(`Page ${pageNum} belongs to no document here`)
    const { commitHash, sourceRevision, acceptSeq, buildReadyAt } = displayedPublication(editor) ?? {}
    const diff = await fetchPrintedDiff(projectName, hash, target.texBase, JSON.stringify([commitHash, sourceRevision, acceptSeq, buildReadyAt]))
    // Erased while the comparison was running.
    if (!editor.getShape(shapeId)) return
    const records = printedPages(editor, pages, target, diff, columnX, shadowYOffset, String(shape.id), { minY: hlTop, maxY: hlBottom }).flatMap(page => page.shapes)
    if (records.length) inThisTab(editor, () => editor.createShapes(records))
    resultMap.set(shape.id as string, records.map(r => r.id as string))
  } catch (e) {
    console.error('[divider-diff]', e)
    if (editor.getShape(shapeId)) {
      editor.updateShape({ id: shapeId, type: 'highlight', props: { color: 'violet' } })
    }
  }
}
