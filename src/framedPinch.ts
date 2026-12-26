/**
 * A trackpad pinch in Safari on a Mac, over a page shown in a frame.
 *
 * Safari reports a pinch as gesture events, not as a wheel with Control held,
 * and a frame keeps them to itself. They are passed to the canvas the frame is
 * on, whose own handler zooms. A touch screen has gesture events too, but there
 * the canvas reads the touches, which arrive another way.
 */
const GESTURES = ['gesturestart', 'gesturechange', 'gestureend'] as const
type Gesture = Event & Pick<MouseEvent, 'clientX' | 'clientY' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey'> & { scale: number; rotation: number }

export function attachFramedPinch(doc: Document, iframe: HTMLIFrameElement): () => void {
  const view = iframe.ownerDocument.defaultView
  // The same test as the canvas's, so that exactly one of the two paths is in use.
  if (!view || !('GestureEvent' in view) || view.navigator.maxTouchPoints > 0 || 'ontouchstart' in view) return () => {}
  const forward = (event: Event) => {
    const canvas = iframe.closest('.tl-canvas')
    if (!canvas) return
    event.preventDefault()
    const gesture = event as Gesture
    const box = iframe.getBoundingClientRect()
    const scale = iframe.offsetWidth ? box.width / iframe.offsetWidth : 1
    const { shiftKey, altKey, ctrlKey, metaKey, rotation } = gesture
    canvas.dispatchEvent(Object.assign(new view.Event(event.type, { bubbles: true, cancelable: true }), {
      clientX: box.left + gesture.clientX * scale, clientY: box.top + gesture.clientY * scale,
      scale: gesture.scale, rotation, shiftKey, altKey, ctrlKey, metaKey,
    }))
  }
  for (const name of GESTURES) doc.addEventListener(name, forward, { passive: false })
  return () => { for (const name of GESTURES) doc.removeEventListener(name, forward) }
}
