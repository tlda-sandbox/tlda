import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useValue, type Editor, type TLShapeId } from 'tldraw'
import { watchDiffPages, type PanePage } from '../historyPageProof'
import { fetchPrintedDiff, gatherNotes, printedNotes, printedPages, printedTargets, type DiffNote, type PrintedTarget } from '../printedDiff'
import { diffHtmlPages } from '../htmlCompare'
import { beginJump } from '../canvasJump'
import { inThisTab } from './columnHandle'
import { recordPlaceDeparture } from '../placeStack'
import { PAGE_GAP, PAGE_HEIGHT, TARGET_WIDTH } from '../layoutConstants'

export function displayedPublication(editor: Editor | null) {
  const shape = editor?.getShape('shape:doc-version--sentinel' as TLShapeId)
  return shape?.props as { commitHash?: string; sourceRevision?: string; acceptSeq?: number; buildReadyAt?: number } | undefined
}

// The document being read first. Sampled between requests, so moving to another
// one brings it forward without repeating what is done.
function* nearestFirst(editor: Editor, pages: readonly { shapeId: TLShapeId }[], targets: PrintedTarget[]) {
  const remaining = [...targets]
  while (remaining.length) {
    const top = editor.getViewportPageBounds?.()?.y ?? 0
    const distance = ({ first, count }: PrintedTarget) => {
      const from = editor.getShape(pages[first - 1].shapeId)?.y ?? 0, to = editor.getShape(pages[first + count - 2].shapeId)?.y ?? from
      return Math.max(from - top, top - to, 0)
    }
    remaining.sort((a, b) => distance(a) - distance(b) || a.first - b.first)
    yield remaining.shift()!
  }
}

/** How long a rebuilt page may take to arrive before the reader is told why it has no highlights. */
const PAGE_ARRIVES_MS = 10_000

export function useWholeDocumentDiff(
  editorRef: React.MutableRefObject<Editor | null>,
  projectName: string,
  activeHash: string | null,
  pages: readonly { shapeId: TLShapeId }[],
  columnX: number,
  shadowYOffset: number,
  waitingForLayout = false,
  columnId?: string,
  columnActive = true,
) {
  const pageCount = pages.length
  const occurrence = useValue('whole-diff-current-occurrence', () => displayedPublication(editorRef.current), [editorRef.current])
  const { commitHash, sourceRevision, acceptSeq, buildReadyAt } = occurrence ?? {}
  const [visible, setVisible] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [progress, setProgress] = useState('')
  const [pagePrompt, setPagePrompt] = useState<PanePage | null>(null)
  const [notes, setNotes] = useState<DiffNote[]>([])
  const [behind, setBehind] = useState<PanePage[]>([])
  const shapeIdsRef = useRef<Set<TLShapeId>>(new Set())

  // When the diffed Version column is tucked behind another tab in a stacked
  // lane, keep current-paper highlights alive while hiding historical-pane
  // deletion marks locally so they never float on top of Edits or Lean.
  useEffect(() => {
    if (!visible || columnActive || !activeHash || typeof window === 'undefined' || !window.document?.head) return
    const editor = editorRef.current
    const escapeAttr = (value: string) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(value)
      : value.replace(/["\\]/g, '\\$&'))
    const prefix = `shape:diff-whole-doc${activeHash.replace(/[^A-Za-z0-9-]/g, '')}-historical-`
    const deletionIds = editor
      ? editor.getCurrentPageShapes()
        .filter(s => String((s.meta as { diffTrigger?: unknown })?.diffTrigger || '') === `whole-doc:${activeHash}`
          && (s.meta as { diffType?: unknown })?.diffType === 'deletion')
        .map(s => `[data-shape-id="${escapeAttr(s.id)}"]:not(.annotation-viewer *)`)
      : []
    const selectors = [
      `[data-shape-id^="${escapeAttr(prefix)}"]:not(.annotation-viewer *)`,
      ...deletionIds,
    ]
    const style = window.document.createElement('style')
    style.dataset.wholeDiffHistoricalHidden = activeHash
    style.textContent = `${selectors.join(',\n')} {\n  visibility: hidden !important;\n  opacity: 0 !important;\n  pointer-events: none !important;\n}\n`
    window.document.head.appendChild(style)
    return () => { style.remove() }
  }, [visible, columnActive, activeHash, editorRef])

  const clear = useCallback(() => {
    const editor = editorRef.current
    // Whole-document results from any earlier run, including one a closed tab
    // left behind: they sit on text that has since moved.
    const stale = editor
      ? editor.getCurrentPageShapes()
        .filter(s => String((s.meta as { diffTrigger?: unknown })?.diffTrigger || '').startsWith('whole-doc:'))
        .map(s => s.id)
      : []
    const ids = [...new Set([...shapeIdsRef.current, ...stale])].filter(id => editor?.getShape(id))
    shapeIdsRef.current.clear()
    if (editor && ids.length > 0) editor.run(() => editor.deleteShapes(ids), { history: 'ignore' })
  }, [editorRef])

  useEffect(() => {
    setProgress('')
    if (!activeHash) setVisible(false)
    if (!visible || !activeHash || waitingForLayout || !Number.isFinite(columnX) || pageCount < 1) {
      clear()
      setLoading(false)
      setError(null)
      setPagePrompt(null)
      setNotes([])
      return
    }

    let cancelled = false
    const unsubscribe: (() => void)[] = []
    clear()
    setPagePrompt(null)
    setNotes([])
    setBehind([])
    setLoading(true)
    setError(null)
    const triggerId = `whole-doc:${activeHash}`

    void (async () => {
      const collected: any[] = []
      const editorNow = editorRef.current
      // A new build ends this comparison, and this effect runs again for it.
      function isCurrent() {
        const now = displayedPublication(editorRef.current)
        return editorNow === editorRef.current && now?.commitHash === commitHash && now?.sourceRevision === sourceRevision &&
          now?.acceptSeq === acceptSeq && now?.buildReadyAt === buildReadyAt
      }
      try {
        if (!editorNow) throw new Error('Editor unavailable for comparison')
        let watcher: ReturnType<typeof watchDiffPages> | undefined
        function fail(error: unknown) {
          if (cancelled) return
          cancelled = true
          watcher?.()
          clear()
          setLoading(false)
          setPagePrompt(null)
          setError(error instanceof Error ? error.message : String(error))
        }
        // An HTML document: each current page against its old render beside
        // it, every word. The pages are already loaded; nothing goes to the
        // server. Waits (bounded) for the old renders to finish loading.
        // The column follows the document's page order. Other documents on
        // the same canvas (including filed Markdown) have no row in it.
        const htmlCurrent = pages.map(p => editorNow?.getShape(p.shapeId))
          .filter(s => s && String(s.type) === 'html-page' && 'source' in s.props && s.props.source)
        if (editorNow && htmlCurrent.length > 0) {
          const hash7 = activeHash.slice(0, 7)
          const oldPattern = new RegExp(`^shape:col-\\d+-shadow-${hash7}-p(\\d+)$`)
          for (let attempt = 0; ; attempt += 1) {
            const olds = (editorNow.getCurrentPageShapes() as any[]).filter(s => s.type === 'html-page' && (!columnId || s.id.startsWith(`shape:col-${columnId}-`)) && oldPattern.test(String(s.id)))
            const pairs = htmlCurrent.map((current, i) => [current, olds.find(o => Number(oldPattern.exec(String(o.id))?.[1]) === i + 1)])
            try {
              if (pairs.some(([, old]) => !old)) throw new Error('the old version has not been placed yet')
              for (const [current, old] of pairs) collected.push(...diffHtmlPages(editorNow, current.id, old.id, triggerId, null))
              break
            } catch (e) {
              collected.length = 0
              if (cancelled) return
              if (attempt >= 30) throw new Error(`whole-document diff failed: ${e instanceof Error ? e.message : String(e)}`)
              await new Promise(resolve => setTimeout(resolve, 1000))
            }
          }
        } else {
          const targets = printedTargets(pageCount), build = JSON.stringify([commitHash, sourceRevision, acceptSeq, buildReadyAt])
          const said: DiffNote[] = [], failed: string[] = []
          let changed = false
          let late: ReturnType<typeof setTimeout> | undefined
          let waiting: PanePage[] = []
          unsubscribe.push(() => clearTimeout(late))
          watcher = watchDiffPages(editorNow, pages, activeHash, isCurrent, (shapes, pending, notYet) => {
            const ids = new Set(shapes.map(s => s.id))
            const remove = [...shapeIdsRef.current].filter(id => !ids.has(id))
            // Marks are this tab's, so reconnecting can take them away.
            const add = shapes.filter(s => !editorNow.getShape(s.id))
            if (remove.length || add.length) inThisTab(editorNow, () => { editorNow.deleteShapes(remove); editorNow.createShapes(add) })
            shapeIdsRef.current = ids
            setPagePrompt(pending)
            waiting = notYet
            if (!waiting.length) { clearTimeout(late); late = undefined; setBehind([]) }
            else late ??= setTimeout(() => setBehind(waiting), PAGE_ARRIVES_MS)
          }, fail, columnId)
          unsubscribe.push(watcher)
          let done = 0
          for (const target of nearestFirst(editorNow, pages, targets)) {
            setProgress(targets.length > 1 ? `${++done}/${targets.length}` : '')
            try {
              const diff = await fetchPrintedDiff(projectName, activeHash, target.texBase, build)
              if (cancelled || !isCurrent()) return
              const found = printedPages(editorNow, pages, target, diff, columnX, shadowYOffset, triggerId)
              if (found.length) { changed = true; watcher.add(...found) }
              said.push(...printedNotes(target, diff))
            } catch (error) {
              if (cancelled || !isCurrent()) return
              failed.push(error instanceof Error ? error.message : String(error))
            }
            setNotes([...failed.map(says => ({ says })), ...said])
          }
          if (failed.length === targets.length) throw new Error(failed.join('. '))
          if (!changed && !failed.length && !said.length) setNotes([{ says: 'Nothing printed has changed' }])
        }
        if (cancelled) return
        if (htmlCurrent.length) {
          if (collected.length) inThisTab(editorNow, () => editorNow.createShapes(collected))
          shapeIdsRef.current = new Set(collected.map(s => s.id))
          return
        }
      } catch (error) {
        if (!cancelled) {
          for (const stop of unsubscribe) stop()
          clear()
          setPagePrompt(null)
          setError(error instanceof Error ? error.message : String(error))
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
      for (const stop of unsubscribe) stop()
      clear()
    }
  }, [visible, activeHash, commitHash, sourceRevision, acceptSeq, buildReadyAt, pages, pageCount, columnX, shadowYOffset, projectName, editorRef, clear, waitingForLayout, columnId])

  const toggle = useCallback(() => setVisible(value => !value), [])
  /** Bring a page level with the reader. Across, the view moves only if that column is off the screen. */
  const goToPage = useCallback(({ pane, page }: PanePage) => {
    const editor = editorRef.current
    if (!editor) return
    const live = pane === 'current' ? editor.getShapePageBounds(pages[page - 1]?.shapeId) : null
    if (pane === 'current' && !live) return
    const left = live?.x ?? columnX, top = live?.y ?? (page - 1) * (PAGE_HEIGHT + PAGE_GAP) + shadowYOffset
    const view = editor.getViewportPageBounds()
    const seen = Math.min(view.maxX, left + TARGET_WIDTH) - Math.max(view.x, left)
    recordPlaceDeparture(editor)
    beginJump(editor).centerOnPoint({ x: seen >= Math.min(view.w, TARGET_WIDTH) / 2 ? view.center.x : left + TARGET_WIDTH / 2, y: top + (live?.h ?? PAGE_HEIGHT) / 2 })
  }, [editorRef, pages, columnX, shadowYOffset])
  const allNotes = useMemo(() => gatherNotes([...notes, ...behind.map(({ pane, page }) => ({ says: 'Still on screen from another build, so not marked', pane, pages: [page] }))]), [notes, behind])
  return { wholeDocumentDiffVisible: visible, wholeDocumentDiffLoading: loading, wholeDocumentDiffError: error,
    wholeDocumentDiffProgress: progress, wholeDocumentDiffPending: pagePrompt,
    wholeDocumentDiffNotes: allNotes, goToDiffPage: goToPage, toggleWholeDocumentDiff: toggle }
}
