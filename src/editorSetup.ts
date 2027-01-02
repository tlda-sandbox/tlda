import { htmlSourceLineWords, nearestMarkedLine } from './htmlSourceAnchors'
import { htmlIframeElements, htmlIframeLayoutReady, onHtmlIframeLoaded } from './htmlIframeRegistry'
import { appendToken } from './authToken'
import {
  getIndicesBetween,
  react,
  sortByIndex,
  unsafe__withoutCapture,
} from 'tldraw'
import type { TLShapePartial, Editor, JsonObject, TLShape, TLShapeId, Box, TLCamera } from 'tldraw'
import { initialCameraBounds, liveCameraBounds } from './loaders/pageLayout'
import { PAGES_FROM } from './activeConfig'
import { fetchDocumentManifest } from './loaders/documentFormatLoader'
import { pagesForView, documentViewKind } from './loaders/documentFormatRouting'
import { getSvgText, setSvgText, svgViewBoxStore, anchorIndex, anchorKey, setChangeHighlights, dismissAllChanges, getPageUrl, setPageRenderHash, setBuiltPageCount } from './stores'
import { extractTextFromSvgAsync, type PageTextData } from './TextSelectionLayer'
import { setCurrentDocumentInfo, createSvgDocumentLayout, createHtmlDocumentFromPageInfo, type SvgDocument } from './svgDocumentLoader'
import { createSvgShapes, createHtmlShapes, createSlidesShapes, createImageShapes, removeDocumentPageShapes } from './loaders/createShapes'
import { loadSlidesDocument } from './loaders/slidesLoader'
import { DECK_FRAME_OUTSET } from './loaders/deckLayout'
import { isDeckWritingShape } from './loaders/deckWriting'
import { anchorShape, CLUSTERABLE_MARGIN_TYPES } from './anchorCluster'
import { remapHighlights } from './highlightRemap'
import { isTiedToWords } from './penLines'
import { tiePenLine } from './penLineWords'
import { moveMarksWithSlides, recordMarkSlides, type MarkSlide } from './slideMarks'
import { snapHighlighterToText, restoreHighlightsFromShapes, showSourceContextCardForShape } from './highlighterSnap'
import { snapHtmlHighlightToText } from './htmlSelection'
import { beginHighlightCard, cancelHighlightVoice, highlightSnapped } from './highlightVoice'
import { BESIDE_PAPER_ROLE, placeBesidePaper } from './loaders/besidePaper'
import type { HtmlPageEntry } from './loaders/htmlLoader'
import { compareColumnRightEdge, leaveBesidePaper, paperLeanHandleId, watchBesidePaper } from './besidePaperRestack'
import type { ManagedSurfaceOwner } from './wm/managed-surfaces'
import type { SvgPage } from './loaders/types'
import { getDeviceId, getHumanId, isDeviceReady, savePerson, subscribe, whenDeviceReady } from './fleet/fleet-data.mjs'
import { checkLeanLinks, installLeanLinks } from './leanLinks'
import { installLeanJudgments } from './leanJudgments'

const leanLinksInstalled = new WeakSet<Editor>()
// A source line's file as the snap records it can be the server's own path
// (`…/<project>/source/<path>`); the source route takes the project path.
async function readProjectSource(project: string, file: string) {
  const root = `/${project}/source/`
  const relative = file.includes(root) ? file.slice(file.lastIndexOf(root) + root.length) : file
  const res = await fetch(`/api/projects/${encodeURIComponent(project)}/source/${encodeURIComponent(relative)}`)
  if (!res.ok) throw new Error(`${project}:${file} answered HTTP ${res.status}`)
  return res.text()
}
import { yankHighlightSource } from './highlightYank'
import { log } from './logger'
import { processHighlightFeedback } from './highlightFeedback'
import { processRibbonHighlight, isInRibbonZone, initRibbon, refreshRibbon, ribbonPageChanges, ribbonPagesReload, setupRibbon } from './ribbonInteraction'
import { showTranscriptionToast } from './transcriptionToast'
import { captureSnapshot } from './snapshotStore'
import { diffWords, extractFlatWords } from './wordDiff'
import { getViewerId, reviewLocation, writeSignal } from './useYjsSync'
import { getCameraLinked } from './cameraLink'
import { visibleReviewEditor } from './sourceEditorJump'
import { htmlPageReloadUrl } from './html-page-navigation-helpers'
import { watchHtmlPageReload, remapOnLateHtmlLoad, cancelHtmlReloadWatches, type HtmlReloadWatch } from './htmlReloadWatch'
import { reloadVisibleFirst } from './reloadVisibleFirst'
import { FORMATS_WITH_OWN_PAGE_INFO, HTML_PAGE_FORMATS, hasSourceMapping } from '../shared/document-formats.mjs'
import { captureDeckClusterAnchorPositions, isCanvasPointInMargin, linePlace, resolveAnnotationSourceAnchor, setShownBuild, shownBuild, type AnnotationSourceAnchor, type ResolvedAnnotationAnchor } from './annotationSourceAnchor'
import { currentPaperBuild, fetchCachedSvgPage } from './pageSvgCache'
import { svgLoadGuard } from './svgPageFetchPolicy'
import {
  getVisibilityMode, subscribeVisibility,
  isDraft, subscribeDrafts, addDraft, getDraftHovering, subscribeDraftHovering, isDraftMode,
} from './annotationVisibility'
// getRole import removed (unused)
import { cleanupHtmlShapeData } from './shapes/HtmlPageShape'
import { SPATIAL_MAP_ZOOM, SPATIAL_MAP_ZOOM_STEPS } from './spatialDocumentWorld'
import { isPhoneViewport } from './phoneViewport'
import {
  deckReloadNowMs,
  deckReloadWallMs,
  emitDeckReloadTelemetry,
  findIframeByToken,
  readRenderedDeckIdentity,
  type DeckReloadPut,
  type DeckReloadTrigger,
} from './deckReloadTelemetry'

export type ReloadResult = {
  failedPages: number[]
  remapResult?: { failed: number; total: number }
  /** The page layout was reconciled from the published manifest. */
  layoutChanged?: boolean
  /** URL swaps applied, for reload telemetry (shape id plus reload token). */
  puts?: DeckReloadPut[]
  /** Count of iframe shapes whose URL was swapped. */
  refreshed?: number
  /** Monotonic time right after the URL swaps landed in the store. */
  tPuts?: number | null
}

type AnnotationMeta = {
  sourceAnchor?: AnnotationSourceAnchor
  clusterId?: string
  clusterScope?: string
  anchorCanvasX?: number
  /** Where the anchor's line was when the mark was last placed. */
  anchorCanvasY?: number
  /** The build it was last placed in. */
  anchorBuild?: string
  /** On a deck, the slide it is on. */
  anchorSlide?: MarkSlide
  placeOnAnchor?: boolean
}

/** Shape types that track their anchored source line vertically on rebuild
 *  as solo annotations (`math-note` and `inline-doc`). Margin clusters
 *  (`draw`, `arrow`, `geo`, `text`, `line` in the margin) move vertically as
 *  a group; on-text pen marks stay stationary; highlights track their exact
 *  source text span via `remapHighlights`; the ribbon is drawn afresh from
 *  its marks (`refreshRibbon`). */
// What a reader draws or writes, as opposed to the panels and pages the app places.
const READER_MARK_TYPES = new Set(['draw', 'highlight', 'arrow', 'geo', 'text', 'line', 'math-note'])
const VERTICAL_ANCHORED_TYPES = new Set(['math-note', 'inline-doc'])

/**
 * Move a note that arrived beside its page onto its anchored line, once the
 * page has drawn that line: y = line - 100. Then it is an ordinary anchored
 * note, which follows its line after a rebuild.
 */
async function placeNoteOnAnchor(editor: Editor, shapeId: TLShape['id']) {
  const started = Date.now()
  let foundAt = 0
  let placed = {}
  // Kept on the line while the page settles -- figures load after the text and
  // each one moves the line down -- then left to the reader.
  while (!editor.isDisposed && Date.now() - started < 30_000 && (!foundAt || Date.now() - foundAt < 15_000)) {
    const shape = editor.getShape(shapeId)
    const anchor = (shape?.meta as any)?.sourceAnchor
    if (!shape || !anchor || !(shape.meta as any)?.placeOnAnchor) return
    // The rendered page's own source-line markers, as a card is placed: the
    // nearest line the page marks, since a marker sits on a paragraph's first line.
    const page = anchor.shapeId ? editor.getShape(anchor.shapeId) as any : null
    const bounds = page ? editor.getShapePageBounds(page.id) : null
    const at = page && bounds ? nearestMarkedLine(page, bounds, Number(anchor.line), anchor.file) : null
    if (at) {
      if (!foundAt) foundAt = Date.now()
      const content = htmlSourceLineWords(page, at.line, anchor.file)
      placed = { sourceAnchor: { ...anchor, line: at.line, ...(content ? { content } : {}) }, ...linePlace(editor, at.canvasY) }
      // An open note sits 100 above its line; a dot
      // (a tag) sits on the line itself.
      const shapeProps = shape.props as { collapsed?: boolean; w?: number } | undefined
      const y = shapeProps?.collapsed ? at.canvasY + 6 : at.canvasY - 100
      const nextX = typeof at.slideRight === 'number' && typeof at.slideLeft === 'number' && bounds
        ? (shape.x < bounds.x ? at.slideLeft - (shapeProps?.w || 450) - 20 : at.slideRight + 10)
        : shape.x
      if (Math.abs(shape.y - y) > 1 || Math.abs(shape.x - nextX) > 1) {
        editor.updateShape({ id: shape.id, type: shape.type, x: nextX, y })
      }
    }
    await new Promise(r => setTimeout(r, 500))
  }
  const shape = editor.getShape(shapeId)
  if (foundAt && shape) editor.updateShape({ id: shape.id, type: shape.type, meta: { ...shape.meta, ...placed, placeOnAnchor: false } })
}

/**
 * Note where the line of a mark is, when whatever made it could not say: an
 * agent's note on a paper arrives with only its line's number and text.
 */
async function recordLine(editor: Editor, document: SvgDocument, id: TLShapeId) {
  const anchor = (editor.getShape(id)?.meta as AnnotationMeta | undefined)?.sourceAnchor
  const line = anchor && await resolveAnnotationSourceAnchor(editor, document, anchor).catch(() => null)
  const shape = editor.getShape(id)
  if (!line || !line.anchored || !shape || editor.isDisposed) return
  editor.run(() => editor.updateShape({ id, type: shape.type, meta: { ...shape.meta, ...linePlace(editor, line.canvasY) } }), { history: 'ignore' })
}

/** Notes still waiting to be placed when the document opens: they arrived while it was closed. */
function placePendingNotes(editor: Editor) {
  for (const shape of editor.getCurrentPageShapes()) {
    if ((shape.type as string) === 'math-note' && (shape.meta as any)?.placeOnAnchor) void placeNoteOnAnchor(editor, shape.id)
  }
}

/**
 * Move vertically anchored annotations by however far their source line moved:
 *   1. Solo notes and anchored cards (`math-note`, `inline-doc`).
 *   2. Margin annotation clusters (`draw`, `arrow`, `geo`, `text`, `line`
 *      starting in the margin), each as a group.
 * Where a reader put a mark beside its line is kept: it is never placed at a
 * set distance from the line.
 *
 * Highlights NEVER move here (even with legacy `clusterId` metadata) — they
 * track their exact tagged source text spans via `remapHighlights`.
 * So do lines drawn under or through words. Other marks drawn over the text and
 * unclustered MCP highlights/arrows stay stationary.
 *
 * `opened` is for a document that was rebuilt while this window did not have
 * it: only marks last placed in another build are looked at, either those on
 * the rendered page it names, whose lines can be measured once it has drawn, or
 * those on a paper.
 */
export async function remapAnnotations(
  editor: Editor,
  document: SvgDocument,
  skippedDeckClusters?: ReadonlySet<string>,
  opened?: { pageShapeId?: string },
): Promise<{ failed: number; total: number }> {
  if (!opened || opened.pageShapeId) moveMarksWithSlides(editor)
  const build = shownBuild(editor)
  const groups = new Map<string, { anchor: AnnotationSourceAnchor; slideId?: string; ids: TLShapeId[] }>()

  for (const shape of editor.getCurrentPageShapes()) {
    const type = shape.type as string
    const meta = shape.meta as AnnotationMeta | undefined
    const anchor = meta?.sourceAnchor
    if (type === 'highlight' || isTiedToWords(shape) || !anchor || anchor.anchored === false || meta?.placeOnAnchor) continue
    if (opened && (meta?.anchorBuild === build || ('shapeId' in anchor ? anchor.shapeId : undefined) !== opened.pageShapeId)) continue

    if (VERTICAL_ANCHORED_TYPES.has(type)) {
      groups.set(shape.id, { anchor, slideId: meta?.anchorSlide?.id, ids: [shape.id] })
    } else if (CLUSTERABLE_MARGIN_TYPES.has(type) && meta?.clusterId && !skippedDeckClusters?.has(meta.clusterId)) {
      // Explicit margin clusters always qualify; legacy clusters without
      // `clusterScope` qualify only if their anchor point sits in the margin
      // (so legacy on-text underlines/cross-outs stop shifting vertically).
      const isMarginCluster = meta.clusterScope === 'margin' || (
        !meta.clusterScope &&
        typeof meta.anchorCanvasX === 'number' &&
        typeof meta.anchorCanvasY === 'number' &&
        isCanvasPointInMargin(editor, document, meta.anchorCanvasX, meta.anchorCanvasY)
      )
      if (!isMarginCluster) continue
      const group = groups.get(meta.clusterId)
      if (group) group.ids.push(shape.id)
      else groups.set(meta.clusterId, { anchor, slideId: meta.anchorSlide?.id, ids: [shape.id] })
    }
  }

  let total = 0
  let failed = 0
  const lines: Array<{ ids: TLShapeId[]; line: ResolvedAnnotationAnchor }> = []
  for (const { anchor, slideId, ids } of groups.values()) {
    total += ids.length
    const line = await resolveAnnotationSourceAnchor(editor, document, anchor, slideId).catch(e => {
      console.warn(`[Anchor] Error resolving anchor:`, e)
      return null
    })
    if (!line?.anchored) failed += ids.length
    // On opening, a line that isn't there is left to be looked for again.
    if (line && (line.anchored || !opened)) lines.push({ ids, line })
  }
  if (editor.isDisposed) return { failed, total }

  // From the marks as they are now: a reader can have moved one, or another
  // window placed it, while the lines were being found.
  const updates: TLShapePartial[] = []
  for (const { ids, line } of lines) for (const id of ids) {
    const shape = editor.getShape(id)
    const meta = shape?.meta as AnnotationMeta | undefined
    const anchor = meta?.sourceAnchor
    if (!shape || !anchor || anchor.anchored === false) continue
    if (!line.anchored) {
      updates.push({ id, type: shape.type, meta: { ...shape.meta, sourceAnchor: line as unknown as JsonObject } })
      continue
    }
    if (opened && meta?.anchorBuild === build) continue
    const was = meta?.anchorCanvasY
    // A mark from before marks recorded their line stays where it is, and
    // follows from here. So does one on a rendered page with only a line
    // number, which can by now be the number of other text.
    const known = typeof was === 'number' && !(opened?.pageShapeId && !('content' in anchor && anchor.content))
    const moved = known ? line.canvasY - was : 0
    const place = linePlace(editor, known && Math.abs(moved) < 1 ? was : line.canvasY)
    const nextAnchor = line.line === undefined ? anchor : { ...anchor, line: line.line, ...(line.content ? { content: line.content } : {}) }
    const same = JSON.stringify(nextAnchor) === JSON.stringify(anchor) && place.anchorCanvasY === was && (!place.anchorBuild || place.anchorBuild === meta?.anchorBuild)
    if (same) continue
    updates.push({
      id,
      type: shape.type,
      ...(Math.abs(moved) < 1 ? {} : { y: shape.y + moved }),
      meta: { ...shape.meta, ...place, sourceAnchor: nextAnchor as unknown as JsonObject },
    })
  }
  if (updates.length > 0) {
    console.log(`[Anchor] ${updates.filter(update => update.y !== undefined).length} of ${total} mark(s) moved with their line`)
    // Undo is for what a reader did.
    editor.run(() => editor.updateShapes(updates), { history: 'ignore' })
  }
  return { failed, total }
}

/** Resolves when a page has kept its height for a second: figures and formulas load after the text and push lines down. */
async function pageSettled(iframe: HTMLIFrameElement) {
  let height = -1
  for (let held = 0, tries = 0; held < 4 && tries < 40; tries++) {
    const now = iframe.contentDocument?.documentElement?.scrollHeight ?? -1
    held = now === height ? held + 1 : 0
    height = now
    await new Promise(resolve => setTimeout(resolve, 250))
  }
}

/**
 * Look again for the words of pen lines that have none: a line drawn on a slow
 * screen could lose them. Only of lines drawn since the pages on screen were
 * built, which are still where the hand put them. A rebuild moves the others up
 * or down with their source line, onto what can be other words. The minute is
 * for a device whose clock is not the server's, or that still showed the pages
 * before.
 */
async function tieLinesOfThisBuild(editor: Editor, document: SvgDocument): Promise<void> {
  const { hash, readyAt } = currentPaperBuild(editor)
  if (!hash || !readyAt) return
  for (const { id, type, meta } of editor.getCurrentPageShapes()) {
    if (type !== 'draw' || typeof meta.createdAt !== 'number' || meta.createdAt < readyAt + 60_000) continue
    if (editor.isDisposed || currentPaperBuild(editor).hash !== hash) return
    const shape = editor.getShape(id)
    if (shape && !isTiedToWords(shape)) await tiePenLine(editor, id, document)
  }
}

/**
 * Move marks to their text when the document was rebuilt while nobody had it
 * open. A paper's lines are known at once; a rendered page's once it has drawn,
 * which can be when a reader first scrolls to it. Returns how to stop.
 */
export function placeMarksOnOpening(editor: Editor, currentDocument: () => SvgDocument): () => void {
  let active = true
  /** The marks last placed in another build, on one rendered page or on a paper. */
  const waiting = (pageShapeId?: string) => editor.getCurrentPageShapes().filter(shape => {
    const meta = shape.meta as AnnotationMeta & { htmlPageShapeId?: string; onEmbedded?: { version?: string | null }; highlightText?: string; highlightedText?: string }
    const highlight = shape.type === 'highlight' || isTiedToWords(shape)
    if (meta.anchorBuild === shownBuild(editor) || meta.onEmbedded?.version || !(meta.sourceAnchor || highlight && (meta.highlightText || meta.highlightedText))) return false
    return ((highlight && meta.htmlPageShapeId) || (meta.sourceAnchor as { shapeId?: string } | undefined)?.shapeId) === pageShapeId
  })
  const place = async (pageShapeId?: string) => {
    const build = shownBuild(editor)
    if (!active || editor.isDisposed || !build) return
    await remapAnnotations(editor, currentDocument(), undefined, { pageShapeId })
    const only = new Set(waiting(pageShapeId).filter(shape => shape.type === 'highlight' || isTiedToWords(shape)).map(shape => shape.id))
    if (!only.size) return
    const { placed } = await remapHighlights(editor, currentDocument(), { only })
    if (editor.isDisposed || shownBuild(editor) !== build) return
    editor.run(() => editor.updateShapes(placed.flatMap(id => editor.getShape(id as TLShapeId) ?? []).map(({ id, type }) => ({ id, type, meta: { anchorBuild: build } }))), { history: 'ignore' })
  }
  const drawn = (pageShapeId: string, iframe: HTMLIFrameElement) => {
    const deck = (editor.getShape(pageShapeId as TLShapeId)?.props as { url?: string } | undefined)?.url?.includes('_tldaDeck=1')
    if (deck || waiting(pageShapeId).length) void pageSettled(iframe).then(() => place(pageShapeId))
  }
  const build = currentBuiltHash(editor)
  if (build) setShownBuild(editor, build)
  if (hasSourceMapping(currentDocument())) void place().then(() => active ? tieLinesOfThisBuild(editor, currentDocument()) : undefined)
  const stop = onHtmlIframeLoaded(drawn)
  for (const [pageShapeId, iframe] of htmlIframeElements) if (htmlIframeLayoutReady(iframe)) drawn(pageShapeId, iframe)
  return () => { active = false; stop() }
}

/** Diff old vs new page text using shared word-level diff. */
function diffTextLines(
  oldData: PageTextData,
  newData: PageTextData,
): { y: number; height: number }[] {
  return diffWords(extractFlatWords(oldData.lines), newData.lines)
}

/** Short build hash currently in the doc-version sentinel (the Built version), or null. */
function currentBuiltHash(editor: Editor): string | null {
  const s = editor.store.get('shape:doc-version--sentinel' as TLShapeId)
  const h = (s as any)?.props?.commitHash
  return h && h !== 'unknown' ? String(h).slice(0, 7) : null
}

/** Process a single fetched SVG page: parse viewBox, index anchors, push to store. */
function processPage(
  page: SvgDocument['pages'][number],
  svgText: string,
  buildHash: string | null,
) {
  const parser = new DOMParser()
  const svgDoc = parser.parseFromString(svgText, 'image/svg+xml')
  const svgEl = svgDoc.querySelector('svg')
  if (svgEl) {
    const vb = svgEl.getAttribute('viewBox')
    if (vb) {
      const parts = vb.split(/\s+/).map(Number)
      if (parts.length === 4) {
        svgViewBoxStore.set(page.shapeId, { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] })
      }
    }
  }
  const views = svgDoc.querySelectorAll('view')
  for (const view of views) {
    const id = view.getAttribute('id')
    if (id) {
      anchorIndex.set(anchorKey(page.shapeId, id), {
        pageShapeId: page.shapeId,
        viewBox: view.getAttribute('viewBox') || undefined,
      })
    }
  }

  // Populate reactive SVG text store — triggers component re-render immediately
  setSvgText(page.shapeId, svgText)
  if (buildHash) setPageRenderHash(page.shapeId, buildHash)

  return svgDoc
}

/**
 * Index the hyperref <view> anchors of every page whose SVG has not been read.
 *
 * Only pages visible at load are fetched up front; the rest load as they near
 * the viewport. A citation or cross-reference names its destination by a
 * dvisvgm <view> id on the target page, so until that page is read the link
 * cannot resolve. This reads the anchors only: it does not render the pages.
 */
export async function indexUnloadedPageAnchors(editor: Editor, document: SvgDocument): Promise<void> {
  const basePath = document.basePath || `${import.meta.env.BASE_URL || '/'}docs/${document.name}/`
  const buildHash = currentBuiltHash(editor)
  const sentinel = editor.store.get('shape:doc-version--sentinel' as TLShapeId) as
    | { props?: { buildReadyAt?: number } }
    | undefined
  const indexed = new Set([...anchorIndex.values()].map(entry => entry.pageShapeId))
  await Promise.all(document.pages.map(async (page, index) => {
    if (indexed.has(page.shapeId)) return
    const pageBasePath = page.targetBasePath || basePath
    const url = getPageUrl(index) || `${pageBasePath}page-${page.pageInTarget || (index + 1)}.svg`
    const svgText = getSvgText(page.shapeId)
      ?? await fetchCachedSvgPage(url, buildHash, { cold: true, buildReadyAt: sentinel?.props?.buildReadyAt })
    if (svgText === null) return
    const svgDoc = new DOMParser().parseFromString(svgText, 'image/svg+xml')
    // A <view> is placed against its page's viewBox; without it a link lands
    // at the top of the page rather than at its destination.
    const pageViewBox = svgDoc.documentElement.getAttribute('viewBox')?.split(/\s+/).map(Number)
    if (!svgViewBoxStore.has(page.shapeId) && pageViewBox?.length === 4 && pageViewBox.every(Number.isFinite)) {
      svgViewBoxStore.set(page.shapeId, { minX: pageViewBox[0], minY: pageViewBox[1], width: pageViewBox[2], height: pageViewBox[3] })
    }
    for (const view of svgDoc.querySelectorAll('view')) {
      const id = view.getAttribute('id')
      if (id && !anchorIndex.has(anchorKey(page.shapeId, id))) anchorIndex.set(anchorKey(page.shapeId, id), { pageShapeId: page.shapeId, viewBox: view.getAttribute('viewBox') || undefined })
    }
  }))
}

/** Fetch a single SVG page, process it immediately, return parsed doc for text extraction. */
async function fetchPage(
  page: SvgDocument['pages'][number],
  basePath: string,
  index: number,
  isCurrent: () => boolean,
  buildHash: string | null,
  buildReadyAt?: number,
) {
  const pageBasePath = page.targetBasePath || basePath
  const pageNum = page.pageInTarget || (index + 1)
  const url = getPageUrl(index) || `${pageBasePath}page-${pageNum}.svg`
  const svgText = await fetchCachedSvgPage(url, buildHash, { cold: true, buildReadyAt })
  if (svgText === null || !isCurrent()) return null
  // A history copy can have gone on to another version meanwhile, which then
  // brought its own page.
  if ((getPageUrl(index) ?? url) !== url) return null
  const svgDoc = processPage(page, svgText, buildHash)
  return { page, svgDoc, svgText }
}

function pageFetchOrder(pages: SvgDocument['pages'], viewTop: number, viewBottom: number) {
  const priorityIndices: number[] = []
  const deferredIndices: number[] = []
  for (let i = 0; i < pages.length; i++) {
    const b = pages[i].bounds
    const pageBottom = b.y + b.height
    if (b.y < viewBottom && pageBottom > viewTop) {
      priorityIndices.push(i)
    } else {
      deferredIndices.push(i)
    }
  }
  const focusY = (viewTop + viewBottom) / 2
  const distanceToFocus = (index: number) => {
    const b = pages[index].bounds
    return Math.abs((b.y + b.height / 2) - focusY)
  }
  deferredIndices.sort((a, b) => distanceToFocus(a) - distanceToFocus(b))
  return { priorityIndices, deferredIndices }
}

/**
 * Fetch SVG pages with viewport-priority loading.
 * Pages visible on initial load are fetched first for fast first-paint,
 * Deferred pages are fetched only when they enter the viewport.
 */
export async function fetchSvgPagesAsync(
  editor: Editor,
  document: SvgDocument,
) {
  const basePath = document.basePath || `${import.meta.env.BASE_URL || '/'}docs/${document.name}/`
  const pages = document.pages
  // At load, the laid-out page set is the build's page set.
  setBuiltPageCount(pages.length)

  const vp = editor.getViewportScreenBounds()
  const cam = editor.getCamera()
  const viewHeight = vp.h / cam.z
  const viewTop = -cam.y
  const viewBottom = viewTop + viewHeight

  const { priorityIndices, deferredIndices } = pageFetchOrder(pages, viewTop, viewBottom)
  const isCurrent = svgLoadGuard(editor, 'initial')
  const buildHash = currentBuiltHash(editor)
  const sentinel = editor.store.get('shape:doc-version--sentinel' as TLShapeId) as
    | { props?: { buildReadyAt?: number } }
    | undefined
  const buildReadyAt = sentinel?.props?.buildReadyAt

  console.log(`[FetchAsync] Loading ${pages.length} pages (${priorityIndices.length} priority, ${deferredIndices.length} deferred)`)

  // Phase 1: fetch priority pages — visible content appears ASAP
  const priorityResults = await Promise.all(
    priorityIndices.map(i => fetchPage(pages[i], basePath, i, isCurrent, buildHash, buildReadyAt))
  )
  const svgDocs = priorityResults.filter(result => result !== null)

  console.log(`[FetchAsync] ${svgDocs.length} priority pages rendered`)

  console.log(`[FetchAsync] ${svgDocs.length}/${pages.length} pages rendered (${anchorIndex.size} hyperref anchors)`)

  // Defer text extraction to idle time — not needed for visual rendering,
  // only for text selection overlay. Process in page order.
  // An unchanged page still needs its first text layer after a reload.
  // Bind it to the page and bytes that were parsed, never a reused index.
  for (const { page, svgDoc, svgText } of svgDocs) {
    await new Promise(r => requestAnimationFrame(r))
    if (editor.isDisposed) return
    if (getSvgText(page.shapeId) !== svgText) continue
    const textData = await extractTextFromSvgAsync(svgDoc)
    if (!editor.isDisposed && getSvgText(page.shapeId) === svgText) page.textData = textData
  }

  console.log(`[FetchAsync] Text extraction complete for ${svgDocs.length} pages`)
}

// Per-editor stale-request guard for the html layout reconcile.
const htmlLayoutGeneration = new WeakMap<Editor, number>()

type HtmlPageShapeRecord = {
  id: TLShapeId
  typeName: 'shape'
  type: 'html-page'
  props: {
    url?: string
    w?: number
    h?: number
    source?: string
  }
  meta?: {
    temporaryMarkdownColumn?: boolean
    spatialWorldDocument?: boolean
    materializedDoc?: string
  }
}

function isHtmlPageShapeRecord(record: unknown): record is HtmlPageShapeRecord {
  if (!record || typeof record !== 'object') return false
  const candidate = record as { typeName?: unknown; type?: unknown; props?: unknown }
  return candidate.typeName === 'shape' && candidate.type === 'html-page' && !!candidate.props && typeof candidate.props === 'object'
}

async function reloadHtmlPages(editor: Editor, document: SvgDocument, requestReload: (shapeId: string, url: string, sourceUrl: string) => void, isCurrent?: () => boolean | void, skippedDeckClusters?: ReadonlySet<string>): Promise<ReloadResult> {
  const timestamp = Date.now()

  const pageShapeIds = new Set(document.pages.map(page => page.shapeId))
  const reloads: Promise<void>[] = []
  const watches: HtmlReloadWatch[] = []
  const puts: DeckReloadPut[] = []
  let refreshed = 0
  const records: unknown[] = editor.store.allRecords()
  const due: Array<{ shape: { id: TLShapeId }; currentUrl: string }> = []
  for (const record of records) {
    if (!isHtmlPageShapeRecord(record)) continue
    const shape = record
    // This project's other documents on the canvas -- a Markdown column, or a
    // TeX document built beside a deck -- refresh with the build that rebuilt them.
    const isCurrentProjectPreview =
      (shape.meta?.temporaryMarkdownColumn === true || shape.meta?.spatialWorldDocument === true) &&
      shape.meta?.materializedDoc === document.name
    const isWritingView = isDeckWritingShape(shape) && pageShapeIds.has(shape.meta.canonicalDeckShapeId as TLShapeId)
    if (!pageShapeIds.has(shape.id) && !isCurrentProjectPreview && !isWritingView) continue
    const currentUrl = shape.props.url
    if (!currentUrl) continue
    due.push({ shape, currentUrl })
  }
  // On-screen frames first (reloadVisibleFirst.ts). Measured on r45-deck-copy:
  // the visible deck's new slide appeared 2.4-5.0 s after its reload began,
  // while the hidden writing frame loaded beside it.
  const view = editor.getViewportPageBounds()
  const onScreen = (id: TLShapeId) => {
    const bounds = editor.getShapePageBounds(id)
    return !bounds || bounds.collides(view)
  }
  const put = ({ shape, currentUrl }: { shape: { id: TLShapeId }; currentUrl: string }) => {
    // Subscribe to the document we are about to request, BEFORE requesting it.
    // Both halves matter: after the mutation the load can fire unobserved, and
    // keying on the url is what stops an earlier navigation's load from
    // satisfying this wait.
    const nextUrl = htmlPageReloadUrl(currentUrl, timestamp)
    const watch = watchHtmlPageReload(shape.id, nextUrl)
    watches.push(watch)
    reloads.push(watch.bounded)
    // A reload belongs to this viewer. A nonce in the shared shape makes
    // every observer, including a reader tool, reload everybody's frames.
    requestReload(shape.id, nextUrl, currentUrl)
    puts.push({ shapeId: shape.id, token: nextUrl.match(/_tldaReload=(\d+)/)?.[1] ?? null })
    refreshed += 1
  }
  await reloadVisibleFirst(due, {
    onScreen: entry => onScreen(entry.shape.id),
    put: entry => { put(entry); return watches[watches.length - 1] },
    settled: watch => watch.bounded,
    stillWanted: () => !editor.isDisposed && isCurrent?.() !== false,
  })
  const tPuts = deckReloadNowMs()

  console.log(`[Reload] Refreshed ${refreshed} html-page iframe(s)`)

  // Tie THIS reload's waits to the editor's own lifetime. Shape-deletion cleanup
  // is not enough: an editor can be torn down without its shapes being removed
  // one by one, and then a frame that never loads leaves its wait outstanding
  // for ever. Cancelling the watch objects rather than everything under a shape
  // id is deliberate — a second editor may hold its own wait on the same shape.
  const cancelWatches = () => cancelHtmlReloadWatches(watches)
  editor.disposables.add(cancelWatches)
  const releaseCancel = () => { editor.disposables.delete(cancelWatches) }

  if (reloads.length > 0) await Promise.allSettled(reloads)

  // The editor can go during the bound. The late continuation is guarded, but
  // this first remap runs before any of that, so it needs the same check.
  if (editor.isDisposed || isCurrent?.() === false) {
    cancelWatches()
    releaseCancel()
    return { failedPages: [], puts, refreshed, tPuts }
  }

  const remapResult = await remapAnnotations(editor, document, skippedDeckClusters)
  await remapHighlights(editor, document)
  // Any frame that had not loaded by the bound still gets its remap when it
  // does. Deliberately not awaited: the reload result should not wait on a
  // document that may never arrive.
  const late = remapOnLateHtmlLoad(
    watches,
    () => {
      void remapAnnotations(editor, document, skippedDeckClusters)
      void remapHighlights(editor, document)
    },
    () => !editor.isDisposed && isCurrent?.() !== false,
  )
  // Stop holding the editor's disposable once every wait has settled, so a long
  // session does not accumulate one per reload.
  void Promise.allSettled(late).then(releaseCancel)
  return { failedPages: [], remapResult, puts, refreshed, tPuts }
}

/**
 * Rebuild an html/book document's page layout from the published manifest and
 * reconcile the surviving page shapes against it.
 *
 * A rebuild can change the page set or its order, and this path is the only
 * place that notices: the mount-time and post-hydration sweeps ran against the
 * layout of their moment, and `reloadHtmlPages` below only swaps the URLs the
 * existing shapes already carry. Navigation resolves served page numbers
 * through `document.pages`, so a rebuild that inserts or reorders pages would
 * leave every click after the change pointing at the previous binding.
 *
 * The manifest is re-read with the fresh option because a cached response
 * would replay the pre-rebuild page set. The layout is rebuilt through the
 * same loader the mount uses, `document.pages` is mutated in place so every
 * direct reader sees the new set, and the existing `createHtmlShapes`
 * reconciles survivors, creates the new pages and deletes the stale ones.
 * Reconciliation is unconditional — that function is idempotent and compares
 * every field the loader consumes, including source, page identity and
 * metadata, which a cheaper URL-and-bounds check would miss. Returns whether
 * an applicable layout was reconciled.
 */
async function reconcileHtmlPageLayout(editor: Editor, document: SvgDocument, gen: number): Promise<boolean> {
  // Deliberate override layouts are not the publication: a comparison reader
  // holds two pages built from page-info pairs (`pagesOverride`), and the
  // classroom surfaces build their own documents outright (no `view`).
  // Replacing either with the project's full manifest would destroy the
  // contract it was loaded under.
  if (document.pagesOverride || document.view?.kind !== 'html-pages') return false
  const basePath = document.basePath || `${import.meta.env.BASE_URL || '/'}docs/${document.name}/`
  const manifest = await fetchDocumentManifest(basePath, undefined, { fresh: true })
  // A reload superseded while this fetch was in flight must not mutate the
  // layout afterwards: the newer reload owns the truth.
  if (editor.isDisposed || htmlLayoutGeneration.get(editor) !== gen) return false
  const pages = pagesForView(manifest.pages, documentViewKind(manifest))
  if (pages.length === 0) {
    // Refuse visibly through the reload path; keeping a stale binding on
    // screen with nothing said is the failure this repair exists to end.
    throw new Error(`the published manifest for ${document.name} carries no pages; refusing to reconcile the page layout`)
  }
  const fresh = createHtmlDocumentFromPageInfo(document.name, basePath, pages)
  const previousCount = document.pages.length
  document.pages.length = 0
  document.pages.push(...fresh.pages)
  document.slideInfo = fresh.slideInfo
  createHtmlShapes(editor, document)
  console.log(`[Reload] Page layout reconciled from the manifest (${previousCount} → ${fresh.pages.length}); book page shapes refreshed`)
  return true
}

/**
 * Markdown parts (notes/scratch) attached to a project whose own document has
 * no page-info.json — e.g. a LaTeX project's scratch columns. They render
 * through the exact same markdown renderer and html-page shape machinery as a
 * markdown project's own columns, on their own TLDraw page — separate from
 * this document's SVG pages, which createSvgShapes owns exclusively. Best-
 * effort and self-correcting: a project with no parts yet just 404s and no-ops.
 *
 * Only for a format whose page-info.json IS the parts listing. A format that
 * owns its own page-info has its DOCUMENT'S pages in that file, and reading
 * those as parts renders the whole document a second time — which is what a
 * slides deck got, stacked on the real deck and eating every click in it. The
 * check lives here rather than at the call sites so a third caller can't miss
 * it.
 */
/** Ends following the open chapter, once its project's Lean is listed again. */
const shownPaper = new WeakMap<Editor, () => void>()

async function refreshSvgProjectParts(editor: Editor, document: SvgDocument) {
  // A Quarto page can have its Lean beside it, and that is all this lists for it.
  const ownPages = Boolean(document.format && FORMATS_WITH_OWN_PAGE_INFO.has(document.format))
  if (ownPages && !HTML_PAGE_FORMATS.has(document.format!)) return
  const basePath = document.basePath || `${import.meta.env.BASE_URL || '/'}docs/${document.name}/`
  // Distinct namespace from the main document's own page/shape ids — the
  // main document already owns `${name}-page-N`; parts must never collide
  // with that, and must never land on the main document's default TLDraw
  // page (reuseDefaultPage: false).
  const partsName = `${document.name}--parts`
  try {
    const res = await fetch(ownPages ? appendToken(`/api/projects/${encodeURIComponent(document.name)}/parts`) : `${basePath}page-info.json?t=${Date.now()}`)
    if (!res.ok) return
    let pageInfos: HtmlPageEntry[] = await res.json()
    if (!Array.isArray(pageInfos)) return
    if (ownPages) {
      pageInfos = pageInfos.filter(part => part.tldaRole === BESIDE_PAPER_ROLE && document.pages.some(page => page.file === part.paperPage?.file))
      // One that lost its last claim while nobody was looking still has its column on the canvas.
      if (!pageInfos.length && !editor.store.allRecords().some(record => record.typeName === 'shape' && (record.id.startsWith(`shape:${partsName}-page-`) || record.id.startsWith(`shape:paper-lean-handle-${document.name}`)))) return
    }
    const unindexed = pageInfos.filter(part => part.tldaRole === BESIDE_PAPER_ROLE && !part.paperLeanEntries)
    if (unindexed.length) {
      // A published column can predate entry metadata. The live parts route
      // reads those same generated sections and reports the anchors they hold.
      const parts = await fetch(appendToken(`/api/projects/${encodeURIComponent(document.name)}/parts`))
      if (parts.ok) {
        const entries: HtmlPageEntry[] = await parts.json()
        for (const part of unindexed) part.paperLeanEntries = entries.find(entry => entry.file === part.file)?.paperLeanEntries
      }
    }
    const partsDoc = createHtmlDocumentFromPageInfo(partsName, basePath, pageInfos, { reuseDefaultPage: false })
    // The paper's Lean is read beside the paper, on the paper's own page.
    const pageOf = (page?: SvgPage) => { const shape = page && editor.getShape(page.shapeId as TLShapeId); return shape ? String(shape.parentId) : null }
    // A paper is one, over all its pages. Of a Quarto project every page is, a chapter for example.
    const papers = ownPages
      ? document.pages.flatMap(page => { const parts = partsDoc.pages.filter(part => part.paperPage?.file === page.file); return parts.length ? [{ pages: [page], parts }] : [] })
      : [{ pages: document.pages, parts: partsDoc.pages }]
    for (const paper of papers) paper.parts = placeBesidePaper(paper.parts, paper.pages, pageOf(paper.pages[0]), { compareColumnRight: compareColumnRightEdge(editor) })
    partsDoc.pages = papers.flatMap(paper => paper.parts)
    document.partPages = partsDoc.pages
    const formerNames = document.formerNames ?? []
    createHtmlShapes(editor, {
      ...document, name: partsName, formerNames: formerNames.map(name => `${name}--parts`), pages: partsDoc.pages, format: 'html',
    }, { reuseDefaultPage: false })
    removeDocumentPageShapes(editor, formerNames.map(paperLeanHandleId).filter(id => editor.getShape(id)))
    const onOwner = (show: (owner: ManagedSurfaceOwner) => void) => {
      // The column can be measured before the app learns who owns its drag handle.
      const showWhenReady = () => {
        if (isDeviceReady() && getHumanId() && getDeviceId()) show({ userId: getHumanId(), deviceId: getDeviceId() })
      }
      if (isDeviceReady()) showWhenReady()
      else void whenDeviceReady().then(showWhenReady)
      return subscribe('identity', null, showWhenReady)
    }
    shownPaper.get(editor)?.()
    shownPaper.delete(editor)
    if (!ownPages || document.pages.length < 2) {
      const parts = papers[0]?.parts ?? []
      watchBesidePaper(editor, parts, document.pages, document.name, onOwner)
      if (ownPages && !parts.length && editor.getShape(paperLeanHandleId(document.name))) {
        removeDocumentPageShapes(editor, [paperLeanHandleId(document.name)])
      }
    } else {
      // Of several pages, the column is that of the one that is open, and each has a handle of its own. One that has no Lean anymore loses it.
      const handleKey = (page: SvgPage) => page === document.pages[0] ? document.name : `${document.name}-${page.file}`
      leaveBesidePaper(editor)
      removeDocumentPageShapes(editor, document.pages.filter(page => !papers.some(paper => paper.pages[0] === page)).map(page => paperLeanHandleId(handleKey(page))).filter(id => editor.getShape(id)))
      let open: string | undefined
      const stop = react('the open chapter’s Lean', () => {
        const pageId = editor.getCurrentPageId()
        if (pageId === open) return
        open = pageId
        // At once, as a handle that is still followed comes along to the page that opens.
        unsafe__withoutCapture(() => leaveBesidePaper(editor))
        const paper = papers.find(paper => pageOf(paper.pages[0]) === pageId)
        queueMicrotask(() => {
          if (editor.isDisposed || open !== pageId) return
          if (paper) watchBesidePaper(editor, paper.parts, paper.pages, document.name, onOwner, handleKey(paper.pages[0]))
        })
      })
      shownPaper.set(editor, stop)
      editor.disposables.add(stop)
    }
    // A paper or Lean end that no longer reads as it did lapses its pair.
    void checkLeanLinks(editor, file => readProjectSource(document.name, file))
  } catch (e) {
    console.warn('[Parts] refresh failed:', (e as Error).message)
  }
}

/**
 * Re-fetch SVG pages and hot-swap their TLDraw assets.
 * Called when a reload signal arrives from the MCP server after a rebuild.
 */
/**
 * Bring the slide shapes into line with the layout the build just produced.
 *
 * A rebuild can change deck dimensions without changing the slide count. Read
 * fresh page-info on every completed build; createSlidesShapes only writes the
 * store when count, bounds, dimensions, or URLs actually changed. The layout
 * object is mutated in place so every later reader, including the URL swap
 * immediately after, sees the new page set.
 */
async function reconcileSlideLayout(editor: Editor, document: SvgDocument, beforeReplacement?: () => boolean | void): Promise<void> {
  try {
    const basePath = document.basePath || `${import.meta.env.BASE_URL || '/'}docs/${document.name}/`
    const fresh = await loadSlidesDocument(document.name, basePath)
    if (editor.isDisposed || beforeReplacement?.() === false) return
    if (fresh.pages.length <= 0) return
    const previousCount = document.pages.length
    document.pages.length = 0
    document.pages.push(...fresh.pages)
    document.slideInfo = fresh.slideInfo
    // Navigation bounds itself by deckLayout.rects.length: without this, a
    // rebuild that adds slides strands a held tab at the old last slide.
    document.deckLayout = fresh.deckLayout
    createSlidesShapes(editor, document)
    console.log(`[Reload] Slide layout refreshed (${previousCount} \u2192 ${fresh.pages.length}); reconciled slide shapes`)
  } catch (e) {
    // A failed reconcile must not stop the content swap below: updated slides
    // beat no update at all.
    console.warn('[Reload] slide-count reconcile failed:', (e as Error).message)
  }
}

/**
 * A page's shape id names its document only when the project has more than one,
 * so adding a second document or removing it renames every page. What each page
 * shows goes with it, and it stays on screen until its new text is fetched.
 */
export function keepShownPages(before: SvgDocument['pages'], after: SvgDocument['pages']) {
  const key = (page: SvgDocument['pages'][number]) => `${page.targetName}\0${page.pageInTarget}`
  const shown = new Map(before.map(page => [key(page), page]))
  for (const page of after) {
    const old = shown.get(key(page))
    if (!old || old.shapeId === page.shapeId) continue
    const svgText = getSvgText(old.shapeId)
    if (!svgText) continue
    const viewBox = svgViewBoxStore.get(old.shapeId)
    if (viewBox) svgViewBoxStore.set(page.shapeId, viewBox)
    page.textData = old.textData
    for (const [key, entry] of [...anchorIndex]) {
      if (entry.pageShapeId !== old.shapeId) continue
      anchorIndex.delete(key)
      anchorIndex.set(anchorKey(page.shapeId, key.slice(key.indexOf('#') + 1)), { ...entry, pageShapeId: page.shapeId })
    }
    setSvgText(page.shapeId, svgText)
  }
}

export async function reloadPages(
  editor: Editor,
  document: SvgDocument,
  pageNumbers: number[] | null, // null = all pages
  telemetry?: DeckReloadTrigger,
  beforeHtmlReplacement?: () => boolean | void,
  requestHtmlReload?: (shapeId: string, url: string, sourceUrl: string) => void,
): Promise<ReloadResult> {
  // A deck's pages are iframes too, so it reloads the same way: swap each
  // shape's URL and let the iframe re-fetch. document-formats.mjs keeps `slides`
  // out of HTML_PAGE_FORMATS deliberately — that set also answers "does this
  // have synctex" and "is the source line-addressed", and a deck answers no to
  // both — so the routing says `slides` here rather than widening the set.
  //
  // The reason given there for slides taking "its own reload path" is that a
  // deck is addressed by slide coordinates. That is true of the shapes and not
  // of the reloader: htmlPageReloadUrl parses the query and only SETS
  // _tldaReload, so _tldaH and _tldaV survive untouched. Its own path had become
  // window.location.reload(), which is what this replaces. The deck updates
  // without a page refresh, just as when editing tex.
  if (document.format === 'slides') {
    // A rebuild can change the number of slides, and the iframe reloader cannot
    // help with that: it walks the shapes that already exist and swaps their
    // URLs, so a deck that grew would show its old slides updated and never
    // produce the new one. The old window.location.reload() got this right by
    // accident — it rebuilt every shape from fresh page-info — so replacing it
    // without this would have traded a working case for a broken one.
    //
    // Growing is what this serves. Being off the end after a shrink needs
    // nothing: createSlidesShapes drops the stale shapes, the camera stays
    // where it is, and the reader steps back. No clamping and no hint.
    //
    // Same shape as the count refresh the SVG path does below, and for the same
    // reason.
    const previousCount = document.pages.length
    recordMarkSlides(editor)
    const skippedDeckClusters = await captureDeckClusterAnchorPositions(editor, document)
    await reconcileSlideLayout(editor, document, beforeHtmlReplacement)
    if (beforeHtmlReplacement?.() === false) return { failedPages: [] }
    if (!requestHtmlReload) throw new Error('No local HTML reload handler is mounted')
    const result = await reloadHtmlPages(editor, document, requestHtmlReload, beforeHtmlReplacement, skippedDeckClusters)
    if (telemetry) {
      try {
        const puts = result.puts ?? []
        emitDeckReloadTelemetry({
          trigger: telemetry,
          previousCount,
          freshCount: document.pages.length,
          puts,
          refreshed: result.refreshed ?? 0,
          rendered: puts.map(p =>
            readRenderedDeckIdentity(findIframeByToken(p.token), p.shapeId),
          ),
          tPuts: result.tPuts ?? null,
          tSettled: deckReloadNowMs(),
          wallSettled: deckReloadWallMs(),
          outcome: (result.refreshed ?? 0) === 0 ? 'no-shapes' : 'ok',
          error: null,
        })
      } catch {
        // Telemetry must never throw into reload code.
      }
    }
    return result
  }
  if (HTML_PAGE_FORMATS.has(document.format || '')) {
    const gen = (htmlLayoutGeneration.get(editor) ?? 0) + 1
    htmlLayoutGeneration.set(editor, gen)
    recordMarkSlides(editor)
    const skippedDeckClusters = await captureDeckClusterAnchorPositions(editor, document)
    const reconciled = await reconcileHtmlPageLayout(editor, document, gen)
    // The page's Lean is listed by itself: a build can add a claim, or take one out.
    void refreshSvgProjectParts(editor, document)
    if (editor.isDisposed || htmlLayoutGeneration.get(editor) !== gen) return { failedPages: [] }
    if (beforeHtmlReplacement?.() === false) return { failedPages: [] }
    if (!requestHtmlReload) throw new Error('No local HTML reload handler is mounted')
    const result = await reloadHtmlPages(editor, document, requestHtmlReload, beforeHtmlReplacement, skippedDeckClusters)
    return reconciled ? { ...result, layoutChanged: true } : result
  }

  // Markdown parts attached to this project — independent of whatever this
  // document's own reload does below (own try/catch, never blocks it).
  void refreshSvgProjectParts(editor, document)

  // Hot-reload is LaTeX-specific (re-fetch SVGs after rebuild)
  if (document.format === 'png') return { failedPages: [] }

  const isCurrent = svgLoadGuard(editor, 'reload')
  const buildHash = currentBuiltHash(editor)

  // On a full reload the page COUNT may have changed — e.g. the author added an
  // \input section and the doc grew. reloadPages was handed the layout captured
  // at mount; without refreshing it, shapes for the new pages are never created
  // and the viewer wedges on the stale layout (showing the last old page on
  // repeat). Re-fetch the count and, if it changed, rebuild the layout and
  // reconcile the page shapes (create new, drop removed) before fetching SVGs.
  //
  // This used to also test `format !== 'slides'`. A deck now returns above, at
  // the iframe reloader, so that test could never be false and is gone rather
  // than left as decoration.
  if (pageNumbers === null) {
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(document.name)}`)
      if (res.ok) {
        const cfg = await res.json()
        if (!isCurrent()) return { failedPages: [] }
        const newCount: number = cfg.pages ?? document.pages.length
        if (newCount > 0) setBuiltPageCount(newCount)
        if (newCount > 0 && newCount !== document.pages.length) {
          const docBasePath = document.basePath || `${import.meta.env.BASE_URL || '/'}docs/${document.name}/`
          const targets = cfg.targets?.map((t: any) => ({
            name: t.texBase,
            title: String(t.texBase).replace(/_/g, ' '),
            pages: t.pages,
            basePath: docBasePath,
          }))
          const fresh = createSvgDocumentLayout(document.name, docBasePath, targets)
          // Mutate the live layout object in place so every reader — this reload,
          // remapAnnotations below, and future reloads — sees the new page set.
          keepShownPages(document.pages, fresh.pages)
          document.pages.length = 0
          document.pages.push(...fresh.pages)
          document.targets = fresh.targets
          createSvgShapes(editor, document)
          // Keep the synctex/anchoring snapshot in step with the new page set.
          setCurrentDocumentInfo({
            name: document.name,
            formerNames: document.formerNames,
            format: document.format,
            pages: document.pages.map(p => ({
              bounds: { x: p.bounds.x, y: p.bounds.y, width: p.bounds.width, height: p.bounds.height },
              width: p.width,
              height: p.height,
              ...(p.pdfWidth !== undefined ? { pdfWidth: p.pdfWidth } : {}),
              ...(p.pdfHeight !== undefined ? { pdfHeight: p.pdfHeight } : {}),
              ...(p.viewBoxOffset !== undefined ? { viewBoxOffset: p.viewBoxOffset } : {}),
            })),
            deckLayout: document.deckLayout,
            slideInfo: document.slideInfo,
          })
          console.log(`[Reload] Page count changed (→ ${newCount}); rebuilt layout and reconciled page shapes`)
        }
      }
    } catch (e) {
      console.warn('[Reload] page-count refresh failed:', (e as Error).message)
    }
  }

  const basePath = document.basePath || `${import.meta.env.BASE_URL || '/'}docs/${document.name}/`
  const pages = document.pages
  let indices: number[]
  if (pageNumbers) {
    indices = pageNumbers.map(n => n - 1).filter(i => i >= 0 && i < pages.length)
  } else {
    // Full reload — only fetch pages in/near the viewport
    const vp = editor.getViewportScreenBounds()
    const cam = editor.getCamera()
    const viewTop = -cam.y
    const viewBottom = viewTop + vp.h / cam.z
    const bufferH = pages[0]?.bounds.height ?? 1035
    indices = []
    for (let i = 0; i < pages.length; i++) {
      const b = pages[i].bounds
      if (b.y + b.height > viewTop - bufferH * 2 && b.y < viewBottom + bufferH * 2) {
        indices.push(i)
      }
    }
  }

  // With no page near the view there is nothing to fetch, but marks still move.
  if (indices.length === 0 && pageNumbers) return { failedPages: [] }

  console.log(`[Reload] Fetching ${indices.length} page(s): ${indices.map(i => i + 1).join(', ')}`)

  const pagesAreIn = ribbonPagesReload()
  const timestamp = Date.now()

  // Fetch SVGs in parallel with cache-bust
  const results = await Promise.all(
    indices.map(async (i) => {
      const page = pages[i]
      const storedUrl = getPageUrl(i)
      const pageBasePath = page.targetBasePath || basePath
      const pageNum = page.pageInTarget || (i + 1)
      const url = storedUrl ? `${storedUrl}?t=${timestamp}` : `${pageBasePath}page-${pageNum}.svg?t=${timestamp}`
      try {
        const resp = await fetch(url)
        if (!resp.ok) {
          console.warn(`[Reload] Failed to fetch page ${i + 1}: ${resp.status}`)
          return null
        }
        return { index: i, svgText: await resp.text() }
      } catch (e) {
        console.warn(`[Reload] Error fetching page ${i + 1}:`, e)
        return null
      }
    })
  )

  // Superseded by a newer reload — discard these results
  if (!isCurrent()) {
    console.log('[Reload] Superseded by newer reload, discarding')
    pagesAreIn()
    return { failedPages: [] }
  }

  // Track which pages failed to fetch
  const failedPages: number[] = []
  for (let i = 0; i < results.length; i++) {
    if (!results[i]) failedPages.push(indices[i] + 1)
  }

  // Save old SVG text + text data before overwriting (for change detection)
  const oldSvgTextMap = new Map<number, string | undefined>()
  const oldTextDataMap = new Map<number, PageTextData | null | undefined>()
  for (const result of results) {
    if (!result) continue
    oldSvgTextMap.set(result.index, getSvgText(pages[result.index].shapeId))
    oldTextDataMap.set(result.index, pages[result.index].textData)
  }

  // Capture pre-rebuild text into snapshot store (pages[].textData is still the old text)
  captureSnapshot(pages, Date.now())

  // Process and hot-swap each fetched page
  for (const result of results) {
    if (!result) continue
    const { index, svgText } = result
    const page = pages[index]

    // Identical bytes still prove that this page was fetched for the current
    // sentinel build. Advance its render hash before skipping the text swap.
    const oldSvg = getSvgText(page.shapeId)
    if (oldSvg === svgText) {
      if (buildHash) setPageRenderHash(page.shapeId, buildHash)
      continue
    }

    // Rebuild anchor index and viewBox for this page
    const parser = new DOMParser()
    const svgDoc = parser.parseFromString(svgText, 'image/svg+xml')
    const textData = await extractTextFromSvgAsync(svgDoc)
    if (!isCurrent()) { pagesAreIn(); return { failedPages: [] } }
    const svgEl = svgDoc.querySelector('svg')
    if (svgEl) {
      const vb = svgEl.getAttribute('viewBox')
      if (vb) {
        const parts = vb.split(/\s+/).map(Number)
        if (parts.length === 4) {
          svgViewBoxStore.set(page.shapeId, { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] })
        }
      }
    }
    const views = svgDoc.querySelectorAll('view')
    for (const view of views) {
      const id = view.getAttribute('id')
      if (id) {
        anchorIndex.set(anchorKey(page.shapeId, id), {
          pageShapeId: page.shapeId,
          viewBox: view.getAttribute('viewBox') || undefined,
        })
      }
    }

    // For image shapes (PNG format), update the asset directly
    const shape = editor.getShape(page.shapeId)
    if (shape && shape.type === 'image') {
      const dataUrl = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svgText)))
      const asset = editor.getAsset(page.assetId)
      if (asset && asset.type === 'image') {
        editor.updateAssets([{
          ...asset,
          props: { ...asset.props, src: dataUrl },
        }])
        console.log(`[Reload] Updated asset for page ${index + 1}`)
      }
    }

    // Re-extract text for selection overlay
    page.textData = textData

    // Detect changed text regions by diffing old vs new.
    // Skip if the raw SVG content is identical (stale reload signal, no actual rebuild).
    const oldSvgText = oldSvgTextMap.get(index)
    const oldTextData = oldTextDataMap.get(index)
    const svgContentChanged = oldSvgText !== undefined && oldSvgText !== svgText
    if (svgContentChanged && oldTextData && page.textData) {
      const regions = diffTextLines(oldTextData, page.textData)
      setChangeHighlights(page.shapeId, regions)
      if (regions.length > 0) {
        console.log(`[Reload] Page ${index + 1}: ${regions.length} changed region(s)`)
        // Auto-dismiss after 3s — don't make the user stare at blue
        setTimeout(() => dismissAllChanges(), 3000)
      }
    }

    // Update reactive SVG text store — triggers component re-render
    ribbonPageChanges(index, oldSvg, svgText)
    setSvgText(page.shapeId, svgText)
    if (buildHash) setPageRenderHash(page.shapeId, buildHash)
    console.log(`[Reload] Updated svg-page for page ${index + 1}`)
  }
  pagesAreIn()

  // After a full reload, remap annotations and ribbon shapes
  let remapResult: { failed: number; total: number } | undefined
  if (!pageNumbers) {
    remapResult = await remapAnnotations(editor, document)
    await remapHighlights(editor, document)
    await initRibbon(editor, document.name, document.pages)
    await refreshRibbon(editor, document.name, document.pages)
  }

  console.log(`[Reload] Done — ${indices.length} page(s) updated`)
  return { failedPages, remapResult }
}

/**
 * Parse hyperref anchor ID into a display label.
 * e.g. "equation.2.28" → { type: "equation", displayLabel: "Eq. (2.28)" }
 */
export function anchorIdToLabel(anchorId: string): { type: string; displayLabel: string } {
  const dotIdx = anchorId.indexOf('.')
  if (dotIdx < 0) return { type: anchorId, displayLabel: anchorId }

  const rawType = anchorId.substring(0, dotIdx).toLowerCase()
  const number = anchorId.substring(dotIdx + 1)

  const typeMap: Record<string, string> = {
    equation: 'Eq.',
    theorem: 'Theorem',
    lemma: 'Lemma',
    proposition: 'Proposition',
    corollary: 'Corollary',
    definition: 'Definition',
    remark: 'Remark',
    example: 'Example',
    section: '§',
    subsection: '§',
    subsubsection: '§',
    appendix: 'Appendix',
    figure: 'Figure',
    table: 'Table',
    footnote: 'Footnote',
    hfootnote: 'Footnote',
    item: 'Item',
  }

  const displayType = typeMap[rawType] || (rawType.charAt(0).toUpperCase() + rawType.slice(1))

  if (rawType === 'equation') {
    return { type: 'equation', displayLabel: `${displayType} (${number})` }
  }
  return { type: rawType, displayLabel: `${displayType} ${number}` }
}

/**
 * Create the document's page shapes and sweep shapes the document no longer
 * owns. Every create*Shapes is idempotent -- existing shapes update in place
 * and only non-expected owned shapes are deleted -- so this is safe to run
 * again after sync hydration lands shapes that were not in the store at
 * mount. That second run is not a courtesy: onMount fires before
 * @tldraw/sync delivers the room snapshot, so the mount-time sweep runs
 * against an empty store and every stale shape hydrates afterwards, unswept.
 * Measured on qtm285-book 2026-09-24: 174 per-slide shapes alive with zero
 * tombstones after repeated fresh-tab loads, while the one-doc page beside
 * them carried the new URL -- the sweep ran and saw nothing.
 */
export function syncDocumentShapes(editor: Editor, document: SvgDocument): boolean {
  // Create page shapes if they don't already exist (from Yjs sync)
  if (HTML_PAGE_FORMATS.has(document.format || '')) {
    return createHtmlShapes(editor, document)
  } else if (document.format === 'slides') {
    return createSlidesShapes(editor, document)
  } else if (document.format === 'png') {
    return createImageShapes(editor, document)
  } else {
    return createSvgShapes(editor, document)
  }
}

export function setupSvgEditor(editor: Editor, document: SvgDocument): {
  shapeIdSet: Set<TLShapeId>
  shapeIds: TLShapeId[]
  restoreCamera: (camera: Pick<TLCamera, 'x' | 'y' | 'z'>) => void
  updateBounds: (bounds: any) => void
  ensurePagesAtBottom: () => void
  refreshPageShapes: () => void
} {
  syncDocumentShapes(editor, document)

  // Correspondences between the paper and its Lean (leanLinks.ts), once per editor.
  if (!leanLinksInstalled.has(editor)) {
    leanLinksInstalled.add(editor)
    installLeanLinks(editor, file => readProjectSource(document.name, file))
    // Your highlighter judgments, shown in the Paper ⇄ Lean column (leanJudgments.ts).
    installLeanJudgments(editor)
  }

  // Markdown parts (scratch/notes) attached to this project, if any. It
  // decides for itself which formats have parts to read.
  void refreshSvgProjectParts(editor, document)

  const shapeIds = document.pages.map((page) => page.shapeId)
  const shapeIdSet = new Set(shapeIds)

  // Don't let the user unlock the pages
  editor.sideEffects.registerBeforeChangeHandler('shape', (prev, next) => {
    if (!shapeIdSet.has(next.id)) return next
    if (next.isLocked) return next
    return { ...prev, isLocked: true }
  })

  // Clean up global maps when html-page shapes are deleted
  editor.store.listen(({ changes }) => {
    for (const shape of Object.values(changes.removed) as any[]) {
      if (shape?.typeName === 'shape' && shape?.type === 'html-page') {
        cleanupHtmlShapeData(shape.id)
      }
    }
  }, { scope: 'document' })

  // Initialize the single ribbon shape + eraser support
  const ribbonEnabled = document.format !== 'png' && document.format !== 'html' &&
      document.format !== 'slides' && document.format !== 'markdown'
  if (ribbonEnabled) {
    void initRibbon(editor, document.name, document.pages)
    setupRibbon(editor, document.name, document.pages)
  }

  // Make sure the shapes are below any of the other shapes
  function makeSureShapesAreAtBottom() {
    const shapes = [...shapeIdSet]
      .map((id) => editor.getShape(id))
      .filter((s): s is TLShape => s !== undefined)
      .sort(sortByIndex)
    if (shapes.length === 0) return

    const pageId = editor.getCurrentPageId()
    const siblings = editor.getSortedChildIdsForParent(pageId)
    const currentBottomShapes = siblings
      .slice(0, shapes.length)
      .map((id) => editor.getShape(id)!)

    if (currentBottomShapes.every((shape, i) => shape?.id === shapes[i]?.id)) return

    const otherSiblings = siblings.filter((id) => !shapeIdSet.has(id))
    if (otherSiblings.length === 0) return

    const bottomSibling = otherSiblings[0]
    const bottomShape = editor.getShape(bottomSibling)
    if (!bottomShape) return

    const lowestIndex = bottomShape.index
    const indexes = getIndicesBetween(undefined, lowestIndex, shapes.length)

    editor.updateShapes(
      shapes.map((shape, i) => ({
        id: shape.id,
        type: shape.type,
        isLocked: true,
        index: indexes[i],
      }))
    )
  }

  makeSureShapesAreAtBottom()
  placePendingNotes(editor)
  // Only re-sort when a NEW shape is created (and only if it's not one of our page shapes).
  // Skip the change handler entirely — page shapes are locked and can't move, so z-order
  // only needs fixing when new user shapes (notes, drawings) appear.
  editor.sideEffects.registerAfterCreateHandler('shape', (shape, source) => {
    if (!shapeIdSet.has(shape.id)) {
      makeSureShapesAreAtBottom()
      // An agent's note on a rendered page arrives beside it carrying its line;
      // only this browser knows where the line is drawn.
      if ((shape.type as string) === 'math-note' && (shape.meta as any)?.placeOnAnchor) {
        void placeNoteOnAnchor(editor, shape.id)
      } else if (VERTICAL_ANCHORED_TYPES.has(shape.type) && shape.meta?.sourceAnchor && shape.meta.anchorCanvasY === undefined && !shape.meta.placeOnAnchor) {
        void recordLine(editor, document, shape.id)
      }
      // Stamp creation time + authorId (if not already set by server/MCP).
      // In viewer mode, also stamp draft:true — shapes sync normally but are
      // hidden from presenter until published. (The old remove+mergeRemoteChanges
      // approach fought @tldraw/sync's rebase protocol and shapes disappeared.)
      if (source === 'user' && !shape.meta?.createdAt) {
        if (READER_MARK_TYPES.has(shape.type)) savePerson()
        const isViewerDraft = isDraftMode()
        editor.store.update(shape.id, (s: any) => ({
          ...s,
          meta: {
            ...s.meta,
            createdAt: Date.now(),
            authorId: getViewerId(),
            ...(isViewerDraft ? { draft: true } : {}),
          },
        }))
        if (isViewerDraft) addDraft(shape.id as any)
      }
      // Local comparisons arrive as 'user' changes too. They already have
      // page geometry and should never open a handwritten highlight's card.
      if (shape.type === 'highlight' && shape.meta?.diffTrigger) return
      // Tag newly created marks with card/slide/source metadata and cluster
      // margin marks (never clusters highlights or on-text ink).
      void anchorShape(editor, shape)
      if (shape.type === 'draw' && source === 'user') {
        const tie = () => {
          if (editor.isDisposed) return
          const drawn = editor.getShape(shape.id)
          if (drawn?.type !== 'draw') return
          if (!drawn.props.isComplete && editor.root.getPath().includes('.drawing')) setTimeout(tie, 100)
          else void tiePenLine(editor, shape.id, document)
        }
        setTimeout(tie, 300)
      }
      // Magic highlighter: snap highlight strokes to text
      // Shape is created on pointer-down with no segments. Wait for the stroke
      // to complete (user lifts pen), then snap. We detect completion by watching
      // for the editing shape to clear (user finishes the stroke).
      if (shape.type === 'highlight' && source === 'user') {
        const freshStroke = editor.inputs.getIsPointing() && editor.getCurrentToolId() === 'highlight'
          && !isInRibbonZone(editor, shape.id)
        if (freshStroke) {
          beginHighlightCard(editor, shape.id, mark => showSourceContextCardForShape(editor, mark, true),
            !!visibleReviewEditor(document.name))
        }
        const processShape = () => {
          if (editor.isDisposed) return
          const s = editor.getShape(shape.id as any)
          if (!s) { log.warn('outline-hl', 'processShape: shape gone'); return }
          // A long stroke can outlast a timer. Only match the completed
          // geometry, even if another stroke is already under way.
          if (s.type === 'highlight' && !s.props.isComplete && editor.root.getPath().includes('.drawing')) {
            setTimeout(processShape, 100)
            return
          }
          const bounds = editor.getShapePageBounds(shape.id as any)
          log.info('outline-hl', 'processShape', { color: (s.props as any)?.color, w: bounds?.width, h: bounds?.height })
          if (!bounds || (bounds.width < 5 && bounds.height < 10)) {
            log.warn('outline-hl', 'processShape: too small', { w: bounds?.width, h: bounds?.height })
            highlightSnapped(shape.id)
            return
          }
          // Ribbon zone: highlight drawn in left margin → update understanding lines
          if (isInRibbonZone(editor, shape.id as any)) {
            cancelHighlightVoice(shape.id)
            void processRibbonHighlight(editor, shape.id as any)
            return
          }
          const snapped = snapHighlighterToText(editor, shape.id, document.name, document.targets)
          // HTML/markdown pages have no SyncTeX data; snap to rendered text
          // instead. Each snap is a no-op on the other's page kind.
          snapHtmlHighlightToText(editor, shape.id, document.name)
          // A spoken card waits for this to know whether the stroke
          // continues its passage, even when neither snap matched text.
          void snapped.finally(() => {
            highlightSnapped(shape.id)
            if (!editor.isDisposed) linkHighlight(shape.id, freshStroke)
          })
          // Black is cut: the source behind the stroke goes into the editor's
          // yank register (highlightYank.ts). Other colors are untouched.
          void yankHighlightSource(editor, shape.id)
          processHighlightFeedback(editor, shape.id, document.name)
        }

        setTimeout(processShape, 300)
      }
    }
  })

  function linkHighlight(id: TLShapeId, freshStroke = false) {
    const mark = editor.getShape(id)
    if (mark?.type !== 'highlight' || mark.meta.draft || mark.meta.diffTrigger || mark.meta.onEmbedded || mark.meta.sourceDetached) return
    const location = reviewLocation(Array.isArray(mark.meta.sourceLines) ? mark.meta.sourceLines : [])
    if (freshStroke) visibleReviewEditor(document.name)?.follow?.(id, location)
    if (getCameraLinked() && Array.isArray(mark.meta.sourceLines)) {
      writeSignal('signal:review-highlight', { id, location, viewerId: getViewerId() })
    }
  }

  // A user can move or resize a finished stroke. Only resolve the final
  // geometry, never the intermediate drag frames or a rebuild's reflow.
  let movingMark: TLShapeId | undefined
  const movingLines = new Set<TLShapeId>()
  editor.sideEffects.registerAfterChangeHandler('shape', (before, after, source) => {
    if (source === 'user' && after.type === 'draw' && editor.inputs.getIsPointing() && editor.getCurrentToolId() === 'select' &&
        (before.x !== after.x || before.y !== after.y || before.rotation !== after.rotation || before.props !== after.props)) movingLines.add(after.id)
    if (source !== 'user' || before.type !== 'highlight' || after.type !== 'highlight' ||
        !editor.inputs.getIsPointing() || editor.getCurrentToolId() !== 'select' ||
        !after.meta.sourceLines || after.meta.diffTrigger || after.meta.onEmbedded) return
    if (before.x !== after.x || before.y !== after.y || before.props.scaleX !== after.props.scaleX ||
        before.props.scaleY !== after.props.scaleY || before.rotation !== after.rotation) movingMark = after.id
  })
  editor.on('event', event => {
    if (event.type !== 'pointer' || event.name !== 'pointer_up') return
    for (const id of movingLines) void tiePenLine(editor, id, document)
    movingLines.clear()
    if (!movingMark) return
    const id = movingMark
    movingMark = undefined
    const moved = editor.getShape(id)
    if (moved?.type !== 'highlight') return
    const snapped = snapHighlighterToText(editor, id, document.name, document.targets)
    snapHtmlHighlightToText(editor, id, document.name)
    void snapped.then(() => {
      if (editor.isDisposed) return
      const mark = editor.getShape(id)
      if (mark?.type !== 'highlight' || mark.x !== moved.x || mark.y !== moved.y ||
          mark.rotation !== moved.rotation || mark.props.scaleX !== moved.props.scaleX ||
          mark.props.scaleY !== moved.props.scaleY) return
      if (mark.meta.sourceLines === moved.meta.sourceLines) {
        // A move onto whitespace cannot keep pointing at the previous passage.
        editor.updateShape({ id, type: 'highlight', meta: { sourceDetached: true } })
      } else {
        linkHighlight(id)
      }
    })
  })

  // Re-saturate addressed highlights on tap/click.
  // When a highlight has meta.addressed = true, clicking it re-activates it
  // (sets addressed = false, restores opacity) so the agent retries.
  editor.on('event', (event) => {
    if (event.name !== 'pointer_up' || event.type !== 'pointer') return
    const selectedIds = editor.getSelectedShapeIds()
    if (selectedIds.length !== 1) return
    const shape = editor.getShape(selectedIds[0])
    if (!shape || shape.type !== 'highlight') return
    if (!shape.meta?.addressed) return
    // Re-saturate: clear addressed flag and restore opacity
    editor.store.update(shape.id, (s: any) => ({
      ...s,
      opacity: 1,
      meta: { ...s.meta, addressed: false },
    }))
  })

  // Drag-to-merge is handled by onTranslateEnd in MathNoteShapeUtil
  // (fires only on drop, not mid-drag)

  // Constrain the camera to the bounds of the pages. A 0-page document
  // (wiped/unbuilt output) has no first page: fall back to a default
  // page-sized box so mount completes instead of throwing on pages[0].
  let targetBounds = initialCameraBounds(document.pages)

  const isSlides = document.format === 'slides'
  const isHtml = HTML_PAGE_FORMATS.has(document.format || '')

  function pageCameraConstraints(bounds: Box) {
    return {
      bounds,
      padding: { x: isSlides ? 16 : isHtml && isPhoneViewport() ? 0 : 100, y: isSlides ? 16 : 50 },
      origin: { x: isSlides ? 0 : 0.5, y: 0 },
      initialZoom: isSlides ? 'default' as const : 'fit-x-100' as const,
      baseZoom: 'default' as const,
      behavior: 'free' as const,
    }
  }

  function fitPhoneHtmlPage(bounds: Box) {
    const { w: width } = editor.getViewportScreenBounds()
    // A very wide page still needs a reading zoom that mounts its frame.
    const z = Math.max(SPATIAL_MAP_ZOOM + 0.01, Math.min(1, width / bounds.w))
    editor.setCamera({ x: width / (2 * z) - bounds.center.x, y: 50 / z - bounds.y, z })
  }

  function restoreCamera(camera: Pick<TLCamera, 'x' | 'y' | 'z'>) {
    const firstPage = document.pages[0]
    if (isHtml && firstPage && isPhoneViewport() && PAGES_FROM !== 'files'
      && camera.z > 0 && camera.z <= SPATIAL_MAP_ZOOM && editor.getCurrentPageShapeIds().has(firstPage.shapeId)) {
      const { w: width } = editor.getViewportScreenBounds()
      const bounds = initialCameraBounds(document.pages)
      const oldZoom = (width - 200) / bounds.w
      // A reload can restore the old automatic fit. Recognize its exact
      // margins so deliberately zoomed or scrolled views keep their place.
      if (Math.abs(camera.z - oldZoom) < 0.00001
        && Math.abs((camera.x + bounds.x) * camera.z - 100) < 0.5
        && Math.abs((camera.y + bounds.y) * camera.z - 50) < 0.5) {
        fitPhoneHtmlPage(liveCameraBounds([firstPage], id => editor.getShape(id)))
        return
      }
    }
    editor.setCamera(camera)
  }

  function applyCameraBounds() {
    if (isSlides) {
      // Spatial slides: free camera within canvas bounds, initial zoom fits first slide
      editor.setCameraOptions({
        constraints: {
          bounds: targetBounds,
          padding: { x: 16, y: 16 },
          origin: { x: 0, y: 0 },
          initialZoom: 'default',
          baseZoom: 'default',
          behavior: 'free',
        },
      })
      // Center camera on the first slide, framed exactly as the navigator
      // frames every slide: the whole slide plus its parent-drawn frame,
      // fitted and centered, so first paint and post-mount agree.
      //
      // "First slide" is no longer the first PAGE. A deck is one page shape
      // carrying the whole strip -- one document, one webR session -- so its
      // width is every column, and using it here fits the strip instead of a
      // slide. Measured: z came out 0.027 against SPATIAL_MAP_ZOOM 0.28, so
      // every slide rendered as a map placeholder and the deck looked empty.
      // deckLayout carries the slide's own box, which is what this always meant.
      const first = document.pages[0]
      const firstSlide = document.deckLayout?.rects?.[0]
      const slideWidth = firstSlide?.width ?? first?.width
      const slideHeight = firstSlide?.height ?? first?.height
      if (first && slideWidth) {
        const vp = editor.getViewportScreenBounds()
        if (!firstSlide || !slideHeight) {
          // No slide boxes, no frame: the previous behavior exactly —
          // width-only fit, top-aligned.
          const z = Math.min(1, vp.width / slideWidth)
          editor.setCamera({
            x: -(first.bounds.x) + (vp.width / z - slideWidth) / 2,
            y: -(first.bounds.y),
            z,
          })
        } else {
          // The same framed fit the navigator uses (SlidesNavigator
          // navigateToSlide): width AND height, centered, with room for the
          // parent-drawn frame. Width-only fitting clips the slide
          // vertically on first paint — 1290x1000 in 1200x838 loses its
          // bottom until the navigator re-frames.
          const z = Math.min(
            1,
            vp.width / (slideWidth + DECK_FRAME_OUTSET * 2),
            vp.height / (slideHeight + DECK_FRAME_OUTSET * 2),
          )
          editor.setCamera({
            x: -(first.bounds.x + firstSlide.x) + (vp.width / z - slideWidth) / 2,
            y: -(first.bounds.y + firstSlide.y) + (vp.height / z - slideHeight) / 2,
            z,
          })
        }
      }
    } else {
      // A document whose chapters sit on separate TLDraw pages spreads them side
      // by side, so fitting the width of all of them frames the first chapter at
      // a hundredth of its size. On a copy whose pages are files, nothing else
      // positions the first view (no book collection, no saved camera), so it
      // fits the first page's own width; the constraints then widen to the whole
      // document without moving the camera. Other modes are unchanged.
      const firstPage = document.pages[0]
      if (isHtml && firstPage && isPhoneViewport()) {
        editor.setCameraOptions({ constraints: pageCameraConstraints(targetBounds) })
        fitPhoneHtmlPage(liveCameraBounds([firstPage], id => editor.getShape(id)))
        return
      }
      const spreadAcrossPages = PAGES_FROM === 'files'
        && new Set(document.pages.map(page => page.tldrawPageId)).size > 1
      editor.setCameraOptions({ constraints: pageCameraConstraints(spreadAcrossPages && firstPage ? firstPage.bounds : targetBounds) })
      editor.setCamera(editor.getCamera(), { reset: true })
      if (spreadAcrossPages) {
        const camera = editor.getCamera()
        editor.setCameraOptions({ constraints: pageCameraConstraints(targetBounds) })
        editor.setCamera({ x: camera.x, y: camera.y, z: camera.z })
      }
    }
  }

  // Constraints only — never move the camera. Used by the viewport-size signal
  // and by the post-merge page refresh, both of which must not jump the reader.
  function applyPageConstraints() {
    editor.setCameraOptions({ constraints: pageCameraConstraints(targetBounds) })
  }

  let isMobile = editor.getViewportScreenBounds().width < 840

  react('update camera', () => {
    const isMobileNow = editor.getViewportScreenBounds().width < 840
    if (isMobileNow === isMobile) return
    isMobile = isMobileNow
    // Update constraints only — don't reset camera position (that would jump the user)
    applyPageConstraints()
  })

  // The zoom-out floor belongs to the spatial world, not to reading: the Map has
  // to frame a world whose documents sit WORLD_GAP apart. Extending the ladder
  // downward leaves every original adjacent pair intact, so zoomIn and zoomOut
  // select the same steps as before at any zoom above the extension. Every later
  // setCameraOptions call here merges over this one, so the constraints updates
  // below preserve it.
  const { zoomSteps } = editor.getCameraOptions()
  const spatialFloorTop = SPATIAL_MAP_ZOOM_STEPS[SPATIAL_MAP_ZOOM_STEPS.length - 1]
  editor.setCameraOptions({
    zoomSteps: [...SPATIAL_MAP_ZOOM_STEPS, ...zoomSteps.filter(z => z > spatialFloorTop)],
  })

  applyCameraBounds()

  const result = {
    shapeIdSet,
    shapeIds,
    restoreCamera,
    updateBounds: (newBounds: any) => {
      const prevW = targetBounds.w
      const cam = editor.getCamera()
      targetBounds = newBounds
      applyPageConstraints()
      if (newBounds.w > prevW * 1.2 && !isSlides) {
        if (isHtml && isPhoneViewport()) fitPhoneHtmlPage(targetBounds)
        else editor.setCamera(cam, { reset: true })
      } else {
        editor.setCamera({ x: cam.x, y: cam.y, z: cam.z })
      }
    },
    ensurePagesAtBottom: makeSureShapesAreAtBottom,
    refreshPageShapes: () => {
      // After a manifest rebuild changes the page set, the id set captured here
      // and the camera bounds computed from the old pages describe the old set.
      // The Set and the array are refilled in place because the handlers that
      // close over them (lock enforcement, bottom-sort, after-create) must see
      // the new pages; the constraints are then recomputed without moving the
      // camera, and the z-order is re-asserted.
      shapeIdSet.clear()
      shapeIds.length = 0
      for (const page of document.pages) {
        shapeIdSet.add(page.shapeId)
        shapeIds.push(page.shapeId)
      }
      targetBounds = liveCameraBounds(document.pages, id => editor.getShape(id))
      applyPageConstraints()
      makeSureShapesAreAtBottom()
    },
  }

  // --- Dynamic visibility CSS engine ---
  // Targets foreign annotation shapes by [data-shape-id] — no store mutations, purely local.
  {
    const styleEl = window.document.createElement('style')
    window.document.head.appendChild(styleEl)

    function rebuildVisibilityCSS() {
      const visMode = getVisibilityMode()
      const allShapes = editor.getCurrentPageShapes()
      const localViewerId = getViewerId()

      // Own draft shapes: visible but dimmed so viewer knows they're unpublished
      const ownDraftSelectors = allShapes
        .filter(s => isDraft(s.id))
        .map(s => `[data-shape-id="${s.id}"]`)

      // Foreign draft shapes: always hidden regardless of visibility mode.
      // Shapes synced from server with meta.draft:true that belong to another viewer.
      const foreignDraftSelectors = allShapes
        .filter(s => !shapeIdSet.has(s.id))
        .filter(s => (s.meta as any)?.draft === true)
        .filter(s => (s.meta as any)?.authorId !== localViewerId)
        .filter(s => !isDraft(s.id))
        .map(s => `[data-shape-id="${s.id}"]`)

      let css = ''

      if (ownDraftSelectors.length > 0) {
        const hovering = getDraftHovering()
        css += `${ownDraftSelectors.join(',\n')} {
          opacity: ${hovering ? '1' : '0.6'} !important;
          filter: ${hovering ? 'none' : 'saturate(0.35)'} !important;
          transition: opacity 0.15s, filter 0.15s;
        }\n`
      }

      if (foreignDraftSelectors.length > 0) {
        css += `${foreignDraftSelectors.join(',\n')} {
          opacity: 0 !important;
          pointer-events: none !important;
        }\n`
      }

      if (visMode !== 'visible') {
        const opacity = visMode === 'faint' ? '0.07' : '0'
        const foreignSelectors = allShapes
          .filter(s => !shapeIdSet.has(s.id))
          .filter(s => (s.meta as any)?.authorId !== localViewerId)
          .filter(s => !isDraft(s.id))
          .filter(s => (s.meta as any)?.draft !== true)
          .map(s => `[data-shape-id="${s.id}"]`)

        if (foreignSelectors.length > 0) {
          css += `${foreignSelectors.join(',\n')} {
            opacity: ${opacity} !important;
            pointer-events: none !important;
            transition: opacity 0.3s;
          }\n`
        }
      }

      styleEl.textContent = css
    }

    void subscribeVisibility(rebuildVisibilityCSS)
    void subscribeDrafts(rebuildVisibilityCSS)
    void subscribeDraftHovering(rebuildVisibilityCSS)
    let rebuildTimer: ReturnType<typeof setTimeout>
    const debouncedRebuild = () => {
      clearTimeout(rebuildTimer)
      rebuildTimer = setTimeout(rebuildVisibilityCSS, 100)
    }
    void editor.store.listen(debouncedRebuild, { scope: 'document' })
    rebuildVisibilityCSS()
    // Note: cleanup not strictly needed (editor outlives this setup)
  }

  // Restore magic highlights from persisted metadata shapes
  setTimeout(() => restoreHighlightsFromShapes(editor), 1000)

  // Hover glow: tint text when hovering a highlight shape in select mode.
  // Uses store.listen on pointer scope to detect hoveredShapeId changes.
  {
    let glowCleanup: (() => void) | null = null
    let glowShapeId: string | null = null
    let cleanupTimer: ReturnType<typeof setTimeout> | null = null
    editor.store.listen(() => {
      try {
        // If cursor is over the source-context card, ignore hover changes
        // entirely. TLDraw keeps hover-testing for shapes underneath the card
        // (svg-page, other highlights), and any non-null hoveredId would
        // otherwise tear the card down out from under the user's cursor.
        // The card's own mouseleave (attached at card creation below) handles
        // cleanup when the cursor actually leaves it.
        if (globalThis.document.querySelector('.hl-source-card:hover')) return
        const hoveredId = editor.getHoveredShapeId()
        const id = hoveredId ?? null
        if (id === glowShapeId) return
        // The source card lives in a screen corner. Leave time to reach it.
        if (!id && glowCleanup) {
          glowShapeId = null // prevent subsequent fires from resetting the timer
          if (cleanupTimer) clearTimeout(cleanupTimer)
          cleanupTimer = setTimeout(() => {
            // Check if cursor is over the card (use globalThis.document — `document` is the SvgDocument parameter)
            const card = globalThis.document.querySelector('.hl-source-card:hover')
            if (card) {
              // Card is hovered — keep it alive, listen for card mouseleave
              const onLeave = () => {
                card.removeEventListener('mouseleave', onLeave)
                if (glowCleanup) { glowCleanup(); glowCleanup = null }
                glowShapeId = null
              }
              card.addEventListener('mouseleave', onLeave)
              return
            }
            if (glowCleanup) { glowCleanup(); glowCleanup = null }
            glowShapeId = null
          }, 1200)
          return
        }
        if (cleanupTimer) { clearTimeout(cleanupTimer); cleanupTimer = null }
        if (glowCleanup) { glowCleanup(); glowCleanup = null }
        glowShapeId = id
        if (id) {
          const shape = editor.getShape(id)
          if (shape?.type === 'highlight') {
            // Delay showing the source context card to avoid accidental triggers
            const hoverTimer = setTimeout(() => {
              // Re-check that we're still hovering this shape
              if (editor.getHoveredShapeId() !== id) return
              const cardOff = showSourceContextCardForShape(editor, id)
              // Wire the card's own mouseleave to glowCleanup, so the card
              // dies when the cursor actually leaves it — independent of
              // TLDraw hover state. This is the canonical dismissal path
              // once the card is shown; the bridge timer below only matters
              // for the case where the cursor exits the highlight without
              // ever reaching the card.
              const cardEl = globalThis.document.querySelector('.hl-source-card') as HTMLElement | null
              if (cardEl) {
                const onCardLeave = () => {
                  cardEl.removeEventListener('mouseleave', onCardLeave)
                  if (glowCleanup) { glowCleanup(); glowCleanup = null }
                  glowShapeId = null
                }
                cardEl.addEventListener('mouseleave', onCardLeave)
              }
              glowCleanup = () => { cardOff?.() }
            }, 500)
            glowCleanup = () => { clearTimeout(hoverTimer) }
          }
          // Show transcription toast on hover for recognized draw shapes
          if (shape?.type === 'draw' && (shape.meta as any)?.transcription) {
            glowCleanup = showTranscriptionToast(editor, shape)
          }
        }
      } catch { /* editor not ready */ }
    }, { source: 'all', scope: 'session' })
  }

  return result
}
