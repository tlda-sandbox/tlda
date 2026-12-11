import { targetInFrame } from '../shared/markdown-fence-wheel.mjs'

/**
 * A completed click on a clip panel's pan cover reaches the content under it.
 *
 * The cover (`.clip-panel-wheel-capture`) lies over the clip's content so that
 * wheel and drag pan the clip; it also took every click, so a link in a
 * document view or a pinned card could not be followed ("the doc-view surface
 * simply accepted no click"). The press is only observed, never taken, so the
 * pan handler keeps it. When it ends as a click (same pointer, primary button,
 * no modifier, moved no further than `dragDistanceSquared`), the element under
 * the point beneath the cover — inside a same-origin frame if one is there —
 * gets a real `click` at that point, which its own handlers act on.
 */
export function installCoverClickThrough(panel: HTMLElement, cover: HTMLElement, options: {
  dragDistanceSquared: () => number
  /** Whether a press with the current tool may click through (the select tool). */
  enabled: () => boolean
}): () => void {
  const doc = panel.ownerDocument
  let press: PointerEvent | null = null
  const plain = (e: MouseEvent) => e.button === 0 && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey
  const cancel = () => {
    press = null
    doc.removeEventListener('pointermove', move, true)
    doc.removeEventListener('pointercancel', cancel, true)
  }
  const move = (e: PointerEvent) => {
    if (press && e.pointerId === press.pointerId &&
      (e.clientX - press.clientX) ** 2 + (e.clientY - press.clientY) ** 2 > options.dragDistanceSquared()) cancel()
  }
  // Observed in capture on the document, before the pan handler on the panel
  // takes the press.
  const down = (e: PointerEvent) => {
    if (press) cancel()
    if (e.target !== cover || !plain(e) || !options.enabled()) return
    press = e
    doc.addEventListener('pointermove', move, true)
    doc.addEventListener('pointercancel', cancel, true)
  }
  const click = (e: MouseEvent) => {
    const start = press
    cancel()
    if (!start || !plain(e)) return
    if ((e.clientX - start.clientX) ** 2 + (e.clientY - start.clientY) ** 2 > options.dragDistanceSquared()) return
    const target = elementBeneath(cover, e.clientX, e.clientY)
    if (!target) return
    target.element.dispatchEvent(new target.view.MouseEvent('click', {
      bubbles: true, cancelable: true, composed: true, button: 0, detail: 1,
      clientX: target.x, clientY: target.y, view: target.view,
    }))
  }
  doc.addEventListener('pointerdown', down, true)
  panel.addEventListener('click', click, true)
  return () => {
    doc.removeEventListener('pointerdown', down, true)
    panel.removeEventListener('click', click, true)
    cancel()
  }
}

type Beneath = { element: Element; x: number; y: number; view: Window & typeof globalThis }

/** The element at a point once the cover is out of the way, in a frame if one is hit. */
export function elementBeneath(cover: HTMLElement, x: number, y: number): Beneath | null {
  const doc = cover.ownerDocument
  const before = cover.style.pointerEvents
  cover.style.pointerEvents = 'none'
  let hit: Element | null
  try { hit = doc.elementFromPoint(x, y) } finally { cover.style.pointerEvents = before }
  if (!hit || hit === cover) return null
  if (hit instanceof (doc.defaultView as Window & typeof globalThis).HTMLIFrameElement) {
    const frame = hit as HTMLIFrameElement
    const view = frame.contentWindow as (Window & typeof globalThis) | null
    const inner = view ? targetInFrame(frame, { clientX: x, clientY: y }) : null
    if (!inner || !view) return null
    const rect = frame.getBoundingClientRect()
    return {
      element: inner,
      x: (x - rect.left) * frame.clientWidth / (rect.width || 1),
      y: (y - rect.top) * frame.clientHeight / (rect.height || 1),
      view,
    }
  }
  return { element: hit, x, y, view: doc.defaultView as Window & typeof globalThis }
}
