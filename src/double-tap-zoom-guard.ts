// Stops the second of two quick taps from zooming the index page on iOS.
//
// A phone zoomed the index page to 1.6 three times on 2026-12-30. Twice it was
// ✓ then Send, 0.4s apart in the same place, and once it was a tap in the
// conversation list. The page and the composer already had touch-action values
// that rule out double-tap zoom (since 2026-12-01), and iOS zoomed anyway.
// Canceling the second tap's touchend is what stops the gesture. That also
// cancels its click, so the guard sends the click itself.
//
// Only a tap that follows a tap on a control is touched. Double-tapping text
// still selects a word, text fields keep their own taps, and pinch is unchanged.

export const DOUBLE_TAP_MS = 700
export const DOUBLE_TAP_PX = 60
const TAP_MOVE_PX = 12

const CONTROL = 'button, [role="button"], a[href], summary'
const NEW_TAB_LINK = 'a[target]:not([target="_self"])'
const TEXT_FIELD = 'input, textarea, select, [contenteditable="true"]'

type Tap = { at: number; x: number; y: number }

function within(event: TouchEvent, selector: string): Element | null {
  const target = event.target as Element | null
  return target && typeof target.closest === 'function' ? target.closest(selector) : null
}

/** Watches `root` until the returned function is called. */
export function guardDoubleTapZoom(root: HTMLElement): () => void {
  let start: Tap | null = null
  let lastControlTap: Tap | null = null

  const onStart = (event: TouchEvent) => {
    const touch = event.touches.length === 1 ? event.touches[0] : null
    start = touch ? { at: event.timeStamp, x: touch.clientX, y: touch.clientY } : null
    if (!touch) lastControlTap = null
  }

  const onEnd = (event: TouchEvent) => {
    const touch = event.touches.length === 0 && event.changedTouches.length === 1 ? event.changedTouches[0] : null
    const from = start
    start = null
    if (!touch || !from || Math.hypot(touch.clientX - from.x, touch.clientY - from.y) > TAP_MOVE_PX) {
      lastControlTap = null
      return
    }
    const control = within(event, CONTROL)
    const previous = lastControlTap
    lastControlTap = control ? { at: event.timeStamp, x: touch.clientX, y: touch.clientY } : null
    if (!previous || event.timeStamp - previous.at > DOUBLE_TAP_MS) return
    if (Math.hypot(touch.clientX - previous.x, touch.clientY - previous.y) > DOUBLE_TAP_PX) return
    // Something else already handled this tap, or it can't be canceled.
    if (event.defaultPrevented || !event.cancelable || within(event, TEXT_FIELD)) return
    // iOS can block a new tab when the page, not the finger, sends the click.
    if (within(event, NEW_TAB_LINK)) return
    event.preventDefault()
    if (!control || control.matches(':disabled')) return
    // detail 1, as for a real tap: some handlers read 0 as a keyboard click.
    control.dispatchEvent(new MouseEvent('click', {
      bubbles: true, cancelable: true, composed: true, view: window, detail: 1,
      clientX: touch.clientX, clientY: touch.clientY,
    }))
  }

  const onCancel = () => { start = null; lastControlTap = null }

  root.addEventListener('touchstart', onStart, { passive: true })
  root.addEventListener('touchend', onEnd, { passive: false })
  root.addEventListener('touchcancel', onCancel, { passive: true })
  return () => {
    root.removeEventListener('touchstart', onStart)
    root.removeEventListener('touchend', onEnd)
    root.removeEventListener('touchcancel', onCancel)
  }
}
