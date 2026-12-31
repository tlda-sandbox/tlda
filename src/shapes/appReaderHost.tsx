import { historicalPagePath } from '../../shared/historical-tex.mjs'
import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { Box, createShapeId, useValue } from 'tldraw'
import { paperSuggestionsFor, pendingPaperFor } from '../sourceEditorJump'
import { textDigest } from '../historyPageProof'
import type { Editor, TLPageId, TLShape, TLShapeId } from 'tldraw'
import { PAGES_FROM } from '../activeConfig'
import { appendToken, canPresent, isPresentPermissionKnown, subscribeCanPresent } from '../authToken'
import { attachCanvasMarksInput } from '../canvasMarksInput'
import { isClassroomDocumentWorkspace } from '../classroom/classroomDocumentWorkspace'
import { isClassroomSurface } from '../classroom/classroomSurface'
import { lintFlagsSurfaceAllowed } from '../deck-lint-flags.mjs'
import { DeckLintFlagPills } from '../DeckLintFlags'
import { DeckWalkthrough } from '../DeckWorkflow'
import { isHtmlPageShapeRecord, htmlLinkPosition, type HtmlPageShapeRecord } from '../document-pages/htmlPageRecord'
import { PANE_ACTIVATION_RETRY_MS, pendingPaneActivations, postPaneActivationToShapeIframes } from '../document-pages/htmlPageRegistries'
import { showNavigateToast } from '../document-pages/navigateToast'
import type { PageHost, ReaderDocLink, ReaderHost, ReaderLeanName, ReaderLinkMessage, ReaderPage, ReaderPageShape, ReaderScreenRect, ReaderSvgPage, SvgPageHost } from '../document-pages/readerHost'
import { getDeviceId, getHumanId, isDeviceReady } from '../fleet/fleet-data.mjs'
import { previewShapeUrl } from '../hooks/docVersionReload'
import { ANCHOR_RESOLVE_TIMEOUT_MS, bookMemberLinkPath, createLinkPeekTracker, createNavigateDedupe, docviewInLayoutExtent, findNavigateTargetShape, linkPlaceMissing, linkTargetNotFoundMessage, resolvePageLinkPreviewHref, workspaceLinkHref } from '../html-page-navigation-helpers'
import { installHtmlNavigationHistory, recordHtmlNavigationEnd, recordHtmlNavigationStart } from '../html-page-navigation-history'
import { htmlIframeElements } from '../htmlIframeRegistry'
import { recordHtmlTextSelection } from '../htmlSelection'
import { attachHtmlSourceClick } from '../htmlSourceClick'
import { VOICE_TRANSCRIPT } from '../../shared/voice-transcript.mjs'
import { attachVoiceTranscript } from './voiceTranscriptPage'
import { PDF_HEIGHT } from '../layoutConstants'
import { LineNumberOverlay } from '../LineNumberOverlay'
import { isLinearizeCaptureRequested } from '../linearizeDeckExport'
import { createMeasuredGeometryWriter } from '../measuredGeometryWrite'
import { documentBase, fetchBookCollections, type BookCollection } from '../pageSource'
import { fetchCachedSvgPage } from '../pageSvgCache'
import { PanelContext, ProjectContext, type ProjectContextValue } from '../PanelContext'
import { alignPaperLeanEntryWithPrinted, hintPaperLeanEntry, jumpToPaperLeanEntry, PAPER_LEAN_URL_RE, showPaperLeanDependency } from '../paperLeanJump'
import { previewLeanDeclaration } from '../document-pages/previewLeanDeclaration'
import { fetchCrefNames } from '../docInfoCache'
import { recordPlaceDeparture } from '../placeStack'
import { beginJump } from '../canvasJump'
import { presentationLocationMatchesPage, presentationPageIndex, presentationPath, presentationRoute, routedHomeworkHandoutUrl } from '../presentationRoute'
import { ExportPlayback } from '../recording/exportPlayback'
import { attachRglFigureSync } from '../rglFigureSync'
import { resolveSlideFrame } from '../slideFramePlace'
import { goToDeckPlace, hideSlide, showAnySlidePreview } from '../sourceSlideHover'
import { anchorIndex, getIndexDeferredAnchors, getNavigateToAnchor } from '../stores/anchorIndex'
import { changeStore, onShapeChangeUpdate, type ChangeRegion } from '../stores/changeStore'
import { getPageUrl, getPageFilename } from '../stores/pageUrlStore'
import { log } from '../logger'
import { setPageRenderHash } from '../stores/renderHashStore'
import { subscribeSvgText, getSvgText, setSvgText } from '../stores/svgTextStore'
import { svgViewBoxStore } from '../stores/svgViewBoxStore'
import { dispatchManagedAnnotationViewerRequest } from '../wm/annotation-viewer-surface'
import { getMainEditor } from '../wm/editor-host-bridge'
import { isFleetHudHidden } from '../wm/fleet-hud-state'
import { parseDocPlaceFragment } from '../../shared/doc-place.mjs'
import { DeckMidLevel } from './DeckMidLevel'
import { DocumentDownloadButton } from './DocumentDownloadButton'
import { isDocumentColumn, isDocumentPageShape } from './document-pages'
import { isLeanVerificationDocView } from './docViewTarget'
import { htmlFigureKeys, staleFigureShapeIds } from './figureReportInvalidation'
import { openPaperDocumentLink } from './fleet-chat-markdown-open'
import { isMyFleetShape } from './fleet-ownership'
import { handleSvgPageLinkClick } from './svgPageLinks'

// The app's answers to a page view (src/document-pages/readerHost.ts): its
// canvas, docview and annotation viewer for where things go, the room's
// shared records for what a page writes, and the authoring chrome.

/** The app route this window opened, when it names one page of a document. */
const APP_ROUTE = (() => { const route = presentationRoute(window.location.pathname, window.location.search); return route?.mode === 'app' && route.location ? route : null })()

// Last link peek, for the second-click-commits rule: a repeated click on the
// same link, with no docview interaction in between, navigates the main view.
const linkPeekTracker = createLinkPeekTracker()

// One post, one handling: every mount of the target shape hears the same
// postMessage, and the second mount would read the first mount's fresh peek
// as a repeat click and commit it.
const navigateDedupe = createNavigateDedupe()

// Book membership for routing links between members. One read serves the
// clicks of the next minute: it took 3.9s on testing (2026-11-06), and a
// member joining a book does not need to be seen faster than that. A failed
// read answers no membership, which leaves the link's own failure report.
const BOOK_MEMBERSHIP_TTL_MS = 60_000
let bookMembershipRead: { at: number; collections: Promise<BookCollection[]> } | null = null
function bookMembershipForLinks(): Promise<BookCollection[]> {
  if (!bookMembershipRead || Date.now() - bookMembershipRead.at > BOOK_MEMBERSHIP_TTL_MS) {
    bookMembershipRead = {
      at: Date.now(),
      collections: fetchBookCollections().then(r => r.collections).catch(error => {
        console.warn('[tlda-navigate] book membership unavailable for link routing', error)
        bookMembershipRead = null
        return []
      }),
    }
  }
  return bookMembershipRead.collections
}

type FleetDocviewShapeRecord = {
  id: TLShapeId
  type: 'fleet-docview'
  isLocked?: boolean
  meta?: { fleetLayoutOffset?: { x: number; y: number } }
  props: Record<string, unknown>
}

function setCameraKeepingDocumentMargin(
  jump: ReturnType<typeof beginJump>,
  editor: Editor,
  targetShape: HtmlPageShapeRecord,
  targetY: number,
  targetScreenYFraction: number,
  sourceLeftScreen: number | null,
  animation = true,
) {
  const camera = editor.getCamera()
  const viewport = editor.getViewportScreenBounds()
  const z = camera.z || 1
  const targetScreenY = viewport.y + viewport.h * targetScreenYFraction
  // Subtract the canvas origin before dividing by zoom. tldraw's projection is
  // `(x + camera.x) * camera.z + screenBounds.x`, so its inverse has to remove
  // screenBounds first; dividing a raw client coordinate by z treats the canvas
  // as if it started at the window origin. That is true today, which is why this
  // has never misbehaved — and it stops being true the moment the canvas is
  // inset, at which point the camera lands somewhere plausible and wrong. The Y
  // term already carried `viewport.y` into the numerator without ever taking it
  // out again, so the two axes disagreed about their own convention.
  const nextCamera = {
    x: sourceLeftScreen == null ? camera.x : (sourceLeftScreen - viewport.x) / z - targetShape.x,
    y: (targetScreenY - viewport.y) / z - targetY,
    z,
  }
  jump.setCamera(nextCamera, animation ? { animation: { duration: 300 } } : undefined)
}

function isFleetDocviewShapeRecord(value: unknown): value is FleetDocviewShapeRecord {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { id?: unknown; type?: unknown; isLocked?: unknown; props?: unknown }
  return (
    typeof candidate.id === 'string' &&
    candidate.type === 'fleet-docview' &&
    (candidate.isLocked === undefined || typeof candidate.isLocked === 'boolean') &&
    !!candidate.props &&
    typeof candidate.props === 'object'
  )
}

function updateFleetDocview(
  editor: Editor,
  shape: FleetDocviewShapeRecord,
  props: Record<string, unknown>,
) {
  const write = () => {
    if (shape.isLocked) {
      editor.updateShape({ id: shape.id, type: shape.type, isLocked: false } as unknown as Parameters<typeof editor.updateShape>[0])
    }
    editor.updateShape({
      id: shape.id,
      type: shape.type,
      props: { ...shape.props, ...props },
    } as unknown as Parameters<typeof editor.updateShape>[0])
  }
  editor.run(write, { history: 'ignore' })
}

function activeFleetDocview(editor: Editor) {
  const shapes = (editor.getCurrentPageShapes() as unknown[]).filter(isFleetDocviewShapeRecord)
    .filter(shape => !isLeanVerificationDocView(shape))
  return shapes.find(shape => String(shape.id).endsWith('-app-local')) ?? shapes[0]
}

/**
 * The reader's layout docview on this page, if they have one: owned by this
 * reader and placed within the visible layout around the document. Another
 * reader's panel is never a target, and neither is a shape marooned thousands
 * of units from the document. Without one, link clicks navigate the main view.
 */
function memberLayoutDocview(editor: Editor): FleetDocviewShapeRecord | undefined {
  let mine: FleetDocviewShapeRecord[] = []
  try {
    mine = (editor.getCurrentPageShapes() as unknown[]).filter(
      (s): s is FleetDocviewShapeRecord => isFleetDocviewShapeRecord(s) && isMyFleetShape(s) && !isLeanVerificationDocView(s),
    )
  } catch {
    return undefined
  }
  if (mine.length === 0) return undefined
  // The built document's pages are one document, and each column beside them
  // is another, 90,000 units away. The panels stand beside whichever one the
  // reader is in, or was in when they were laid out.
  const documents: { x: number; y: number; w: number; h: number }[] = []
  try {
    let minLeft = Infinity, minTop = Infinity, maxRight = -Infinity, maxBottom = -Infinity
    for (const s of editor.getCurrentPageShapes()) {
      const column = isDocumentColumn(s)
      if (!column && !isDocumentPageShape(s)) continue
      const b = editor.getShapePageBounds(s.id)
      if (!b) continue
      if (column) {
        documents.push({ x: b.x, y: b.y, w: b.w, h: b.h })
        continue
      }
      if (b.x < minLeft) minLeft = b.x
      if (b.y < minTop) minTop = b.y
      if (b.x + b.w > maxRight) maxRight = b.x + b.w
      if (b.y + b.h > maxBottom) maxBottom = b.y + b.h
    }
    if (isFinite(minLeft) && isFinite(minTop) && isFinite(maxRight) && isFinite(maxBottom)) {
      documents.push({ x: minLeft, y: minTop, w: maxRight - minLeft, h: maxBottom - minTop })
    }
  } catch {
    return undefined
  }
  const placed = mine.filter(s => {
    try {
      const b = editor.getShapePageBounds(s.id)
      // Layout panels live in their owner's lane; compare in document coordinates.
      const offset = s.meta?.fleetLayoutOffset
      if (!b) return false
      const panel = { x: b.x - (offset?.x ?? 0), y: b.y - (offset?.y ?? 0), w: b.w, h: b.h }
      return documents.some(doc => docviewInLayoutExtent(doc, panel))
    } catch {
      return false
    }
  })
  return placed.find(s => String(s.id).endsWith('-app-local')) ?? placed[0]
}

type MermaidDiagramPayload = {
  id: string
  source: string
  offsetX: number
  offsetY: number
  w?: number
  h?: number
  docWidth?: number
}

const MERMAID_RENDER_VERSION = 3
const mermaidRenderInFlight = new Set<string>()

type MermaidShapeMeta = {
  tldaMermaid?: {
    htmlShapeId?: TLShapeId
    diagramId?: string
    fingerprint?: string
    renderVersion?: number
  }
}

function hashMermaidSource(source: string) {
  let hash = 5381
  for (let i = 0; i < source.length; i++) hash = ((hash << 5) + hash) ^ source.charCodeAt(i)
  return (hash >>> 0).toString(36)
}

function isShapeRecord(record: unknown): record is TLShape {
  return (
    !!record &&
    typeof record === 'object' &&
    (record as { typeName?: unknown }).typeName === 'shape' &&
    typeof (record as { id?: unknown }).id === 'string'
  )
}

function htmlPageBoundsOnCurrentPage(editor: Editor, shapeId: TLShapeId, nextW: number, nextH: number): Box | null {
  return editor.getCurrentPageShapes()
    .filter((s: any) => s.type === 'html-page')
    .reduce((acc: Box | null, s: any) => {
      const w = s.id === shapeId ? nextW : s.props.w
      const h = s.id === shapeId ? nextH : s.props.h
      const box = new Box(s.x, s.y, w, h)
      return acc ? acc.union(box) : box
    }, null)
}

function getMermaidMeta(shape: TLShape) {
  return (shape.meta as MermaidShapeMeta).tldaMermaid
}

function getGeneratedMermaidShapes(editor: Editor, htmlShapeId: TLShapeId) {
  return Object.values(editor.store.allRecords())
    .filter((record): record is TLShape => isShapeRecord(record) && getMermaidMeta(record)?.htmlShapeId === htmlShapeId)
}

function getCreatedMermaidShapes(editor: Editor, created: TLShape[], htmlShape: HtmlPageShapeRecord, diagram: MermaidDiagramPayload) {
  const scale = htmlShape.props.w / Math.max(1, diagram.docWidth || 800)
  const left = htmlShape.x + (Number(diagram.offsetX) || 0) * scale
  const top = htmlShape.y + (Number(diagram.offsetY) || 0) * scale
  const right = htmlShape.x + htmlShape.props.w
  const bottom = top + Math.max(1200, (Number(diagram.h) || 0) * scale + 1200)

  return created.filter(record => {
    const bounds = editor.getShapePageBounds(record.id)
    if (!bounds) return false
    return (
      bounds.maxX >= left - 24 &&
      bounds.minX <= right + 1200 &&
      bounds.maxY >= top - 24 &&
      bounds.minY <= bottom
    )
  })
}

async function syncMermaidDiagrams(
  editor: Editor,
  htmlShape: HtmlPageShapeRecord,
  diagrams: MermaidDiagramPayload[],
) {
  if (htmlShape.parentId && htmlShape.parentId !== editor.getCurrentPageId()) return

  const currentIds = new Set(diagrams.map(d => d.id))
  const generated = getGeneratedMermaidShapes(editor, htmlShape.id)
  const stale = generated.filter(s => !currentIds.has(String(getMermaidMeta(s)?.diagramId || '')))
  if (stale.length > 0) editor.deleteShapes(stale.map(s => s.id))

  const { createMermaidDiagram } = await import('@tldraw/mermaid')

  for (const diagram of diagrams) {
    const source = String(diagram.source || '').trim()
    if (!diagram.id || !source) continue
    const fingerprint = hashMermaidSource(source)
    const renderKey = `${htmlShape.id}:${diagram.id}:${fingerprint}`
    const existing = getGeneratedMermaidShapes(editor, htmlShape.id)
      .filter(s => getMermaidMeta(s)?.diagramId === diagram.id)
    if (existing.length > 0 && existing.every(s =>
      getMermaidMeta(s)?.fingerprint === fingerprint &&
      getMermaidMeta(s)?.renderVersion === MERMAID_RENDER_VERSION
    )) {
      continue
    }
    if (mermaidRenderInFlight.has(renderKey)) continue
    mermaidRenderInFlight.add(renderKey)
    if (existing.length > 0) editor.deleteShapes(existing.map(s => s.id))

    try {
      const beforeIds = new Set(
        Object.values(editor.store.allRecords())
          .filter(isShapeRecord)
          .map(record => record.id)
      )
      const scale = htmlShape.props.w / Math.max(1, diagram.docWidth || 800)
      const position = {
        x: htmlShape.x + (Number(diagram.offsetX) || 0) * scale,
        y: htmlShape.y + (Number(diagram.offsetY) || 0) * scale,
      }

      await createMermaidDiagram(editor, source, {
        mermaidConfig: {
          flowchart: { nodeSpacing: 32, rankSpacing: 36, padding: 8 },
          state: { nodeSpacing: 32, rankSpacing: 36, padding: 8 },
          mindmap: { padding: 8 },
          sequence: { actorMargin: 28, noteMargin: 12 },
          themeVariables: { fontSize: '8px' },
        },
        blueprintRender: { position, centerOnPosition: false },
      })
      const created = Object.values(editor.store.allRecords())
        .filter((record): record is TLShape => isShapeRecord(record) && !beforeIds.has(record.id))
      const mermaidShapes = getCreatedMermaidShapes(editor, created, htmlShape, diagram)
      if (mermaidShapes.length === 0) {
        console.warn('[html-page] Mermaid diagram produced no in-page TLDraw shapes', diagram.id)
        continue
      }
      for (const createdShape of mermaidShapes) {
        editor.updateShape({
          id: createdShape.id,
          type: createdShape.type,
          meta: {
            ...createdShape.meta,
            tldaMermaid: {
              htmlShapeId: htmlShape.id,
              diagramId: diagram.id,
              fingerprint,
              renderVersion: MERMAID_RENDER_VERSION,
            },
          },
        })
      }
    } catch (error) {
      console.warn('[html-page] Mermaid diagram render failed', error)
      continue
    } finally {
      mermaidRenderInFlight.delete(renderKey)
    }
  }
}

/** A link followed inside a page: the bridge's `tlda-navigate`. */
function appFollowLink(page: ReaderPage, message: ReaderLinkMessage, renavigate: (message: ReaderLinkMessage) => void) {
  const { editor } = page
  const shape = { id: page.shapeId }
  // The bridge's message, read as the handler has always read it.
  const e: { data: MessageEvent['data'] } = { data: message }
  const navMsgKey = `navigate::${e.data.shapeId ?? ''}::${e.data.targetFile ?? ''}::${e.data.targetPath ?? ''}::${e.data.anchor ?? ''}::${e.data.__tldaOpened ? 1 : 0}::${e.data.__tldaBookResolved ? 1 : 0}`
  if (!navigateDedupe.shouldHandle(navMsgKey)) return
  const workspaceHref = workspaceLinkHref(e.data.targetPath, e.data.anchor)
  if (workspaceHref) {
    window.open(workspaceHref, '_blank')
    return
  }
  // Route navigation from iframe links to camera movement + anchor scroll.
  const sourceShape = editor.store.get(shape.id) as any
  if (sourceShape?.props?.source === VOICE_TRANSCRIPT && !e.data.targetFile && e.data.anchor?.startsWith('shape:')) {
    const id = e.data.anchor as TLShapeId
    const mark = editor.getShape(id)
    const bounds = mark?.type === 'highlight' && editor.getShapePageBounds(id)
    if (!bounds) return showNavigateToast(editor, page.shapeId, 'This highlight is no longer on the canvas.')
    recordPlaceDeparture(editor)
    beginJump(editor, { withSelection: true }).centerOnPoint(bounds.center)
    editor.select(id)
    return
  }
  const isTemporaryMarkdownNavigation = !!sourceShape?.meta?.temporaryMarkdownColumn
  const allHtmlShapes = Object.values(editor.store.allRecords())
    .filter((r: any) => r.typeName === 'shape' && r.type === 'html-page') as any[]
  const candidateHtmlShapes = isTemporaryMarkdownNavigation
    ? allHtmlShapes.filter((s: any) => s.parentId === sourceShape?.parentId)
    : allHtmlShapes
  const anchor = typeof e.data.anchor === 'string' ? e.data.anchor.replace(/^#/, '').replace(/^\/+/, '') || null : null
  const targetShape: any = findNavigateTargetShape(
    candidateHtmlShapes,
    e.data.targetFile ?? null,
    e.data.shapeId ?? null,
    e.data.targetPath ?? null,
  )
  if (!targetShape) {
    // A document of this project that has no shape on the canvas yet —
    // which, now that a linked document is not a page of this one, is the
    // ordinary case for following a link. It is created and placed exactly
    // the way clicking a Markdown chip in chat creates and places one: the
    // same call, so it lands away from the reader by the same rule and
    // shows up in the Project tab by the same meta. Clicking a markdown
    // file in chat puts a document on the canvas away from where you are
    // and lists it in the Project tab, and following a link is no
    // different.
    if (e.data.__tldaOpened) {
      // The document was created and the target still matches nothing.
      // Say so: a navigation that dies here used to be silent, which is
      // how broken links stayed invisible for days.
      console.warn('[tlda-navigate] target still unresolved after open', {
        targetFile: e.data.targetFile ?? null,
        targetPath: e.data.targetPath ?? null,
        anchor: e.data.anchor ?? null,
        shapeId: e.data.shapeId ?? null,
      })
      showNavigateToast(editor, shape.id,
        `Opened the document, but "${e.data.targetFile ?? e.data.targetPath ?? 'that link'}" still matches nothing on this canvas.`)
      return
    }
    const targetPath = typeof e.data.targetPath === 'string' ? e.data.targetPath : ''
    const projectDoc = targetPath.split('?', 1)[0].match(/^\/docs\/([^/]+)\/(.+\.html)$/)
    if (!projectDoc && !e.data.__tldaBookResolved) {
      // A course-relative link to another book member. Ask the book which
      // project owns the file, then navigate again with that document's
      // path so the open below handles it; see bookMemberLinkPath.
      void bookMembershipForLinks().then(collections => {
        const memberPath = bookMemberLinkPath(targetPath, sourceShape?.props?.url, collections)
        renavigate({ ...e.data, ...(memberPath ? { targetPath: memberPath } : {}), __tldaBookResolved: true })
      })
      return
    }
    if (!projectDoc) {
      console.warn('[tlda-navigate] no shape matches link target', {
        targetFile: e.data.targetFile ?? null,
        targetPath: e.data.targetPath ?? null,
        anchor: e.data.anchor ?? null,
        shapeId: e.data.shapeId ?? null,
      })
      // Said on the surface, not just the console: a click that does
      // nothing is indistinguishable from a broken app. The path knows
      // the target and that nothing matches it — including that a .qmd
      // href survived the build, which is what an unbuilt link target
      // leaves behind.
      showNavigateToast(editor, shape.id, linkTargetNotFoundMessage(e.data.targetFile ?? e.data.targetPath ?? null, anchor,
        'no open page or project document matches it'))
      return
    }
    const [, encodedProject, encodedFile] = projectDoc
    const outputFile = decodeURIComponent(encodedFile)
    const title = (typeof e.data.targetTitle === 'string' && e.data.targetTitle)
      || outputFile.replace(/\.html$/, '').split('/').pop()
      || outputFile
    void import('./FleetPillShape').then(async ({ createTemporaryMarkdownColumn }) => {
      const place = parseDocPlaceFragment(anchor || '') || { kind: 'slide' as const, slideId: '' }
      const resolved = await resolveSlideFrame(targetPath, place)
      // An embedded Reveal without deck mode is locked to slide one by
      // its bridge. Open decks through their existing canvas mode so the
      // requested slide and fragment can be addressed after they load.
      // That mode is deck mode in Reveal's scroll view, as a project's own
      // deck is opened (slidesLoader): scroll view takes only at
      // initialization, and without it no slide has a box, so the link's
      // place is never found and the deck stays on its title slide.
      const documentUrl = new URL(targetPath, window.location.href)
      if (resolved.deck) {
        documentUrl.searchParams.set('_tldaDeck', '1')
        documentUrl.searchParams.set('view', 'scroll')
      }
      await createTemporaryMarkdownColumn(
        editor,
        editor.getViewportPageBounds().center,
        title,
        '',
        { materializedDoc: decodeURIComponent(encodedProject), materializedFile: outputFile },
        `${documentUrl.pathname}${documentUrl.search}`,
      )
      // The document exists but the place the link names is not in it: it
      // is opened at its start, and the reader is told the link's target
      // was not found, so a broken link never reads like a working one.
      if (linkPlaceMissing(anchor, resolved)) {
        showNavigateToast(editor, shape.id, linkTargetNotFoundMessage(e.data.targetFile ?? outputFile, anchor, resolved.problem))
        // Still go to the document, at its start: the reader followed a
        // link and should see where it leads. A deck already open keeps
        // its slide unless told, so the go below sends it to the start.
        renavigate({ ...e.data, anchor: null, __tldaOpened: true, __tldaDeckStart: resolved.deck === true })
        return
      }
      // Finish the navigation the reader asked for. __tldaOpened means the
      // document has been created once, so a target still missing on the
      // second pass stops rather than opening again.
      renavigate({ ...e.data, __tldaOpened: true })
    })
    return
  }
  // A deck already open: the place the link names may not be in it. Ask the
  // deck, as a newly opened one is asked above, and treat a missing place
  // the same way: say so, and go to the deck at its start.
  if (anchor && !e.data.__tldaOpened && !e.data.__tldaPlaceChecked && String(targetShape.props?.url || '').includes('_tldaDeck=1')) {
    const place = parseDocPlaceFragment(anchor)
    if (place) {
      const deckPath = String(targetShape.props.url).split('?', 1)[0]
      void resolveSlideFrame(deckPath, place).then(resolved => {
        if (!linkPlaceMissing(anchor, resolved)) return renavigate({ ...e.data, __tldaPlaceChecked: true })
        showNavigateToast(editor, shape.id, linkTargetNotFoundMessage(e.data.targetFile ?? deckPath.split('/').pop() ?? null, anchor, resolved.problem))
        renavigate({ ...e.data, anchor: null, __tldaOpened: true, __tldaDeckStart: true })
      })
      return
    }
  }
  // Resolve again as the target loads. Only the first resolved deck place
  // steps its fragments; subsequent geometry reports must not rewind it.
  let deckAddressed = false
  const jump = beginJump(editor)
  if (e.data.__tldaDeckStart) {
    // The deck's first slide: a deck opened earlier is on whatever slide it
    // was left on, and one just opened may resume. The goto is sent once
    // Reveal can take it; the camera goes to that slide, as it does for a
    // named one, once the slide has a place on the canvas, which can come
    // later.
    let sent = false
    const toStart = () => {
      const reveal = (htmlIframeElements.get(targetShape.id)?.contentWindow as (Window & {
        Reveal?: { isReady?: () => boolean; getSlide?: (h: number, v?: number) => Element | undefined }
      }) | undefined)?.Reveal
      if (!reveal?.isReady?.()) return false
      const fresh = editor.getShape(targetShape.id) as HtmlPageShapeRecord | undefined
      // The slide at h 0 can be a section wrapping the one with an id.
      const start = reveal.getSlide?.(0, 0)
      const firstId = start?.id || start?.querySelector('section[id]')?.id
        || htmlIframeElements.get(targetShape.id)?.contentDocument?.querySelector('.reveal .slides section[id]')?.id
      const position = fresh && firstId ? htmlLinkPosition(editor, fresh, firstId) : null
      if (!sent) sent = goToDeckPlace({ shapeId: targetShape.id, indexh: 0, indexv: 0, step: 0 })
      if (!sent || !fresh || position?.y == null) return false
      jump.centerOnPoint({ x: position.centerX ?? fresh.x + fresh.props.w / 2, y: fresh.y + position.y + editor.getViewportPageBounds().h * 0.35 }, { animation: { duration: 300 } })
      return true
    }
    // Polled, never at once: the move below to the deck's top must not land
    // after the move to its first slide.
    const poll = setInterval(() => { if (toStart()) clearInterval(poll) }, 200)
    setTimeout(() => clearInterval(poll), ANCHOR_RESOLVE_TIMEOUT_MS)
  }
  let targetCenterX = targetShape.x + targetShape.props.w / 2
  const readAnchorY = () => {
    if (!anchor) return null
    const fresh = editor.getShape(targetShape.id) as HtmlPageShapeRecord | undefined
    if (!fresh) return null
    const position = htmlLinkPosition(editor, fresh, anchor)
    if (position?.centerX != null) targetCenterX = position.centerX
    if (position?.deckPlace && !deckAddressed) deckAddressed = goToDeckPlace(position.deckPlace)
    return position?.y ?? null
  }
  // The reader's layout docview takes the click (peek); without one the
  // main view navigates instead (go). A second click on the same link,
  // with no docview interaction in between, commits and goes too.
  // A deck is not peeked: the peek shows it in the docview, which sits
  // behind a deck strip filling the view, so the reader saw nothing move
  // (measured by claude-j7wmaary and again here). A link to a deck goes
  // to it.
  const dvShape = String(targetShape.props?.url || '').includes('_tldaDeck=1') ? undefined : memberLayoutDocview(editor)
  const peekKey = `${targetShape.id}::${anchor ?? ''}`
  const commitPeek = !!dvShape
    && !isTemporaryMarkdownNavigation
    && linkPeekTracker.shouldCommit(String(editor.getCurrentPageId()), peekKey)
  if (commitPeek) linkPeekTracker.clear()
  if (dvShape && !isTemporaryMarkdownNavigation && !commitPeek) {
    let active = true
    let measuring = false
    const showTarget = (anchorY: number | null) => {
      const current = editor.getShape(dvShape.id)
      if (!active || !isFleetDocviewShapeRecord(current)) return
      measuring = true
      try {
        updateFleetDocview(editor, current, {
          mode: 'manual',
          targetShapeId: targetShape.id,
          useFullBounds: anchorY == null,
          yTop: anchorY ?? 0,
          yBottom: anchorY == null ? 0 : targetShape.props.h,
          label: anchor || '',
          title: (typeof e.data.targetTitle === 'string' && e.data.targetTitle)
            || targetShape.props?.source
            || '',
        })
      } finally { measuring = false }
    }
    const anchorY = readAnchorY()
    showTarget(anchorY ?? null)
    if (anchor) {
      // Positions measured mid-load go stale (measured: a figure in a
      // loading tabset reported y=5 against a true y=1039), and the
      // bridge re-reports as layout settles — so track changes, not
      // just the null-to-valued transition, but only during this visit.
      // Observe departures synchronously: Back followed by Forward
      // between ticks must not revive an old measurement callback.
      let shown = anchorY ?? null
      const stop = () => {
        active = false
        clearInterval(poll)
        clearTimeout(timeout)
        stopChanges()
        stopDeletes()
      }
      const stopChanges = editor.store.sideEffects.registerAfterChangeHandler('shape', (before, after) => {
        if (after.id !== dvShape.id || measuring) return
        const keys = ['targetShapeId', 'page', 'label', 'yTop', 'yBottom', 'useFullBounds', 'sources'] as const
        if (keys.some(key => (before.props as Record<string, unknown>)[key] !== (after.props as Record<string, unknown>)[key])) stop()
      })
      const stopDeletes = editor.store.sideEffects.registerAfterDeleteHandler('shape', deleted => {
        if (deleted.id === dvShape.id) stop()
      })
      const poll = setInterval(() => {
        if (!active) return
        const resolved = readAnchorY()
        if (resolved == null || resolved === shown) return
        shown = resolved
        showTarget(resolved)
      }, 200)
      const timeout = setTimeout(stop, ANCHOR_RESOLVE_TIMEOUT_MS)
    }
    linkPeekTracker.recordPeek(String(editor.getCurrentPageId()), peekKey)
    if (anchor) {
      postPaneActivationToShapeIframes(targetShape.id, anchor)
      pendingPaneActivations.set(targetShape.id, { anchor, until: Date.now() + PANE_ACTIVATION_RETRY_MS })
    }
    return
  }
  // The place stack records where the reader was, on the path where a
  // navigation actually happens. The branch this came from still had the
  // older `if (!targetShape) return` above; main creates the document
  // instead and returns, so that path is not a departure and never
  // reaches here.
  recordPlaceDeparture(editor)
  recordHtmlNavigationStart(editor)
  const sourceLeftScreen = isTemporaryMarkdownNavigation
    ? editor.pageToScreen({ x: sourceShape.x, y: sourceShape.y }).x
    : null
  if (sourceShape?.meta?.temporaryMarkdownColumn) {
    window.dispatchEvent(new CustomEvent('annotation-viewer-navigation-start', {
      detail: { shapeId: shape.id },
    }))
  }

  const targetPageId = targetShape.parentId as TLPageId
  const pageChanged = !isTemporaryMarkdownNavigation && targetPageId !== editor.getCurrentPageId()
  if (pageChanged) {
    editor.setCurrentPage(targetPageId)
  }

  const centerTarget = () => {
    // Center on anchor or page top
    const vpHeight = editor.getViewportPageBounds().h
    const cx = targetShape.x + targetShape.props.w / 2
    if (anchor) {
      const yOff = readAnchorY()
      // Place heading at ~15% from top (center + 0.35*vh pushes heading up from center)
      const centerOnAnchorY = (y: number | null) => {
        if (y != null) {
          if (isTemporaryMarkdownNavigation && !deckAddressed) {
            setCameraKeepingDocumentMargin(jump, editor, targetShape, targetShape.y + y, 0.15, sourceLeftScreen)
          } else {
            jump.centerOnPoint({ x: targetCenterX, y: targetShape.y + y + vpHeight * 0.35 }, { animation: { duration: 300 } })
          }
        } else {
          // Anchor not resolved yet — center on page top, poll for anchor
          if (isTemporaryMarkdownNavigation) {
            setCameraKeepingDocumentMargin(jump, editor, targetShape, targetShape.y, 0.2, sourceLeftScreen)
          } else {
            jump.centerOnPoint({ x: cx, y: targetShape.y + vpHeight * 0.3 }, { animation: { duration: 300 } })
          }
        }
        recordHtmlNavigationEnd(editor)
      }
      centerOnAnchorY(yOff ?? null)
      // Positions measured mid-load go stale (measured: a figure in a
      // loading tabset reported y=5 against a true y=1039), and the
      // bridge re-reports as layout settles — so re-center when the
      // value arrives or changes. Once only: unlike the docview peek,
      // repeated camera corrections would yank a reader who has started
      // scrolling.
      const shown = yOff ?? null
      const shownCenterX = targetCenterX
      const poll = setInterval(() => {
        const yOff2 = readAnchorY()
        if (yOff2 == null || (yOff2 === shown && targetCenterX === shownCenterX)) return
        clearInterval(poll)
        const fresh = editor.store.get(targetShape.id) as any
        if (fresh) {
          const vph = editor.getViewportPageBounds().h
          if (isTemporaryMarkdownNavigation && !deckAddressed) {
            setCameraKeepingDocumentMargin(jump, editor, fresh, fresh.y + yOff2, 0.15, sourceLeftScreen)
          } else {
            jump.centerOnPoint({ x: targetCenterX, y: fresh.y + yOff2 + vph * 0.35 }, { animation: { duration: 300 } })
          }
        }
      }, 200)
      setTimeout(() => clearInterval(poll), ANCHOR_RESOLVE_TIMEOUT_MS)
    } else {
      if (isTemporaryMarkdownNavigation) {
        setCameraKeepingDocumentMargin(jump, editor, targetShape, targetShape.y, 0.2, sourceLeftScreen)
      } else {
        jump.centerOnPoint({ x: cx, y: targetShape.y + vpHeight * 0.3 }, { animation: { duration: 300 } })
      }
      recordHtmlNavigationEnd(editor)
    }
  }
  // A page switch restores its saved camera after setCurrentPage. Let
  // that finish before applying the navigation target.
  if (pageChanged) setTimeout(centerTarget, 100)
  else centerTarget()
}

/** The page's previous / next footer link: the bridge's `tlda-navigate-rel`. */
function appFollowRelative(page: ReaderPage, direction: 'next' | 'prev') {
  const { editor } = page
  const shape = { id: page.shapeId }
  const e = { data: { direction } }
  // Prev/next chapter navigation from footer links
  const sourceShape = editor.store.get(shape.id) as any
  const isTemporaryMarkdownNavigation = !!sourceShape?.meta?.temporaryMarkdownColumn
  if (isTemporaryMarkdownNavigation) {
    const samePageHtmlShapes = (Object.values(editor.store.allRecords()) as unknown[])
      .filter(isHtmlPageShapeRecord)
      .filter(r => r.parentId === sourceShape?.parentId)
      .sort((a, b) => a.x - b.x)
    const currentIdx = samePageHtmlShapes.findIndex(s => s.id === shape.id)
    const targetIdx = e.data.direction === 'next' ? currentIdx + 1 : currentIdx - 1
    const targetShape = samePageHtmlShapes[targetIdx]
    if (!targetShape) return
    recordPlaceDeparture(editor)
    recordHtmlNavigationStart(editor)
    const sourceLeftScreen = isTemporaryMarkdownNavigation
      ? editor.pageToScreen({ x: sourceShape.x, y: sourceShape.y }).x
      : null
    window.dispatchEvent(new CustomEvent('annotation-viewer-navigation-start', {
      detail: { shapeId: shape.id },
    }))
    setCameraKeepingDocumentMargin(beginJump(editor), editor, targetShape, targetShape.y, 0.2, sourceLeftScreen)
    recordHtmlNavigationEnd(editor)
    return
  }

  const match = String(shape.id).match(/^(shape:.*-page-)(\d+)$/)
  const targetShape = match
    ? editor.store.get(`${match[1]}${Number(match[2]) + (e.data.direction === 'next' ? 1 : -1)}` as TLShapeId) as HtmlPageShapeRecord | undefined
    : undefined
  if (targetShape?.parentId) {
    const jump = beginJump(editor)
    recordHtmlNavigationStart(editor)
    const pageChanged = targetShape.parentId !== editor.getCurrentPageId()
    if (pageChanged) editor.setCurrentPage(targetShape.parentId)
    const centerTarget = () => {
      const fresh = editor.store.get(targetShape.id) as HtmlPageShapeRecord | undefined
      if (!fresh) return
      const vpHeight = editor.getViewportPageBounds().h
      jump.centerOnPoint(
        { x: fresh.x + fresh.props.w / 2, y: fresh.y + vpHeight * 0.3 },
        { animation: { duration: 300 } }
      )
      recordHtmlNavigationEnd(editor)
    }
    if (pageChanged) setTimeout(centerTarget, 100)
    else centerTarget()
  }
}

function appShowElement(page: ReaderPage, at: { offsetTop: number; docWidth: number }) {
  const { editor } = page
  // Convert iframe element position to canvas coordinates and scroll camera
  const current = editor.store.get(page.shapeId) as any
  if (current) {
    const docWidth = at.docWidth > 0 ? at.docWidth : current.props.w
    const scale = current.props.w / docWidth // iframe viewport, measured per report
    const canvasY = current.y + (at.offsetTop * scale)
    const canvasX = current.x + current.props.w / 2
    beginJump(editor).centerOnPoint({ x: canvasX, y: canvasY }, { animation: { duration: 300 } })
  }
}

async function appPreviewLink(
  page: ReaderPage,
  link: { targetPath: string | null; anchor: string | null; pageUrl: string | null },
  chipRect: ReaderScreenRect,
  wanted: () => boolean,
) {
  const sourceShape = page.editor.store.get(page.shapeId) as HtmlPageShapeRecord | undefined
  const sourceUrl = sourceShape?.props?.url || link.pageUrl || null
  const needsBook = Boolean(link.targetPath && !/^\/docs\//i.test(link.targetPath))
  const collections = needsBook ? await bookMembershipForLinks() : []
  if (!wanted()) return
  const href = resolvePageLinkPreviewHref(link.targetPath, link.anchor, sourceUrl, collections)
  if (!href) return
  await showAnySlidePreview(href, chipRect, 'html-page-link', wanted)
}

function appPreviewDocLink(page: ReaderPage, link: ReaderDocLink) {
  const owner = isDeviceReady() ? { userId: getHumanId() || '', deviceId: getDeviceId() || '' } : null
  if (!owner?.userId || !owner.deviceId || !link.chipRect) return
  dispatchManagedAnnotationViewerRequest({
    surfaceKey: `${page.shapeId}:html-doc-link:${link.refKey}:${link.lineKey}`,
    bounds: link.bounds,
    shapeIds: [page.shapeId],
    label: link.label,
    chipRect: link.chipRect,
    owner,
    source: `${page.shapeId}:html-doc-link`,
    viewport: { w: window.innerWidth, h: window.innerHeight },
  })
}

function appOpenDocLink(page: ReaderPage, link: ReaderDocLink) {
  const dvShape = activeFleetDocview(page.editor)
  if (dvShape) {
    const pdfScale = link.page.h / PDF_HEIGHT
    const yTop = Math.max(0, Math.round((link.bounds.y - link.page.y) / pdfScale))
    const yBottom = Math.max(yTop + 1, Math.round((link.bounds.y + link.bounds.h - link.page.y) / pdfScale))
    updateFleetDocview(page.editor, dvShape, {
      mode: 'manual',
      label: link.refLabel,
      page: 1,
      yTop,
      yBottom,
      title: link.label,
    })
  }
  appPreviewDocLink(page, link)
}

function appPreviewHovered(at?: { x: number; y: number }) {
  if (!at) return !!document.querySelector('.annotation-viewer:hover')
  const under = document.elementFromPoint(at.x, at.y)
  return !!(under && typeof under.closest === 'function' && under.closest('.annotation-viewer'))
}

// A Lean name's place on the canvas, in the annotation viewer at the
// name, as a link in the paper shows its target; the camera stays.
// The main canvas's editor: a name inside an opened definition (a
// viewer's copy of the section) is followed on the canvas the same way.
async function appPreviewLeanName(page: ReaderPage, name: ReaderLeanName, clicked: boolean) {
  const editor = getMainEditor(page.editor) ?? page.editor
  const owner = isDeviceReady() ? { userId: getHumanId() || '', deviceId: getDeviceId() || '' } : null
  return previewLeanDeclaration(editor, page.shapeId, name, clicked, owner)
}

async function appOpenLeanName(page: ReaderPage, name: ReaderLeanName) {
  const mainEditor = getMainEditor(page.editor) ?? page.editor
  const panel = !isFleetHudHidden() && mainEditor.getCurrentPageShapes().find(s => isLeanVerificationDocView(s) && isMyFleetShape(s))
  // A notation symbol opens its meaning's declaration like any
  // name: a click is never a card. Its elaborated term stays
  // on the eye's preview.
  if (panel) {
    await showPaperLeanDependency(mainEditor, panel, name.target, name.label, message => showNavigateToast(mainEditor, page.shapeId, message))
    return
  }
  await appPreviewLeanName(page, name, true)
}

/**
 * Who writes a page's measured size. An operator writes the shared record; a
 * reader whose permission is known and denied gets it in their own view (a
 * deck always, a page only on the classroom surface); a view that never
 * resolves permission (the classroom document workspace, a file-served copy)
 * applies it locally at once. The camera's reach follows a slide's or a
 * page's size by whichever route it was applied.
 */
function appSetMeasuredSize(
  page: ReaderPage,
  writer: ReturnType<typeof createMeasuredGeometryWriter>,
  size: { w: number; h: number },
  kind: 'deck' | 'slide' | 'page',
  localOnly = false,
) {
  const { editor } = page
  const shape = { id: page.shapeId }
  const isSlideShape = kind === 'slide'
  const newW = size.w, newH = size.h
  const updateCameraBounds = () => {
    if (isSlideShape) {
      const slideShapes = editor.getCurrentPageShapes()
        .filter((s: any) => s.type === 'html-page' && (s.props?.url?.includes('_tldaDeck=1') || s.props?.url?.includes('_tldaH=')))
      const bounds = slideShapes.reduce((acc: Box | null, s: any) => {
        const h = s.id === shape.id ? newH : s.props.h
        const box = new Box(s.x, s.y, s.props.w, h)
        return acc ? acc.union(box) : box
      }, null)
      if (bounds) {
        editor.setCameraOptions({
          constraints: {
            bounds,
            padding: { x: 16, y: 16 },
            origin: { x: 0, y: 0 },
            initialZoom: 'default',
            baseZoom: 'default',
            behavior: 'free',
          },
        })
      }
    } else {
      const bounds = htmlPageBoundsOnCurrentPage(editor, shape.id, newW, newH)
      if (bounds) {
        const cam = editor.getCamera()
        editor.setCameraOptions({
          constraints: {
            bounds,
            padding: { x: 100, y: 50 },
            origin: { x: 0.5, y: 0 },
            initialZoom: 'fit-x-100',
            baseZoom: 'default',
            behavior: 'free',
          },
        })
        editor.setCamera({ x: cam.x, y: cam.y, z: cam.z })
      }
    }
  }
  // Keep the measurement itself, not the shared-write callback, for a
  // classroom reader whose operator permission resolves denied later.
  // mergeRemoteChanges applies geometry locally without a shared push.
  let appliedLocally = false
  const applyLocalMeasurement = () => {
    const latest = editor.store.get(shape.id)
    if (!isHtmlPageShapeRecord(latest)) return
    editor.store.mergeRemoteChanges(() => {
      editor.store.update(shape.id, (s: any) => ({
        ...s,
        props: { ...s.props, w: newW, h: newH },
      }))
    })
    if (kind !== 'deck') updateCameraBounds()
    appliedLocally = true
  }
  if (localOnly) {
    applyLocalMeasurement()
    return
  }
  const wrote = writer.report({
    permissionKnown: isPresentPermissionKnown(),
    mayWrite: canPresent(),
  }, () => {
    const latest = editor.store.get(shape.id)
    if (!isHtmlPageShapeRecord(latest) || (kind !== 'deck' &&
      Math.abs(newH - latest.props.h) <= 5 &&
      Math.abs(newW - latest.props.w) <= 5
    )) return
    editor.store.update(shape.id, (s: any) => ({
      ...s,
      props: { ...s.props, w: newW, h: newH },
    }))
  }, kind === 'deck' || isClassroomSurface() ? applyLocalMeasurement : undefined)
  // These existing local views never initialize viewer auth, so their
  // unknown permission must not wait for resolution.
  if (!wrote && !appliedLocally && (isClassroomDocumentWorkspace() || PAGES_FROM === 'files')) {
    applyLocalMeasurement()
  }
  if (kind !== 'deck' && !appliedLocally) updateCameraBounds()
}

/** The page's figures, as its bridge reported them: the bridge's `tlda-figures`. */
function appFiguresReported(page: ReaderPage, report: { figuresKey?: unknown; figures?: unknown }) {
  const { editor } = page
  const shape = { id: page.shapeId }
  const e: { data: MessageEvent['data'] } = { data: report }
  // Defer figure shape creation so it doesn't block initial render
  requestAnimationFrame(() => {
    const current = editor.store.get(shape.id) as any
    if (!current) return
    // Retire records from an older document before rebuilding: the
    // report's membership key changes exactly when the figure set does,
    // and anything the new report skips (inactive panes are never
    // re-reported) would otherwise paint stale figures indefinitely.
    // The first keyed report after load retires too: room snapshots
    // persist figure records across loads, so a fresh memory map is no
    // evidence the store is clean. A baseline set before hydration is
    // reset by the synced-remote effect, so the retiring report is
    // always post-hydration. Reports without a key (older injected
    // pages) keep the legacy update-only path.
    const incomingKey = typeof e.data.figuresKey === 'string' ? e.data.figuresKey : null
    const lastKey = htmlFigureKeys.get(shape.id)
    if (incomingKey !== null) htmlFigureKeys.set(shape.id, incomingKey)
    if (incomingKey !== null && incomingKey !== lastKey) {
      const stale = staleFigureShapeIds(editor.store.allRecords(), shape.id)
      // Locked shapes: deleteShapes skips them, so remove from the
      // store directly (same reason as RibbonEraserTool).
      if (stale.length > 0) editor.store.remove(stale as TLShapeId[])
    }
    const figures = e.data.figures as Array<{
      svgUrl: string; inline?: boolean; offsetX?: number; offsetY: number; w: number; h: number;
      id: string | null; caption: string | null; index: number;
      group?: string | null;
      pane?: string | null;
    }>
    // Batch: collect all new shapes, create in one call
    const toCreate: any[] = []
    for (const fig of figures) {
      const figShapeId = createShapeId(`fig-${shape.id}-${fig.index}`)
      const existing = editor.store.get(figShapeId)
      if (!existing) {
        toCreate.push({
          id: figShapeId,
          type: 'svg-figure' as any,
          x: current.x + (fig.offsetX || 0),
          y: current.y + fig.offsetY,
          isLocked: true,
          // Locked figures are app-managed, not drawn: pin opacity so
          // creation never inherits the 0.7 drawing default again.
          opacity: 1,
          // Absent optionals stay out: ['put', undefined] goes
          // ["put",null] on the JSON wire and the schema rejects it.
          props: {
            w: fig.w,
            h: fig.h,
            svgUrl: fig.svgUrl,
            parentShapeId: shape.id,
            offsetY: fig.offsetY,
            ...(fig.caption ? { caption: fig.caption } : null),
            ...(fig.group ? { group: fig.group } : null),
            ...(fig.pane ? { paneId: fig.pane } : null),
            ...(fig.inline ? { figureIdx: fig.index } : null),
          },
        })
      } else {
        const existingPane = (existing as any).props.paneId || null
        const incomingPane = fig.pane || null
        const newX = current.x + (fig.offsetX || 0)
        const newY = current.y + fig.offsetY
        // The report defines what figure lives at this index, so the record is
        // kept agreeing with it: identity and content fields are rewritten with
        // position, exactly as creation writes them, and a slot a later report
        // re-uses shows the reported figure rather than a stale one. Absent
        // optional keys are deleted, never written undefined: a patch turns an
        // added undefined into null on the wire and the schema rejects it
        // (creation's full put drops undefined keys; patches do not).
        const p = (existing as any).props || {}
        const identityDiffers =
          (p.svgUrl || '') !== (fig.svgUrl || '') ||
          (p.offsetY || 0) !== fig.offsetY ||
          (p.caption || null) !== (fig.caption || null) ||
          (p.group || null) !== (fig.group || null) ||
          ((p.figureIdx ?? null) !== (fig.inline ? fig.index : null))
        // Locked figures are app-managed: an opacity below 1 on one is the
        // inherited drawing default, never a user edit (locked shapes
        // are unselectable). An explicitly unlocked record keeps its own.
        const opacityDefaulted = (existing as any).isLocked !== false && (existing as any).opacity !== 1
        if (Math.abs((existing as any).x - newX) > 3 ||
            Math.abs((existing as any).y - newY) > 3 ||
            Math.abs((existing as any).props.h - fig.h) > 3 ||
            Math.abs((existing as any).props.w - fig.w) > 3 ||
            existingPane !== incomingPane ||
            identityDiffers ||
            opacityDefaulted) {
          editor.store.update(figShapeId, (s: any) => {
            const nextProps: any = { ...s.props, w: fig.w, h: fig.h, svgUrl: fig.svgUrl, offsetY: fig.offsetY }
            if (fig.caption) nextProps.caption = fig.caption
            else if ('caption' in (s.props || {})) delete nextProps.caption
            if (fig.group) nextProps.group = fig.group
            else if ('group' in (s.props || {})) delete nextProps.group
            if (fig.inline) nextProps.figureIdx = fig.index
            else if ('figureIdx' in (s.props || {})) delete nextProps.figureIdx
            if (incomingPane) nextProps.paneId = incomingPane
            else if ('paneId' in (s.props || {})) delete nextProps.paneId
            const next: any = { ...s, x: newX, y: newY, props: nextProps }
            if (s.isLocked !== false && s.opacity !== 1) next.opacity = 1
            return next
          })
        }
      }
    }
    if (toCreate.length > 0) {
      editor.createShapes(toCreate)
    }
  })
}

function appMermaidReported(page: ReaderPage, diagrams: unknown[]) {
  const current = page.editor.store.get(page.shapeId)
  if (!isHtmlPageShapeRecord(current)) return
  void syncMermaidDiagrams(page.editor, current, diagrams as MermaidDiagramPayload[])
}

function appAttachFrame(page: ReaderPage, iframe: HTMLIFrameElement) {
  // Generated Lean sections stay mounted together and have no teaching
  // figures. Starting the discovery timers would poll every section.
  if (PAPER_LEAN_URL_RE.test(iframe.contentDocument?.location.pathname || '')) return () => {}

  // Bind any rgl WebGL figures in this deck to the shared orientation props.
  // Runs on every load, including the remount that follows the viewport-gated
  // teardown below — that remount is why a figure would otherwise silently
  // return to its render-time orientation mid-session.
  const detachRglSync = attachRglFigureSync(page.editor, page.shapeId, iframe)
  // Exercise figures can arrive after the frame loads.
  const detachCanvasMarks = attachCanvasMarksInput(page.editor, page.shapeId, iframe)
  return () => { detachRglSync(); detachCanvasMarks() }
}

function appOpenFromMap(shape: ReaderPageShape, doc: ProjectContextValue) {
  const pageIndex = doc.pages.findIndex(page => page.shapeId === shape.id)
  if (pageIndex < 0) return
  if (doc.format === 'slides') {
    window.postMessage({ type: 'tlda-slide-activate', projectName: doc.projectName, index: pageIndex }, '*')
    return
  }
  const page = doc.pages[pageIndex]
  if (!page.presentationLocation) return
  const url = new URL(presentationPath('app', doc.projectName, page.presentationLocation, PAGES_FROM === 'files' ? 'files' : 'docs', documentBase(doc.projectName)), window.location.origin)
  const deckIndex = doc.pages
    .slice(0, pageIndex)
    .filter(candidate => candidate.presentationLocation === page.presentationLocation)
    .length
  url.searchParams.set('slide', String(deckIndex + 1))
  window.location.assign(url.toString())
}

function useAppPage(page: ReaderPage): PageHost {
  const panel = useContext(PanelContext)
  const exporting = !!useContext(ExportPlayback)
  const project = useContext(ProjectContext)
  const { editor, shapeId } = page
  const measuredGeometryWriterRef = useRef(createMeasuredGeometryWriter())

  useEffect(() => {
    measuredGeometryWriterRef.current = createMeasuredGeometryWriter()
    return subscribeCanPresent(() => {
      measuredGeometryWriterRef.current.resolve({
        permissionKnown: isPresentPermissionKnown(),
        mayWrite: canPresent(),
      })
    })
  }, [shapeId])

  useEffect(() => installHtmlNavigationHistory(editor), [editor])

  useEffect(() => {
    // Second-click-commits needs to know whether the reader did anything in the
    // docview since the peek: any pointer press or wheel gesture inside it.
    const noteDocviewTouch = (e: Event) => {
      const el = e.target as unknown as { closest?: (sel: string) => unknown } | null
      if (el && typeof el.closest === 'function' && el.closest('.fleet-docview')) {
        linkPeekTracker.noteTouch()
      }
    }
    window.addEventListener('pointerdown', noteDocviewTouch, true)
    window.addEventListener('wheel', noteDocviewTouch, { capture: true, passive: true })
    return () => {
      window.removeEventListener('pointerdown', noteDocviewTouch, true)
      window.removeEventListener('wheel', noteDocviewTouch, true)
    }
  }, [])

  const routedPage = APP_ROUTE && project ? project.pages[presentationPageIndex(APP_ROUTE, project.pages)] : undefined
  const handoutUrl = !exporting && PAGES_FROM !== 'files' && routedPage?.shapeId === page.shapeId
    ? routedHomeworkHandoutUrl(APP_ROUTE, project?.projectName, routedPage, window.location.origin)
    : null

  // What a reader's input reaches: one identity per mounted copy, so a
  // listener that captured it keeps calling the same services.
  const events = useMemo(() => ({
    followLink: (message: ReaderLinkMessage, again: (message: ReaderLinkMessage) => void) => appFollowLink(page, message, again),
    followRelative: (direction: 'next' | 'prev') => appFollowRelative(page, direction),
    showElement: (at: { offsetTop: number; docWidth: number }) => appShowElement(page, at),
    previewLink: (link: { targetPath: string | null; anchor: string | null; pageUrl: string | null }, chipRect: ReaderScreenRect, wanted: () => boolean) => appPreviewLink(page, link, chipRect, wanted),
    previewDocLink: (link: ReaderDocLink) => appPreviewDocLink(page, link),
    openDocLink: (link: ReaderDocLink) => appOpenDocLink(page, link),
    dismissPreview: () => hideSlide(),
    previewHovered: appPreviewHovered,
    openLeanName: (name: ReaderLeanName) => appOpenLeanName(page, name),
    previewLeanName: (name: ReaderLeanName, clicked: boolean) => appPreviewLeanName(page, name, clicked),
    hintLeanName: (target: string, label: string) => hintPaperLeanEntry(getMainEditor(page.editor) ?? page.editor, target, label),
    reportLeanError: (message: string) => showNavigateToast(getMainEditor(page.editor) ?? page.editor, page.shapeId, message),
    alignLeanWithPrinted: (link: HTMLElement) => {
      const mainEditor = getMainEditor(page.editor) ?? page.editor
      void alignPaperLeanEntryWithPrinted(mainEditor, {
        label: link.dataset.printedAt || '', target: link.dataset.printedTarget || '',
        page: Number(link.dataset.printedPage), y: Number(link.dataset.printedY),
        onError: message => showNavigateToast(mainEditor, page.shapeId, message),
      })
    },
    authorizeUrl: (url: string) => appendToken(url),
    setMeasuredSize: (size: { w: number; h: number }, kind: 'deck' | 'slide' | 'page') => appSetMeasuredSize(page, measuredGeometryWriterRef.current, size, kind, Boolean(handoutUrl)),
    figuresReported: (report: { figuresKey?: unknown; figures?: unknown }) => {
      if (!handoutUrl) appFiguresReported(page, report)
    },
    mermaidReported: (diagrams: unknown[]) => {
      if (!handoutUrl) appMermaidReported(page, diagrams)
    },
    textSelected: (selection: unknown) => recordHtmlTextSelection(selection as Parameters<typeof recordHtmlTextSelection>[0]),
    attachFrame: (frame: HTMLIFrameElement) => handoutUrl ? () => {} : appAttachFrame(page, frame),
  }), [page, handoutUrl])

  return useMemo<PageHost>(() => ({
    ...events,
    exporting,
    shownUrl: storedUrl => handoutUrl ?? previewShapeUrl(page.shapeId, storedUrl, panel?.heldPreviewUrls, panel?.previewUrls),
    // ONE PAGE WHEN THE ROUTE NAMES ONE. An app route to a page of a book
    // (`/docs/<project>/app/<page>`) aims the camera at that page, and every
    // other page of the document still sits beside it in the strip, so the
    // neighbour renders in the margin. Someone who opens one homework to mark it
    // should not see two side by side. A page the route did not name renders
    // nothing; it keeps its place in the room. The same matcher the document
    // uses to find the routed page.
    hidesPage: shape => {
      if (exporting || !APP_ROUTE?.location) return false
      if (routedPage?.shapeId) return shape.id !== routedPage.shapeId
      return !presentationLocationMatchesPage(APP_ROUTE, shape.props.source, shape.props.url as string)
    },
    attachDocument: (doc, shape) => {
      if (!project?.projectName) return () => {}
      if (shape.props.source === VOICE_TRANSCRIPT) return attachVoiceTranscript(page, doc, project.projectName)
      const pageSource =
        shape.props.source ||
        (project?.pages as Array<{ shapeId: string; source?: string }> | undefined)?.find(p => p.shapeId === shape.id)?.source ||
        (project?.slideInfo as { slides?: Array<{ file?: string }> } | undefined)?.slides?.find(s => s?.file)?.file ||
        ''
      return attachHtmlSourceClick(doc, project.projectName, pageSource, window.document)
    },
    pageHeader: (shape, frameUrl) => (
      <>
        {(shape.meta?.markdownPartState === 'filing' || shape.meta?.markdownPartState === 'unconfirmed') && (() => {
          const reason = typeof shape.meta?.markdownPartError === 'string' ? shape.meta.markdownPartError.trim() : ''
          const text = shape.meta.markdownPartState === 'filing'
            ? 'Read-only copy · Saving to project…'
            : `Read-only copy of clicked file · not saved to project${reason ? ` (${reason})` : ''}`
          return (
            <span role="status" className="markdown-part-status" title={text}>
              {text}
            </span>
          )
        })()}
        {(shape.meta?.temporaryMarkdownColumn === true || shape.meta?.spatialWorldDocument === true) && (
          <DocumentDownloadButton
            url={frameUrl || shape.props.url}
            source={shape.meta?.materializedDoc ? '' : shape.props.source}
            markdownColumn={shape.meta}
            visibleFrame={() => page.frame()}
            project={project?.projectName}
          />
        )}
      </>
    ),
    // The reviewer's lint flag on the active slide, outside its frame's
    // top-right rim (docs/deck-lint-flags.md §3). Authoring only: never
    // the classroom, a ?preview=1 view, an export, or a file-served copy.
    deckOverlay: (shape, rects) => project?.projectName
      && PAGES_FROM !== 'files'
      && lintFlagsSurfaceAllowed({
        search: window.location.search,
        classroom: isClassroomSurface() || isClassroomDocumentWorkspace(),
        exporting,
      })
      ? <DeckLintFlagPills shapeId={shape.id} project={project.projectName} rects={rects} />
      : null,
  }), [events, exporting, handoutUrl, page, panel, project, routedPage])
}

function compareErrorSvg(width: number, height: number, message: string) {
  const escaped = message
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#fff5f5"/><text x="24" y="42" fill="#991b1b" font-family="system-ui, sans-serif" font-size="16">Compare page failed to load</text><text x="24" y="70" fill="#7f1d1d" font-family="system-ui, sans-serif" font-size="12">${escaped}</text></svg>`
}

const DOC_VERSION_SENTINEL = 'shape:doc-version--sentinel' as TLShapeId

function readSvgBuild(editor: Editor) {
  const sentinel = editor.store.get(DOC_VERSION_SENTINEL) as unknown as
    | { type?: string; props?: { commitHash?: unknown; buildReadyAt?: number } }
    | undefined
  const hash = sentinel?.type === 'doc-version' && typeof sentinel.props?.commitHash === 'string'
    ? sentinel.props.commitHash
    : undefined
  return { hash, readyAt: sentinel?.props?.buildReadyAt }
}

function PaperProse({ project, filename, text }: { project: string; filename: string; text: string }) {
  const rows = useValue('paper prose', () => paperSuggestionsFor(project, filename), [project, filename])
  const pending = useValue('pending paper prose', () => pendingPaperFor(project, filename), [project, filename])
  const [page, setPage] = useState<{ text: string; digest: string }>()
  const needed = !!rows.length || !!pending.length
  useEffect(() => {
    if (!needed) return
    let cancelled = false
    void textDigest(text).then(digest => {
      if (!cancelled) setPage({ text, digest })
    })
    return () => { cancelled = true }
  }, [needed, text])
  useEffect(() => {
    if (page?.text !== text) return
    for (const request of pending) void request.place(filename, page.digest)
  }, [filename, page, pending, text])
  if (!rows.length || page?.text !== text) return null
  const visible = rows.filter(row => row.sha256 === page.digest)
  if (!visible.length) return null
  return (
    <svg aria-hidden="true" viewBox="-72 -72 612 792" width="100%" height="100%"
      style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
      {visible.map((row, i) => (
        <rect key={i} x={row.gutter ? row.xStart - 4 : row.xStart} y={row.y - 9}
          width={row.gutter ? 1.5 : row.xEnd - row.xStart} height={11}
          fill={row.color} fillOpacity={row.gutter ? 0.6 : 0.16} />
      ))}
    </svg>
  )
}

/**
 * A typeset (SVG) page in the app: its text comes from the app's loaders and
 * is kept at the document's current build while the page is near the reader;
 * its links go where the document's anchor navigation sends them; and it
 * carries the authoring layers (what a rebuild changed, source line numbers,
 * a history comparison).
 */
// Version columns and compare pages load their own text.
function isCurrentBuildPage({ id, props }: { id: string; props: { compareRef?: string; compareHash7?: string } }): boolean {
  return !id.includes('col-') && !id.includes('compare-page-') && !props.compareHash7 && !props.compareRef
}

/** A page's own SVG, wherever the reader is: the newest build's for a current page. */
export async function loadSvgPageText(editor: Editor, shape: { id: string; props: { pageIndex: number; compareRef?: string; compareHash7?: string } }): Promise<string | undefined> {
  const url = isCurrentBuildPage(shape) ? getPageUrl(shape.props.pageIndex) : undefined
  const build = readSvgBuild(editor)
  const text = url ? await fetchCachedSvgPage(url, build.hash?.slice(0, 7), { buildReadyAt: build.readyAt }) : null
  return text ?? getSvgText(shape.id)
}

function useAppSvgPage(page: ReaderSvgPage, isNearViewport: boolean, content: RefObject<HTMLDivElement | null>): SvgPageHost {
  const { editor } = page
  // The page's shape, as the bodies below have always read it.
  const shape = { id: page.shapeId, props: { pageIndex: page.pageIndex, w: page.w, h: page.h, compareRef: page.compareRef, compareHash7: page.compareHash7 } }
  const doc = useContext(ProjectContext)
  const projectName = doc?.projectName || ''

  // Subscribe to reactive SVG text store
  const svgText = useSyncExternalStore(
    (cb) => subscribeSvgText(shape.id, cb),
    () => getSvgText(shape.id),
  )

  // Auto-fetch SVG for compare pages: compare shapes sync via Yjs but
  // the SVG text lives in a local JS Map that doesn't sync. Each browser
  // must independently fetch the SVGs. The compare ref is persisted on the
  // shape; the old signal-cache lookup is only for pre-migration shapes.
  useEffect(() => {
    if (svgText) return  // already have it
    const idStr = shape.id as string
    const propHash7 = shape.props.compareHash7 || shape.props.compareRef?.slice(0, 7)
    if (!propHash7 && !idStr.includes('compare-page-')) return  // not a compare page
    // The shape's pageIndex tells us which page to fetch (0-based → page-N.svg is 1-based)
    const pageIdx = shape.props.pageIndex
    const fetchCompare = async () => {
      try {
        if (!projectName) return
        let hash7 = propHash7
        if (!hash7) {
          const sigRes = await fetch(`/api/projects/${projectName}/signal/signal:compare`)
          if (!sigRes.ok) throw new Error(`compare signal failed: ${sigRes.status}`)
          const sig = await sigRes.json()
          const ref = sig?.data?.ref
          if (!ref) throw new Error('compare signal has no ref')
          hash7 = ref.slice(0, 7)
        }
        const filename = getPageFilename(pageIdx) ?? `page-${pageIdx + 1}.svg`
        const res = await fetch(historicalPagePath(projectName, hash7, filename))
        if (!res.ok) throw new Error(`compare SVG failed: ${res.status}`)
        const text = await res.text()
        setSvgText(shape.id as string, text)
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        setSvgText(shape.id as string, compareErrorSvg(shape.props.w, shape.props.h, message))
      }
    }
    fetchCompare()
  }, [projectName, shape.id, shape.props.compareHash7, shape.props.compareRef, shape.props.pageIndex, svgText])

  // Fetch SVG when page enters the viewport — handles both initial load and re-entry.
  // On first entry (no svgText): fetch the SVG.
  // On re-entry (svgText exists): re-fetch to pick up any builds that happened while off-screen.
  // Abort in-flight fetches when the page leaves the viewport (prevents backlog on fast scroll).
  // Skip compare pages — they have their own fetch logic above.
  useEffect(() => {
    if (!isNearViewport || !projectName || !isCurrentBuildPage(shape)) return
    const controller = new AbortController()

    const fetchNearPage = async () => {
      while (!controller.signal.aborted) {
        const url = getPageUrl(shape.props.pageIndex)
        if (!url) return
        const build = readSvgBuild(editor)
        const builtHash = build.hash?.slice(0, 7)
        const text = await fetchCachedSvgPage(url, builtHash, { signal: controller.signal, buildReadyAt: build.readyAt })
        if (controller.signal.aborted) return
        const current = readSvgBuild(editor)
        if (current.hash !== build.hash || current.readyAt !== build.readyAt || getPageUrl(shape.props.pageIndex) !== url) continue
        if (text === null) return
        if (builtHash && builtHash !== 'unknown') setPageRenderHash(shape.id, builtHash)
        setSvgText(shape.id, text)

        // Populate anchorIndex and viewBox store from <view> elements.
        // Enables ref-click navigation for pages that haven't been through a reload cycle.
        const parser = new DOMParser()
        const svgDoc = parser.parseFromString(text, 'image/svg+xml')
        const svgEl = svgDoc.querySelector('svg')
        if (svgEl) {
          const vb = svgEl.getAttribute('viewBox')
          if (vb) {
            const parts = vb.split(/\s+/).map(Number)
            if (parts.length === 4) {
              svgViewBoxStore.set(shape.id as string, { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] })
            }
          }
        }
        for (const view of svgDoc.querySelectorAll('view')) {
          const id = view.getAttribute('id')
          if (id) {
            anchorIndex.set(id, { pageShapeId: shape.id as string, viewBox: view.getAttribute('viewBox') || undefined })
          }
        }
        return
      }
    }
    fetchNearPage().catch(e => { if (e.name !== 'AbortError') console.warn('[svg-page] anchor index build failed:', e.message) })
    return () => controller.abort()
  }, [editor, isNearViewport, projectName, shape.id, shape.props.pageIndex, shape.props.compareHash7, shape.props.compareRef])

  // Subscribe to change store for THIS shape's highlights only (not all shapes)
  const [highlights, setHighlights] = useState<ChangeRegion[]>(() => changeStore.get(shape.id) || [])
  useEffect(() => {
    return onShapeChangeUpdate(shape.id, () => {
      setHighlights(changeStore.get(shape.id) || [])
    })
  }, [shape.id])

  return {
    text: svgText,
    readCrefNames: fetchCrefNames,
    openCitation: (target, label, point) => {
      void jumpToPaperLeanEntry(editor, {
        target, label, paperShapeId: page.shapeId, paperOffsetX: point.x, paperOffsetY: point.y,
        onError: message => showNavigateToast(editor, page.shapeId, message),
      })
    },
    tints: highlights,
    followClick: (e: MouseEvent) => {
      const navigate = getNavigateToAnchor()
      const targetName = getPageFilename(shape.props.pageIndex)?.replace(/-page-\d+\.svg(?:\?.*)?$/, '')
      const link = e.target instanceof Element ? e.target.closest('[data-anchor],[data-href]') : null
      if (link) {
        log.metric('paper-link', 'click', {
          pageTarget: targetName ?? null,
          pageFilename: getPageFilename(shape.props.pageIndex) ?? null,
          pageIndex: shape.props.pageIndex,
          anchor: link.getAttribute('data-anchor'),
          href: link.getAttribute('data-href'),
          title: link.getAttribute('data-title'),
          navigatorSet: !!navigate,
        })
      }
      handleSvgPageLinkClick(e, navigate ? (anchor, title, target) => navigate(anchor, title, target || targetName) : null,
        href => openPaperDocumentLink(editor, { x: e.clientX + 16, y: e.clientY }, href, message => showNavigateToast(editor, shape.id, message)), getIndexDeferredAnchors())
    },
    overlay: projectName
      ? (
        <>
        {svgText && !page.compareRef && !page.compareHash7 && (
          <PaperProse project={projectName} filename={getPageFilename(page.pageIndex)?.split('?')[0] ?? ''} text={svgText} />
        )}
        <LineNumberOverlay
          projectName={projectName}
          pageNum={page.pageIndex + 1}
          shapeH={page.h}
          containerRef={content}
          svgText={svgText}
        />
        </>
      )
      : null,
  }
}

function useAppExporting() {
  return !!useContext(ExportPlayback)
}

export const appReaderHost: ReaderHost = {
  usePage: useAppPage,
  useSvgPage: useAppSvgPage,
  useExporting: useAppExporting,
  // The capture walks its own clone. Loading the canvas and writing decks
  // as well repeats Reveal layout and can starve the clone's navigation reply.
  drawsPages: () => !isLinearizeCaptureRequested(),
  openFromMap: appOpenFromMap,
  // A deck at mid zoom keeps its live page, drawn as a sketch, with the
  // slide cells over it.
  pageCompanions: (shape, level) => (
    <>
      {String(shape.props.url || '').includes('_tldaDeck=1') ? <DeckWalkthrough shape={shape} /> : null}
      {level === 'mid' ? <DeckMidLevel shape={shape} /> : null}
    </>
  ),
}
