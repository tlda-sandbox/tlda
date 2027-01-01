// Shared control selector and single-touch propagation gate for FleetChatShape
// and FleetSearchShape.
//
// Tldraw's `useCanvasEvents` calls `preventDefault()` on every `touchstart` and
// `touchend` that bubbles to `.tl-canvas`, which suppresses native `click`
// synthesis on Android/iOS touch taps for every `<button>` inside a fleet shape
// (`.activity-header`, `.reasoning-expand`, `.schedule-loop-toggle`,
// `.lc-expand-btn`, `<button class="code-block-toggle">`, etc.).
//
// Stopping bubble propagation (never `preventDefault`) for single-finger
// `touchstart`/`touchend` events on controls restores native touch `click`
// while preserving native `touch-action: pan-y` scrolling and capture-phase
// multi-finger HUD gestures (`useFleetGestures`).
export const CHAT_CONTROL_SELECTOR =
  'button, a[href], select, [role="button"], textarea, input, [contenteditable="true"], .fleet-chat-input-area'

// Only a control that changes a row's height should hold its top in place.
export function isChatRowAction(element, followingTail) {
  const control = element.closest(
    '.semantic-operation-collapse, .code-block-toggle, .reasoning-expand, .activity-header, .schedule-loop-toggle, '
    + '.pretty-expand-btn, .lc-expand-btn, .build-result-header, .fleet-search-group-more, .tool-line-expandable, .compare-card__more',
  )
  if (!control) return false
  if (control.matches('.tool-line-expandable') && element.closest('.fold-collapse-shell, .ref-chip')) return false
  const togglesActivity = control.matches('.activity-header, .activity-prose-fold > .fold-collapse-shell > .semantic-operation-collapse')
  return !togglesActivity || !followingTail
}

export function isSingleTouchOnControl(target, touchesLength, changedTouchesLength, phase) {
  if (!target || typeof target.closest !== 'function' || !target.closest(CHAT_CONTROL_SELECTOR)) {
    return false
  }
  if (phase === 'start') return touchesLength <= 1
  if (phase === 'end') return touchesLength === 0 && changedTouchesLength === 1
  return false
}

// Controls that collapse/hide themselves on `pointerup` (e.g. floating Collapse)
// reveal the collapsed opener (`.activity-header`, `.reasoning-expand`, etc.) at
// the same coordinates BEFORE the browser synthesizes the touch compatibility
// `click` after `touchend`. Calling `preventDefault()` on that tap's `touchend`
// (and ONLY when a touch `pointerup` actually fired on this button, never during
// a scroll drag) suppresses the ghost `click` so collapsing never immediately
// re-opens the newly-revealed opener underneath the finger.
export function bindTouchGhostClickGuard(button) {
  if (!button || typeof button.addEventListener !== 'function') return () => {}
  let suppressNextTouchEnd = false
  const onPointerUp = (event) => {
    if (event.pointerType === 'touch') suppressNextTouchEnd = true
  }
  const onPointerCancel = () => {
    suppressNextTouchEnd = false
  }
  const onTouchEnd = (event) => {
    if (!suppressNextTouchEnd) return
    suppressNextTouchEnd = false
    if (event.cancelable) event.preventDefault()
  }
  button.addEventListener('pointerup', onPointerUp, true)
  button.addEventListener('pointercancel', onPointerCancel, true)
  button.addEventListener('touchend', onTouchEnd, { passive: false })
  return () => {
    button.removeEventListener('pointerup', onPointerUp, true)
    button.removeEventListener('pointercancel', onPointerCancel, true)
    button.removeEventListener('touchend', onTouchEnd)
  }
}
