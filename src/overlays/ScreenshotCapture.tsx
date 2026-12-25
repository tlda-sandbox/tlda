/**
 * ScreenshotCapture — transient CanvasClipPanel that appears when an agent
 * requests a screenshot. Renders the target region, captures an image from
 * the panel's internal editor, sends it back via Yjs signal, then fades out.
 *
 * Reuses the RefViewer visual style (same panel chrome, Go/dismiss buttons).
 */
import { useEffect, useRef, useState, useCallback } from 'react'
import { Box, type Editor } from 'tldraw'
import { CanvasClipPanel, type ClipBounds } from '../CanvasClipPanel'
import { writeSignal } from '../useYjsSync'
import { screenshotShapes } from './screenshotShapes'
import type { ScreenshotCaptureState } from '../hooks/useYjsSignals'
interface ScreenshotCaptureProps {
  mainEditor: Editor
  capture: ScreenshotCaptureState
  /** Another request is waiting for this one to finish. */
  waiting: boolean
  onClose: () => void
}

export function ScreenshotCapture({
  mainEditor, capture, waiting, onClose,
}: ScreenshotCaptureProps) {
  const [panelEditor, setPanelEditor] = useState<Editor | null>(null)
  const capturedRef = useRef(false)
  const [captured, setCaptured] = useState(false)
  const [fading, setFading] = useState(false)

  const bounds: ClipBounds = capture.bounds

  const handleEditorMount = useCallback((ed: Editor | null) => {
    setPanelEditor(ed)
  }, [])

  // Once the panel editor mounts and renders, capture the image
  useEffect(() => {
    if (!panelEditor || capturedRef.current) return
    capturedRef.current = true

    const doCapture = async () => {
      // Wait for render to settle
      await new Promise(r => setTimeout(r, 800))

      try {
        // The panel shares the main editor, whose own view is wherever the reader
        // is, and an empty list exports every shape on the canvas.
        const { x, y, w, h } = capture.bounds
        const area = new Box(x, y, w, h)
        const shapes = screenshotShapes(panelEditor, area, capture)
        if (!shapes.length) throw new Error('nothing on the canvas is in the requested area')
        const started = performance.now()
        const result = await panelEditor.toImage(shapes, {
          bounds: area,
          padding: 0,
          background: true,
          scale: 1,
          pixelRatio: 1,
        })
        // tldraw only logs an export it gave up on, and returns it part drawn.
        if (performance.now() - started >= panelEditor.options.maxExportDelayMs) throw new Error('the tab was too busy to finish the picture')
        const buf = await result.blob.arrayBuffer()
        const reader = new FileReader()
        const base64 = await new Promise<string>((resolve) => {
          reader.onload = () => resolve((reader.result as string).split(',')[1])
          reader.readAsDataURL(new Blob([buf], { type: 'image/png' }))
        })
        writeSignal('signal:screenshot', { data: base64, mimeType: 'image/png', requestTimestamp: capture.requestTimestamp })
        console.log(`[ScreenshotCapture] Captured ${Math.round(base64.length / 1024)}KB`)

        // Broadcast bounds so chat can show annotation viewer for this screenshot
        writeSignal('signal:screenshot-bounds', {
          bounds: capture.bounds,
          agent: capture.agent,
          timestamp: Date.now(),
        })
      } catch (e) {
        console.warn('[ScreenshotCapture] Capture failed:', e)
        writeSignal('signal:screenshot', { error: e instanceof Error ? e.message : String(e), requestTimestamp: capture.requestTimestamp })
      }

      setCaptured(true)
    }

    doCapture()
  }, [panelEditor, capture])

  // Fade out after capture, or make way at once for a request that is waiting
  useEffect(() => {
    if (!captured) return
    if (waiting) { onClose(); return }
    const fade = setTimeout(() => setFading(true), 2000)
    const close = setTimeout(onClose, 2500)
    return () => { clearTimeout(fade); clearTimeout(close) }
  }, [captured, waiting, onClose])

  return (
    <div
      className={`screenshot-capture-overlay${fading ? ' fading' : ''}`}
      style={{
        position: 'fixed',
        bottom: 20,
        left: 20,
        zIndex: 9999,
        opacity: fading ? 0 : 1,
        transition: 'opacity 0.5s ease-out',
        pointerEvents: 'auto',
      }}
    >
      <CanvasClipPanel
        mainEditor={mainEditor}
        bounds={bounds}
        panelWidth={400}
        requestedShapeIds={capture.shapeIds}
        requestedShapeTypes={capture.shapeTypes}
        onEditorMount={handleEditorMount}
      />
    </div>
  )
}
