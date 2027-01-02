/** A Pencil that has said nothing for this long has been lifted, whether or not that was reported. */
const QUIET_MS = 1500

/**
 * A hand resting beside a Pencil does not move the homework. To the canvas, a
 * hand and a Pencil are two touches, which is how it is told to pan and zoom.
 */
export function createRestingHand() {
  let pen: { x: number; y: number; at: number } | null = null
  const touches = new Set<number>()

  function attach(view: Window) {
    const penIsDown = () => !!pen && performance.timeOrigin + performance.now() - pen.at < QUIET_MS
    const isPen = (touch: Touch) => (touch as Touch & { touchType?: string }).touchType === 'stylus'
      || !!pen && Math.hypot(touch.screenX - pen.x, touch.screenY - pen.y) < 3
    const pointer = (event: PointerEvent) => {
      if (event.pointerType !== 'pen') return
      if (event.type === 'pointerdown') pen = { x: event.screenX, y: event.screenY, at: 0 }
      if (!event.buttons) pen = null
      if (pen) pen.at = performance.timeOrigin + performance.now()
    }
    const touch = (event: TouchEvent) => {
      if (event.type === 'touchstart' && penIsDown()) {
        const fresh = new Set([...event.changedTouches].map(each => each.identifier))
        // Two fingers already moving the page go on doing it. One that was there before is the hand.
        if (touches.size || [...event.touches].filter(each => !fresh.has(each.identifier)).length < 2) {
          for (const each of event.touches) if (!isPen(each)) touches.add(each.identifier)
        }
      }
      if (touches.size) event.stopImmediatePropagation()
      if (event.type === 'touchend' || event.type === 'touchcancel') for (const each of event.changedTouches) touches.delete(each.identifier)
    }
    const options = { capture: true, passive: true }
    const names = { pointer: ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'], touch: ['touchstart', 'touchmove', 'touchend', 'touchcancel'] }
    for (const name of names.pointer) view.addEventListener(name, pointer as EventListener, options)
    for (const name of names.touch) view.addEventListener(name, touch as EventListener, options)
    return () => {
      for (const name of names.pointer) view.removeEventListener(name, pointer as EventListener, options)
      for (const name of names.touch) view.removeEventListener(name, touch as EventListener, options)
    }
  }

  return { attachFrame: (frame: HTMLIFrameElement) => attach(frame.contentWindow!), destroy: attach(window) }
}
