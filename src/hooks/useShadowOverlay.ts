import { useWorkshopEffects } from '../workshopEffects'
/**
 * useShadowOverlay — composes side-column lanes (`useSideColumns`) with shadow
 * history data, SyncTeX/HTML alignment, and `WholeVersionColumn` page hosts.
 *
 * The scrubber goes through versions, not time: opening any Version column
 * fetches a compact list of every build (`historyVersions.ts`), and the slider,
 * step buttons, and lookup work from that list without asking the server again.
 *
 * Shape creation is delegated to `usePageColumn`, which only creates shapes for
 * visible pages (plus prefetch) and hides inactive stacked tabs locally via CSS.
 */

import { createElement, useLayoutEffect, useState, useCallback, useRef, useEffect, useMemo } from 'react'
import type { TLShapeId, Editor } from 'tldraw'
import { useValue } from 'tldraw'
import { fetchCheckoutTags, fetchShadowTimeBounds, fetchShadowMeta, fetchSourceRevisions, fetchVersionHistory, versionAtTime } from '../historyStore'
import { versionHistory, versionStops, type CheckoutTag } from '../historyVersions'
import type { ShadowVersion, ShadowTimeBounds } from '../historyStore'
import type { ChangelogCommit } from '../overlays/SpaceTimeDots'
import type { SvgDocument } from '../svgDocumentLoader'
// @ts-ignore — vanilla JS module
import { getDeviceId, getHumanId, isDeviceReady } from '../fleet/fleet-data.mjs'
import { readIdentityEpoch } from '../fleet/identity-epoch.mjs'

// @ts-ignore — vanilla JS module
import { hasSourceMapping } from '../../shared/document-formats.mjs'
import { readProjectLink } from '../../shared/project-link.mjs'
import { bringIntoView, openEditsColumn, openHistoryVersion, slideBack } from '../openHistoryVersion'
import { isActiveColumnShape, usePageColumn } from './usePageColumn'
import { deckAlignmentX, htmlAlignmentOffset } from '../htmlCompare'
import type { FirstPages, PageColumnOptions } from './usePageColumn'
import { PAGE_GAP, PDF_HEIGHT, PDF_WIDTH, TARGET_WIDTH } from '../layoutConstants'
import { fitBeside, OUTER_MARGIN, unfit } from '../columns/fitBeside'
import { keepColumns, keptColumns } from '../columns/keptColumns'
import { useSideColumns } from '../columns/useSideColumns'
import { closeColumnById, SIDE_COLUMN_GAP, type ColumnSlot, type ReturnPage } from '../columns/sideColumnsModel'
import type { SideColumnSpec } from '../columns/types'

const OLD_PAGE_GAP = SIDE_COLUMN_GAP
// A shadow DVI that is compiling finishes in seconds; one that cannot compile
// never does. Wait about a minute, then stop asking.
const ALIGN_RETRY_MS = 5000
const ALIGN_ATTEMPTS = 12
const PAGE_HEIGHT = PDF_HEIGHT * (TARGET_WIDTH / PDF_WIDTH)
const PAGE_STRIDE = PAGE_HEIGHT + PAGE_GAP
// SyncTeX y=0 is at the TeX reference point, 72pt from the top of the page (same as viewBox offset)
const SYNCTEX_VIEWBOX_OFFSET = 72
const SCALE_Y = PAGE_HEIGHT / PDF_HEIGHT

// Module-level cache so repeated scrubs don't re-fetch the same data
const _lookupCache = new Map<string, Record<string, { page: number; y: number }>>()

type LookupEntry = { page: number; y: number; content?: string }

async function fetchLookupLines(url: string): Promise<Record<string, LookupEntry> | null> {
  if (_lookupCache.has(url)) return _lookupCache.get(url)!
  try {
    const resp = await fetch(url)
    if (!resp.ok) return null
    const data = await resp.json()
    const lines = data.lines as Record<string, LookupEntry>
    _lookupCache.set(url, lines)
    return lines
  } catch { return null }
}

// Extract the first \label{...} from a LaTeX content string
function extractLabel(content: string | undefined): string | null {
  if (!content) return null
  const m = content.match(/\\label\{([^}]+)\}/)
  return m ? m[1] : null
}

// Build a label-name → entry map from a lookup record
function buildLabelMap(lines: Record<string, LookupEntry>): Map<string, LookupEntry> {
  const map = new Map<string, LookupEntry>()
  for (const entry of Object.values(lines)) {
    const label = extractLabel(entry.content)
    if (label) map.set(label, entry)
  }
  return map
}

/** A deck is one page whose source is the slides document. */
export function isDeckDocument(pages: SvgDocument['pages']): boolean {
  return pages.length === 1 && String(pages[0].src).includes('_tldaDeck=1')
}

/** The gap between a live deck and the old deck compared below it. */
export const DECK_COMPARE_GAP = 120

/**
 * Where the compare column sits, given the current document's pages.
 *
 * Exported because the edit bridge lays its cards out from the same edge and
 * must not carry a second copy of this arithmetic: the two would drift and the
 * cards would sit through the column.
 */
export function compareColumnX(pages: SvgDocument['pages']): number {
  if (pages.length === 0) return 0
  const firstPage = pages[0]
  return firstPage.bounds.x + firstPage.bounds.width + OLD_PAGE_GAP
}

export function useShadowOverlay(
  editorRef: React.MutableRefObject<Editor | null>,
  document: SvgDocument,
  projectName: string,
  _shapeIdSetRef: React.MutableRefObject<Set<TLShapeId>>,
  _shapeIdsArrayRef: React.MutableRefObject<TLShapeId[]>,
  _updateCameraBoundsRef: React.MutableRefObject<((bounds: any) => void) | null>,
  /**
   * Extra distance the compare column moves out. The edit bridge widens the
   * gap between the two documents and fills it; at 0 the column is exactly
   * where the ordinary side-by-side compare puts it.
   */
  columnXOffset = 0,
  /**
   * Changes when the editor becomes available. History opened from a URL
   * commits a version before the editor exists, and the alignment effects
   * read the editor, so they re-run on this.
   */
  editorMounted = 0,
  /**
   * The gap the edit bridge needs between a deck and the old deck below it. A
   * deck compares top to bottom, so the bridge opens vertical room, not the
   * horizontal room it opens for a page; 0 while the bridge is closed.
   */
  deckBridgeGapY = 0,
) {
  const workshopEffects = useWorkshopEffects()
  const [timeBounds, setTimeBounds] = useState<ShadowTimeBounds | null>(null)
  const isDeck = isDeckDocument(document.pages)
  // A deck's old column sits below the live deck, whose height changes as its
  // slides lay out. Follow the live shape's height rather than reading it once.
  const liveDeckHeight = useValue('shadow-live-deck-height', () => {
    const editor = editorRef.current
    if (!isDeck || !editor) return null
    const shape = editor.getShape(document.pages[0].shapeId as TLShapeId) as { props?: { h?: number } } | undefined
    return typeof shape?.props?.h === 'number' ? shape.props.h : null
  }, [isDeck, document.pages, editorMounted])
  // The bridge's room for cards, on top of the ordinary gap below a live deck.
  const deckBridgeExtraY = isDeck && deckBridgeGapY > DECK_COMPARE_GAP ? deckBridgeGapY - DECK_COMPARE_GAP : 0
  const deckYOffset = (liveDeckHeight ?? document.pages[0]?.bounds.height ?? 0) + DECK_COMPARE_GAP + deckBridgeExtraY
  const width = document.pages[0]?.bounds.width ?? TARGET_WIDTH
  const firstX = compareColumnX(document.pages)
  const deckX = document.pages[0]?.bounds.x ?? 0

  const geometry = useMemo(() => ({
    firstX, width, isDeck, deckX, deckYOffset, columnXOffset,
  }), [firstX, width, isDeck, deckX, deckYOffset, columnXOffset])

  const side = useSideColumns({
    projectName,
    geometry,
    defaultVersion: timeBounds?.newest ?? null,
  })

  // History scrubber attaches to the selected Version column whenever any Version
  // column is visible on the canvas (active in its lane or tiled side by side).
  const scrubberColumn = side.activeVersionColumn
  const scrubberSlot = side.activeVersionSlot
  const historyVisible = side.anyVersionVisible && !!scrubberColumn
  const activeVersion = scrubberColumn?.version ?? null
  const taggedOnly = scrubberSlot?.taggedOnly ?? false

  const hide = useCallback(() => {
    if (scrubberColumn) side.closeColumn(scrubberColumn.id)
  }, [scrubberColumn, side.closeColumn])

  const setShadowTaggedOnly = useCallback((nextTaggedOnly: boolean) => {
    if (scrubberColumn) side.updateSlot(scrubberColumn.id, { taggedOnly: nextTaggedOnly })
  }, [scrubberColumn, side.updateSlot])

  const realignShadow = useCallback(() => {
    if (!scrubberColumn || !scrubberSlot) return
    side.updateSlot(scrubberColumn.id, { manualY: undefined, alignCounter: (scrubberSlot.alignCounter ?? 0) + 1 })
  }, [scrubberColumn, scrubberSlot, side.updateSlot])

  const handleScrubVersion = useCallback((version: ShadowVersion | null, page?: ReturnPage) => {
    if (page && page.project !== projectName) { page.finish(null); return }
    return side.openVersion(version, { returnPage: page })
  }, [projectName, side.openVersion])

  // Changelog dots are absent until event history is available through the
  // subscription/search boundary instead of direct server-loop JSONL reads.
  const [changelog] = useState<{ commits: ChangelogCommit[]; totalPages: number }>({ commits: [], totalPages: 0 })

  // Fetch time bounds on mount and after new builds.
  const fetchBounds = useCallback(async () => {
    if (!workshopEffects) return null
    const bounds = await fetchShadowTimeBounds(projectName)
    setTimeBounds(bounds)
    return bounds
  }, [projectName, workshopEffects])

  useEffect(() => { fetchBounds() }, [fetchBounds])

  // Read version list whenever any Version column is open, so dots, step buttons,
  // and lookup work without re-asking the server.
  const hasAnyVersionColumn = side.versionColumns.length > 0
  const [builds, setBuilds] = useState<ShadowVersion[] | null>(null)
  const [checkoutTags, setCheckoutTags] = useState<CheckoutTag[]>([])
  const [tagsError, setTagsError] = useState<string | null>(null)
  const [historyError, setHistoryError] = useState<string | null>(null)
  useEffect(() => {
    if (!hasAnyVersionColumn || !workshopEffects) return
    let cancelled = false
    setHistoryError(null)
    fetchVersionHistory(projectName).then(
      next => { if (!cancelled) setBuilds(next) },
      error => { if (!cancelled) setHistoryError(error instanceof Error ? error.message : String(error)) },
    )
    // From another machine, which can be asleep: the rest doesn't wait for it.
    fetchCheckoutTags(projectName).then(
      tags => { if (!cancelled) { setCheckoutTags(tags); setTagsError(null) } },
      error => { if (!cancelled) setTagsError(error instanceof Error ? error.message : String(error)) },
    )
    return () => { cancelled = true }
  }, [hasAnyVersionColumn, projectName, workshopEffects])
  const history = useMemo(() => builds && versionHistory(builds, checkoutTags), [builds, checkoutTags])
  const stops = useMemo(() => (history ? versionStops(history, taggedOnly) : []), [history, taggedOnly])

  // The project's accepted source revisions, for comparing against a revision
  // older than the first build. Fetched when history is actually open, because
  // a closed scrubber has nothing to offer them to.
  const [sourceRevisions, setSourceRevisions] = useState<ShadowVersion[] | null>(null)
  const [sourceRevisionsError, setSourceRevisionsError] = useState<string | null>(null)
  useEffect(() => {
    if (!hasAnyVersionColumn || !workshopEffects) return
    let cancelled = false
    setSourceRevisionsError(null)
    fetchSourceRevisions(projectName).then(
      revisions => { if (!cancelled) setSourceRevisions(revisions) },
      error => {
        if (cancelled) return
        setSourceRevisions(null)
        setSourceRevisionsError(error instanceof Error ? error.message : String(error))
      },
    )
    return () => { cancelled = true }
  }, [hasAnyVersionColumn, projectName, workshopEffects])

  // Startup cleanup: sweep orphan shadow shapes left over from previous sessions.
  // Runs 1.5s after mount to ensure Yjs has synced and the editor is available.
  useEffect(() => {
    const timer = setTimeout(() => {
      const editor = editorRef.current
      if (!editor) return
      const shapes = editor.getCurrentPageShapes()
      const present = new Set(shapes.map(s => s.id as string))
      const toDelete = shapes.filter(s => {
        const id = s.id as string
        if (isActiveColumnShape(id)) return false
        if (id.startsWith('shape:shadow-col-handle-')) return true
        if (/^shape:col-\d+-shadow-/.test(id)) return true
        const trigger = String((s.meta as { diffTrigger?: unknown })?.diffTrigger || '')
        if (trigger.startsWith('whole-doc:')) return true
        return !!trigger && !present.has(trigger)
      })
      if (toDelete.length === 0) return
      for (const s of toDelete) {
        if (s.isLocked) editor.updateShape({ id: s.id, type: s.type, isLocked: false })
      }
      editor.deleteShapes(toDelete.map(s => s.id))
    }, 1500)
    return () => clearTimeout(timer)
  }, [])

  const slotById = useMemo(() => new Map(side.slots.map(slot => [slot.id, slot])), [side.slots])
  const laneById = useMemo(() => new Map(side.lanes.map(lane => [lane.id, lane])), [side.lanes])

  const wholeVersionHosts = side.columns.map(column => {
    if (column.mode !== 'whole-version' || !column.version) return null
    const slot = slotById.get(column.id)
    if (!slot) return null
    const belowDeck = laneById.get(column.laneId)?.belowDeck === true
    return createElement(WholeVersionColumn, {
      key: column.id,
      editorRef,
      document,
      projectName,
      editorMounted,
      column,
      version: column.version,
      slot,
      update: side.updateSlot,
      dragColumn: side.dragColumn,
      isDeck: belowDeck,
    })
  })

  /** Open the newest previous build (or newest build if only one exists). */
  const show = useCallback(async (options?: { newColumn?: boolean; laneId?: string; detach?: boolean }) => {
    const bounds = timeBounds ?? await fetchBounds()
    if (!bounds) return
    const version = await versionAtTime(projectName, bounds.newest.timestamp)
    const id = version && side.openVersion(version, options)
    return version && id ? { version, id } : undefined
  }, [timeBounds, fetchBounds, projectName, side.openVersion])

  /** Corner History toggle: open if none, reveal if stacked behind, close if visible. */
  const toggleHistory = useCallback(() => {
    if (!side.versionColumns.length) {
      void show().then(opened => { if (opened) void bringIntoView(opened.version, opened.id, true) })
      return
    }
    const target = side.selectedVersionColumn ?? side.versionColumns[0]
    if (!target.active) {
      side.selectVersionColumn(target.id)
      return
    }
    side.closeColumn(target.id)
  }, [side.versionColumns, side.selectedVersionColumn, side.selectVersionColumn, side.closeColumn, show])

  /** Corner Edits toggle: opening or revealing brings the column into view, as a link to it does. */
  const toggleEdits = useCallback(() => {
    if (side.editsActive) side.toggleEdits()
    else openEditsColumn(projectName, '1', { comeBack: true })
  }, [side.editsActive, side.toggleEdits, projectName])

  const addVersionColumn = useCallback(async (options?: { laneId?: string; detach?: boolean }) => {
    const existing = side.selectedVersionColumn?.version ?? side.versionColumns[0]?.version ?? timeBounds?.newest
    if (existing) {
      side.addColumn('whole-version', { ...options, version: existing })
      return
    }
    await show({ ...options, newColumn: true })
  }, [side.selectedVersionColumn, side.versionColumns, side.addColumn, timeBounds, show])

  // The first column to open fits the two on the screen; the last to close undoes it.
  const besideOpen = side.columns.some(column => column.mode !== 'lean')
  const wasOpen = useRef(false)
  const [kept] = useState(() => !!keptColumns(projectName))
  // Columns kept over a reload are where the reader had them.
  const staying = useRef(kept && besideOpen)
  const columnSpan = useRef({ left: 0, right: 0 })
  const first = side.columns.find(column => column.mode !== 'lean')
  // Only a typeset page's margins are known to be blank.
  const margin = document.pages.length && !/\.html?(?:[?#]|$)/i.test(String(document.pages[0].src || '')) ? OUTER_MARGIN : 0
  columnSpan.current = { left: (document.pages[0]?.bounds.x ?? 0) + margin, right: (first ? first.x + first.width : 0) - margin }
  useEffect(() => {
    const editor = editorRef.current
    if (!editor || isDeck || besideOpen === wasOpen.current) return
    wasOpen.current = besideOpen
    if (!besideOpen) { unfit(editor); slideBack(editor) }
    else if (!staying.current) void fitBeside(editor, () => (columnSpan.current.right > 0 ? columnSpan.current : null))
    staying.current = false
  }, [besideOpen, isDeck, editorRef, editorMounted])

  // Somebody else's old version, shown because the cameras are linked (useLinkedBeside.ts).
  const [mirroredId, setMirroredId] = useState<string | null>(null)
  const mirroredColumn = side.versionColumns.find(column => column.id === mirroredId)
  const mirrorVersion = (beside: { hash: string; timestamp: number; calledAs?: string; y: number } | null) => {
    if (mirroredColumn && mirroredColumn.version?.hash !== beside?.hash) side.closeColumn(mirroredColumn.id)
    if (!beside) { setMirroredId(null); return }
    const { y, ...version } = beside
    const there = side.versionColumns.find(column => column.version?.hash === beside.hash)
    if (there) {
      if (there.id === mirroredId && Math.abs(there.yOffset - y) > 0.5) side.updateSlot(there.id, { manualY: y })
      return
    }
    // The camera is theirs, so nothing is fitted here.
    if (!besideOpen) staying.current = true
    const id = side.openVersion(version, { newColumn: true })
    if (!id) return
    side.updateSlot(id, { manualY: y })
    setMirroredId(id)
  }

  useEffect(() => {
    keepColumns(projectName, { state: mirroredId ? closeColumnById(side.state, mirroredId) : side.state })
  }, [projectName, side.state, mirroredId])

  const initialHistoryHandledRef = useRef(kept)
  useEffect(() => {
    if (initialHistoryHandledRef.current) return
    const link = readProjectLink(new URLSearchParams(window.location.search))
    if (!link?.history && !link?.edits) return
    initialHistoryHandledRef.current = true
    // Reloaded, the tab stays where its reader had got to.
    const [opened] = window.performance.getEntriesByType('navigation') as PerformanceNavigationTiming[]
    const stay = !!opened && opened.type !== 'navigate'
    staying.current = stay
    if (link.history) openHistoryVersion(projectName, link, { stay })
    if (link.edits) openEditsColumn(projectName, link.edits, { stay })
  }, [projectName])

  // Expose on window for VersionStamp and chat links.
  ;(window as any).__shadowScrubVersion = handleScrubVersion
  ;(window as Window & { __openEditsColumn?: typeof side.openEdits }).__openEditsColumn = side.openEdits
  ;(window as any).__shadowScrub = (idx: number) => {
    if (idx < 0) handleScrubVersion(null)
  }

  // Keep whole-document diff attached to the selected Version column even when
  // tucked behind Edits: its marks are hidden, not gone, until that Version column
  // is visible again.
  const diffCol = side.selectedVersionColumn
  const diffSlot = side.selectedVersionSlot

  const mirrored = !!diffCol && diffCol.id === mirroredId

  return {
    mirrorVersion,
    versionMirrored: mirrored,
    ownVersion: mirrored ? undefined : diffCol?.version
      ? { hash: diffCol.version.hash, timestamp: diffCol.version.timestamp, calledAs: diffCol.version.calledAs, y: diffCol.yOffset }
      : null,
    shadowTimeBounds: timeBounds,
    shadowActiveVersion: activeVersion,
    shadowLoading: !!activeVersion && (scrubberSlot?.status?.loading ?? true),
    shadowComing: scrubberSlot?.status?.coming ?? false,
    shadowVisible: historyVisible,
    shadowColumnX: scrubberColumn?.x ?? firstX,
    shadowYOffset: scrubberColumn?.yOffset ?? 0,
    diffActiveVersion: diffCol?.version ?? null,
    diffLoading: !!diffCol?.version && (diffSlot?.status?.loading ?? true),
    diffColumnX: diffCol?.x ?? firstX,
    diffYOffset: diffCol?.yOffset ?? 0,
    diffColumnId: diffCol?.id,
    diffColumnActive: !!diffCol?.active,
    shadowLayoutError: scrubberSlot?.status?.error ?? null,
    wholeVersionHosts,
    lanes: side.lanes,
    columns: side.columns,
    versionColumns: side.versionColumns,
    selectedVersionColumnId: scrubberColumn?.id ?? side.selectedVersionColumn?.id ?? null,
    focusedId: side.focusedId,
    hasLean: side.hasLean,
    leanVisible: side.leanVisible,
    leanActiveOnCanvas: side.leanActiveOnCanvas,
    editsOpen: side.editsOpen,
    editsActive: side.editsActive,
    openVersionRefs: side.openVersionRefs,
    dragColumn: side.dragColumn,
    closeColumn: side.closeColumn,
    activateColumn: side.activateColumn,
    selectVersionColumn: side.selectVersionColumn,
    detachColumn: side.detachColumn,
    attachColumn: side.attachColumn,
    addColumn: side.addColumn,
    addVersionColumn,
    openEdits: side.openEdits,
    toggleEdits,
    toggleHistory,
    shadowChangelog: changelog,
    shadowSourceRevisions: sourceRevisions,
    shadowSourceRevisionsError: sourceRevisionsError,
    showShadowOverlay: show,
    hideShadowOverlay: hide,
    toggleShadowOverlay: toggleHistory,
    shadowHistory: history,
    shadowHistoryError: historyError,
    shadowTagsError: tagsError,
    shadowStops: stops,
    shadowTaggedOnly: taggedOnly,
    setShadowTaggedOnly,
    handleShadowScrubVersion: handleScrubVersion,
    refreshShadowTimeBounds: fetchBounds,
    realignShadow,
  }
}

/** A mounted column keeps its measurements and alignment when another tab gets focus. */
function WholeVersionColumn({
  editorRef, document, projectName, editorMounted, column: spec, slot, version: committedVersion, update, dragColumn, isDeck,
}: {
  editorRef: React.MutableRefObject<Editor | null>
  document: SvgDocument
  projectName: string
  editorMounted: number
  column: SideColumnSpec
  slot: ColumnSlot
  version: ShadowVersion
  update: (id: string, changes: Partial<ColumnSlot>) => void
  dragColumn: (id: string, x: number, y: number) => void
  isDeck: boolean
}) {
  const { id, x: columnX, yOffset: shadowYOffset, active } = spec
  const { alignCounter, returnPage } = slot
  const [alignedYOffset, setShadowYOffset] = useState(0)
  const [shadowLayout, setShadowLayout] = useState<{
    projectName: string
    hash: string
    totalPages: number
    targets: { texBase: string; pages: number }[] | null
    error: string | null
  } | null>(null)
  const layoutForRender =
    shadowLayout &&
    shadowLayout.projectName === projectName &&
    shadowLayout.hash === committedVersion.hash
      ? shadowLayout
      : null
  const shadowTotalPages = layoutForRender?.totalPages ?? 0
  const shadowTargets = layoutForRender?.targets ?? null
  const shadowLayoutError = layoutForRender?.error ?? null
  const [deckColumnX, setDeckColumnX] = useState<number | null>(null)
  const [alignmentError, setAlignmentError] = useState<string | null>(null)
  const [firstPages, setFirstPages] = useState<FirstPages | null>(null)
  const documentRef = useRef(document)
  documentRef.current = document

  const htmlPages = useMemo(() => {
    const pages = document.pages
    if (!pages.length) return null
    const html = pages.every(p => /\.html?(?:[?#]|$)/i.test(String((p as any).src || '')))
    if (!html) return null
    const roots = pages
      .map(p => ({ root: String((p as any).source?.file || ''), shapeId: String(p.shapeId) }))
      .filter(p => p.root)
    return roots.length ? roots : null
  }, [document.pages])
  const htmlPagesRef = useRef(htmlPages)
  htmlPagesRef.current = htmlPages

  useEffect(() => {
    if (htmlPagesRef.current) {
      setShadowLayout({ projectName, hash: committedVersion.hash, totalPages: htmlPagesRef.current.length, targets: null, error: null })
      return
    }
    const projectNameAtFetch = projectName
    const hashAtFetch = committedVersion.hash
    let cancelled = false
    fetchShadowMeta(projectName, hashAtFetch).then(
      meta => {
        if (cancelled) return
        setShadowLayout({
          projectName: projectNameAtFetch,
          hash: hashAtFetch,
          totalPages: meta.pages ?? document.pages.length,
          targets: meta.targets ?? null,
          error: null,
        })
      },
      err => {
        if (cancelled) return
        setShadowLayout({
          projectName: projectNameAtFetch,
          hash: hashAtFetch,
          totalPages: 0,
          targets: null,
          error: err instanceof Error ? err.message : String(err),
        })
      },
    )
    return () => { cancelled = true }
  }, [committedVersion.hash, projectName, document.pages.length])

  const shadowYOffsetRef = useRef(0)
  shadowYOffsetRef.current = shadowYOffset

  useEffect(() => {
    const pages = htmlPagesRef.current
    if (!editorRef.current || !pages) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let attemptsLeft = ALIGN_ATTEMPTS * 5
    const editor = editorRef.current
    const hash7 = committedVersion.hash.slice(0, 7)
    setAlignmentError(null)
    if (isDeck) {
      setDeckColumnX(null)
    }
    const tryAlign = () => {
      if (cancelled) return
      const vp = editor.getViewportPageBounds()
      const centerY = vp.y + vp.h / 2
      let index = 0
      pages.forEach((p, i) => {
        const b = editor.getShapePageBounds(p.shapeId as TLShapeId)
        if (b && centerY >= b.y && centerY <= b.y + b.h) index = i
      })
      const oldShape = editor.getShape(`shape:col-${id}-shadow-${hash7}-p${index + 1}` as TLShapeId)
      if (isDeck && oldShape) {
        try {
          const x = deckAlignmentX(editor, pages[0].shapeId, oldShape.id, vp.x + vp.w / 2)
          if (x !== null) { setDeckColumnX(x); return }
        } catch (error) {
          setAlignmentError(error instanceof Error ? error.message : String(error))
          return
        }
      }
      const offset = oldShape
        && !isDeck ? htmlAlignmentOffset(editor, pages[index].shapeId, oldShape.id as string, centerY, shadowYOffsetRef.current)
        : null
      if (offset !== null) {
        setShadowYOffset(prev => (Math.abs(prev - offset) < 0.5 ? prev : offset))
        return
      }
      if (attemptsLeft-- <= 0) return
      timer = setTimeout(tryAlign, 1000)
    }
    tryAlign()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [committedVersion.hash, projectName, alignCounter, isDeck, editorMounted, id])

  useEffect(() => {
    if (!editorRef.current) { setShadowYOffset(0); return }
    if (htmlPagesRef.current) return
    if (!hasSourceMapping({
      format: document.format,
      sourceFormat: document.source?.format,
      renderer: document.source?.renderer,
    })) {
      setShadowYOffset(prev => (prev === 0 ? prev : 0))
      return
    }
    let cancelled = false
    const editor = editorRef.current
    const hash7 = committedVersion.hash.slice(0, 7)
    const shadowLookupUrl = `/api/projects/${projectName}/history/shadow/${hash7}/lookup`

    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let attemptsLeft = ALIGN_ATTEMPTS

    const tryAlign = async () => {
      if (cancelled) return
      const vp = editor.getViewportPageBounds()
      const vpCenterY = vp.y + vp.h / 2

      const [currentLines, shadowLines] = await Promise.all([
        fetchLookupLines(`/docs/${projectName}/lookup.json`),
        fetchLookupLines(shadowLookupUrl),
      ])

      if (cancelled) return

      if (shadowLines !== null && Object.keys(shadowLines).length === 0) {
        throw new Error(`[useShadowOverlay] shadow lookup for ${shadowLookupUrl} fetched successfully but has 0 entries — server-side ensure bug`)
      }

      const pages = documentRef.current.pages
      if (currentLines && shadowLines && pages.length > 0) {
        const currentLabels = buildLabelMap(currentLines)
        const shadowLabels = buildLabelMap(shadowLines)

        let bestLabel: string | null = null
        let bestDist = Infinity
        for (const [label, entry] of currentLabels) {
          if (!shadowLabels.has(label)) continue
          const pg = pages[entry.page - 1]
          if (!pg) continue
          const scaleY = pg.bounds.height / PDF_HEIGHT
          const canvasY = pg.bounds.y + (entry.y + SYNCTEX_VIEWBOX_OFFSET) * scaleY
          const dist = Math.abs(canvasY - vpCenterY)
          if (dist < bestDist) { bestDist = dist; bestLabel = label }
        }

        if (bestLabel && shadowLabels.has(bestLabel)) {
          const curEntry = currentLabels.get(bestLabel)!
          const se = shadowLabels.get(bestLabel)!
          const curPg = pages[curEntry.page - 1]
          if (curPg) {
            const curScaleY = curPg.bounds.height / PDF_HEIGHT
            const L_current = curPg.bounds.y + (curEntry.y + SYNCTEX_VIEWBOX_OFFSET) * curScaleY
            const shadowLineY = (se.page - 1) * PAGE_STRIDE + (se.y + SYNCTEX_VIEWBOX_OFFSET) * SCALE_Y
            setShadowYOffset(L_current - shadowLineY)
            return
          }
        }
      }

      if (attemptsLeft <= 0) return
      attemptsLeft -= 1
      _lookupCache.delete(shadowLookupUrl)
      retryTimer = setTimeout(tryAlign, ALIGN_RETRY_MS)
    }

    tryAlign()
    return () => {
      cancelled = true
      if (retryTimer) clearTimeout(retryTimer)
    }
  }, [committedVersion.hash, projectName, alignCounter, editorMounted, document.format, document.source?.format, document.source?.renderer])

  const identityEpoch = useValue('shadow-identity-epoch', () => readIdentityEpoch(), [])

  const columnOptions: PageColumnOptions | null = useMemo(() => {
    if (!isDeviceReady()) return null
    const userId = getHumanId()
    const deviceId = getDeviceId()
    if (!userId || !deviceId) return null
    return {
      columnId: id, width: spec.width, projectName,
      source: { type: 'shadow', projectName, ref: committedVersion.hash, shadowTargets: shadowTargets ?? undefined },
      owner: { userId, deviceId },
      columnX, totalPages: shadowTotalPages, yOffset: shadowYOffset,
      active,
      onDragPosition: (x, y) => dragColumn(id, x, y),
      onFirstPages: setFirstPages,
      prefetch: 1, opacity: 0.9,
      ...(htmlPages ? { htmlPages } : {}),
    }
  }, [id, spec.width, committedVersion.hash, projectName, columnX, shadowTotalPages, shadowTargets, shadowYOffset, active, identityEpoch, htmlPages, dragColumn])

  const column = usePageColumn(editorRef.current, columnOptions)
  const loading = !htmlPages && !layoutForRender
  const coming = !!firstPages?.coming
  const error = shadowLayoutError ?? alignmentError ?? firstPages?.error ?? null
  useLayoutEffect(() => {
    update(id, { status: { y: alignedYOffset, deckX: deckColumnX, loading, coming, error } })
  }, [id, committedVersion.hash, alignedYOffset, deckColumnX, loading, coming, error, update])

  const loadTargetPage = column?.loadTargetPage
  useEffect(() => {
    if (!returnPage || !layoutForRender || !loadTargetPage) return
    let current = true
    const request = layoutForRender.error ? Promise.resolve(null) : loadTargetPage(returnPage.target, returnPage.page)
    void request.then(pageId => {
      if (current) {
        returnPage.finish(pageId)
        update(id, { returnPage: undefined })
      }
    })
    return () => { current = false }
  }, [id, returnPage, layoutForRender, loadTargetPage, update])
  return null
}
