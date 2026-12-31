/**
 * PreviewWindow — the hover/pinnable window that shows a linked place.
 *
 * States:
 * 1. Hovering — preview shown, dismiss on mouseleave
 * 2. Pinned — faint forward arrow (top-left) + × (top-right) overlaid
 * 3. Navigated — Go hides the window.
 *
 * It listens for managed-surface requests, places, moves, resizes and closes
 * the window, and draws the places that come in a frame: a slide, a document's
 * section, another project's paper, a source file. A page with a canvas
 * passes in how to draw a place on it and how to go there (AnnotationViewer).
 */
import { lazy, Suspense, useEffect, useState, useCallback, useRef, type ComponentType, type RefObject } from 'react'
import { EditorContext, type Editor } from 'tldraw'
import { JumpControls } from '../JumpControls'
import { SlideIframePreview } from './SlideIframePreview'
import { PaperItemFrame } from './PaperItemFrame'
import type {
  AnnotationViewerDeckPlace,
  AnnotationViewerFrame,
  AnnotationViewerSurfaceKind,
  AnnotationViewerSurfacePayload,
} from '../wm/annotation-viewer-surface'
import type {
  ManagedSurfaceHitPolicy,
  ManagedSurfaceOwner,
  ManagedSurfacePlacement,
  ManagedSurfaceRect,
  ManagedSurfaceRequest,
} from '../wm/managed-surfaces'
import { requestManagedSurface } from '../wm/managed-surfaces'
import { ANNOTATION_VIEWER_CLOSED_EVENT, dispatchManagedAnnotationViewerHide } from '../wm/annotation-viewer-surface'
import { annotationViewerCanvasOwnsEvent } from './annotation-viewer-event-ownership'
import './AnnotationViewer.css'

const SourceFrame = lazy(() => import('./SourceFrame'))
/** The strip above an editor that holds the window's own controls, which would cover the editor's. */
const SOURCE_CONTROLS = 24

export type ViewerState = 'hovering' | 'pinned' | 'navigated'
type Camera = { x: number; y: number; z: number }

const stopEventPropagation = (e: { stopPropagation(): void }) => e.stopPropagation()

/** The text field under a point, beneath whatever annotation viewer covers it. */
function textFieldBeneath(x: number, y: number): HTMLElement | null {
  const under = document.elementsFromPoint(x, y).find(el => !el.closest('.annotation-viewer'))
  const field = under?.closest('textarea, input, [contenteditable="true"], [contenteditable=""]') as HTMLElement | null
  if (!field || (field instanceof HTMLInputElement && ['button', 'checkbox', 'radio', 'submit', 'range', 'file', 'image', 'reset', 'color'].includes(field.type))) return null
  return field
}

export interface ViewerData {
  managedRequest: ManagedSurfaceRequest<AnnotationViewerSurfacePayload, AnnotationViewerSurfaceKind, ManagedSurfaceOwner, 'session'>
  bounds: ManagedSurfaceRect
  shapeIds?: string[]
  label?: string
  color?: string
  chipRect?: { left: number; top: number; right: number; bottom: number; width: number; height: number }
  managedSurfaceId?: string
  managedLayerId?: string
  managedPlacement?: ManagedSurfacePlacement
  managedHitPolicy: ManagedSurfaceHitPolicy
  managedCleanup?: unknown
  useFullBounds?: boolean
  pinned?: boolean
  bulletIdx?: number
  deckPlace?: AnnotationViewerDeckPlace
  frame?: AnnotationViewerFrame
}

/** What the window shows when Go is pressed. */
export interface PreviewGo {
  size: { w: number; h: number }
  /** How far the reader has scrolled a paper from its cited passage, in page widths. */
  paperOffset: number | null
  /** Where the reader left the canvas view, and the element that view is in. */
  camera: Camera | null
  canvas: HTMLDivElement | null
  /** False once this preview has closed or given way to another. */
  isCurrent: () => boolean
}

/** What a canvas view needs from the window around it. */
export interface PreviewCanvas {
  data: ViewerData
  state: ViewerState
  size: { w: number; h: number }
  openedWidth: number
  wrapRef: RefObject<HTMLDivElement | null>
  onCamera: (camera: Camera) => void
  cameraOverride: Camera | null
  cameraResetKey: number
}

interface PreviewWindowProps {
  /** What a source editor in the window is part of. */
  editor?: Editor
  /** A published paper's pinned Lean declarations have their own viewer.
   * A preview from an eye or a reference can then open alongside one. */
  leanDocView?: EventTarget
  /** Open the place a frame shows. Says whether the reader was taken there or it only closed the preview. */
  goToFrame: (data: ViewerData, view: PreviewGo) => Promise<'navigated' | 'closed'>
  /** Whether the place a frame shows can be opened from here. */
  canGoToFrame?: (frame: AnnotationViewerFrame) => boolean
  /** Draws a place on the page's canvas, and goes to it. Without these the window shows only frames. */
  Canvas?: ComponentType<PreviewCanvas>
  goToCanvas?: (data: ViewerData, view: PreviewGo) => void
  onShow?: () => void
  onClose?: (data: ViewerData) => void
}

export function PreviewWindow({ editor, leanDocView, goToFrame, canGoToFrame, Canvas, goToCanvas, onShow, onClose }: PreviewWindowProps) {
  const hasCanvas = !!Canvas
  const [data, setData] = useState<ViewerData | null>(null)
  const [state, setState] = useState<ViewerState>('hovering')
  const [size, setSize] = useState({ w: 650, h: 450 })
  // The width a viewer opened at, which sets a declaration viewer's reading
  // scale. A resize shows more or less of the declaration at that scale:
  // refitting the declaration to the new width changed the size of the text
  // (0.813 → 1.125 on a real paper).
  const [openedWidth, setOpenedWidth] = useState(650)
  // Where the reader dragged the viewer, held until it closes.
  const [moved, setMoved] = useState<{ left: number; top: number } | null>(null)
  useEffect(() => { if (!data) setMoved(null) }, [data])
  const [opening, setOpening] = useState(false)
  const [openError, setOpenError] = useState<string | null>(null)
  const openingRef = useRef(false)
  const paperOffset = useRef<number | null>(null)
  const openSequenceRef = useRef(0)
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clickStartRef = useRef<{ x: number; y: number } | null>(null)
  // The preview that last saw a press of its own.
  const pressedRef = useRef<ViewerData | null>(null)
  // Each definition keeps its viewer placement, size and last reading position.
  type Hop = { data: ViewerData; size: { w: number; h: number }; openedWidth: number; moved: { left: number; top: number } | null; camera: { x: number; y: number; z: number } | null }
  const hopsRef = useRef<{ back: Hop[]; forward: Hop[] }>({ back: [], forward: [] })
  const [hopDepth, setHopDepth] = useState({ back: 0, forward: 0 })
  const [cameraResetKey, resetCamera] = useState(0)
  const [restoredCamera, setRestoredCamera] = useState<{ x: number; y: number; z: number } | null>(null)
  const shownRef = useRef<{ data: ViewerData | null; size: { w: number; h: number }; openedWidth: number; moved: { left: number; top: number } | null; camera: { x: number; y: number; z: number } | null }>({ data: null, size: { w: 650, h: 450 }, openedWidth: 650, moved: null, camera: null })
  shownRef.current = { ...shownRef.current, data, size, openedWidth, moved }
  const onClipCamera = useCallback((camera: { x: number; y: number; z: number }) => { shownRef.current.camera = { x: camera.x, y: camera.y, z: camera.z } }, [])

  // Listen for show/hide events from FleetChatShape
  useEffect(() => {
    function onManagedSurface(e: Event) {
      const request = (e as CustomEvent).detail?.request as ManagedSurfaceRequest<AnnotationViewerSurfacePayload, AnnotationViewerSurfaceKind, ManagedSurfaceOwner, 'session'> | undefined
      if (!request || request.kind !== 'annotation-viewer') return
      if (!hasCanvas && !request.payload.frame) return
      openSequenceRef.current++
      openingRef.current = false
      setOpening(false)
      setOpenError(null)
      const payload = request.payload
      // A click can replace a definition from inside the viewer or outside it.
      // Pinning the same preview is not another visit.
      const shown = shownRef.current
      if (request.surfaceId !== shown.data?.managedSurfaceId) {
        const previous = shown.data?.managedRequest.payload
        if (shown.data && (previous?.leanDeclaration || previous?.leanNotation) &&
          payload.pinned && (payload.hop || (previous.pinned && payload.leanDeclaration))) {
          hopsRef.current.back.push({ ...shown, data: shown.data })
        } else hopsRef.current.back = []
        hopsRef.current.forward = []
        setHopDepth({ back: hopsRef.current.back.length, forward: 0 })
        setRestoredCamera(null)
        shownRef.current.camera = null
        resetCamera(key => key + 1)
      }
      setData({
        managedRequest: request,
        bounds: payload.bounds,
        shapeIds: payload.shapeIds,
        label: payload.label,
        color: payload.color,
        chipRect: payload.chipRect,
        managedSurfaceId: request.surfaceId,
        managedLayerId: request.layerId,
        managedPlacement: request.placement,
        managedHitPolicy: request.hitPolicy,
        managedCleanup: request.cleanup,
        useFullBounds: payload.useFullBounds,
        pinned: payload.pinned,
        bulletIdx: payload.bulletIdx,
        deckPlace: payload.deckPlace,
        frame: payload.frame,
      })
      if (!leanDocView || !shown.data) {
        setSize({ w: request.extent.w, h: request.extent.h })
        setOpenedWidth(request.extent.w)
        if (leanDocView) {
          // Leave the name readable when there is room on the other side.
          const { left, right } = payload.chipRect
          const { w, y } = request.extent
          const x = left >= w + 16 ? 8 : right + w + 16 <= window.innerWidth ? window.innerWidth - w - 8 : request.extent.x
          setMoved({ left: x, top: y })
        }
      }
      setState(request.persistence.pinned ? 'pinned' : 'hovering')
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current)
      if (onShow) requestAnimationFrame(onShow)
    }
	    function onHide() {
	      // Only auto-hide when hovering (not pinned/navigated)
	      dismissTimerRef.current = setTimeout(() => {
	        setState(cur => {
          if (cur === 'hovering') {
            setData(null)
            return 'hovering'
          }
          return cur
	        })
	      }, 200)
	    }
	    function onManagedDismiss(e: Event) {
	      const detail = (e as CustomEvent).detail
	      if (detail?.kind && detail.kind !== 'annotation-viewer') return
	      onHide()
	    }
	    function onCancelHide() {
	      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current)
	    }
    const host = leanDocView ?? window
    host.addEventListener('wm-managed-surface-request', onManagedSurface)
    host.addEventListener('wm-managed-surface-dismiss', onManagedDismiss)
    window.addEventListener('annotation-viewer-cancel-hide', onCancelHide)
    return () => {
      openSequenceRef.current++
      host.removeEventListener('wm-managed-surface-request', onManagedSurface)
      host.removeEventListener('wm-managed-surface-dismiss', onManagedDismiss)
      window.removeEventListener('annotation-viewer-cancel-hide', onCancelHide)
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current)
    }
  }, [hasCanvas, onShow, leanDocView])

  // Whoever opened something for this viewer (a fold in the column) is told
  // when it closes or another viewer takes its place.
  const shownSurfaceId = data?.managedSurfaceId ?? null
  useEffect(() => {
    if (!shownSurfaceId) return
    return () => { window.dispatchEvent(new CustomEvent(ANNOTATION_VIEWER_CLOSED_EVENT, { detail: { surfaceId: shownSurfaceId } })) }
  }, [shownSurfaceId])

  const canvasWrapRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!data) return
    const onNavigationStart = (e: Event) => {
      const shapeId = (e as CustomEvent).detail?.shapeId
      if (shapeId && !data.shapeIds?.includes(shapeId)) return
      setState('navigated')
    }
    window.addEventListener('annotation-viewer-navigation-start', onNavigationStart)
    return () => {
      window.removeEventListener('annotation-viewer-navigation-start', onNavigationStart)
    }
  }, [data])
  const pinPreview = useCallback(() => {
    if (!data || data.managedHitPolicy !== 'preview-readonly') return
    requestManagedSurface(window, {
      ...data.managedRequest,
      hitPolicy: 'chrome-catches-content-pans',
      persistence: { ...data.managedRequest.persistence, pinned: true },
      payload: { ...data.managedRequest.payload, pinned: true },
    })
  }, [data])
  useEffect(() => {
    const el = canvasWrapRef.current
    if (!el || !data) return
    const onDown = (e: PointerEvent) => {
      clickStartRef.current = { x: e.clientX, y: e.clientY }
    }
    const onUp = (e: PointerEvent) => {
      if (!clickStartRef.current) return
      const dx = e.clientX - clickStartRef.current.x
      const dy = e.clientY - clickStartRef.current.y
      clickStartRef.current = null
      if (Math.sqrt(dx * dx + dy * dy) < 5) {
        pinPreview()
      }
    }
    el.addEventListener('pointerdown', onDown, { capture: true })
    el.addEventListener('pointerup', onUp, { capture: true })
    return () => {
      el.removeEventListener('pointerdown', onDown, { capture: true })
      el.removeEventListener('pointerup', onUp, { capture: true })
    }
  }, [data, pinPreview])

  // A preview closes on a press outside it, by mouse, touch or pen, and on Esc,
  // whatever opened it: a touch screen sends no leave when the next tap lands
  // elsewhere, and a keyboard has no pointer to move off. An eye's press is
  // left to the eye's own binding (src/previewEye.ts), which opens or keeps
  // its preview. A pinned or navigated viewer keeps its own close.
  const hovering = !!data && state === 'hovering'
  useEffect(() => {
    if (!hovering) return
    const onDown = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null
      if (target?.closest('.annotation-viewer, .tlda-preview-eye')) return
      dispatchManagedAnnotationViewerHide()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dispatchManagedAnnotationViewerHide()
    }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [hovering])

  const handleGo = useCallback(async (e: React.MouseEvent) => {
    stopEventPropagation(e)
    if (openingRef.current || !data) return
    const sequence = data.frame ? ++openSequenceRef.current : openSequenceRef.current
    const view: PreviewGo = {
      size, paperOffset: paperOffset.current, camera: shownRef.current.camera, canvas: canvasWrapRef.current,
      isCurrent: () => sequence === openSequenceRef.current,
    }
    if (!data.frame) {
      goToCanvas?.(data, view)
      setState('navigated')
      return
    }
    openingRef.current = true
    setOpening(true)
    setOpenError(null)
    try {
      const outcome = await goToFrame(data, view)
      if (!view.isCurrent()) return
      if (outcome === 'closed') {
        dispatchManagedAnnotationViewerHide()
        setData(null)
        setState('hovering')
      } else setState('navigated')
    } catch (error) {
      if (view.isCurrent()) {
        setOpenError(`Could not open ${data.label || 'this document'}: ${error instanceof Error ? error.message : String(error)}`)
      }
    } finally {
      if (view.isCurrent()) {
        openingRef.current = false
        setOpening(false)
      }
    }
  }, [data, goToFrame, goToCanvas, size])

  const closeViewer = useCallback(() => {
    openSequenceRef.current++
    openingRef.current = false
    setOpening(false)
    setOpenError(null)
    if (data) onClose?.(data)
    setData(null)
    setState('hovering')
    hopsRef.current = { back: [], forward: [] }
    setHopDepth({ back: 0, forward: 0 })
    setRestoredCamera(null)
  }, [data, onClose])

  // Save the position on departure, so scrolling never adds a history entry.
  const followHop = (direction: 'back' | 'forward') => {
    const shown = shownRef.current
    if (!shown.data) return
    const hops = hopsRef.current
    const hop = hops[direction].pop()
    if (!hop) return
    hops[direction === 'back' ? 'forward' : 'back'].push({ ...shown, data: shown.data })
    setHopDepth({ back: hops.back.length, forward: hops.forward.length })
    openSequenceRef.current++
    openingRef.current = false
    setOpening(false)
    setOpenError(null)
    setData(hop.data)
    setSize(hop.size)
    setOpenedWidth(hop.openedWidth)
    setMoved(hop.moved)
    setState('pinned')
    setRestoredCamera(hop.camera)
    shownRef.current.camera = hop.camera
    resetCamera(key => key + 1)
  }

  const recenter = () => {
    setRestoredCamera(null)
    resetCamera(key => key + 1)
  }

  // Close
  const handleClose = useCallback((e: React.MouseEvent) => {
    stopEventPropagation(e)
    closeViewer()
  }, [closeViewer])

  // A handle follows the pointer that pressed it until that pointer lets go.
  // The handle captures the pointer: without that, a pointer off the thin
  // strip or corner was over the viewer (which keeps its own pointer events)
  // or over a frame (which keeps them all), so the drag stopped following and
  // the release was never seen; the next press then dragged with the old one.
  const followPointer = useCallback((e: React.PointerEvent<HTMLDivElement>, onMove: (ev: PointerEvent) => void) => {
    e.preventDefault()
    stopEventPropagation(e)
    const handle = e.currentTarget
    const pointerId = e.pointerId
    try { handle.setPointerCapture(pointerId) } catch { /* the press already ended */ }
    const move = (ev: PointerEvent) => { if (ev.pointerId === pointerId) onMove(ev) }
    const end = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', end)
      handle.removeEventListener('pointercancel', end)
      handle.removeEventListener('lostpointercapture', end)
      try { handle.releasePointerCapture(pointerId) } catch { /* already released */ }
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
    handle.addEventListener('lostpointercapture', end)
  }, [])

  // Move drag: the strip along the top edge, between the corner buttons.
  const handleMoveStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const box = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect()
    const start = { x: e.clientX, y: e.clientY, left: box.left, top: box.top }
    followPointer(e, ev => {
      // Keep enough of the viewer on screen to grab it again.
      setMoved({
        left: Math.min(window.innerWidth - 120, Math.max(120 - box.width, start.left + ev.clientX - start.x)),
        top: Math.min(window.innerHeight - 40, Math.max(0, start.top + ev.clientY - start.y)),
      })
    })
  }, [followPointer])

  // Resize drag: the corner at the bottom right.
  const handleResizeStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const start = { x: e.clientX, y: e.clientY, w: size.w, h: size.h }
    followPointer(e, ev => {
      setSize({
        w: Math.max(300, start.w + ev.clientX - start.x),
        h: Math.max(200, start.h + ev.clientY - start.y),
      })
    })
  }, [followPointer, size])

  if (!data) return null

  if (state === 'navigated') return null
  const isPinned = state === 'pinned'
  const leanNotation = data.managedRequest.payload.leanNotation
  // A frame naming no document (a file shown as text) has nowhere for Go to go.
  const hasDestination = !data?.frame || data.frame.mode === 'paper' || data.frame.mode === 'source' || Boolean(data.frame.reading || data.frame.markdownSource || data.frame.href)
  const canGo = hasDestination && (!data.frame || !canGoToFrame || canGoToFrame(data.frame))
  const shouldLetCanvasOwnEvent = (event: { target: EventTarget | null }) =>
    annotationViewerCanvasOwnsEvent(data.managedHitPolicy, event.target)
  const shouldLetPreviewCanvasPan = (event: React.PointerEvent<HTMLDivElement>) =>
    state === 'hovering' &&
    (event.pointerType === 'touch' || event.pointerType === 'pen') &&
    event.target instanceof Element &&
    !!event.target.closest('.annotation-viewer-canvas')
  const shouldLetResizeHandleOwnEvent = (event: React.PointerEvent<HTMLDivElement>) =>
    event.target instanceof Element &&
    !!event.target.closest('.annotation-viewer-resize, .annotation-viewer-move')
  // Position on top of the chip — viewer overlaps, chip roughly centered vertically.
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const totalH = size.h
  const chip = data.chipRect
  let left: number
  let top: number
  if (moved) {
    left = moved.left
    top = moved.top
  } else if (data.managedPlacement?.left != null && data.managedPlacement?.top != null) {
    left = data.managedPlacement.left
    top = data.managedPlacement.top
  } else if (chip) {
    // Horizontal: center the viewer in the viewport; vertical still follows the chip.
    left = (vw - size.w) / 2
    if (left + size.w > vw - 8) left = vw - size.w - 8
    if (left < 8) left = 8
    // Vertical: center viewer on chip, clamp to viewport
    const chipMid = chip.top + chip.height / 2
    top = chipMid - totalH / 2
    if (top < 8) top = 8
    if (top + totalH > vh - 8) top = vh - totalH - 8
  } else {
    // Fallback: center of viewport
    left = (vw - size.w) / 2
    top = (vh - totalH) / 2
  }

  return (
    <div
      className={`annotation-viewer annotation-viewer--${state}${data.frame?.mode === 'source' ? ' annotation-viewer--source' : ''}`}
      data-lean-verification={leanDocView ? true : undefined}
      role={leanDocView ? 'region' : undefined}
      aria-label={leanDocView ? 'Lean DocView' : undefined}
      data-managed-surface-id={data.managedSurfaceId}
      data-managed-layer-id={data.managedLayerId}
      data-managed-hit-policy={data.managedHitPolicy}
      style={{ width: size.w, height: leanNotation ? size.h : undefined, position: 'fixed', left, top, zIndex: 9999, pointerEvents: 'auto' }}
      onMouseEnter={() => {
        if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current)
      }}
      onMouseLeave={() => {
        if (state === 'hovering') {
          dismissTimerRef.current = setTimeout(() => {
            setData(null)
            setState('hovering')
          }, 200)
        }
      }}
      onPointerDownCapture={(e) => {
        if (shouldLetCanvasOwnEvent(e)) return
        // A preview never blocks typing: one that opened over a text field
        // (the chat's composer, when the chip sits low) gives a press there to
        // the field and closes, rather than pinning.
        const field = state === 'hovering' ? textFieldBeneath(e.clientX, e.clientY) : null
        if (field) {
          e.preventDefault()
          stopEventPropagation(e)
          dispatchManagedAnnotationViewerHide()
          field.focus()
          return
        }
        pressedRef.current = data
        if (shouldLetResizeHandleOwnEvent(e)) return
        if (shouldLetPreviewCanvasPan(e)) {
          clickStartRef.current = { x: e.clientX, y: e.clientY }
          return
        }
        if (state === 'hovering' && e.target instanceof Element && e.target.closest('.annotation-viewer-canvas')) {
          clickStartRef.current = { x: e.clientX, y: e.clientY }
        }
        stopEventPropagation(e)
      }}
      onPointerMoveCapture={(e) => {
        if (shouldLetCanvasOwnEvent(e)) return
        if (shouldLetResizeHandleOwnEvent(e)) return
        if (shouldLetPreviewCanvasPan(e)) return
        stopEventPropagation(e)
      }}
      onPointerUpCapture={(e) => {
        if (shouldLetCanvasOwnEvent(e)) return
        if (shouldLetResizeHandleOwnEvent(e)) return
        if (state === 'hovering' && clickStartRef.current) {
          const dx = e.clientX - clickStartRef.current.x
          const dy = e.clientY - clickStartRef.current.y
          clickStartRef.current = null
          if (Math.sqrt(dx * dx + dy * dy) < 5) pinPreview()
        }
        if (shouldLetPreviewCanvasPan(e)) return
        stopEventPropagation(e)
      }}
      // A finger's press goes to the page inside a slide or Markdown preview, even
      // though its frame takes no pointer events; only the click comes here.
      onClickCapture={(e) => {
        const pressed = pressedRef.current === data
        pressedRef.current = null
        if (!pressed && state === 'hovering' && e.target instanceof Element && e.target.closest('.annotation-viewer-canvas')) pinPreview()
      }}
      onPointerCancelCapture={(e) => {
        if (shouldLetCanvasOwnEvent(e)) return
        if (shouldLetResizeHandleOwnEvent(e)) return
        clickStartRef.current = null
        if (shouldLetPreviewCanvasPan(e)) return
        stopEventPropagation(e)
      }}
      onWheel={(e) => {
        if (shouldLetCanvasOwnEvent(e)) return
        stopEventPropagation(e)
      }}
    >
      {leanNotation && <code className="annotation-viewer-lean-notation">{leanNotation}</code>}
      {/* Canvas — read-only, full page width, click anywhere to pin */}
      <div ref={canvasWrapRef} className="annotation-viewer-canvas" style={leanNotation ? { flex: 1, minHeight: 0 } : { height: size.h }}>
        {data.frame?.mode === 'paper' ? (
          <PaperItemFrame key={data.frame.href} href={data.frame.href} width={size.w} height={size.h}
            offsetRef={paperOffset} onPin={hovering ? pinPreview : undefined} />
        ) : data.frame?.mode === 'source' ? editor && (
          <EditorContext.Provider value={editor}>
            <Suspense fallback={null}>
              <SourceFrame key={data.managedSurfaceId} frame={data.frame} width={size.w} height={size.h - SOURCE_CONTROLS} />
            </Suspense>
          </EditorContext.Provider>
        ) : data.frame ? (
          <SlideIframePreview key={data.managedSurfaceId} frame={data.frame} width={size.w} height={size.h} />
        ) : Canvas && (
          <Canvas data={data} state={state} size={size} openedWidth={openedWidth} wrapRef={canvasWrapRef}
            onCamera={onClipCamera} cameraOverride={restoredCamera} cameraResetKey={cameraResetKey} />
        )}
      </div>

      {opening && <div className="annotation-viewer-open-status" role="status">Opening document…</div>}
      {openError && <div className="annotation-viewer-open-status" role="alert">{openError}</div>}

      {/* Nav buttons — positioned on top of the canvas */}
      {isPinned && (
        <>
          {canGo && <button
            className="annotation-viewer-nav-btn annotation-viewer-nav-left"
            aria-label="Open document"
            disabled={opening}
            aria-busy={opening}
            onPointerDown={stopEventPropagation}
            onClick={handleGo}
          >
            <svg width="250" height="250" viewBox="0 0 250 250">
              <path d="M12 125 H238 M170 12 L238 125 L170 238" fill="none" stroke="currentColor"
                strokeWidth="48" strokeLinecap="square" strokeLinejoin="miter" />
            </svg>
          </button>}

          {hasCanvas && data.frame?.mode !== 'source' && <JumpControls
            onBack={hopDepth.back ? () => followHop('back') : undefined}
            onCenter={data.frame ? undefined : recenter}
            onForward={hopDepth.forward ? () => followHop('forward') : undefined}
          />}

          <button
            className="annotation-viewer-nav-btn annotation-viewer-nav-right"
            aria-label="Close viewer"
            onPointerDown={stopEventPropagation}
            onClick={handleClose}
          >
            <svg width="250" height="250" viewBox="0 0 250 250">
              <path d="M12 12 L238 238 M238 12 L12 238" fill="none" stroke="currentColor"
                strokeWidth="48" strokeLinecap="square" />
            </svg>
          </button>
        </>
      )}

      {/* Move strip */}
      {isPinned && (
        <div
          className="annotation-viewer-move"
          title="Drag to move"
          onPointerDown={handleMoveStart}
        />
      )}

      {/* Resize handle */}
      {state === 'pinned' && (
        <div
          className="annotation-viewer-resize"
          onPointerDown={handleResizeStart}
        />
      )}
    </div>
  )
}
