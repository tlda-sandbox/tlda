/**
 * What the pointer resting on something shows, a finger's tap on it shows for
 * a few seconds.
 *
 * A panel's buttons, a pinned page's close and the like stay hidden until the
 * pointer is over them. A touch screen has no such pointer, so they never
 * showed. Here a tap marks what was tapped, and the CSS beside each hover rule
 * shows the same controls while the mark is there. A scroll, a pinch or a pen
 * stroke is not a tap. A mouse never makes the mark.
 */
const HOSTS = '.fleet-shape, .doc-card, .doc-clip-shape'
/** A panel's buttons are drawn outside it, and name it. */
const STRIP = '[data-fleet-chrome-owner]'
export const TAPPED = 'data-tapped'
/** The controls a tap shows that aren't a panel's own buttons. */
const CONTROLS = '.doc-card-ctl, .doc-clip-close, .call-picture-you'
const SHOWN_MS = 5000
/** A control that has just appeared leaves the rest of a double tap alone. */
export const SETTLE_MS = 400
const STILL_PX = 10
const TAP_MS = 500

export function installTapShowsControls() {
  let down: { id: number; x: number; y: number; at: number; target: Element | null } | null = null
  let shown: Element[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let appearedAt = -Infinity
  let refused = false
  const hide = () => { for (const host of shown) host.removeAttribute(TAPPED); shown = [] }
  const show = (hosts: Element[], at: number) => {
    if (hosts.some(host => !shown.includes(host))) appearedAt = at
    for (const host of shown) if (!hosts.includes(host)) host.removeAttribute(TAPPED)
    for (const host of hosts) host.setAttribute(TAPPED, '')
    shown = hosts
    clearTimeout(timer)
    timer = setTimeout(hide, SHOWN_MS)
  }
  // On `window`, ahead of the canvas and the panels, which stop these events.
  // A press that began too soon after the controls appeared never reaches them,
  // and one on a control still hidden only shows it.
  for (const type of ['pointerdown', 'touchstart', 'mousedown', 'pointerup', 'touchend', 'mouseup', 'click']) {
    window.addEventListener(type, event => {
      if (type === 'pointerdown') {
        const target = event.target instanceof Element ? event.target : null
        const control = (event as PointerEvent).pointerType === 'mouse' ? null : target?.closest(CONTROLS)
        const host = control?.closest(HOSTS)
        if (host && !shown.includes(host) && Number(getComputedStyle(control!).opacity) < 0.1) show([host], event.timeStamp)
        refused = event.timeStamp - appearedAt < SETTLE_MS && !!target?.closest(`${STRIP}, ${CONTROLS}`)
      }
      if (!refused || event.timeStamp - appearedAt > SETTLE_MS + 2 * TAP_MS) return
      event.preventDefault()
      event.stopImmediatePropagation()
    }, { capture: true, passive: false })
  }
  window.addEventListener('pointerdown', event => {
    down = event.isPrimary && event.pointerType !== 'mouse' ? { id: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp, target: event.target instanceof Element ? event.target : null } : null
  }, true)
  window.addEventListener('pointercancel', () => { down = null }, true)
  window.addEventListener('pointerup', event => {
    const from = down
    down = null
    if (!from || from.id !== event.pointerId || event.timeStamp - from.at > TAP_MS) return
    if (Math.hypot(event.clientX - from.x, event.clientY - from.y) > STILL_PX) return
    // What the finger went down on: the canvas can take it over for a drag, and
    // is then what it is lifted from.
    const { target } = from
    if (target?.closest(STRIP)) { show(shown, event.timeStamp); return }
    // A chat opened inside the Inbox has its own .fleet-shape, but the
    // buttons that move, resize and close the panel belong to the Inbox.
    const host = target?.closest('.fleet-inbox-conv-panel')?.closest('.fleet-inbox-shape')
      ?? target?.closest(HOSTS)
    show(host ? [host] : [], event.timeStamp)
  }, true)
}
