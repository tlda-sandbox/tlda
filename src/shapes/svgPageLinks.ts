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
export function rewriteSvgPageLinks(container: ParentNode, doc: Document = document) {
  const links = container.querySelectorAll('a')
  const needHitRect: Element[] = []
  for (const link of links) {
    const href = link.getAttribute('xlink:href') || link.getAttribute('href') || ''
    const title = link.getAttribute('xlink:title') || ''
    const classified = classifySvgLinkHref(href)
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
    if (link.childElementCount > 0 && link.closest('svg')) needHitRect.push(link)
  }
  // Read every box before writing any rect. Interleaving getBBox with the
  // insertBefore below forces a fresh layout of the page for every link, and
  // laying out a page of math costs a few hundred milliseconds: a paper page
  // with a dozen links froze the tab for one to three seconds on injection.
  const boxes = needHitRect.map(link => {
    try {
      return (link as unknown as { getBBox?: () => { x: number; y: number; width: number; height: number } }).getBBox?.() ?? null
    } catch { return null /* getBBox may fail for off-screen elements */ }
  })
  const pad = 4
  needHitRect.forEach((link, i) => {
    const bbox = boxes[i]
    if (!bbox || !(bbox.width > 0) || !(bbox.height > 0)) return
    const rect = doc.createElementNS('http://www.w3.org/2000/svg', 'rect')
    rect.setAttribute('x', String(bbox.x - pad))
    rect.setAttribute('y', String(bbox.y - pad))
    rect.setAttribute('width', String(bbox.width + pad * 2))
    rect.setAttribute('height', String(bbox.height + pad * 2))
    rect.setAttribute('fill', 'transparent')
    rect.setAttribute('pointer-events', 'all')
    link.insertBefore(rect, link.firstChild)
  })
}

export function handleSvgPageLinkClick(
  e: MouseEvent,
  navigateToAnchor: ((anchorId: string, title: string, targetName?: string) => unknown) | null,
  openExternal: (href: string) => void = (href) => { window.open(href, '_blank', 'noopener,noreferrer') },
  indexDeferredAnchors: (() => Promise<void>) | null = null,
): boolean {
  const eventTarget = e.target instanceof Element ? e.target : null
  if (!eventTarget) return false
  const navigate = (link: Element, anchor: string, title: string, targetName?: string) => {
    if (!navigateToAnchor) return false
    if (navigateToAnchor(anchor, title, targetName) !== false) return true
    // Already-built pages may predate retained compiled destinations. Their
    // printed number is usable only when the document resolver finds it unique.
    const printed = (link.textContent || '').replace(/\s+/g, '')
    return /^(?:\d+(?:\.\d+)*|[A-Z](?:\.?\d+)*)$/.test(printed)
      && navigateToAnchor(printed, printed, targetName) === true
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
  // dvisvgm emits page-file fragments; xr-hyper emits companion PDF links.
  // Only a declared document target may consume one as an internal reference.
  const documentLink = /^([^/#?]+?)(-page-\d+\.svg(?:\.tmp)?|\.pdf)#(.+)$/.exec(externalHref)
  if (documentLink) {
    const [, targetName, kind, anchor] = documentLink
    const title = hrefTarget.getAttribute('data-title') || anchor
    if (navigate(hrefTarget, anchor, title, targetName)) return true
    // A page file is this build's own output: dvisvgm writes its output name
    // (`main-page-5.svg.tmp`) into every link to another page. It is never a
    // URL the browser can open, so it resolves inside the document or not at
    // all. Its destination may sit on a page that has not loaded yet.
    if (kind !== '.pdf') {
      void indexDeferredAnchors?.().then(() => { navigate(hrefTarget, anchor, title, targetName) })
      return true
    }
  }
  openExternal(externalHref)
  return true
}
