import { tlenv, Vec, type Editor } from 'tldraw'
import { canvasWheelDelta, wheelZoomToolActive } from '../canvasWheel'
import { boxTakesWheel } from '../fleet/cardWheel'
import type { MessageListWheelIntent } from '../MessageList'
import { markdownFenceWheelX, overflowingCodeFence } from '../../shared/markdown-fence-wheel.mjs'

const WHEEL_GESTURE_GAP_MS = 250

type WheelSurface = 'canvas' | HTMLElement
type RouteWheel = (e: WheelEvent, surface: WheelSurface, source: Window) => void
const hudWheelRoutes = new WeakMap<Editor, { route: RouteWheel, reset: (e: PointerEvent) => void }>()

export function dispatchMainCanvasWheel(mainEditor: Editor, e: Pick<WheelEvent,
  'deltaX' | 'deltaY' | 'clientX' | 'clientY' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey'>,
  delta: { x: number; y: number; z?: number } = canvasWheelDelta(e)) {
  mainEditor.focus({ focusContainer: false })
  mainEditor.dispatch({
    type: 'wheel',
    name: 'wheel',
    delta,
    point: new Vec(e.clientX, e.clientY),
    shiftKey: e.shiftKey,
    altKey: e.altKey,
    ctrlKey: e.metaKey || e.ctrlKey,
    metaKey: e.metaKey,
    accelKey: e.metaKey || e.ctrlKey,
  })
}

// What a browser rounded off the last step. It can place a scroller on whole
// pixels only, so by itself a slow scroll in half pixels stood still one way and
// went twice as far the other.
const roundedOff = new WeakMap<HTMLElement, number>()

export function scrollFleetChatWheel(log: HTMLElement, e: WheelEvent, owner?: 'chat') {
  if (boxTakesWheel(e)) return
  const previousTop = log.scrollTop
  const wanted = e.deltaY + (roundedOff.get(log) ?? 0)
  log.scrollTop = previousTop + wanted
  const moved = log.scrollTop - previousTop
  // A whole pixel or more short is an end of the list, not rounding.
  roundedOff.set(log, Math.abs(wanted - moved) < 1 ? wanted - moved : 0)
  const clampedDown = e.deltaY > 0 && Math.abs(e.deltaX) <= e.deltaY && moved === 0 && wanted >= 1
  const scroller = log as HTMLElement & {
    __tldaNoteWheelIntent?: MessageListWheelIntent
  }
  scroller.__tldaNoteWheelIntent?.(e.deltaY, e.deltaMode, e.deltaX, owner, clampedDown)
}

export function attachFleetHudWheel(editor: Editor, getHud: () => HTMLElement | null) {
  const container = editor.getContainer()
  const view = container.ownerDocument.defaultView!
  let gesture: { owner: WheelSurface, lastAt: number } | undefined
  // Moving across the boundary can be momentum. Pressing on the other
  // surface explicitly starts a new interaction, even within the wheel gap.
  const reset = (e: PointerEvent) => {
    if (e.button === 0 && e.isPrimary) gesture = undefined
  }

  const route: RouteWheel = (e, surface, source) => {
    if (!getHud()) return
    if (wheelZoomToolActive(editor)) {
      gesture = undefined
      if (surface !== 'canvas') {
        e.preventDefault()
        e.stopImmediatePropagation()
        dispatchMainCanvasWheel(editor, e)
      }
      return
    }
    if (e.ctrlKey || e.metaKey) {
      gesture = undefined
      return
    }
    if (!e.deltaX && !e.deltaY) return

    // Translate the event's age to the main clock even if window time origins disagree.
    const at = source === view
      ? e.timeStamp
      : view.performance.now() - (source.performance.now() - e.timeStamp)
    if (!gesture || at - gesture.lastAt >= WHEEL_GESTURE_GAP_MS
      || (gesture.owner !== 'canvas' && !gesture.owner.isConnected)) {
      gesture = { owner: surface, lastAt: at }
    }
    gesture.lastAt = Math.max(at, gesture.lastAt)
    const { owner } = gesture
    if (owner === 'canvas' && surface === 'canvas') return

    e.preventDefault()
    e.stopImmediatePropagation()
    if (owner === 'canvas') {
      // Match TLDraw's native Shift-wheel direction. macOS already reports X.
      const shiftToX = e.shiftKey && !e.altKey && !tlenv.isDarwin && !tlenv.isIos
      dispatchMainCanvasWheel(editor, e, shiftToX ? new Vec(-e.deltaY, 0, 0) : undefined)
    } else {
      scrollFleetChatWheel(owner, e, 'chat')
    }
  }

  const onWheel = (e: WheelEvent) => {
    const target = e.target
    if (!(target instanceof Element)) return
    const hud = getHud()
    if (hud?.contains(target)) {
      const log = target.closest<HTMLElement>('.fleet-chat-log')
      if (log && (log.scrollHeight > log.clientHeight || wheelZoomToolActive(editor))) route(e, log, view)
      return
    }
    const canvas = target.closest('.tl-canvas')
    if (canvas?.closest('.tl-container') === container
      && !target.closest('[data-viewport-id], .fleet-chat-shape')) {
      route(e, 'canvas', view)
    }
  }

  hudWheelRoutes.set(editor, { route, reset })
  view.addEventListener('pointerdown', reset, true)
  view.addEventListener('wheel', onWheel, { capture: true, passive: false })
  return () => {
    view.removeEventListener('pointerdown', reset, true)
    view.removeEventListener('wheel', onWheel, true)
    hudWheelRoutes.delete(editor)
  }
}

// Observe the original wheel in the page. Its normal postMessage may be
// handled after a later wheel over the HUD has already reached this window.
export function attachFleetHudDocumentWheel(editor: Editor, doc: Document) {
  const view = doc.defaultView
  if (!view) return () => {}
  const onPointerDown = (e: PointerEvent) => hudWheelRoutes.get(editor)?.reset(e)
  const onWheel = (e: WheelEvent) => {
    const route = hudWheelRoutes.get(editor)?.route
    if (!route) return
    const target = e.target as Element | null
    if (target?.closest?.('.tlda-scroll')) return
    if ((e.shiftKey || !e.deltaY) && doc.body?.hasAttribute('data-tlda-markdown')
      && markdownFenceWheelX(e) && overflowingCodeFence(target)) return
    route(e, 'canvas', view)
  }
  view.addEventListener('pointerdown', onPointerDown, true)
  view.addEventListener('wheel', onWheel, { capture: true, passive: false })
  return () => {
    view.removeEventListener('pointerdown', onPointerDown, true)
    view.removeEventListener('wheel', onWheel, true)
  }
}
