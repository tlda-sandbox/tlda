/**
 * Whose the wheel is when something that scrolls is inside a chat that does.
 *
 * Whatever is under the pointer when it stops there: the box, if the pointer is
 * in one, or else the chat. It stays theirs until the pointer moves, so a chat
 * being scrolled doesn't catch on the boxes that pass under a pointer at rest.
 * A box at its end hands the wheel over to the chat, for as long.
 */
const BOX = '.compare-card__scroll'
/** A hand resting on a mouse isn't still. */
const STILL = 4

let owner: { box: HTMLElement | null; x: number; y: number } | null = null
const rounded = new WeakMap<HTMLElement, number>()

/** Whether a box took this wheel, given the chat it would otherwise scroll. */
export function boxTakesWheel(event: Pick<WheelEvent, 'target' | 'deltaX' | 'deltaY' | 'clientX' | 'clientY'>): boolean {
  if (!event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return false
  const moved = !owner || Math.hypot(event.clientX - owner.x, event.clientY - owner.y) > STILL
  if (moved || (owner!.box && !owner!.box.isConnected)) {
    const target = event.target as Element | null
    owner = { box: target?.closest?.<HTMLElement>(BOX) ?? null, x: event.clientX, y: event.clientY }
  }
  const { box } = owner!
  if (!box) return false
  // A browser places a scroller on whole pixels: what it leaves is for the next step.
  const was = box.scrollTop, wanted = event.deltaY + (rounded.get(box) ?? 0)
  box.scrollTop = was + wanted
  const went = box.scrollTop - was
  rounded.set(box, Math.abs(wanted - went) < 1 ? wanted - went : 0)
  if (went || Math.abs(wanted) < 1) return true
  owner!.box = null
  return false
}

/** Where nothing above the box routes the wheel, the box does. */
export function attachCardWheel(box: HTMLElement) {
  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.metaKey) return
    const log = box.closest<HTMLElement>('.fleet-chat-log')
    const taken = boxTakesWheel(event)
    if (!taken && !log) return
    event.preventDefault()
    if (taken) { event.stopPropagation(); return }
    // On its way up it still tells the list that a wheel moved it.
    log!.scrollTop += event.deltaY
  }
  box.addEventListener('wheel', onWheel, { passive: false })
  return () => box.removeEventListener('wheel', onWheel)
}
