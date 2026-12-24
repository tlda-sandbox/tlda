import { log } from '../logger'
import { rewriteSvgPageLinks } from '../shapes/svgPageLinks'

// A built page goes into a frame whose sandbox allows scripts. Its content
// policy blocks them there, but a link, an animated link address or an HTML
// refresh could send the frame to a page that has no such policy. So a page
// keeps only what SVG draws with, and nothing in it holds an address outside
// itself.
const SVG = 'http://www.w3.org/2000/svg'
const DRAWN = new Set(`svg g defs symbol use image switch style title desc view
  path rect circle ellipse line polyline polygon text tspan textPath
  linearGradient radialGradient stop pattern clipPath mask marker filter
  feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap
  feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feImage feMerge feMergeNode
  feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence`.split(/\s+/))

// How a link looks and is found, copied to the group that replaces it.
const LINK_ATTRIBUTES = `id class style transform display visibility opacity color
  fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-dasharray
  clip-path mask filter font-family font-size font-weight font-style`.split(/\s+/)

/** Each group in a frame that stands for a link, with the link itself, which stays out of the frame. */
const links = new WeakMap<Element, Element>()

/** The link a click or key in the frame is on. */
export function paperPageLink(target: Element | null): Element | null {
  return links.get(target?.closest?.('[role="link"]') as Element) ?? null
}

/** Make a parsed page safe to put in the frame. `name` is for the log. */
export function sealPaperPage(page: Document, targets: ReadonlySet<string>, name: string) {
  const dropped = new Set<string>()
  for (const el of page.querySelectorAll('*')) {
    if (!page.contains(el)) continue
    const link = el.namespaceURI === SVG && el.localName === 'a'
    if (!link && (el.namespaceURI !== SVG || !DRAWN.has(el.localName))) {
      // Metadata is never drawn, so losing it is no loss.
      if (el.localName !== 'metadata') dropped.add(el.localName)
      el.remove()
      continue
    }
    for (const attribute of [...el.attributes]) {
      if (/^on/i.test(attribute.localName)) {
        el.removeAttributeNode(attribute)
        dropped.add(`${el.localName} ${attribute.localName}`)
        continue
      }
      if (link || attribute.localName !== 'href') continue
      const value = attribute.value.trim()
      if (value.startsWith('#') || (/^(image|feImage)$/.test(el.localName) && /^data:image\//i.test(value))) continue
      el.removeAttributeNode(attribute)
      dropped.add(`${el.localName} address`)
    }
  }
  rewriteSvgPageLinks(page, page, targets)
  for (const link of page.querySelectorAll('a')) {
    const group = page.createElementNS(SVG, 'g')
    for (const name of LINK_ATTRIBUTES) {
      const value = link.getAttribute(name)
      if (value !== null) group.setAttribute(name, value)
    }
    if (link.hasAttribute('data-anchor') || link.hasAttribute('data-href')) {
      group.setAttribute('role', 'link')
      group.setAttribute('tabindex', '0')
      links.set(group, link)
    }
    group.append(...link.childNodes)
    link.replaceWith(group)
  }
  if (dropped.size) log.warn('paper-frame', `${name} is shown without: ${[...dropped].join(', ')}`)
}

/** Let the space inside a link be clicked, not only its ink. Needs the page laid out. */
export function addLinkHitAreas(svg: SVGSVGElement) {
  const groups = [...svg.querySelectorAll<SVGGElement>('g[role="link"]')].filter(group => links.has(group))
  const boxes = groups.map(group => {
    try { return group.getBBox() } catch { return null } // A link that can't be measured keeps its ink.
  })
  for (const [index, group] of groups.entries()) {
    const box = boxes[index]
    if (!box || !(box.width > 0 && box.height > 0)) continue
    const { x, y, width, height } = box
    const rect = svg.ownerDocument.createElementNS(SVG, 'rect')
    const pad = 4
    for (const [name, value] of Object.entries({ x: x - pad, y: y - pad, width: width + pad * 2, height: height + pad * 2,
      fill: 'transparent', 'pointer-events': 'all' })) rect.setAttribute(name, String(value))
    group.prepend(rect)
  }
}
