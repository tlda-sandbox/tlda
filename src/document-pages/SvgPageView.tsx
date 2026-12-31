import {
  BaseBoxShapeUtil,
  getViewportPageBounds,
  HTMLContainer,
  T,
  useEditor,
  useValue,
  type Box,
  type TLShape,
  type TLViewport,
} from 'tldraw'
import { useContext, useEffect, useMemo, useRef } from 'react'
import { probe } from '../perf-probe'
import { injectWordSpaces } from '../svgWordSpaces'
import type { SvgReaderHost, ReaderSvgPage, ReaderTintRegion } from './readerHost'
import { isPhoneViewport } from '../phoneViewport'
import { ProjectContext } from '../PanelContext'
import { SPATIAL_MAP_ZOOM } from '../spatialDocumentWorld'
import { getOptionalVisibilityViewport, useVisibilityViewportId } from '../shapes/useIsInViewport'
import { pageFontsLoaded, sameSvgPage, scaleSvgPage, scopeSvgPageFonts } from '../svgPageSurface'
import { rewriteSvgPageLinks } from '../shapes/svgPageLinks'

import { LeanReadingLinks } from '../shapes/LeanReadingLinks'

/**
 * The typeset page's shape util. A front end registers a subclass that names
 * its host; everything else about the shape is the same for every front end.
 */
export abstract class SvgPageShapeUtilBase extends BaseBoxShapeUtil<any> {
  static override type = 'svg-page' as const
  /** The front end these pages are drawn for. */
  abstract readonly host: SvgReaderHost
  static override props = {
    w: T.number,
    h: T.number,
    pageIndex: T.number,
    version: T.optional(T.number),
    compareRef: T.optional(T.string),
    compareHash7: T.optional(T.string),
  }

  getDefaultProps() {
    return { w: 800, h: 1035, pageIndex: 0 }
  }

  canSelect = () => false
  override canEdit = () => false
  override canResize = () => false
  override isAspectRatioLocked = () => true
  override hideRotateHandle = () => true
  override canBind = () => false

  override canCull(shape: TLShape, viewport?: TLViewport) {
    if ((viewport?.camera.z ?? this.editor.getZoomLevel()) <= SPATIAL_MAP_ZOOM) return true
    const bounds = this.editor.getShapePageBounds(shape.id)
    if (!bounds) return true
    const view = viewport ? getViewportPageBounds(viewport) : this.editor.getViewportPageBounds()
    // Look ahead along this column while keeping the regular horizontal cull.
    return bounds.minX > view.maxX || bounds.maxX < view.minX || !isInSvgPageBuffer(bounds, view)
  }

  component(shape: any) {
    return <SpatialLodSvgPage shape={shape} host={this.host} />
  }

  backgroundComponent(shape: any) {
    return <SvgPageBackground shape={shape} />
  }

  getIndicatorPath(shape: any) {
    const path = new Path2D()
    path.rect(0, 0, shape.props.w, shape.props.h)
    return path
  }

  indicator(shape: any) {
    return <rect width={shape.props.w} height={shape.props.h} />
  }
}

function SpatialLodSvgPage({ shape, host }: { shape: any; host: SvgReaderHost }) {
  const editor = useEditor()
  const viewportId = useVisibilityViewportId()
  const mapLevel = useValue(
    `spatial-lod-svg-${shape.id}`,
    () => {
      if (!viewportId) return editor.getZoomLevel() <= SPATIAL_MAP_ZOOM
      const viewport = getOptionalVisibilityViewport(editor, viewportId)
      return !viewport || viewport.camera.z <= SPATIAL_MAP_ZOOM
    },
    [editor, shape.id, viewportId],
  )
  if (mapLevel) {
    return <HTMLContainer><MapPagePlaceholder shape={shape} /></HTMLContainer>
  }
  return <SvgPageComponent shape={shape} host={host} />
}

function MapPagePlaceholder({ shape }: { shape: any }) {
  return (
    <div
      style={{
        width: shape.props.w,
        height: shape.props.h,
        background: 'color-mix(in srgb, var(--tlda-canvas-background, #f8fafb) 35%, white)',
        boxShadow: 'inset 0 0 0 1px color-mix(in srgb, currentColor 14%, transparent)',
      }}
    />
  )
}

// Number of page-heights beyond the viewport to keep SVG content injected
const IS_PHONE = isPhoneViewport()
const VIEWPORT_BUFFER_PAGES = IS_PHONE ? 4 : 2

function isInSvgPageBuffer(bounds: Box, viewport: Box) {
  const margin = bounds.h * VIEWPORT_BUFFER_PAGES
  return bounds.maxY > viewport.minY - margin && bounds.minY < viewport.maxY + margin
}

// Cache processed SVG HTML (post-fonts + word spaces + link processing) keyed by shape ID.
// Avoids re-running the expensive injectWordSpaces on scroll-back re-injection.
const processedSvgCache = new Map<string, { svgText: string; html: string }>()

const BLUE_LINK_RE = /^(?:\d+(?:\.\d+)*|[A-Z](?:\.?\d+)*)$/

function installSyntheticRefLinks(svgEl: SVGSVGElement) {
  const candidates = svgEl.querySelectorAll<SVGElement>('text[fill], tspan[fill]')
  for (const el of candidates) {
    if (el.closest('a')) continue
    const fill = (el.getAttribute('fill') || '').toLowerCase()
    if (
      fill !== '#00f' && fill !== '#0000ff' && fill !== 'blue' && fill !== 'rgb(0,0,255)' &&
      fill !== '#0ff' && fill !== '#00ffff' && fill !== 'cyan' && fill !== 'rgb(0,255,255)'
    ) continue

    const label = (el.textContent || '').trim()
    if (!BLUE_LINK_RE.test(label)) continue

    el.setAttribute('data-anchor', label)
    el.setAttribute('data-title', label)
    el.style.cursor = 'pointer'
    el.style.pointerEvents = 'all'
  }
}

// Queue injectWordSpaces work one page per idle frame to avoid main-thread freeze on load.
type WordSpaceJob = () => void
const wordSpaceQueue: WordSpaceJob[] = []
let wordSpaceScheduled = false

function enqueueWordSpaces(job: WordSpaceJob) {
  wordSpaceQueue.push(job)
  if (!wordSpaceScheduled) {
    wordSpaceScheduled = true
    scheduleNextWordSpace()
  }
}

function scheduleNextWordSpace() {
  if (typeof requestIdleCallback !== 'undefined') {
    requestIdleCallback(drainWordSpaceQueue, { timeout: 1500 })
  } else {
    setTimeout(drainWordSpaceQueue, 0)
  }
}

function drainWordSpaceQueue() {
  const job = wordSpaceQueue.shift()
  if (job) {
    job()
    if (wordSpaceQueue.length > 0) {
      scheduleNextWordSpace()
    } else {
      wordSpaceScheduled = false
    }
  } else {
    wordSpaceScheduled = false
  }
}

function SvgPageComponent({ shape, host }: { shape: any; host: SvgReaderHost }) {
  const editor = useEditor()
  const viewportId = useVisibilityViewportId()
  const containerRef = useRef<HTMLDivElement>(null)
  const doc = useContext(ProjectContext)
  const projectName = doc?.projectName || ''

  // Track what's currently injected so we skip redundant DOM work
  const injectedRef = useRef<string | null>(null)
  // Cached text element Y-positions for fast tinting (rebuilt on SVG injection)
  const textYCacheRef = useRef<{ el: SVGTextElement; y: number }[]>([])
  // A rebuilt page that is mounted but not yet shown (see showWhenReady below)
  const incomingRef = useRef<ChildNode[] | null>(null)


  // Track whether this page is vertically near the viewport (±2 pages buffer).
  // Horizontal panning should not unload/reload page SVGs.
  const isNearViewport = useValue('near-viewport-' + shape.id, () => {
    const viewport = viewportId ? getOptionalVisibilityViewport(editor, viewportId) : null
    if (viewportId && !viewport) return true
    const view = viewport ? getViewportPageBounds(viewport) : editor.getViewportPageBounds()
    const bounds = editor.getShapePageBounds(shape.id)
    return !!bounds && isInSvgPageBuffer(bounds, view)
  }, [editor, shape.id, viewportId])
  const page = useMemo<ReaderSvgPage>(() => ({
    editor, shapeId: shape.id, pageIndex: shape.props.pageIndex, w: shape.props.w, h: shape.props.h,
    compareRef: shape.props.compareRef, compareHash7: shape.props.compareHash7,
  }), [editor, shape.id, shape.props.pageIndex, shape.props.w, shape.props.h, shape.props.compareRef, shape.props.compareHash7])
  const pageHost = host.useSvgPage(page, isNearViewport, containerRef)
  const svgText = pageHost.text
  const highlights = pageHost.tints
  const highlightsRef = useRef(highlights)
  highlightsRef.current = highlights


  // Inject or clear SVG based on viewport proximity
  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    if (!isNearViewport || !svgText) {
      // Off-screen: clear DOM to free memory
      if (injectedRef.current !== null) {
        el.innerHTML = ''
        injectedRef.current = null
        incomingRef.current = null
        textYCacheRef.current = []
      }
      return
    }

    // Already injected this exact content — skip
    if (injectedRef.current === svgText) return

    // Rebuilt, but nothing on it changed: leave the page that is up alone.
    if (injectedRef.current !== null && sameSvgPage(injectedRef.current, svgText)) {
      const processed = processedSvgCache.get(shape.id)
      if (processed?.svgText === injectedRef.current) processed.svgText = svgText
      injectedRef.current = svgText
      return
    }
    // A newer build replaces one still waiting for its fonts.
    incomingRef.current?.forEach(node => node.remove())
    incomingRef.current = null

    // Check for cached processed HTML (avoids re-running expensive injectWordSpaces on scroll-back)
    const cacheEntry = processedSvgCache.get(shape.id)
    if (cacheEntry && cacheEntry.svgText === svgText) {
      el.innerHTML = cacheEntry.html
      injectedRef.current = svgText
      const svgEl = el.querySelector('svg')
      if (svgEl) {
        const textEls = svgEl.querySelectorAll('text')
        const tCache: { el: SVGTextElement; y: number }[] = new Array(textEls.length)
        for (let i = 0; i < textEls.length; i++) {
          tCache[i] = { el: textEls[i], y: parseFloat(textEls[i].getAttribute('y') || '0') }
        }
        textYCacheRef.current = tCache
      } else {
        textYCacheRef.current = []
      }
      applyTinting(textYCacheRef.current, highlights)
      return
    }

    const svgInjectTimer = probe.start('svg', 'svg-inject')
    const template = el.ownerDocument.createElement('template')
    template.innerHTML = svgText
    const svgEl = template.content.querySelector('svg')
    scopeSvgPageFonts(svgEl)
    scaleSvgPage(svgEl)
    const replacing = injectedRef.current !== null && el.childNodes.length > 0
    injectedRef.current = svgText

    // Runs once this page is the one on screen: everything here measures it, or
    // records it for the readers of the page in view.
    const zoomThen = editor.getZoomLevel()
    const finish = () => {
      // Inject space characters between positioned SVG text fragments so native
      // browser text selection produces readable text (with word breaks).
      // Must wait for fonts to load; queue one page per idle frame to avoid
      // blocking the main thread when multiple pages load simultaneously.
      if (svgEl) {
        document.fonts.ready.then(() => {
          enqueueWordSpaces(() => {
            // Not if it has been replaced, or a newer build is about to replace it.
            if (!containerRef.current || svgEl.parentNode !== containerRef.current || incomingRef.current || injectedRef.current === null) return
            const wsTimer = probe.start('svg', 'svg-word-spaces')
            injectWordSpaces(svgEl)
            // Zoomed since the page was put up, as when a link opens a column
            // beside the paper, Chromium lays out again only the words changed
            // above, and paints the rest where the earlier zoom had them: the
            // formulas slide off their lines. So the whole page is laid out again.
            if (editor.getZoomLevel() !== zoomThen) {
              svgEl.style.display = 'none'
              svgEl.getBoundingClientRect()
              svgEl.style.display = 'block'
            }
            probe.stop(wsTimer, { shapeId: shape.id, pageIndex: shape.props.pageIndex })
            // Cache the fully-processed HTML so scroll-back re-injection is instant
            processedSvgCache.set(shape.id, { svgText: injectedRef.current, html: el.innerHTML })
            // Final step of rendering a new page image: force its layout now, on
            // the FINISHED svg (after the word-space mutation that would otherwise
            // invalidate an earlier layout). Laying out a page of math (~700
            // positioned glyphs) costs ~250-300ms; doing it here — as the tail of
            // the render pipeline, off-screen in the prefetch buffer — means the
            // result is cached, so scrolling the page into view (an ancestor
            // transform) is free instead of freezing. Runs once per new image
            // (this effect only fires when svgText changes).
            const bboxTimer = probe.start('svg', 'svg-getBBox')
            try { svgEl.getBBox() } catch { /* not layable yet — harmless */ }
            probe.stop(bboxTimer, { shapeId: shape.id, pageIndex: shape.props.pageIndex })
          })
        })

        // Build Y-position cache for fast tinting (avoids querySelectorAll + parseFloat on every highlight change)
        const textEls = svgEl.querySelectorAll('text')
        const tCache: { el: SVGTextElement; y: number }[] = new Array(textEls.length)
        for (let i = 0; i < textEls.length; i++) {
          tCache[i] = { el: textEls[i], y: parseFloat(textEls[i].getAttribute('y') || '0') }
        }
        textYCacheRef.current = tCache
      } else {
        textYCacheRef.current = []
      }

      rewriteSvgPageLinks(el)
      if (svgEl) installSyntheticRefLinks(svgEl)

      // Apply any pending tint highlights
      applyTinting(textYCacheRef.current, highlightsRef.current)
    }

    // A page's fonts are new to the browser on every build. Shown at once, the
    // rebuilt page flashed into Times until they loaded. So it is mounted hidden
    // over the old one, and takes its place when they have. It is not moved:
    // mounting it again would load them again.
    const showWhenReady = async (svg: SVGSVGElement) => {
      const incoming = Array.from(template.content.childNodes)
      incomingRef.current = incoming
      Object.assign(svg.style, { position: 'absolute', inset: '0', visibility: 'hidden' })
      el.append(...incoming)
      await pageFontsLoaded(svg)
      if (incomingRef.current !== incoming) return
      incomingRef.current = null
      for (const node of Array.from(el.childNodes)) if (!incoming.includes(node)) node.remove()
      for (const property of ['position', 'inset', 'visibility']) svg.style.removeProperty(property)
      finish()
    }
    if (replacing && svgEl) void showWhenReady(svgEl)
    else {
      el.replaceChildren(template.content)
      finish()
    }
    probe.stop(svgInjectTimer, { shapeId: shape.id, pageIndex: shape.props.pageIndex, cached: !!cacheEntry })
  }, [isNearViewport, svgText])

  // Anchor and external link navigation inside the SVG.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const onClick = (e: MouseEvent) => pageHost.followClick(e)

    el.addEventListener('click', onClick)
    return () => {
      el.removeEventListener('click', onClick)
    }
  }, [shape.id])

  // Apply text tinting when highlights change (and SVG is injected)
  useEffect(() => {
    if (injectedRef.current === null) return
    applyTinting(textYCacheRef.current, highlights)
  }, [highlights])

  return (
    <HTMLContainer>
      <div className="document-download-host" style={{ position: 'relative', width: shape.props.w, height: shape.props.h }}>
        <div
          style={{
            width: shape.props.w,
            height: shape.props.h,
            overflow: 'hidden',
            pointerEvents: 'all',
          }}
        >
          <div
            ref={containerRef}
            className="svg-page-content"
            style={{
              position: 'relative',
              width: '100%',
              height: '100%',
            }}
          />
        </div>
        {projectName && isNearViewport && svgText?.includes('<metadata id="tlda-lean-reading">') && (
          <LeanReadingLinks editor={editor} content={containerRef} project={projectName} shapeId={shape.id} host={pageHost}
            width={shape.props.w} height={shape.props.h} svgText={svgText} columnVersion={shape.props.compareRef || shape.props.compareHash7} />
        )}
        {isNearViewport && pageHost.overlay}
      </div>
    </HTMLContainer>
  )
}

function SvgPageBackground({ shape: _shape }: { shape: any }) {
  return <div className="svg-page-background" />
}

/** Apply text tinting to SVG text elements within change regions.
 *  Uses pre-built Y-position cache to avoid querySelectorAll + parseFloat on every call. */
const DEFAULT_CHANGE_TINT = '#3b82f6'  // blue — reload-sourced change regions without explicit tint

function applyTinting(cache: { el: SVGTextElement; y: number }[], highlights: ReaderTintRegion[]) {
  // Reset all (skip elements being flash-tinted by highlighterSnap)
  for (let i = 0; i < cache.length; i++) {
    const t = cache[i].el
    if (t.hasAttribute('data-hl-tint')) continue
    t.removeAttribute('data-tinted')
    t.style.removeProperty('fill')
  }

  if (highlights.length === 0) return

  for (let i = 0; i < cache.length; i++) {
    if (cache[i].el.hasAttribute('data-hl-tint')) continue
    const ty = cache[i].y
    for (const r of highlights) {
      if (ty >= r.y && ty <= r.y + r.height) {
        cache[i].el.style.fill = r.tint || DEFAULT_CHANGE_TINT
        cache[i].el.setAttribute('data-tinted', '1')
        break
      }
    }
  }
}
