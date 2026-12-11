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

// What a click is for: a page link (an svg page's rewritten <a>, or the blue
// printed reference it marks), an HTML link, a Lean name.
const LINK_TARGET = '[data-anchor], [data-href], a[href], .doc-link, [data-lean-jump-label], [data-paper-label]'
// Drawn over the content, and never what a click is for. The canvas overlays
// and the line-number gutter lie between the cover and the page's text, so
// the topmost element under the cover was one of them and the click on the
// printed "(3.15)" landed there and did nothing (2026-12-11, client 04b773b).
const DECORATION = 'canvas.tl-canvas-overlays, .line-number-overlay'

/**
 * The element a click at a point beneath the cover is for, in this panel:
 * the first one inside a link target, else the first that is not decoration;
 * inside a same-origin frame if the walk reaches one first.
 */
export function elementBeneath(cover: HTMLElement, x: number, y: number): Beneath | null {
  const doc = cover.ownerDocument
  const view = doc.defaultView as Window & typeof globalThis
  const panel = cover.parentElement?.closest('.clip-panel') ?? cover.parentElement
  const stack = doc.elementsFromPoint(x, y).filter(el => el !== cover && !!panel?.contains(el))
  let fallback: Element | null = null
  for (const el of stack) {
    if (el instanceof view.HTMLIFrameElement) return inFrame(el, x, y) ?? (fallback ? { element: fallback, x, y, view } : null)
    if (el.closest(LINK_TARGET)) return { element: el, x, y, view }
    if (!fallback && !el.closest(DECORATION)) fallback = el
  }
  return fallback ? { element: fallback, x, y, view } : null
}

function inFrame(frame: HTMLIFrameElement, x: number, y: number): Beneath | null {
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
