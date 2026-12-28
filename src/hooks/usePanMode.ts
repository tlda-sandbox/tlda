/**
 * usePanMode — toggle pan/scroll mode via auxiliary mouse buttons (3 or 4).
 *
 * When active:
 *   - Mouse movement over canvas: pans the camera in 2D without clicking
 *   - Mouse movement over a panel: scrolls what scrolls there, or does nothing;
 *     the document behind it stays where it is (scrollUnderPointer.ts)
 *   - Cursor changes to 'grab' (via body.tlda-pan-mode CSS class)
 *
 * Edge-zone continuous scroll/pan (RTS-style):
 *   - Top/bottom edge of what scrolls in a panel: it goes on scrolling while cursor stays
 *   - Viewport edges (EDGE_ZONE_PX): continuous canvas pan while cursor stays
 *   - Over a panel the canvas never pans, even at the edge of the viewport
 *   - Speed: shaped by the shared response-curve pref (same curve as foot cursor)
 *   - No visual affordance (invisible by design)
 *
 * The Logitech Lift side button can send either button 3 or 4 depending on
 * OS configuration, so both are handled.
 *
 * Over a rendered page the press happens inside that page's iframe, so the page
 * bridge forwards it (see handlePanMessage), and body.tlda-pan-mode makes pages
 * pointer-events:none so the movement that pans keeps reaching this window.
 *
 * Pan mode is an overlay on the current tool — it intercepts mousemove but
 * doesn't switch tools. When inactive, zero impact on existing behavior.
 */

import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import type { Editor } from 'tldraw'
import { buildLookup } from '../curveEditor'
import { getPref, subscribePref } from '../preferences'
import { createSoftAxisGains } from '../softAxisGains'
import { panelUnder, scrollerUnder } from '../scrollUnderPointer'

const EDGE_ZONE_PX = 40
const PANEL_MAX_SPEED = 2000   // panel scroll px/s at the very edge
const CANVAS_MAX_SPEED = 2500  // canvas pan screen-px/s at the very edge

// Module-level so event handlers always see current value without closure staleness
let panModeActive = false
const panAxis = createSoftAxisGains()

function setPanMode(active: boolean) {
  panModeActive = active
  panAxis.reset()
  document.body.classList.toggle('tlda-pan-mode', active)
}

export function usePanMode(editorRef: RefObject<Editor | null>) {
  const lastPosRef = useRef<{ x: number; y: number } | null>(null)
  const curveRef = useRef<(x: number) => number>(buildLookup(getPref('response-curve').h1, getPref('response-curve').h2))

  useEffect(() => {
    const updateCurve = () => {
      const c = getPref('response-curve')
      curveRef.current = buildLookup(c.h1, c.h2)
    }
    updateCurve()
    return subscribePref(updateCurve)
  }, [])

  useEffect(() => {
    // RAF loop state (closure-scoped so cleanup can cancel it)
    let edgeRafId: number | null = null
    let edgePrevTs: number | null = null

    const edgeTick = (ts: number) => {
      if (!panModeActive) { edgeRafId = null; return }

      const dt = edgePrevTs != null ? Math.min((ts - edgePrevTs) / 1000, 0.1) : 0
      edgePrevTs = ts

      const pos = lastPosRef.current
      if (pos && dt > 0) {
        const curveFn = curveRef.current

        const target = document.elementFromPoint(pos.x, pos.y)
        const panel = panelUnder(target)
        // A viewer can cover both a panel and the edge of the paper.
        // Neither should move while the reader explores the viewer.
        if (target?.closest('.annotation-viewer')) {
          // Nothing: it moves only with the mouse.
        } else if (target && panel) {
          for (const way of [-1, 1]) {
            const scroller = scrollerUnder(target, panel, way)
            if (!scroller) continue
            const rect = scroller.getBoundingClientRect()
            // In a short list the two zones must leave some middle to rest in.
            const zone = Math.min(EDGE_ZONE_PX, rect.height / 4)
            const toEdge = way < 0 ? pos.y - rect.top : rect.bottom - pos.y
            if (toEdge < 0 || toEdge >= zone) continue
            scroller.scrollTop += way * curveFn(1 - toEdge / zone) * PANEL_MAX_SPEED * dt
          }
        } else {
          const editor = editorRef.current
          if (editor) {
            const W = window.innerWidth
            const H = window.innerHeight
            let vx = 0, vy = 0

            // Left/right viewport edges → pan canvas left/right
            if (pos.x < EDGE_ZONE_PX) {
              vx = -curveFn(1 - pos.x / EDGE_ZONE_PX) * CANVAS_MAX_SPEED
            } else if (pos.x > W - EDGE_ZONE_PX) {
              vx = curveFn(1 - (W - pos.x) / EDGE_ZONE_PX) * CANVAS_MAX_SPEED
            }
            // Top/bottom viewport edges → pan canvas up/down
            if (pos.y < EDGE_ZONE_PX) {
              vy = -curveFn(1 - pos.y / EDGE_ZONE_PX) * CANVAS_MAX_SPEED
            } else if (pos.y > H - EDGE_ZONE_PX) {
              vy = curveFn(1 - (H - pos.y) / EDGE_ZONE_PX) * CANVAS_MAX_SPEED
            }

            if (vx !== 0 || vy !== 0) {
              const cam = editor.getCamera()
              editor.setCamera({
                x: cam.x + vx * dt / cam.z,
                y: cam.y + vy * dt / cam.z,
                z: cam.z,
              })
            }
          }
        }
      }

      edgeRafId = requestAnimationFrame(edgeTick)
    }

    const startEdgeRaf = () => {
      if (edgeRafId == null) { edgePrevTs = null; edgeRafId = requestAnimationFrame(edgeTick) }
    }
    const stopEdgeRaf = () => {
      if (edgeRafId != null) { cancelAnimationFrame(edgeRafId); edgeRafId = null }
    }

    const togglePanMode = (x: number, y: number) => {
      const newActive = !panModeActive
      setPanMode(newActive)
      if (newActive) {
        lastPosRef.current = { x, y }
        startEdgeRaf()
      } else {
        lastPosRef.current = null
        stopEdgeRaf()
      }
    }

    const handleMouseDown = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return
      e.preventDefault()
      e.stopPropagation()
      togglePanMode(e.clientX, e.clientY)
    }

    // A press over a page that takes pointer events happens inside that page's
    // iframe, which this window never sees. The page bridge forwards it as
    // 'tlda-pan-toggle', with coordinates in the iframe's own viewport; the frame is
    // found by the message's source window, not by anything the message claims.
    const handlePanMessage = (e: MessageEvent) => {
      if (e.data?.type !== 'tlda-pan-toggle') return
      const frame = Array.from(document.querySelectorAll('iframe')).find(f => f.contentWindow === e.source)
      if (!frame) return
      const r = frame.getBoundingClientRect()
      const sx = frame.clientWidth ? r.width / frame.clientWidth : 1
      const sy = frame.clientHeight ? r.height / frame.clientHeight : 1
      togglePanMode(r.left + (Number(e.data.clientX) || 0) * sx, r.top + (Number(e.data.clientY) || 0) * sy)
    }

    // Prevent browser back/forward navigation from aux buttons. Browsers perform
    // that navigation on auxclick, not mouseup, so both events must be claimed.
    const preventNav = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return
      e.preventDefault()
      e.stopPropagation()
    }

    const handleMouseMove = (e: MouseEvent) => {
      if (!panModeActive) return
      // Capture old position for delta, then update to current
      const last = lastPosRef.current
      lastPosRef.current = { x: e.clientX, y: e.clientY }
      if (!last) return
      const dx = e.clientX - last.x
      const dy = e.clientY - last.y
      if (dx === 0 && dy === 0) return

      const target = e.target instanceof Element ? e.target : null
      const viewer = target?.closest('.annotation-viewer')
      const panel = viewer ? null : panelUnder(target)
      const page = panel?.matches('.fleet-docview') ? target?.closest('.fleet-docview .clip-panel') : null
      if (target && panel && !page) {
        const scroller = scrollerUnder(target, panel, dy)
        if (scroller) scroller.scrollTop += dy
        return
      }

      const { gx, gy } = panAxis.gains(dx, dy)
      const panDx = dx * gx
      const panDy = dy * gy

      if (viewer) {
        const clip = target?.closest('.clip-panel.annotation-viewer-clip')
        clip?.dispatchEvent(new CustomEvent('tlda-clip-pan', { detail: { dx: panDx, dy: panDy } }))
        return
      }

      const editor = editorRef.current
      if (!editor) return
      if (page) {
        // The page in a viewer panel moves both ways too, by the panel's own
        // reading of a wheel, less the wheel speed preference.
        const { panSpeed } = editor.getCameraOptions()
        target?.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true, cancelable: true, clientX: e.clientX, clientY: e.clientY,
          deltaX: -panDx / panSpeed, deltaY: -panDy / panSpeed,
        }))
        return
      }
      const cam = editor.getCamera()
      editor.setCamera({
        x: cam.x + panDx / cam.z,
        y: cam.y + panDy / cam.z,
        z: cam.z,
      })
    }

    // pointerdown, not mousedown: when a canvas shape's handler calls
    // preventDefault on pointerdown, the browser never fires the compatibility
    // mousedown, so the side-button toggle worked over some shapes and silently
    // did nothing over others.
    window.addEventListener('pointerdown', handleMouseDown, { capture: true })
    window.addEventListener('mouseup', preventNav, { capture: true })
    window.addEventListener('auxclick', preventNav, { capture: true })
    window.addEventListener('mousemove', handleMouseMove, { passive: true })
    window.addEventListener('message', handlePanMessage)

    return () => {
      window.removeEventListener('message', handlePanMessage)
      window.removeEventListener('pointerdown', handleMouseDown, { capture: true })
      window.removeEventListener('mouseup', preventNav, { capture: true })
      window.removeEventListener('auxclick', preventNav, { capture: true })
      window.removeEventListener('mousemove', handleMouseMove)
      stopEdgeRaf()
      setPanMode(false)
      lastPosRef.current = null
    }
  }, [editorRef])
}
