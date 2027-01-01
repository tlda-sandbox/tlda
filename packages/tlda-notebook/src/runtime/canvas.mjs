// The notebook on tlda's canvas. The page is a frame as tall as its text, which
// the canvas moves and scales; it has no scrolling of its own.

const shapeId = new URLSearchParams(window.location.search).get('_tldaShape')
export const onCanvas = window.parent !== window && Boolean(shapeId)

/** Move the page under the reader by `dy` of its own pixels: the canvas when it is on one. */
export function scrollPage(dy) {
  if (!dy) return
  if (onCanvas) window.parent.postMessage({ type: 'tlda-wheel', shapeId, deltaX: 0, deltaY: dy, deltaInFramePx: true }, window.location.origin)
  else window.scrollBy(0, dy)
}

/** Share the reader's input with the canvas. */
export function joinCanvas(body) {
  if (!onCanvas) return
  shareWheel(body)
  // The reader a homework opens in has no previews for these eyes to open.
  const style = document.createElement('style')
  style.textContent = '.tlda-preview-eye { display: none !important; }'
  document.head.append(style)
  // The canvas follows a link itself, except one that asks for a tab of its own.
  body.addEventListener('click', event => { if (event.target.closest?.('a[target="_blank"]')) event.stopPropagation() })
}

/**
 * A long output, a wide table and a wide equation scroll by themselves while
 * there is more of them; every other wheel moves the canvas.
 */
function shareWheel(body) {
  body.addEventListener('wheel', event => {
    if (event.ctrlKey || event.metaKey) return
    const sideways = Math.abs(event.deltaX) > Math.abs(event.deltaY)
    for (let node = event.target; node && node !== body; node = node.parentElement) {
      if (!(node instanceof HTMLElement)) continue
      const [at, size, whole, by] = sideways ? [node.scrollLeft, node.clientWidth, node.scrollWidth, event.deltaX] : [node.scrollTop, node.clientHeight, node.scrollHeight, event.deltaY]
      if (whole - size <= 1 || (by < 0 ? at <= 0 : at >= whole - size - 1)) continue
      if (!/auto|scroll/.test(getComputedStyle(node)[sideways ? 'overflowX' : 'overflowY'])) continue
      event.stopPropagation()
      return
    }
  }, { passive: true })
}
