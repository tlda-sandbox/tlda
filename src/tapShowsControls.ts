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
const SHOWN_MS = 5000
const STILL_PX = 10
const TAP_MS = 500

export function installTapShowsControls() {
  let down: { id: number; x: number; y: number; at: number } | null = null
  let shown: Element[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  const hide = () => { for (const host of shown) host.removeAttribute(TAPPED); shown = [] }
  const show = (hosts: Element[]) => {
    for (const host of shown) if (!hosts.includes(host)) host.removeAttribute(TAPPED)
    for (const host of hosts) host.setAttribute(TAPPED, '')
    shown = hosts
    clearTimeout(timer)
    timer = setTimeout(hide, SHOWN_MS)
  }
  // On `window`, ahead of the canvas and the panels, which stop these events.
  window.addEventListener('pointerdown', event => {
    down = event.isPrimary && event.pointerType !== 'mouse' ? { id: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp } : null
  }, true)
  window.addEventListener('pointercancel', () => { down = null }, true)
  window.addEventListener('pointerup', event => {
    const from = down
    down = null
    if (!from || from.id !== event.pointerId || event.timeStamp - from.at > TAP_MS) return
    if (Math.hypot(event.clientX - from.x, event.clientY - from.y) > STILL_PX) return
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest(STRIP)) { show(shown); return }
    const host = target?.closest(HOSTS)
    show(host ? [host] : [])
  }, true)
}
