import { attachBrowsePencilGestures } from '../tools/browsePencilGestures'
import { showNavigateToast } from '../document-pages/navigateToast'
import { isHtmlPageShapeRecord, type HtmlPageShapeRecord } from '../document-pages/htmlPageRecord'
import type { ReaderDocLink, ReaderHost, ReaderPage } from '../document-pages/readerHost'
import { appReaderHost } from './appReaderHost'
import { htmlFigureKeys } from './figureReportInvalidation'
import { createHtmlBridgeDispatcher, type HtmlBridgeMessage } from '../document-pages/htmlBridgeDispatcher'
import { htmlDocHealth, htmlHeadingPositions, htmlScrollyRegions, retryPendingPaneActivation, type DocHealthReport } from '../document-pages/htmlPageRegistries'
import { attachPaperLeanSourceClick, PAPER_LEAN_URL_RE } from '../paperLeanJump'
import {
  BaseBoxShapeUtil,
  HTMLContainer,
  T,
  Vec,
  useEditor,
  useValue,
  stopEventPropagation,
} from 'tldraw'
import type { TLShapeId } from 'tldraw'
import { useContext, useEffect, useMemo, useRef, useState, useCallback } from 'react'
import { isFailedDocumentLoad, htmlPageReloadUrl } from '../html-page-navigation-helpers'
import { bindPreviewEyes, eyeOpenDelayMs, eyeTriggerOpens, insertPreviewEyes, linkPreviewMode } from '../previewEye'
import { attachLeanTypeHover } from '../leanTypeHover'
import { PREVIEW_EYE_CSS } from '../../shared/preview-eye-css.mjs'
import { htmlIframeElements, noteHtmlIframeLoaded, noteHtmlIframeUpdateFailed, disposeHtmlIframeLoadWaiters } from '../htmlIframeRegistry'
import { HtmlPageFrame } from './HtmlPageFrame'
import { spatialLodLevelForZoom } from '../spatialDocumentWorld'
import { getOptionalVisibilityViewport, useIsInViewport, useVisibilityViewportId, useViewportFullDetail, visibilityViewportPageBounds } from './useIsInViewport'
import { deckLayout, deckArrangementOptions, DECK_FRAME_OUTSET, withMeasuredHeights, type DeckSlideRect } from '../loaders/deckLayout'
import { deckArrangementLevel, deckArrangementPresented, pageNearItsViewport, pageOrArrangementNearViewport } from '../loaders/deckWriting'
import { clearLiveDeckLayout, recordLiveDeckLayout } from '../loaders/bookDeckInView'
import { holdDeckStill } from '../deckCameraHold'
import { deckReloadAddress, noteDeckFragmentReport, noteDeckFrameLoaded } from '../deckFramePlace'
import { isDeckNavActive, postDeckNavActive, slideIframe } from '../deckNavHandshake'
import { clearHtmlTextSelection } from '../htmlSelection'
import { GestureInterpreter } from '@tldraw/editor'
import { PAGES_FROM } from '../activeConfig'
import { FILES_BASE } from '../pageSource'
import { resolveShapeUrlForCurrentPage, resolveShapeUrlForServeBase } from '../shapeUrlBase'
import { ProjectContext } from '../PanelContext'
import { retriedPreviewUrl } from '../hooks/docVersionReload'
import type { PreviewUrl } from '../hooks/docVersionReload'
import { clearHtmlHeadingOutline, setHtmlHeadingOutline } from '../htmlHeadingOutline'

// A Paper ⇄ Lean name: its preview eye and its click.
const LEAN_LINK_SELECTOR = '[data-lean-jump-label]'

/** How many pages either side of the viewport keep their iframe mounted, on
 *  each axis. Measured in pages rather than viewports so it means the same
 *  thing however far apart a document sets them. */
const PREFETCH_PAGES = 3

// After a frame swap: how long a decrease waits for a contradicting report,
// and for how long after the swap decreases wait at all.
const FRAME_SWAP_DECREASE_HOLD_MS = 1000
const FRAME_SWAP_SETTLE_MS = 3000
// Height reports re-delivered once they have held: applied as they stand.
const settledResizeReports = new WeakSet<Event>()
/** Clean up global maps for a deleted shape. Call from store listener on shape removal. */
export function cleanupHtmlShapeData(shapeId: string) {
  htmlHeadingPositions.delete(shapeId)
  clearHtmlHeadingOutline(shapeId)
  htmlFigureKeys.delete(shapeId)
  htmlIframeElements.delete(shapeId)
  // The shape is gone, so no reload of it can ever complete. Release the
  // waiters rather than leave them pending on a document that will not arrive.
  disposeHtmlIframeLoadWaiters(shapeId)
  htmlScrollyRegions.delete(shapeId)
  clearHtmlTextSelection(shapeId)
}


// Post-hydration figure reconcile, called once per document from the
// synced-remote effect in SvgDocument. Any baseline present now was set by a
// keyed report that arrived before the room snapshot hydrated, so its retire
// saw a partial store; drop those baselines and ask the live iframes for
// fresh authoritative keyed reports, each of which retires as a first report
// in the tlda-figures handler. Pages that never reported need nothing: their
// eventual first report is necessarily post-hydration. This touches only the
// key map and live iframe windows — no store records here; the handler's
// retire stays the single deletion path (svg-figure records parented to the
// reporting page, nothing else).
export function reconcileFigureReportsAfterHydration(shapeIds: TLShapeId[]) {
  for (const id of shapeIds) {
    if (!htmlFigureKeys.delete(id)) continue
    // No entry: the frame is not live (never loaded, torn down, or gone).
    // Skip the request — the frame's own load sequence always schedules
    // fresh keyed reports, which now arrive as first reports and retire;
    // a deleted page already cleared its baseline via cleanupHtmlShapeData.
    const frame = htmlIframeElements.get(id)
    if (!frame) continue
    // Null window: detached since registration. Skip — remount re-registers
    // and re-reports through the same first-report path.
    const win = frame.contentWindow
    if (!win) continue
    win.postMessage({ type: 'tlda-request-figures' }, '*')
  }
}

function htmlPageIframeTitle(shape: HtmlPageShapeRecord) {
  const source = shape.props.source?.trim()
  if (source) return `HTML document page: ${source}`
  const path = (shape.props.url || '').split(/[?#]/)[0]
  const filename = path.split('/').filter(Boolean).pop()
  return filename ? `HTML document page: ${filename}` : 'HTML document page'
}

function quartoColumnLayoutWidth(doc: Document): number | null {
  const grid = doc.querySelector<HTMLElement>('#quarto-content.page-columns')
  const view = doc.defaultView
  if (!grid || !view) return null

  // Quarto contracts its body column to fit the iframe. Recover the page's
  // native column and gutters from its loaded stylesheet, rather than use a
  // fixed iframe width that can select a narrower responsive layout.
  let columns = ''
  const readRules = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      if (rule.type === CSSRule.MEDIA_RULE && !view.matchMedia((rule as CSSMediaRule).conditionText).matches) continue
      if (rule.type === CSSRule.SUPPORTS_RULE && !CSS.supports((rule as CSSSupportsRule).conditionText)) continue
      if (rule.type === CSSRule.STYLE_RULE) {
        const styleRule = rule as CSSStyleRule
        const template = styleRule.style.getPropertyValue('grid-template-columns')
        if (template && grid.matches(styleRule.selectorText)) columns = template
      }
      const children = (rule as CSSGroupingRule).cssRules
      if (children) readRules(children)
    }
  }
  for (const sheet of Array.from(doc.styleSheets)) {
    // Cross-origin stylesheets cannot be inspected; Quarto's layout bundle
    // is served alongside the chapter, unlike optional external resources.
    if (sheet.href && new URL(sheet.href, doc.baseURI).origin !== doc.location.origin) continue
    try { readRules(sheet.cssRules) } catch (error) {
      console.warn('[html-page] could not read Quarto column layout', error)
      return null
    }
  }
  columns = grid.style.gridTemplateColumns || columns
  if (!columns.includes('[body-content-start]') || !columns.includes('[body-content-end]')) return null

  const originalStyle = grid.getAttribute('style')
  try {
    // Only the flexible outside whitespace is removed for this synchronous
    // measurement. Native minmax tracks reach their authored column/gutter
    // sizes. Restore the exact style before any paint or bridge report.
    grid.style.setProperty('grid-template-columns', columns.replace(/\b(?:\d*\.)?\d+fr\b/g, '0px'), 'important')
    grid.style.setProperty('width', 'max-content', 'important')
    const width = grid.getBoundingClientRect().width
    return Number.isFinite(width) && width > 0 ? Math.ceil(width) : null
  } finally {
    if (originalStyle === null) grid.removeAttribute('style')
    else grid.setAttribute('style', originalStyle)
  }
}

function htmlPageDocumentWidth(iframe: HTMLIFrameElement | null): number | null {
  const doc = iframe?.contentDocument
  if (!doc) return null
  const width = Math.max(
    doc.body?.scrollWidth || 0,
    doc.body?.offsetWidth || 0,
    doc.documentElement?.scrollWidth || 0,
    doc.documentElement?.offsetWidth || 0,
    quartoColumnLayoutWidth(doc) || 0,
  )
  return Number.isFinite(width) && width > 0 ? Math.ceil(width) : null
}

export class HtmlPageShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'html-page' as const
  static override props = {
    w: T.number,
    h: T.number,
    url: T.string,
    source: T.optional(T.string),
  }

  getDefaultProps() {
    return { w: 1041, h: 1000, url: '', source: '' }
  }

  override canEdit = () => false
  override canResize = () => false
  override isAspectRatioLocked = () => true
  override hideRotateHandle = () => true
  override canBind = () => false

  /**
   * Keep the pages near the viewport out of the cull, so their iframes are
   * already loaded when you reach them.
   *
   * Skip: "right now, I change to a slide, and it's just not there." tldraw
   * culls strictly to the viewport, which unmounts the neighbouring pages —
   * and an unmounted shape has no component, so the near-viewport check inside
   * it never runs. That check could not have prefetched anything; this is the
   * gate above it, and `canCull` is where tldraw asks.
   *
   * Same rule as the component's, and for the same reason: a margin of whole
   * pages on each axis. It does not care which way the document runs, and it
   * does not shift when the pages move further apart — a margin in viewports
   * would have, and did when slides went to half a slide apart.
   */
  // A Paper ⇄ Lean section stays loaded wherever it is: a name opens its
  // definition from its place in a section, which has to be laid out to be
  // found, however far the section is from the view (the preamble).
  override canCull = (shape: any) => !PAPER_LEAN_URL_RE.test(shape.props?.url || '') && !pageOrArrangementNearViewport(this.editor, shape, PREFETCH_PAGES)

  component(shape: any) {
    if (!appReaderHost.drawsPages()) return null
    return <SpatialLodHtmlPage shape={shape} host={appReaderHost} />
  }

  backgroundComponent(shape: any) {
    return <HtmlPageBackground shape={shape} />
  }

  getIndicatorPath(shape: any) {
    const path = new Path2D()
    path.rect(0, 0, shape.props.w, shape.props.h)
    return path
  }

  indicator(shape: any) {
    return <rect width={shape.props.w} height={shape.props.h} rx={2} ry={2} />
  }
}

function SpatialLodHtmlPage({ shape, host }: { shape: any; host: ReaderHost }) {
  const exporting = host.useExporting()
  const editor = useEditor()
  const viewportId = useVisibilityViewportId()
  const fullDetail = useViewportFullDetail()
  const level = useValue(
    `spatial-lod-html-${shape.id}`,
    () => {
      if (fullDetail) return 'full' as const
      if (!viewportId) return deckArrangementLevel(editor, shape, spatialLodLevelForZoom(editor.getZoomLevel()))
      const viewport = getOptionalVisibilityViewport(editor, viewportId)
      if (!viewport) return 'map' as const
      // A clip viewport (annotation viewer, DocView, card, capture) is a
      // reading surface: it draws the page itself, never the mid-zoom sketch.
      // The sketch keeps the same live page underneath, so it saved nothing
      // here, and every reading surface that did not opt out showed grey bars
      // (the DocView and table of contents in 7eecac12a, then slide hovers).
      // Far out, the map placeholder still stands in for the page.
      return spatialLodLevelForZoom(viewport.camera.z) === 'map' ? 'map' as const : 'full' as const
    },
    [editor, shape.id, viewportId, fullDetail],
  )
  if (!exporting && level === 'map') {
    return <HTMLContainer><MapPagePlaceholder shape={shape} host={host} /></HTMLContainer>
  }
  // A deck at mid zoom keeps its live page, drawn as a sketch, with the
  // slide cells over it. One tree for both levels, so crossing the zoom
  // threshold never remounts (reloads) the deck.
  const deckSketch = level === 'mid' && String(shape.props.url || '').includes('_tldaDeck=1')
  return (
    <>
      <HtmlPageComponent shape={shape} gestalt={deckSketch} host={host} />
      {host.pageCompanions(shape, deckSketch ? 'mid' : 'full')}
    </>
  )
}

function MapPagePlaceholder({ shape, host }: { shape: any; host: ReaderHost }) {
  const doc = useContext(ProjectContext)
  const activate = (event: React.PointerEvent) => {
    if (!shape.meta?.spatialWorldDocument || !doc) return
    stopEventPropagation(event)
    host.openFromMap(shape, doc)
  }
  return (
    <div
      onPointerDown={activate}
      style={{
        width: shape.props.w,
        height: shape.props.h,
        background: 'color-mix(in srgb, var(--tlda-canvas-background, #f8fafb) 35%, white)',
        boxShadow: 'inset 0 0 0 1px color-mix(in srgb, currentColor 14%, transparent)',
        cursor: shape.meta?.spatialWorldDocument ? 'pointer' : undefined,
      }}
    />
  )
}

function HtmlPageBackground({ shape: _shape }: { shape: any }) {
  return null
}

export { applyIframeDarkMode } from '../iframeTheme'
import { applyIframeDarkMode } from '../iframeTheme'
import { applyIframeCueTrigger } from '../iframeCueTrigger'
import { subscribePref } from '../preferences'

// The deck's mid-zoom look: the bridge draws text as bars and keeps figures,
// so the whole deck reads at a glance (html-injector.mjs, tlda-gestalt).
function applyIframeGestalt(iframe: HTMLIFrameElement, on: boolean) {
  iframe.contentWindow?.postMessage({ type: 'tlda-gestalt', on }, '*')
}

function HtmlPageComponent({ shape: storedShape, gestalt = false, host }: { shape: any; gestalt?: boolean; host: ReaderHost }) {
  const editor = useEditor()
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const page = useMemo<ReaderPage>(() => ({ editor, shapeId: storedShape.id, frame: () => iframeRef.current }), [editor, storedShape.id])
  const pageHost = host.usePage(page)
  // The URL a failed page's Retry requested. It is this viewer's alone: a Retry
  // written to the shared shape reloaded every viewer's frame.
  const [retried, setRetried] = useState<PreviewUrl | null>(null)
  const previewUrl = pageHost.shownUrl(storedShape.props.url)
  const url = retriedPreviewUrl(previewUrl, retried)
  const shape = url === storedShape.props.url ? storedShape : { ...storedShape, props: { ...storedShape.props, url } }
  const exporting = pageHost.exporting
  const project = useContext(ProjectContext)
  const [isDark, setIsDark] = useState(
    () => document.documentElement.dataset.theme === 'dark'
  )
  const layoutReadyCleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => () => { layoutReadyCleanupRef.current?.() }, [])
  const [frameEpoch, setFrameEpoch] = useState(0)
  // The same page can be drawn twice: on the canvas, and in a doc-view panel's
  // own viewport. Each copy has its own frame and its own folds open or shut,
  // so only the canvas copy speaks for the page's size and layout. Measured on
  // HW4 solutions: with the callouts opened on the canvas, the panel's copy
  // (callouts shut) kept setting the page back to its collapsed height, and
  // the page flipped between 12518 and 14299 every few seconds.
  //
  // But a page parked away from the reader -- a card's document, a chip's --
  // is culled on the canvas: still mounted, `display: none`, so its canvas
  // copy has no layout to report and the page would never get its height.
  // At map zoom the canvas renders a placeholder, not an HTML frame, even
  // when the shape is not culled. Panels speak while no live canvas copy can.
  const viewportId = useVisibilityViewportId()
  const canvasHasLivePage = useValue(
    `html-page-canvas-layout-${shape.id}`,
    () => !editor.getCulledShapes().has(shape.id) && (
      deckArrangementPresented(editor, shape) || spatialLodLevelForZoom(editor.getZoomLevel()) !== 'map'
    ),
    [editor, shape.id],
  )
  const ownsPageLayout = viewportId ? !canvasHasLivePage : canvasHasLivePage
  const ownsPageLayoutRef = useRef(ownsPageLayout)
  ownsPageLayoutRef.current = ownsPageLayout
  // The frame that answers "where is line N" (htmlIframeElements) is the one
  // laid out: the copy that owns the page's layout. Whichever frame loaded last
  // used to win, and a culled canvas copy has no layout, so a card opened at a
  // line stayed at the top and a mark on it recorded no line.
  useEffect(() => {
    const iframe = iframeRef.current
    if (ownsPageLayout && iframe?.contentDocument?.readyState && iframe.contentDocument.readyState !== 'loading') {
      htmlIframeElements.set(shape.id, iframe)
      // Ownership can arrive after this frame's initial report timers finish.
      iframe.contentWindow?.postMessage({ type: 'tlda-request-figures' }, '*')
    }
  }, [ownsPageLayout, shape.id])
  const docLinkHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const docLinkOutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pageLinkHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pageLinkOutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pageLinkHoverSeqRef = useRef(0)
  const markingDocumentWidthRef = useRef<number | null>(null)
  // A replacement frame reports a height short of its true one at first and
  // its true height about half a second later (measured on a real copy: 1,591
  // reported 1,555 first; 2,100 reported 1,957). Shortly after a swap, a
  // decrease is applied only once no other report has followed it for a while.
  const frameSwappedAtRef = useRef(-Infinity)
  const frameCommittedRef = useRef(false)
  const heldDecreaseRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const detachHostFrameRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    const root = document.documentElement
    const syncTheme = () => setIsDark(root.dataset.theme === 'dark')
    syncTheme()
    const observer = new MutationObserver(syncTheme)
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const iframe = iframeRef.current
    return () => {
      // Only this copy's own frame: another copy may still be showing the page.
      if (htmlIframeElements.get(shape.id) === (iframeRef.current ?? iframe)) htmlIframeElements.delete(shape.id)
      detachHostFrameRef.current?.()
      detachHostFrameRef.current = null
    }
  }, [shape.id])

  // Iframes are pointer-events:none by default so TLDraw tools work normally.
  // Browse/text-select modes keep HTML clicks and text selection active; the
  // injected bridge reroutes canvas-navigation gestures by event type.
  // A deck genuinely has fragments and a wheel-capture overlay — that is a real
  // feature of reveal.js decks, not an assumption about how pages are laid out,
  // so it stays a property of the document. It is deliberately NOT used by the
  // prefetch predicate below, which is pure geometry.
  const isSlide = shape.props.url?.includes('_tldaDeck=1') || shape.props.url?.includes('_tldaH=')
  // Each slide's frame, drawn out here in canvas space. The deck's own
  // .scroll-page outline cannot do it: the iframe viewport is exactly
  // strip-sized, so that outline falls outside the viewport and clips on
  // every outer edge. These rects are the same layout the bridge applies,
  // stored when the deck reports its extent.
  const [deckFrameRects, setDeckFrameRects] = useState<DeckSlideRect[] | null>(null)
  const isDeckShape = shape.props.url?.includes('_tldaDeck=1') === true
  // A rebuilt deck re-reports its extent and the handler below refreshes the
  // rects; a shape whose URL stops being a deck never reports again, so the
  // frames clear on any URL change rather than leave old rects on new
  // content. The render gate below is the second half: stale rects never
  // paint on a non-deck URL even between the change and this effect.
  useEffect(() => { setDeckFrameRects(null) }, [shape.props.url])
  const isInActiveViewport = useIsInViewport(shape.id)
  const isTemporaryMarkdownColumn = shape.meta?.temporaryMarkdownColumn === true
  const isTextSelectTool = useValue('text-select-tool', () =>
    editor.getCurrentToolId() === 'text-select', [editor])
  const isBrowseTool = useValue('browse-tool', () =>
    editor.getCurrentToolId() === 'select', [editor])
  // A page can declare that it has nothing to interact with. Skip: "on a slide
  // by slide basis, some slides are just inert, and we may as well have the
  // ability to say so."
  //
  // It has to be honoured HERE, by the parent, and that is the whole point.
  // HTML's own `inert` makes a subtree non-interactive *within its document*, so
  // an inert body inside the iframe would swallow the touch and do nothing with
  // it — the event still belongs to the iframe's document and still never
  // reaches the canvas. Only `pointer-events: none` on the iframe ELEMENT lets
  // the gesture through to the classifier, and only the parent can set that. So
  // the page declares, and we act on the declaration out here.
  //
  // Accepts the platform's word (`inert` on <html> or <body>) or the equivalent
  // class, since a Quarto deck sets a body class more easily than an attribute.
  // One classifier reads the fingers wherever they land — canvas or inside a
  // page. These carry the in-page gesture between messages.
  const touchInterpreterRef = useRef<GestureInterpreter | null>(null)
  const isPinchingRef = useRef(false)
  const scaleOffsetRef = useRef(1)
  const lastOriginRef = useRef({ x: 0, y: 0 })

  const [isPageInert, setIsPageInert] = useState(false)
  const [docHealth, setDocHealth] = useState<DocHealthReport | null>(null)
  const readPageInert = useCallback((iframe: HTMLIFrameElement | null) => {
    try {
      const doc = iframe?.contentDocument
      if (!doc) return
      const root = doc.documentElement
      const body = doc.body
      setIsPageInert(
        !!(
          root?.hasAttribute('inert') ||
          body?.hasAttribute('inert') ||
          root?.classList.contains('tlda-inert') ||
          body?.classList.contains('tlda-inert')
        )
      )
    } catch {
      // Unreadable document: leave it interactive, which is today's behaviour.
      // A page we cannot read cannot have declared anything.
    }
  }, [])

  const iframeActive = isTextSelectTool || isBrowseTool
  const iframePointerActive = iframeActive && !isPageInert

  // An inert page keeps `pointer-events: none`, so every touch — including one
  // finger — reaches the canvas and pinch-to-zoom works. That is the whole
  // reason the marker exists and it must not change.
  //
  // The cost is that a tap inside the page reaches nothing, Reveal's own
  // controls included. It cannot be fixed by letting the iframe take the touch
  // once a second finger arrives: a touch is bound to the element it started
  // on, so by the time two fingers exist both already belong to whoever got
  // the first. Flipping earlier means flipping on the first finger, which is
  // the tap we are trying to keep.
  //
  // So the tap is carried the other way. The canvas already has the touch; if
  // it turns out to be a tap rather than a gesture, hand that one point to the
  // page as a click. Multi-touch never comes near this.
  const tapStart = useRef<{ x: number; y: number; t: number } | null>(null)
  const onInertPointerDown = useCallback((e: React.PointerEvent) => {
    tapStart.current = e.isPrimary ? { x: e.clientX, y: e.clientY, t: Date.now() } : null
  }, [])
  const onInertPointerUp = useCallback((e: React.PointerEvent) => {
    const start = tapStart.current
    tapStart.current = null
    if (!start || !e.isPrimary) return
    // A tap, not a drag and not the tail of a pinch.
    if (Date.now() - start.t > 400) return
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) return

    const iframe = iframeRef.current
    const doc = iframe?.contentDocument
    if (!iframe || !doc) return
    const rect = iframe.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    // Screen px to the iframe's own CSS px: the shape is scaled by the camera,
    // the iframe's internal viewport is not.
    const x = (e.clientX - rect.left) * (iframe.clientWidth / rect.width)
    const y = (e.clientY - rect.top) * (iframe.clientHeight / rect.height)
    try {
      const target = doc.elementFromPoint(x, y)
      if (target instanceof doc.defaultView!.HTMLElement) {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
          target.dispatchEvent(new doc.defaultView!.MouseEvent('click', {
            bubbles: true,
            cancelable: true,
            view: doc.defaultView,
            button: e.button,
            metaKey: e.metaKey,
            ctrlKey: e.ctrlKey,
            shiftKey: e.shiftKey,
            altKey: e.altKey,
            clientX: x,
            clientY: y,
          }))
        } else {
          target.click()
        }
      }
    } catch {
      // Unreadable document: nothing to hand the tap to.
    }
  }, [])

  // Viewport gating: render the iframe when the page is near the viewport, on
  // both axes, with the margin measured in PAGES.
  //
  // Skip: "I think you need to change the prefetch window or maybe prefetch
  // doesn't run because of the direction. Because, like, right now, I change to
  // a slide, and it's just not there."
  //
  // Both of his candidates were the same mistake. This used to sniff `isSlide`
  // out of the URL and then branch: a vertical gate that ran FIRST and returned
  // early, plus a horizontal one only decks reached — so the axis a document
  // runs along decided whether prefetch happened at all. And the margin was
  // measured in viewport multiples, which means it silently shrinks when pages
  // move further apart. Slides had just gone from 32 apart to half a slide, so
  // the same multiple covered a third fewer of them.
  //
  // A page's own size is the unit that makes both go away: PREFETCH_PAGES pages
  // either side, on each axis, whichever way the document runs and however far
  // apart its pages sit. No document type, no early return, nothing to retune
  // when the spacing changes.
  // A deck's Preview and Writing arrangements count as one: switching between
  // them keeps both frames live instead of reloading the one switched to.
  //
  // A clip viewport (annotation viewer, DocView, card) prefetches around what
  // IT shows, not around the main canvas, and draws one arrangement only. Asking
  // the main viewport here put a deck's Writing copy into every slide preview
  // opened from the Writing layout: a second full deck loaded, unseen, on each
  // open (the copy is where the main view is looking, not where the preview is).
  const isNearOwnViewport = useValue('near-viewport-' + shape.id + (viewportId ?? ''),
    () => pageNearItsViewport(editor, shape, PREFETCH_PAGES, viewportId ? visibilityViewportPageBounds(editor, viewportId) : undefined),
    [editor, viewportId, shape.id, shape.x, shape.y, shape.props.w, shape.props.h])
  // A Paper ⇄ Lean section stays loaded on the main canvas (canCull); a
  // viewer's copy loads only what the viewer shows.
  const isNearViewport = isTemporaryMarkdownColumn || isInActiveViewport || isNearOwnViewport || (!viewportId && PAPER_LEAN_URL_RE.test(shape.props.url || ''))
  const routedElsewhere = pageHost.hidesPage(shape)

  // Send dark mode state to iframe content (semantic dark mode, no CSS invert)
  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe) return
    applyIframeDarkMode(iframe, isDark)
  }, [isDark])

  // How this viewer's cues step, for this page's format; a change applies at once.
  const cueFormat = isSlide ? 'slides' : 'chapters'
  useEffect(() => {
    const apply = () => { if (iframeRef.current) applyIframeCueTrigger(iframeRef.current, cueFormat) }
    apply()
    return subscribePref(apply)
  }, [cueFormat])

  const gestaltRef = useRef(gestalt)
  gestaltRef.current = gestalt
  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe) return
    applyIframeGestalt(iframe, gestalt)
  }, [gestalt])

  // The shape URL whose load produced a server error body instead of a
  // document, or null when the frame holds a document (or nothing has loaded
  // yet). Set from the load event, which fires for HTTP errors too. The
  // failure belongs to the URL that produced it: it is derived against the
  // current URL at render, so any URL change — the next rebuild's reload, a
  // retry — clears the placeholder with no effect to keep in sync.
  const [failedForUrl, setFailedForUrl] = useState<string | null>(null)
  const loadFailed = failedForUrl !== null && failedForUrl === shape.props.url

  // Also send on iframe load
  // `swapped`: the load was the frame controller's swap, which placed it itself.
  const handleIframeLoad = useCallback((swapped = false) => {
    const iframe = iframeRef.current
    if (!iframe?.contentWindow) return
    // A missing file loads "successfully" as far as the frame is concerned:
    // the 404 JSON body becomes the frame's whole document. Convert it to a
    // named placeholder here, where the load is observed, rather than letting
    // the raw body paint as the page.
    if (isFailedDocumentLoad(iframe)) {
      setFailedForUrl(shape.props.url || null)
    } else {
      setFailedForUrl(null)
    }
    // A reload of the document on screen that the controller did not place
    // gets the reader's step replayed into it (src/deckFramePlace.ts). A URL
    // naming a different document is a navigation and replays nothing.
    noteDeckFrameLoaded(shape.id, iframe.contentWindow, iframe.getAttribute('src') || shape.props.url || '', swapped, ownsPageLayoutRef.current)
    // Registers the element AND releases anyone waiting for this document — the
    // reload path needs to know its own navigation finished, not merely that
    // some load happened. A failed load finished too: holding its waiters to
    // the bound would stall every remap behind a document that already answered.
    layoutReadyCleanupRef.current?.()
    layoutReadyCleanupRef.current = noteHtmlIframeLoaded(shape.id, iframe, ownsPageLayoutRef.current)
    readPageInert(iframe)
    applyIframeDarkMode(iframe, isDark)
    applyIframeCueTrigger(iframe, isSlide ? 'slides' : 'chapters')
    applyIframeGestalt(iframe, gestaltRef.current)
    detachHostFrameRef.current?.()
    detachHostFrameRef.current = pageHost.attachFrame(iframe)
  }, [isDark, shape.id, shape.props.url, editor, readPageInert])

  // Listen for height reports from iframe content
  // Read current height from the store (not the closure) to avoid stale delta calculations
  // when multiple postMessages arrive between React re-renders
  useEffect(() => {
    // A navigation's second pass (after its document is opened, or after the
    // book names the project that owns its file) goes straight back into this
    // handler as though this copy's own frame had sent it. Posting it through
    // `window` instead lands with the parent as its source, and the own-frame
    // check below drops it -- which, from c8f9b3236 until this, left every
    // opened cross-project document unscrolled to its anchor.
    const renavigate = (data: Record<string, unknown>) =>
      handler(new MessageEvent('message', { data, source: iframeRef.current?.contentWindow ?? null }))
    // A DocView is another viewport of this deck. Mirror the canonical
    // frame's confirmed fragment state, so the clicker advances the copy
    // the writer can actually see as well as the canvas behind the HUD.
    const mirrorDocviewFragmentState = (e: MessageEvent) => {
      if (viewportId && iframeRef.current?.closest('.fleet-docview[data-document-view="true"]') &&
          e.data?.type === 'tlda-fragment-state' && e.data.shapeId === shape.id &&
          e.source === slideIframe(shape.id)?.contentWindow && e.source !== iframeRef.current?.contentWindow) {
        iframeRef.current?.contentWindow?.postMessage({
          type: 'tlda-fragment-goto', indexh: e.data.indexh, indexv: e.data.indexv, current: e.data.current,
        }, '*')
        return true
      }
      return false
    }
    const htmlDocLinkBounds = (e: MessageEvent) => {
      if (e.data?.shapeId !== shape.id) return null
      const current = editor.store.get(shape.id)
      if (!isHtmlPageShapeRecord(current)) return null
      const rect = e.data?.rect
      const docSize = e.data?.docSize
      if (!rect || typeof rect.offsetTop !== 'number') return null
      const docWidth = typeof docSize?.width === 'number' && docSize.width > 0 ? docSize.width : 800
      const scale = current.props.w / docWidth
      const linkH = Math.max(16, (typeof rect.height === 'number' ? rect.height : 16) * scale)
      const y = current.y + rect.offsetTop * scale
      const x = current.x + (typeof rect.offsetLeft === 'number' ? rect.offsetLeft : 0) * scale
      const w = Math.max(80, (typeof rect.width === 'number' ? rect.width : 80) * scale)
      const minH = current.props.h * 0.18
      const h = Math.max(minH, linkH * 8)
      return {
        current,
        scale,
        bounds: {
          x: current.x,
          y: Math.max(current.y, y - h / 2),
          w: current.props.w,
          h: Math.min(h, current.y + current.props.h - Math.max(current.y, y - h / 2)),
        },
        linkCenter: { x: x + w / 2, y: y + linkH / 2 },
      }
    }
    const htmlDocLinkLabel = (e: MessageEvent) => {
      const text = String(e.data?.text || '').trim()
      const line = e.data?.refLine ? `:${e.data.refLine}` : ''
      return text || e.data?.refLabel || (e.data?.refFile ? `${String(e.data.refFile).split('/').pop()}${line}` : 'reference')
    }
    const clearPageLinkHover = (hideViewer = false) => {
      pageLinkHoverSeqRef.current += 1
      if (pageLinkHoverTimerRef.current) {
        clearTimeout(pageLinkHoverTimerRef.current)
        pageLinkHoverTimerRef.current = null
      }
      if (pageLinkOutTimerRef.current) {
        clearTimeout(pageLinkOutTimerRef.current)
        pageLinkOutTimerRef.current = null
      }
      if (hideViewer) pageHost.dismissPreview()
    }
    const topLevelChipRect = (e: MessageEvent) => {
      const iframe = iframeRef.current
      const rect = e.data?.rect
      if (!iframe || !rect) return undefined
      const iframeRect = iframe.getBoundingClientRect()
      const scale = iframe.offsetWidth ? iframeRect.width / iframe.offsetWidth : 1
      return {
        left: iframeRect.left + rect.left * scale,
        top: iframeRect.top + rect.top * scale,
        right: iframeRect.left + rect.right * scale,
        bottom: iframeRect.top + rect.bottom * scale,
        width: rect.width * scale,
        height: rect.height * scale,
      }
    }
    const clearDocLinkTimers = () => {
      if (docLinkHoverTimerRef.current) {
        clearTimeout(docLinkHoverTimerRef.current)
        docLinkHoverTimerRef.current = null
      }
      if (docLinkOutTimerRef.current) {
        clearTimeout(docLinkOutTimerRef.current)
        docLinkOutTimerRef.current = null
      }
    }
    const docLinkOf = (e: MessageEvent, mapped: NonNullable<ReturnType<typeof htmlDocLinkBounds>>): ReaderDocLink => {
      const label = htmlDocLinkLabel(e)
      return {
        bounds: mapped.bounds,
        page: { y: mapped.current.y, h: mapped.current.props.h },
        label,
        refLabel: e.data?.refLabel || '',
        refKey: String(e.data?.refLabel || e.data?.refFile || label),
        lineKey: String(e.data?.refLine ?? Math.round(mapped.bounds.y)),
        chipRect: topLevelChipRect(e),
      }
    }
    const messages: Record<string, HtmlBridgeMessage> = {
      'tlda-page-link-hover': { shape: 'optional', handle: e => {
        if (!eyeTriggerOpens(e.data.eyeTrigger, linkPreviewMode())) return
        clearPageLinkHover(false)
        const seq = pageLinkHoverSeqRef.current
        const chipRect = topLevelChipRect(e)
        if (!chipRect) return
        const targetPath = typeof e.data.targetPath === 'string' ? e.data.targetPath : null
        const anchor = typeof e.data.anchor === 'string' ? e.data.anchor : null
        if (!anchor && !targetPath?.startsWith('/docs/')) return
        pageLinkHoverTimerRef.current = setTimeout(() => {
          pageLinkHoverTimerRef.current = null
          void pageHost.previewLink({ targetPath, anchor, pageUrl: shape.props.url || null }, chipRect, () => pageLinkHoverSeqRef.current === seq)
        }, eyeOpenDelayMs(e.data.eyeTrigger, 300))
      } },
      'tlda-page-link-out': { shape: 'optional', handle: e => {
        pageLinkHoverSeqRef.current += 1
        if (pageLinkHoverTimerRef.current) {
          clearTimeout(pageLinkHoverTimerRef.current)
          pageLinkHoverTimerRef.current = null
        }
        if (pageLinkOutTimerRef.current) {
          clearTimeout(pageLinkOutTimerRef.current)
          pageLinkOutTimerRef.current = null
        }
        const iframe = iframeRef.current
        const iframeRect = iframe?.getBoundingClientRect()
        const scale = iframe && iframeRect && iframe.offsetWidth ? iframeRect.width / iframe.offsetWidth : 1
        const screenX = iframeRect && typeof e.data.clientX === 'number'
          ? iframeRect.left + e.data.clientX * scale
          : null
        const screenY = iframeRect && typeof e.data.clientY === 'number'
          ? iframeRect.top + e.data.clientY * scale
          : null
        if (screenX !== null && screenY !== null && pageHost.previewHovered({ x: screenX, y: screenY })) return
        pageLinkOutTimerRef.current = setTimeout(() => {
          pageLinkOutTimerRef.current = null
          if (pageHost.previewHovered()) return
          pageHost.dismissPreview()
        }, 120)
      } },
      'tlda-pointerdown': { shape: 'optional', handle: () => {
        clearPageLinkHover(true)
      } },
      'tlda-doc-link-hover': { shape: 'optional', handle: e => {
        if (!eyeTriggerOpens(e.data.eyeTrigger, linkPreviewMode())) return
        clearDocLinkTimers()
        docLinkHoverTimerRef.current = setTimeout(() => {
          docLinkHoverTimerRef.current = null
          const mapped = htmlDocLinkBounds(e)
          if (!mapped) return
          pageHost.previewDocLink(docLinkOf(e, mapped))
        }, 300)
      } },
      'tlda-doc-link-out': { shape: 'required', handle: () => {
        clearDocLinkTimers()
        docLinkOutTimerRef.current = setTimeout(() => {
          docLinkOutTimerRef.current = null
          if (pageHost.previewHovered()) return
          pageHost.dismissPreview()
        }, 120)
      } },
      'tlda-doc-link-click': { shape: 'handler', handle: e => {
        clearDocLinkTimers()
        const mapped = htmlDocLinkBounds(e)
        if (!mapped) return
        pageHost.openDocLink(docLinkOf(e, mapped))
      } },
      'tlda-touches': { shape: 'required', handle: e => {
        const iframe = iframeRef.current
        const rect = iframe?.getBoundingClientRect()
        if (!iframe || !rect || !iframe.offsetWidth) return
        // Frame CSS px to screen px, off the same rect the wheel path uses.
        const s = rect.width / iframe.offsetWidth
        const pts = (e.data.points || []).map((p: { id: number; x: number; y: number }) => ({
          id: p.id,
          x: rect.left + p.x * s,
          y: rect.top + p.y * s,
        }))

        const interpreter = (touchInterpreterRef.current ||= new GestureInterpreter())
        // The interpreter lives in this window, so its clock must too. An iframe's
        // performance timeline restarts when that frame reloads; feeding that
        // timestamp into the surviving parent interpreter can move time backwards
        // and turn a pending deflation into an enormous scale step.
        const frame = interpreter.update(pts, performance.now())
        const { zoomSpeed } = editor.getCameraOptions()

        if (frame.count < 2) {
          if (isPinchingRef.current) {
            isPinchingRef.current = false
            interpreter.end()
            const zoom = editor.getZoomLevel()
            editor.dispatch({
              type: 'pinch', name: 'pinch_end',
              point: { x: lastOriginRef.current.x, y: lastOriginRef.current.y, z: zoom },
              delta: { x: 0, y: 0 },
              shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, accelKey: false,
            })
          }
          return
        }

        lastOriginRef.current = { x: frame.origin.x, y: frame.origin.y }

        if (!isPinchingRef.current) {
          isPinchingRef.current = true
          scaleOffsetRef.current = editor.getZoomLevel() ** (1 / zoomSpeed)
          editor.dispatch({
            type: 'pinch', name: 'pinch_start',
            point: { x: frame.origin.x, y: frame.origin.y, z: editor.getZoomLevel() },
            delta: { x: 0, y: 0 },
            shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, accelKey: false,
          })
          return
        }

        // Only a reading of "zooming" moves the zoom. A drag whose fingers
        // splayed a little stays a drag — the same rule the canvas follows,
        // because it is the same classifier.
        let zoom: number
        if (frame.kind === 'zooming') {
          const baseZoom = editor.getBaseZoom()
          const { zoomSteps } = editor.getCameraOptions()
          const min = (zoomSteps[0] * baseZoom) ** (1 / zoomSpeed)
          const max = (zoomSteps[zoomSteps.length - 1] * baseZoom) ** (1 / zoomSpeed)
          scaleOffsetRef.current = Math.min(max, Math.max(min, scaleOffsetRef.current * frame.scale))
          zoom = scaleOffsetRef.current ** zoomSpeed
        } else {
          scaleOffsetRef.current = editor.getZoomLevel() ** (1 / zoomSpeed)
          zoom = editor.getZoomLevel()
        }

        editor.dispatch({
          type: 'pinch', name: 'pinch',
          point: { x: frame.origin.x, y: frame.origin.y, z: zoom },
          // Already screen px: the points were converted before the interpreter
          // ever saw them, so its pan is in screen px too.
          delta: { x: frame.pan.x, y: frame.pan.y },
          shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, accelKey: false,
        })
      } },
      'tlda-wheel': { shape: 'required', handle: e => {
        // Forward wheel events from this iframe bridge directly to TLDraw's editor.dispatch
        // (synthetic DOM WheelEvents don't reach @use-gesture's internal handler).
        const { deltaX, deltaY, ctrlKey, metaKey } = e.data
        const iframe = iframeRef.current
        const iframeRect = iframe?.getBoundingClientRect()
        // A position inside an iframe is measured in that frame's own CSS pixels —
        // a transform on an ancestor is invisible from inside — while TLDraw's
        // wheel event speaks screen pixels of the top-level document. This is the
        // only side that can see both, so convert here, off the same rect either
        // way so the point and the delta land in one coordinate system.
        const scale = iframeRect && iframe?.offsetWidth ? iframeRect.width / iframe.offsetWidth : 1
        // The anchor is a position, so it always converts. The delta is not always
        // a position: the bridge's touch path derives it from clientX and it is a
        // distance in frame pixels, but a wheel delta is a device unit no transform
        // ever touched. The bridge says which one it sent.
        const deltaScale = e.data.deltaInFramePx ? scale : 1
        const point = typeof e.data.clientX === 'number' && typeof e.data.clientY === 'number' && iframeRect
          ? new Vec(iframeRect.left + e.data.clientX * scale, iframeRect.top + e.data.clientY * scale)
          : new Vec(editor.inputs.currentScreenPoint.x, editor.inputs.currentScreenPoint.y)
        // Negate deltas: browser wheel deltaY>0 = scroll down, but TLDraw's
        // internal convention (from @use-gesture) uses negative = pan down.
        editor.dispatch({
          type: 'wheel',
          name: 'wheel',
          delta: new Vec(-(deltaX || 0) * deltaScale, -(deltaY || 0) * deltaScale, 0),
          point,
          shiftKey: false,
          altKey: false,
          ctrlKey: !!ctrlKey,
          metaKey: !!metaKey,
          accelKey: !!(ctrlKey || metaKey),
        })
      } },
      'tlda-text-selection': { shape: 'required', handle: e => {
        pageHost.textSelected(e.data)
      } },
      'tlda-navigate': { shape: 'optional', handle: e => {
        clearPageLinkHover(true)
        pageHost.followLink(e.data, renavigate)
      } },
      'tlda-navigate-rel': { shape: 'optional', handle: e => {
        pageHost.followRelative(e.data.direction === 'next' ? 'next' : 'prev')
      } },
      'tlda-doc-health': { shape: 'required', handle: e => {
        const report = e.data.report as DocHealthReport
        htmlDocHealth.set(shape.id, report)
        setDocHealth(report)
      } },
      'tlda-headings': { shape: 'required', layout: true, handle: e => {
        htmlHeadingPositions.set(shape.id, e.data.positions)
        if (Array.isArray(e.data.outline)) setHtmlHeadingOutline(shape.id, e.data.outline)
        retryPendingPaneActivation(shape.id)
      } },
      'tlda-scrolly-regions': { shape: 'required', layout: true, handle: e => {
        htmlScrollyRegions.set(shape.id, e.data.regions)
      } },
      'tlda-fragment-state': { shape: 'required', handle: e => {
        const indexh = Number(e.data.indexh) || 0
        const indexv = Number(e.data.indexv) || 0
        // A remounted frame of the shape's own is sent back to the reader's
        // place once, on its start-up report (src/deckFramePlace.ts).
        const cause = !('cause' in e.data) ? undefined : typeof e.data.cause === 'string' ? e.data.cause : null
        const back = noteDeckFragmentReport(shape.id, (e.source as Window | null) ?? null, { indexh, indexv, current: Number(e.data.current) || 0 }, ownsPageLayout, cause)
        // Tagged as the app's own, so a slide hover does not take it for the reader stepping.
        if (back) iframeRef.current?.contentWindow?.postMessage({ type: 'tlda-fragment-goto', ...back, requestId: `fragment-restore:${shape.id}` }, '*')
      } },
      'tlda-figures': { shape: 'required', layout: true, handle: e => {
        pageHost.figuresReported(e.data)
      } },
      'tlda-mermaid-diagrams': { shape: 'required', layout: true, handle: e => {
        pageHost.mermaidReported(Array.isArray(e.data.diagrams) ? e.data.diagrams : [])
      } },
      'tlda-element-position': { shape: 'required', handle: e => {
        pageHost.showElement({ offsetTop: e.data.offsetTop, docWidth: e.data.docWidth })
      } },
      'tlda-slide-ready': { shape: 'required', handle: () => {
        // A (re)loaded deck starts with native controls visible; re-assert the
        // handshake state so a navigator that is already up hides them again.
        // This is what keeps a rebuild from stranding the deck bare or native.
        if (String(shape.props.url || '').includes('_tldaDeck=1')) {
          // The writing arrangement is navigated by the canvas. Native Reveal
          // arrows describe presentation state, not this vertical scroll view.
          postDeckNavActive(shape.id, deckArrangementOptions(shape.props.url).mode === 'vertical' || isDeckNavActive(shape.id))
        }
      } },
      'tlda-slide-background': { shape: 'required', handle: e => {
        if (typeof e.data.color === 'string') {
          window.document.documentElement.style.setProperty('--tlda-slide-background', e.data.color)
        }
      } },
      'tlda-deck-extent': { shape: 'required', handle: e => {
        // The initial main frame is visible before load/fonts publish its ref.
        // Reply to its own DOM frame; replacements still use the committed ref.
        const frame = iframeRef.current ?? (!viewportId ? slideIframe(shape.id) : null)
        const target = frame?.contentWindow
        if (!target || e.source !== target) return
        // The deck reports its address space; we answer with where each address
        // goes. Reveal gives existence and address, tlda gives position — this
        // exchange is the whole of the coordinate frame. Content heights ride
        // along once measured so an overflowing slide grows its own box
        // instead of being cropped by it; absent until the bridge settles.
        const layout = deckLayout(withMeasuredHeights(e.data.slides || []), {
          width: e.data.width,
          height: e.data.height,
          ...deckArrangementOptions(shape.props.url || ''),
        })
        target.postMessage(
          { type: 'tlda-deck-layout', layout }, '*',
        )
        // The frames are this same layout, drawn as canvas overlays below —
        // one source of position, read twice, never two answers.
        setDeckFrameRects(layout.rects)
        // The canvas's own frame, not a viewer's copy: keep the slide being
        // looked at where it is on screen while the strip re-lays out.
        if (!viewportId) {
          recordLiveDeckLayout(shape.id, layout)
          holdDeckStill(editor, shape.id, layout.rects, deckArrangementOptions(shape.props.url || '').mode === 'vertical' ? 'y' : 'x')
        }
        // The shape is the whole strip, so the CANVAS pans across the slides
        // rather than the iframe scrolling between them.
        const deckShape = editor.store.get(shape.id)
        if (!isHtmlPageShapeRecord(deckShape)) return
        if (
          Math.abs(layout.stripWidth - deckShape.props.w) > 5 ||
          Math.abs(layout.stripHeight - deckShape.props.h) > 5
        ) {
          pageHost.setMeasuredSize({ w: layout.stripWidth, h: layout.stripHeight }, 'deck')
        }
      } },
      'tlda-resize': { shape: 'required', layout: true, handle: e => {
        const current = editor.store.get(shape.id) as any
        if (!current) return
        retryPendingPaneActivation(shape.id)
        // A deck's size is its strip, set from the layout above. The bridge's
        // own height reports measure ONE slide, so letting them through would
        // fight the strip — and that path only ever climbs (minH = current h).
        if (current.props.url?.includes('_tldaDeck=1')) return
        const isSlideShape = current.props.url?.includes('_tldaH=')
        const minH = isSlideShape ? current.props.h : 200
        const newH = Math.max(minH, 200, Math.round(e.data.height))
        if (heldDecreaseRef.current) { clearTimeout(heldDecreaseRef.current); heldDecreaseRef.current = null }
        if (newH < current.props.h - 5 && !settledResizeReports.has(e) &&
          performance.now() - frameSwappedAtRef.current < FRAME_SWAP_SETTLE_MS) {
          const { data, source } = e
          heldDecreaseRef.current = setTimeout(() => {
            heldDecreaseRef.current = null
            const settled = new MessageEvent('message', { data, source })
            settledResizeReports.add(settled)
            window.dispatchEvent(settled)
          }, FRAME_SWAP_DECREASE_HOLD_MS)
          return
        }
        const hasMarkingChrome = Boolean(iframeRef.current?.contentDocument?.querySelector('.tlda-marking-pick'))
        if (hasMarkingChrome && markingDocumentWidthRef.current === null) {
          // The answer is deliberately outside the chapter column. Remember
          // the chapter's width before that overflow is reported so opening a
          // student pane cannot resize the page and reflow every paragraph.
          markingDocumentWidthRef.current = current.props.w
        } else if (!hasMarkingChrome) {
          markingDocumentWidthRef.current = null
        }
        const documentW = isSlideShape ? null : htmlPageDocumentWidth(iframeRef.current)
        const newW = markingDocumentWidthRef.current
          ?? (documentW ? Math.max(current.props.w, documentW) : current.props.w)
        if (Math.abs(newH - current.props.h) > 5 || Math.abs(newW - current.props.w) > 5) {
          pageHost.setMeasuredSize({ w: newW, h: newH }, isSlideShape ? 'slide' : 'page')
        }
      } },
    }
    const handler = createHtmlBridgeDispatcher({
      shapeId: shape.id,
      ownWindow: () => iframeRef.current?.contentWindow,
      ownsPageLayout,
      foreign: mirrorDocviewFragmentState,
      messages,
    })
    window.addEventListener('message', handler)
    return () => {
      if (!viewportId) clearLiveDeckLayout(shape.id)
      window.removeEventListener('message', handler)
      if (heldDecreaseRef.current) { clearTimeout(heldDecreaseRef.current); heldDecreaseRef.current = null }
      if (docLinkHoverTimerRef.current) clearTimeout(docLinkHoverTimerRef.current)
      if (docLinkOutTimerRef.current) clearTimeout(docLinkOutTimerRef.current)
      pageLinkHoverSeqRef.current += 1
      if (pageLinkHoverTimerRef.current) clearTimeout(pageLinkHoverTimerRef.current)
      if (pageLinkOutTimerRef.current) clearTimeout(pageLinkOutTimerRef.current)
    }
  }, [shape.id, editor, ownsPageLayout])

  // A published copy renders shapes synced from every other copy: a url
  // authored under the live root 404s on a project-pages subpath, where the
  // same bytes answer under this copy's base. Re-root render-locally — the
  // room keeps whatever each author wrote, and each reader reads its own.
  const storedShapeUrl = shape.props.url ?? ''
  const shapeSrcUrl = exporting
    ? storedShapeUrl
    : PAGES_FROM === 'files'
      ? resolveShapeUrlForServeBase(storedShapeUrl, FILES_BASE, window.location.origin)
      : resolveShapeUrlForCurrentPage(
          storedShapeUrl,
          project?.pages.find(page => page.shapeId === shape.id)?.src,
          window.location.origin,
        )
  // Pass shape ID and auth token to iframe
  const urlWithParams = shapeSrcUrl
    ? pageHost.authorizeUrl(shapeSrcUrl + (shapeSrcUrl.includes('?') ? '&' : '?') + `_tldaShape=${shape.id}`)
    : ''
  const iframeTitle = htmlPageIframeTitle(shape)

  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe) return
    let detach: (() => void) | undefined
    const attach = () => {
      detach?.()
      detach = undefined
      // Same-origin rendered pages expose their surface directly. Cross-origin
      // pages retain their native controls and do not expose a DOM to us.
      const doc = iframe.contentDocument
      if (doc) {
        const pencil = attachBrowsePencilGestures(editor, doc, iframe)
        const isPaperLean = Boolean(project?.projectName && PAPER_LEAN_URL_RE.test(shape.props.url || ''))
        // A Paper ⇄ Lean section is generated from the Lean, which is read on
        // the canvas and never edited from it: it has no source to open.
        const source = isPaperLean ? () => {} : pageHost.attachDocument(doc, shape)
        const paperLean = project?.projectName && isPaperLean
          ? (root: Document | HTMLElement) => attachPaperLeanSourceClick(root,
              (target, _page, label, _fromLabel, link) => { void pageHost.openLeanName({ target, label, link, frame: iframe }) },
              (target, label) => pageHost.hintLeanName(target, label),
              message => pageHost.reportLeanError(message),
              link => pageHost.alignLeanWithPrinted(link))
          : null
        const leanSource = paperLean ? paperLean(doc) : () => {}
        // Resting on Lean code shows the type Lean elaborated for the term
        // under the pointer (src/leanTypeHover.ts): a line of text, never a card.
        const leanTypes = paperLean ? attachLeanTypeHover(doc) : () => {}
        // A Lean name's preview opens from the eye before it (src/previewEye.ts),
        // as a paper link's does: resting on or clicking the eye, per Link
        // previews. Clicking the name itself is the column's own click above.
        let leanEyeTimer: ReturnType<typeof setTimeout> | null = null
        let leanEyes = () => {}
        if (paperLean) {
          // Nothing in the column folds (server/lib/paper-lean.mjs). A section
          // built before that still carries folds: shown open, with no toggle,
          // so nothing in it opens or closes under the reader.
          if (!doc.querySelector('style[data-tlda-paper-lean-unfolded]')) {
            const style = doc.createElement('style')
            style.dataset.tldaPaperLeanUnfolded = ''
            style.textContent = 'details > summary { display: none; }'
            ;(doc.head || doc.documentElement).appendChild(style)
          }
          for (const fold of doc.querySelectorAll('details')) fold.open = true
          doc.addEventListener('toggle', event => {
            const fold = event.target as HTMLDetailsElement
            if (fold?.tagName === 'DETAILS' && !fold.open) fold.open = true
          }, true)
          if (!doc.querySelector('style[data-tlda-preview-eye]')) {
            const style = doc.createElement('style')
            style.dataset.tldaPreviewEye = ''
            style.textContent = PREVIEW_EYE_CSS
            ;(doc.head || doc.documentElement).appendChild(style)
          }
          insertPreviewEyes(doc, LEAN_LINK_SELECTOR)
          leanEyes = bindPreviewEyes(doc, LEAN_LINK_SELECTOR, {
            open(link, _eye, trigger) {
              if (leanEyeTimer) clearTimeout(leanEyeTimer)
              leanEyeTimer = setTimeout(() => {
                leanEyeTimer = null
                const label = link.dataset.leanJumpLabel
                if (label) void pageHost.previewLeanName({ target: link.dataset.leanJumpTarget || '', label, link, frame: iframe }, trigger === 'click')
              }, eyeOpenDelayMs(trigger, 300))
            },
            close(_link, _eye, _related, dismiss) {
              if (leanEyeTimer) { clearTimeout(leanEyeTimer); leanEyeTimer = null }
              if (dismiss) return
              setTimeout(() => {
                if (!pageHost.previewHovered()) pageHost.dismissPreview()
              }, 120)
            },
          })
        }
        const leanHover = () => { if (leanEyeTimer) clearTimeout(leanEyeTimer); leanEyes() }
        detach = () => { pencil(); source(); leanSource(); leanTypes(); leanHover() }
      }
    }
    iframe.addEventListener('load', attach)
    attach()
    return () => { iframe.removeEventListener('load', attach); detach?.() }
  }, [editor, isNearViewport, routedElsewhere, urlWithParams, loadFailed, frameEpoch, project?.projectName, shape.props.source, shape.id])

  // Re-request a placeholder's document. A failure can be transient — a reload
  // that landed mid-publish — so the placeholder offers the retry rather than
  // waiting for the next rebuild. The new token makes the frame re-fetch rather
  // than replay the error document it holds, and the URL change clears the
  // placeholder, since the failure is derived against the current URL.
  const retryFailedLoad = useCallback(() => {
    if (!previewUrl) return
    setRetried({ sourceUrl: previewUrl, url: htmlPageReloadUrl(previewUrl, Date.now()) })
  }, [previewUrl])

  const failedLoadName = (() => {
    const source = String(shape.props.source || '').trim()
    if (source) return source
    try {
      const path = new URL(failedForUrl || shape.props.url || '', window.location.origin).pathname
      const file = path.split('/').filter(Boolean).pop()
      if (file) return decodeURIComponent(file)
    } catch { /* fall through to the raw URL */ }
    return failedForUrl || shape.props.url || 'this document'
  })()

  return (
    <HTMLContainer>
      <div className="document-download-host" style={{
        width: shape.props.w,
        height: shape.props.h,
        position: 'relative',
        pointerEvents: iframeActive ? 'auto' : 'none',
      }}
      // The content layer below is `pointer-events: none` while inert, so the
      // tap has to be caught out here, where events still land. Nothing is
      // stopped or consumed — tldraw's listeners are ancestors and still see
      // everything, which is what keeps the pinch working.
      {...(isPageInert && iframeActive
        ? { onPointerDown: onInertPointerDown, onPointerUp: onInertPointerUp }
        : {})}
      >
        {pageHost.pageHeader(shape, urlWithParams)}
        {/* =====================================================================
            DO NOT CHANGE — SLIDE UNCLIPPING INVARIANT (Skip, 2026-11-05):
            "slide rects shouldn't clip / like if content overflows fking let it.
             if there's a faint line through it who gives a fuck / just make shit
             less brittle plz like designing around correct measurement or wahtever
             like not cool"
            "re unclipping: like this fucking like it was done and then it wasn't.
             so a comment is warranted imo / saying like don't change"

            A browser <iframe> clips its painted contents at the <iframe>'s own
            DOM width/height regardless of `overflow: visible` inside or outside
            it. If the deck <iframe> is sized to `100%` of `shape.props.h`
            (1000px authored height), any slide content extending past 1000px
            before or without `measuredHeight` growth is hard-clipped by the
            bottom edge of the <iframe> right at the faint slide frame line.
            Giving deck iframes 4000px of transparent bottom/right bleed ensures
            slides NEVER clip at the slide rect boundary, while `deckFrameRects`
            below still draw the faint 1px slide frames at exact authored rects.
            ===================================================================== */}
        <div style={{
          width: '100%',
          height: '100%',
          overflow: 'visible',
          pointerEvents: iframePointerActive ? 'auto' : 'none',
          // Positioning context for the deck frame overlays below. No visual
          // change on its own: no offsets, no stacking change.
          position: 'relative',
        }}>
          {isNearViewport && !routedElsewhere && urlWithParams && !loadFailed ? (
            <div style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: isDeckShape ? shape.props.w + 4000 : '100%',
              height: isDeckShape ? shape.props.h + 4000 : '100%',
              overflow: 'visible',
            }}>
            <HtmlPageFrame
              frameRef={iframeRef}
              title={iframeTitle}
              url={urlWithParams}
              active={iframePointerActive}
              isFailed={isFailedDocumentLoad}
              // Only a reload of the document on screen is brought to where
              // it is, read from the visible frame itself.
              address={nextUrl => deckReloadAddress(shape.id, iframeRef.current, nextUrl)}
              onCommit={swapped => {
                const frame = iframeRef.current
                if (!frame) return
                if (frameCommittedRef.current) frameSwappedAtRef.current = performance.now()
                frameCommittedRef.current = true
                handleIframeLoad(swapped)
                setFrameEpoch(epoch => epoch + 1)
              }}
              onError={(url, error) => {
                noteHtmlIframeUpdateFailed(shape.id, url)
                showNavigateToast(editor, shape.id, `Could not update this page. The previous version is still visible.\n${error}`)
              }}
              onDispose={(frame) => {
                if (!iframeRef.current || iframeRef.current === frame) {
                  layoutReadyCleanupRef.current?.()
                  layoutReadyCleanupRef.current = null
                }
                if (htmlIframeElements.get(shape.id) === frame) htmlIframeElements.delete(shape.id)
                detachHostFrameRef.current?.()
                detachHostFrameRef.current = null
              }}
            />
            </div>
          ) : loadFailed ? (
            <div style={{
              width: '100%',
              height: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              pointerEvents: 'auto',
            }}>
              <div style={{
                maxWidth: '80%',
                padding: '16px 20px',
                borderRadius: '8px',
                background: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.04)',
                boxShadow: 'inset 0 0 0 1px color-mix(in srgb, currentColor 14%, transparent)',
                color: isDark ? 'rgba(255,255,255,0.75)' : 'rgba(0,0,0,0.65)',
                fontSize: '13px',
                lineHeight: '1.5',
                fontFamily: '-apple-system, sans-serif',
                textAlign: 'center',
              }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>{failedLoadName}</div>
                <div>Not built — the server has no copy at this address.</div>
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); retryFailedLoad() }}
                  style={{
                    marginTop: 10,
                    padding: '4px 14px',
                    borderRadius: 6,
                    border: '1px solid color-mix(in srgb, currentColor 25%, transparent)',
                    background: 'transparent',
                    color: 'inherit',
                    fontSize: 12,
                    cursor: 'pointer',
                  }}
                >
                  Retry
                </button>
              </div>
            </div>
          ) : (
            <div style={{
              width: '100%',
              height: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: isDark ? 'rgba(255,255,255,0.2)' : 'rgba(0,0,0,0.15)',
              fontSize: '14px',
              fontFamily: '-apple-system, sans-serif',
            }}>
              {urlWithParams ? 'Loading...' : ''}
            </div>
          )}
          {/* Deck slide frames. Outset from each slide rect so the hairline
              sits in whitespace, never on content — and painted out here
              because the iframe viewport clips anything outside it. Border-box
              keeps the stroke exactly on the outset; pointer-events none so
              browse and text selection pass through to the slide. Gated on a
              deck URL as well as the extent state, so stale rects never paint
              on a shape whose URL stopped being a deck. */}
          {isNearViewport && urlWithParams && isDeckShape && deckFrameRects?.map(rect => (
            <div
              key={rect.index}
              aria-hidden
              style={{
                position: 'absolute',
                left: rect.x - DECK_FRAME_OUTSET,
                top: rect.y - DECK_FRAME_OUTSET,
                width: rect.width + DECK_FRAME_OUTSET * 2,
                height: rect.height + DECK_FRAME_OUTSET * 2,
                boxSizing: 'border-box',
                border: '1px solid rgba(15, 23, 42, 0.14)',
                pointerEvents: 'none',
              }}
            />
          ))}
          {isNearViewport && urlWithParams && isDeckShape && !!deckFrameRects?.length
            ? pageHost.deckOverlay(shape, deckFrameRects)
            : null}
        </div>
        {/* Shown only when something is broken or unmeasurable — a badge on every
            healthy chapter is a badge nobody reads. The title carries the
            renderer's own message, which names the macro at fault. */}
        {docHealth && (docHealth.broken?.length > 0 || (docHealth.unknown?.length ?? 0) > 0) && (
          <div
            title={[...(docHealth.broken ?? []), ...(docHealth.unknown ?? [])]
              .map((k) => {
                const probe = docHealth[k as 'math' | 'webr' | 'reveal' | 'images']
                return `${k}: ${probe?.why || 'broken'}${probe?.detail ? ` — ${probe.detail}` : ''}${probe?.error ? ` — ${probe.error}` : ''}`
              })
              .join('\n')}
            style={{
              position: 'absolute',
              top: 8,
              right: 8,
              zIndex: 3,
              pointerEvents: 'auto',
              padding: '3px 8px',
              borderRadius: 4,
              background: isDark ? 'rgba(120,20,20,0.85)' : 'rgba(204,0,0,0.9)',
              color: '#fff',
              fontFamily: '-apple-system, sans-serif',
              fontSize: 11,
              fontWeight: 500,
              letterSpacing: '0.01em',
              cursor: 'default',
            }}
            onPointerDown={stopEventPropagation}
          >
            {docHealth.broken?.length
              ? `${docHealth.broken.join(', ')} did not render`
              : `could not check ${(docHealth.unknown ?? []).join(', ')}`}
          </div>
        )}
        {/* Slides: full-size overlay captures wheel events in parent context,
            avoiding the Safari postMessage round-trip for scroll gestures */}
        {isSlide && !iframeActive && (
          <div style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'auto',
            zIndex: 1,
          }} />
        )}
      </div>
    </HTMLContainer>
  )
}
