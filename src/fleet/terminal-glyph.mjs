// Chat lines and the voice HUD share this square terminal mark.
// In the composer the terminal shares the image button's wider frame.
const TERMINAL_GLYPH_PATHS =
  '<rect x="1" y="1" width="8" height="8" rx="1.5"/>' +
  '<polyline points="2.5,4 4.5,6 2.5,8"/>' +
  '<line x1="5.5" y1="8" x2="7.5" y2="8"/>'

const SVG_ATTRS = {
  viewBox: '0 0 10 10',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '1.5',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
}

// Markup, for the surfaces that build HTML strings.
export function terminalGlyphHtml(size = 10) {
  const attrs = Object.entries({ width: String(size), height: String(size), ...SVG_ATTRS })
    .map(([k, v]) => `${k}="${v}"`)
    .join(' ')
  return `<svg class="terminal-glyph" ${attrs}>${TERMINAL_GLYPH_PATHS}</svg>`
}

// A DOM node, for the surfaces that build elements.
export function terminalGlyphNode(size = 10) {
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('class', 'terminal-glyph')
  for (const [k, v] of Object.entries({ width: String(size), height: String(size), ...SVG_ATTRS })) {
    svg.setAttribute(k, v)
  }
  svg.innerHTML = TERMINAL_GLYPH_PATHS
  return svg
}
