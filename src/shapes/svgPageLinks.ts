import { log } from '../logger.ts'

const DISALLOWED_SVG_HREF_SCHEME = /^(?:javascript|data|vbscript):/i

export function classifySvgLinkHref(rawHref: string): { anchor: string | null; externalHref: string | null } {
  const trimmed = rawHref.trim()
  if (!trimmed) return { anchor: null, externalHref: null }
  if (trimmed.startsWith('#')) {
    const anchor = trimmed.slice(1)
    return { anchor: anchor || null, externalHref: null }
  }
  if (DISALLOWED_SVG_HREF_SCHEME.test(trimmed)) {
    return { anchor: null, externalHref: null }
  }
  return { anchor: null, externalHref: trimmed }
}

/**
 * Strip native `href` / `xlink:href` on SVG `<a>` elements so the browser never
 * navigates the top-level frame, while preserving intra-document `#anchor`
 * targets in `data-anchor` and external / cross-document URLs in `data-href`.
 */
export function rewriteSvgPageLinks(container: ParentNode, doc: Document = document, frameTargets?: ReadonlySet<string>) {
  const links = container.querySelectorAll('a')
  const svgLinks: Element[] = []
  for (const link of links) {
    const href = link.getAttribute('xlink:href') || link.getAttribute('href') || ''
    const title = link.getAttribute('xlink:title') || ''
    // dvisvgm can spell the page relative to its compilation directory.
    // Only a page of a declared target is a local destination in the frame.
    const generated = frameTargets && /^\.\.\/(?:[^:/?#]+\/)*(([^:/?#]+)-page-\d+\.svg(?:\.tmp)?#.+)$/.exec(href)
    const classified = classifySvgLinkHref(generated && frameTargets.has(generated[2]) ? generated[1] : href)
    if (classified.anchor) {
      link.setAttribute('data-anchor', classified.anchor)
    } else if (classified.externalHref) {
      link.setAttribute('data-href', classified.externalHref)
    }
    if (title) {
      link.setAttribute('data-title', title)
    }
    link.removeAttribute('xlink:href')
    link.removeAttribute('href')
    if (!classified.anchor && !classified.externalHref) continue
    link.style.cursor = 'pointer'

    if (link.closest('svg') && link.childElementCount > 0) svgLinks.push(link)
  }

  // Measure the rewritten links together before inserting hit areas, so no
  // rectangle insertion can invalidate layout before the next measurement.
  const bounds = svgLinks.map(link => {
    try {
      return (link as SVGGraphicsElement).getBBox?.()
    } catch { /* getBBox may fail for off-screen elements */ }
  })
  for (const [index, link] of svgLinks.entries()) {
    const bbox = bounds[index]
    if (!bbox || !(bbox.width > 0 && bbox.height > 0)) continue
    const pad = 4
    const rect = doc.createElementNS('http://www.w3.org/2000/svg', 'rect')
    rect.setAttribute('x', String(bbox.x - pad))
    rect.setAttribute('y', String(bbox.y - pad))
    rect.setAttribute('width', String(bbox.width + pad * 2))
    rect.setAttribute('height', String(bbox.height + pad * 2))
    rect.setAttribute('fill', 'transparent')
    rect.setAttribute('pointer-events', 'all')
    link.insertBefore(rect, link.firstChild)
  }
}

/** Frame content can open a web reference, never an output path or another scheme. */
export function openPaperWebLink(href: string) {
  if (!/^https?:\/\//i.test(href)) return
  let url: URL
  try { url = new URL(href) } catch { return }
  if (url.username || url.password || /\.tmp$/i.test(url.pathname)) return
  window.open(url.href, '_blank', 'noopener,noreferrer')
}

export function handleSvgPageLinkClick(
  e: MouseEvent,
  navigateToAnchor: ((anchorId: string, title: string, targetName?: string) => unknown) | null,
  openExternal: (href: string) => void = (href) => { window.open(href, '_blank', 'noopener,noreferrer') },
  indexDeferredAnchors: (() => Promise<boolean>) | null = null,
): boolean {
  // A same-origin paper frame has its own Element constructor.
  const eventTarget = e.target as Element | null
  if (!eventTarget?.closest) return false
  const navigate = (link: Element, anchor: string, title: string, targetName?: string) => {
    if (!navigateToAnchor) return false
    if (navigateToAnchor(anchor, title, targetName) !== false) return true
    // Already-built pages may predate retained compiled destinations. Their
    // printed number is usable only when the document resolver finds it unique.
    const printed = (link.textContent || '').replace(/\s+/g, '')
    if (!/^(?:\d+(?:\.\d+)*|[A-Z](?:\.?\d+)*)$/.test(printed)) return false
    const resolved = navigateToAnchor(printed, printed, targetName) === true
    log.metric('paper-link', 'printed-number fallback', { printed, targetName: targetName ?? null, resolved })
    return resolved
  }
  const anchorTarget = eventTarget.closest('[data-anchor]')
  if (anchorTarget) {
    if (e.metaKey) return false
    const anchorId = anchorTarget.getAttribute('data-anchor')
    const title = anchorTarget.getAttribute('data-title') || anchorId || ''
    if (anchorId && navigateToAnchor) {
      e.preventDefault()
      e.stopPropagation()
      navigate(anchorTarget, anchorId, title)
      return true
    }
    return false
  }
  const hrefTarget = eventTarget.closest('[data-href]')
  if (!hrefTarget) return false
  const externalHref = hrefTarget.getAttribute('data-href') || ''
  if (!externalHref || DISALLOWED_SVG_HREF_SCHEME.test(externalHref.trim())) return false
  e.preventDefault()
  e.stopPropagation()
  // dvisvgm emits page-file fragments. xr-hyper names the companion's PDF when
  // \externaldocument gives it, and otherwise its DVI, as `file:supplement.dvi`.
  // Only a declared document target may consume one as an internal reference.
  const documentLink = /^(?:file:)?([^/#?]+?)(-page-\d+\.svg(?:\.tmp)?|\.pdf|\.dvi)#(.+)$/.exec(externalHref)
  if (documentLink) {
    const [, targetName, kind, anchor] = documentLink
    const title = hrefTarget.getAttribute('data-title') || anchor
    if (navigate(hrefTarget, anchor, title, targetName)) return true
    // A page file is this build's own output: dvisvgm writes its output name
    // (`main-page-5.svg.tmp`) into every link to another page. It is never a
    // URL the browser can open, so it resolves inside the document or not at
    // all. Its destination may sit on a page that has not loaded yet.
    if (kind !== '.pdf') {
      void indexDeferredAnchors?.().then(waiting => { if (waiting) navigate(hrefTarget, anchor, title, targetName) })
      return true
    }
  }
  openExternal(externalHref)
  return true
}
