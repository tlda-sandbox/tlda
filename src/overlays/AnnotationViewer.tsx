/**
 * AnnotationViewer — a PreviewWindow on a page with a canvas.
 *
 * Adds what needs the editor: drawing a place live from the canvas, taking the
 * reader there on Go, and removing a temporary Markdown column on close. After
 * Go the main canvas owns the return trip.
 *
 * Rendered in bottomPanelsContent.
 * Triggered by custom DOM events from FleetChatShape ref-chip hover.
 */
import { lazy, useCallback, useEffect, useMemo, useState, type ComponentProps } from 'react'
import { useValue, type Editor, type TLShapeId } from 'tldraw'
import { CanvasClipPanel, type ClipBounds } from '../CanvasClipPanel'
import { isDocumentClipContentShape } from '../canvas-clip-shape-predicate'
import { PreviewWindow, type PreviewCanvas, type PreviewGo, type ViewerData } from './PreviewWindow'
import { sendCanvasPageShapesToBack } from '../shapes/document-pages'
import { suppressFleetHudCameraTracking } from '../wm/fleet-hud-state'
import { recordPlaceDeparture } from '../placeStack'
import { beginJump } from '../canvasJump'
import {
  activateSpatialDocument,
  currentSpatialDocument,
  recordSpatialTraversalToShape,
  spatialNavigationDocuments,
} from '../spatialDocumentWorld'
import { goToDeckPlace } from '../sourceSlideHover'
import { openAnnotationFrame } from '../shapes/fleet-chat-markdown-open'
import { getHudEditor } from '../wm/editor-host-bridge'
import { launchBrowserSourceEditor, sourceEditorIn, VIEWER_SOURCE_EDITOR } from '../sourceEditorJump'

const SourceFrame = lazy(() => import('./SourceFrame'))

interface AnnotationViewerProps {
  mainEditor: Editor
  /** A published paper's pinned Lean declarations have their own viewer.
   * A preview from an eye or a reference can then open alongside one. */
  leanDocView?: EventTarget
}

/** An HTML page can grow after its preview opens, so its bounds are read from the canvas. */
function htmlPageBounds(mainEditor: Editor, data: ViewerData): ClipBounds | null {
  if (!data.shapeIds?.length) return null
  const shapeId = data.shapeIds[0] as TLShapeId
  const shape = mainEditor.getShape(shapeId) as { type?: string } | undefined
  if (shape?.type !== 'html-page') return null
  const bounds = mainEditor.getShapePageBounds(shapeId)
  return bounds ? { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h } : null
}

export function AnnotationViewer({
  mainEditor,
  leanDocView,
}: AnnotationViewerProps) {
  const goToFrame = useCallback(async (data: ViewerData, view: PreviewGo) => {
    const frame = data.frame!
    if (frame.mode === 'source') {
      const target = sourceEditorIn(VIEWER_SOURCE_EDITOR)?.here?.() ?? frame.target
      if (!launchBrowserSourceEditor(frame.project, target)) throw new Error(`${frame.project} is not the project open here.`)
      return 'closed'
    }
    mainEditor.markHistoryStoppingPoint()
    const opened = await openAnnotationFrame(mainEditor, {
      x: Math.max(8, (window.innerWidth - view.size.w) / 2),
      y: Math.max(8, (window.innerHeight - view.size.h) / 2),
    }, frame.mode === 'paper' ? { ...frame, offset: view.paperOffset } : frame, data.label || 'Document', () => {
      if (!view.isCurrent()) throw new Error('The preview was closed or replaced before the document opened.')
    })
    // Closing or replacing a preview must not let an old completion move
    // the reader or replace the new preview's history.
    if (!view.isCurrent()) return 'closed'
    if (opened.externalUrl && !opened.shapeId) return 'closed'
    const shapeId = opened.shapeId
    const shape = shapeId ? mainEditor.getShape(shapeId) : undefined
    const bounds = shape && shapeId ? mainEditor.getShapePageBounds(shapeId) : undefined
    if (!shape || !bounds || !shapeId) throw new Error('The opened document has no visible canvas destination.')
    if (frame.mode !== 'paper' && frame.reading) {
      mainEditor.select(shapeId)
      return 'closed'
    }
    const cam = mainEditor.getCamera()
    const documents = spatialNavigationDocuments(mainEditor)
    const sourceDocument = currentSpatialDocument(mainEditor, documents)
    const targetDocument = documents.find(document => document.id === shapeId)
    recordPlaceDeparture(mainEditor)
    const jump = beginJump(mainEditor, { withSelection: true })
    sendCanvasPageShapesToBack(mainEditor)
    suppressFleetHudCameraTracking()
    if (sourceDocument && targetDocument) {
      activateSpatialDocument(mainEditor, sourceDocument, targetDocument, cam)
    }
    // Markdown's existing panel placement uses the HUD when present.
    // Moving the document camera cannot focus a HUD panel. Cards and
    // panels without the HUD are ordinary canvas destinations.
    if ((shape.type as string) !== 'fleet-docview' || !getHudEditor()) {
      jump.centerOnPoint(bounds.center, { animation: { duration: 300 } })
    } else jump.arrive()
    mainEditor.select(shapeId)
    return 'navigated'
  }, [mainEditor])

  const goToCanvas = useCallback((data: ViewerData, view: PreviewGo) => {
    const targetBounds = (data.useFullBounds && htmlPageBounds(mainEditor, data)) || data.bounds
    const cam = mainEditor.getCamera()
    const targetShapeId = data.shapeIds?.[0] as TLShapeId | undefined
    if (targetShapeId) recordSpatialTraversalToShape(mainEditor, targetShapeId)
    const spatialDocuments = spatialNavigationDocuments(mainEditor)
    const sourceDocument = currentSpatialDocument(mainEditor, spatialDocuments)
    const targetDocument = targetShapeId
      ? spatialDocuments.find(document => document.id === targetShapeId)
      : undefined
    recordPlaceDeparture(mainEditor)
    const jump = beginJump(mainEditor)
    sendCanvasPageShapesToBack(mainEditor)
    suppressFleetHudCameraTracking()
    if (sourceDocument && targetDocument) {
      activateSpatialDocument(mainEditor, sourceDocument, targetDocument, cam)
    }
    if (data.useFullBounds) {
      const cx = targetBounds.x + targetBounds.w / 2
      let cy = targetBounds.y + targetBounds.h / 2
      // The Markdown shape spans the entire note. Carry the passage visible
      // through both the resized viewer and its height-limited clip.
      if (targetShapeId && mainEditor.getShape(targetShapeId)?.meta?.temporaryMarkdownColumn) {
        const preview = view.camera
        const wrap = view.canvas
        const clip = wrap?.querySelector<HTMLElement>('.clip-panel-canvas')
        if (preview && wrap && clip) {
          const visibleHeight = Math.min(wrap.clientHeight, clip.clientHeight) / preview.z
          if (visibleHeight > 0 && visibleHeight < targetBounds.h) {
            cy = Math.max(targetBounds.y, Math.min(targetBounds.y + targetBounds.h, visibleHeight / 2 - preview.y))
          }
        }
      }
      jump.centerOnPoint({ x: cx, y: cy }, { animation: { duration: 300 } })
    } else {
      // 100 is a screen-pixel top inset, so it converts at the current zoom.
      const targetY = 100 / cam.z - targetBounds.y
      // Move x by the least amount that brings the target's horizontal extent
      // into view. The reader is not necessarily over the target's document —
      // spatial-world documents sit WORLD_GAP apart in page space — so holding
      // cam.x lands the camera on empty canvas. When the target is already in
      // view this clamp is the identity and x does not move.
      const viewport = mainEditor.getViewportPageBounds()
      const alignedLeft = targetBounds.x + targetBounds.w - viewport.w
      const lo = Math.min(targetBounds.x, alignedLeft)
      const hi = Math.max(targetBounds.x, alignedLeft)
      const targetX = -Math.min(hi, Math.max(lo, -cam.x))
      jump.setCamera(
        { x: targetX, y: targetY, z: cam.z },
        { animation: { duration: 300 } }
      )
    }
    // A deck slide: the live deck goes to that slide and fragment step too,
    // which the hover that opened the viewer never does.
    if (data.deckPlace) goToDeckPlace(data.deckPlace)
    window.setTimeout(() => sendCanvasPageShapesToBack(mainEditor), 350)
  }, [mainEditor])

  const onShow = useCallback(() => sendCanvasPageShapesToBack(mainEditor), [mainEditor])

  const onClose = useCallback((data: ViewerData) => {
    if (data.managedCleanup && typeof data.managedCleanup === 'object' && 'onClose' in data.managedCleanup) {
      const cleanup = data.managedCleanup as { onClose?: string }
      if (cleanup.onClose === 'remove-surface') {
        const removable = (data.shapeIds || [])
          .filter((shapeId) => {
            const shape = mainEditor.getShape(shapeId as TLShapeId)
            return !!shape?.meta?.temporaryMarkdownColumn
          }) as TLShapeId[]
        if (removable.length > 0) {
          mainEditor.store.remove(removable)
        }
      }
    }
  }, [mainEditor])

  // One component for the editor's life: a new one each render would remount the canvas.
  const Canvas = useCallback((view: PreviewCanvas) => <AnnotationCanvas mainEditor={mainEditor} {...view} />, [mainEditor])

  const Source = useCallback((view: ComponentProps<typeof SourceFrame>) => <SourceFrame {...view} editor={mainEditor} />, [mainEditor])

  return (
    <PreviewWindow
      SourceFrame={Source}
      leanDocView={leanDocView}
      goToFrame={goToFrame}
      goToCanvas={goToCanvas}
      onShow={onShow}
      onClose={onClose}
      Canvas={Canvas}
    />
  )
}

/** The place itself, live from the canvas — read-only, full page width. */
function AnnotationCanvas({
  mainEditor, data, state, size, openedWidth, wrapRef, onCamera, cameraOverride, cameraResetKey,
}: PreviewCanvas & { mainEditor: Editor }) {
  const leanDeclaration = !!(data.managedRequest.payload.leanNotation || data.managedRequest.payload.leanDeclaration)
  // A viewer opened on a Lean declaration is as tall as the reader makes it;
  // its clip scrolls within the height its canvas is given, not a height
  // read from the Lean.
  const [canvasWrapHeight, setCanvasWrapHeight] = useState<number | undefined>(undefined)
  useEffect(() => {
    const el = wrapRef.current
    if (!leanDeclaration || !el) { setCanvasWrapHeight(undefined); return }
    const read = () => setCanvasWrapHeight(Math.max(1, Math.round(el.clientHeight)))
    read()
    const observer = new ResizeObserver(read)
    observer.observe(el)
    return () => observer.disconnect()
  }, [leanDeclaration, data, wrapRef])

  useEffect(() => {
    if (data.bulletIdx == null) return
    const el = wrapRef.current
    if (!el) return
    const timer = setTimeout(() => {
      const shapeId = data.shapeIds?.[0]
      if (!shapeId) return
      const noteEl = el.querySelector(`[data-shape-id="${CSS.escape(shapeId)}"]`)
      if (!noteEl) return
      const lis = noteEl.querySelectorAll('.math-note-prose li')
      const li = lis[data.bulletIdx!]
      if (!li) return
      ;(li as HTMLElement).style.background = 'rgba(124, 58, 237, 0.2)'
      ;(li as HTMLElement).style.borderRadius = '4px'
      li.scrollIntoView({ block: 'nearest' })
    }, 600)
    return () => clearTimeout(timer)
  }, [data, wrapRef])

  const shapeIdsKey = useMemo(() => (data.shapeIds || []).join('\0'), [data.shapeIds])
  const liveHtmlPageBounds = useValue('annotation-viewer-live-html-page-bounds',
    () => data.useFullBounds ? htmlPageBounds(mainEditor, data) : null,
    [data.useFullBounds, shapeIdsKey, mainEditor])
  const targetBounds = liveHtmlPageBounds || data.bounds
  // A place in an HTML page off the paper's column (a Paper ⇄ Lean section, a
  // document column) is clipped to that page's own width, not the paper's.
  const htmlPageColumn = useValue('annotation-viewer-html-page-column',
    () => data.useFullBounds ? null : htmlPageBounds(mainEditor, data),
    [data.useFullBounds, shapeIdsKey, mainEditor])

  // Stable bounds reference for CanvasClipPanel. The inner clip panel has a
  // useEffect that resets its camera whenever `bounds` changes; with an inline
  // object literal the prop reference changes on every render, so any other
  // state update would snap the camera back and undo any pan the user did.
  const clipBounds = useMemo<ClipBounds>(() => {
    if (data.managedRequest.payload.leanNotation || data.managedRequest.payload.leanDeclaration) return {
      ...data.bounds,
      y: data.bounds.y - 12,
      h: data.bounds.h + 24,
    }
    return data.useFullBounds ? {
      x: targetBounds.x - 20,
      y: targetBounds.y - 20,
      w: targetBounds.w + 40,
      h: targetBounds.h + 40,
    } : {
      x: htmlPageColumn?.x ?? 0,
      y: targetBounds.y - 200,
      w: htmlPageColumn?.w ?? 800,
      h: 1035,
    }
  }, [data, targetBounds, htmlPageColumn?.x, htmlPageColumn?.w])

  return (
    <CanvasClipPanel
      mainEditor={mainEditor}
      bounds={clipBounds}
      panelWidth={size.w}
      maxHeightFraction={0.5}
      emphasizeShapeIds={data.shapeIds}
      readOnly={state === 'hovering'}
      // A click on a hovering preview pins it; it follows a link once pinned.
      clickThrough={state !== 'hovering'}
      // Keep Lean names clickable. The declaration sets the opening
      // view and Recenter target, but never limits the camera's travel.
      panInteraction={!leanDeclaration}
      wheelScrollsClip={leanDeclaration}
      height={leanDeclaration ? canvasWrapHeight : undefined}
      zoom={leanDeclaration ? openedWidth / clipBounds.w : undefined}
      className="annotation-viewer-clip"
      requestedShapeIds={data.shapeIds}
      shapePredicate={isDocumentClipContentShape}
      interactionMode={state === 'hovering' ? 'preview' : 'pinned'}
      unboundedPanning
      softAxisLock
      onCamera={onCamera}
      cameraOverride={cameraOverride}
      cameraResetKey={cameraResetKey}
    />
  )
}
