/**
 * What a movement scrolls when it acts on whatever is under the pointer: over a
 * panel, the panel and never the document behind it.
 */
const PANELS = '.fleet-shape, .fleet-docview, .doc-panel'

/** The panel a point's element is in, or null over the document and the canvas. */
export function panelUnder(target: Element | null): HTMLElement | null {
  const panel = target?.closest<HTMLElement>(PANELS) ?? null
  // The viewer of the current document is that document: its wheel moves the canvas.
  return panel?.dataset.documentView === 'true' ? null : panel
}

function scrolls(el: HTMLElement): boolean {
  if (el.scrollHeight <= el.clientHeight + 1) return false
  const { overflowY } = getComputedStyle(el)
  return overflowY === 'auto' || overflowY === 'scroll'
}

/**
 * What to scroll in `panel` for something moving down (`dy` > 0) or up over
 * `target`: the innermost part that has room that way, as a wheel would. Null
 * when nothing there has room, or nothing scrolls.
 */
export function scrollerUnder(target: Element, panel: HTMLElement, dy: number): HTMLElement | null {
  // Over a message the whole conversation scrolls, not a code block in it.
  const start = target.closest<HTMLElement>('.fleet-chat-log') ?? target
  for (let el: Element | null = start; el; el = el === panel ? null : el.parentElement) {
    if (!(el instanceof HTMLElement) || !scrolls(el)) continue
    if (dy < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1) return el
  }
  return null
}
