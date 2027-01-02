/**
 * Trim the blank page R leaves around a plot. R keeps four lines above every
 * plot for a title it may not have; measuring what was drawn keeps a title
 * that is there and drops the space when it is not.
 */
export function trimSvg(markup, { pad = 4 } = {}) {
  const holder = document.createElement('div')
  holder.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;left:0;top:0'
  holder.innerHTML = markup.slice(Math.max(0, markup.indexOf('<svg')))
  const svg = holder.querySelector('svg')
  if (!svg) return markup
  document.body.append(holder)
  try {
    const page = svg.viewBox.baseVal
    // Older saved plots carry a white sheet the size of the page.
    for (const sheet of svg.querySelectorAll('rect')) {
      const box = sheet.getBBox()
      const fill = getComputedStyle(sheet).fill
      if (box.width >= page.width * .99 && box.height >= page.height * .99 && /^(?:none|transparent|rgb\(255, 255, 255\)|rgba\(.*, 0\))$/.test(fill)) sheet.remove()
    }
    const drawn = svg.getBBox()
    if (!page?.width || !drawn.width || !drawn.height) return markup
    const x = Math.max(page.x, drawn.x - pad)
    const y = Math.max(page.y, drawn.y - pad)
    const width = Math.min(page.x + page.width, drawn.x + drawn.width + pad) - x
    const height = Math.min(page.y + page.height, drawn.y + drawn.height + pad) - y
    if (width <= 0 || height <= 0 || (width > page.width * .98 && height > page.height * .98)) return markup
    const unit = /[a-z%]*$/i.exec(svg.getAttribute('width') || '')[0]
    const scale = (parseFloat(svg.getAttribute('width')) || page.width) / page.width
    svg.setAttribute('viewBox', [x, y, width, height].map(value => +value.toFixed(2)).join(' '))
    svg.setAttribute('width', `${+(width * scale).toFixed(2)}${unit}`)
    svg.setAttribute('height', `${+(height * scale).toFixed(2)}${unit}`)
    return new XMLSerializer().serializeToString(svg)
  } catch { return markup } finally { holder.remove() }
}
