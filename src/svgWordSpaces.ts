/**
 * Inject space characters between positioned SVG text fragments.
 *
 * dvisvgm outputs text as <text> elements with positioned <tspan> children,
 * but no actual space characters between words. This makes native browser
 * text selection produce run-together text like "BalancingWeights".
 *
 * We walk each <text> element, use getComputedTextLength() to measure fragment
 * widths (returns SVG user units), and insert a space text node wherever there's
 * a word-sized gap. Font sizes are parsed from the SVG stylesheet (also in SVG
 * units) rather than getComputedStyle (which returns scaled CSS pixels).
 *
 * The page is processed in three passes — all DOM writes needed for measuring,
 * then every measurement, then the space insertions — so the browser lays the
 * page out once. Interleaving a write with each read forced a layout per
 * fragment, which on a full page of text cost up to a second of main thread.
 */
export function injectWordSpaces(svgEl: SVGSVGElement) {
  // Parse font info per CSS class from the SVG's own <style> (in SVG user units).
  // Multiple page SVGs in the same document have conflicting class names (e.g.
  // text.f21 means different fonts on different pages), so we parse THIS page's
  // styles and apply them inline to ensure correct measurement.
  const fontInfoMap: Record<string, { family: string; size: number }> = {}
  const styleEl = svgEl.querySelector('style')
  if (styleEl) {
    const cssText = styleEl.textContent || ''
    const re = /text\.([\w-]+)\s*\{font-family:([\w-]+);font-size:([\d.]+)px\}/g
    let m
    while ((m = re.exec(cssText)) !== null) {
      fontInfoMap[m[1]] = { family: m[2], size: parseFloat(m[3]) }
    }
  }

  const textEls = svgEl.querySelectorAll('text')

  // Fragments: direct text nodes and tspan children, in DOM order. A bare text
  // node is measured through a temporary tspan holding a copy of its text,
  // placed directly after it. Only <text> elements with two or more fragments
  // are measured.
  type Frag = { node: Node; x: number; y: number; measure: SVGTextContentElement | null; width: number }
  const perText: { textEl: SVGTextElement; fontSize: number; frags: Frag[]; temps: SVGTextContentElement[] }[] = []

  // Pass 1 (writes): apply inline font styles so getComputedTextLength uses the
  // correct font (not a conflicting class from another page's CSS), and insert
  // the temporary measuring tspans.
  for (const textEl of textEls) {
    const textClass = textEl.getAttribute('class') || ''
    const fi = fontInfoMap[textClass]
    if (fi) {
      textEl.style.fontFamily = fi.family
      textEl.style.fontSize = fi.size + 'px'
    }
    const fontSize = fi?.size || 10

    const frags: Frag[] = []
    const baseX = parseFloat(textEl.getAttribute('x') || '0')
    const baseY = parseFloat(textEl.getAttribute('y') || '0')
    let currentY = baseY

    for (const child of Array.from(textEl.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = child.textContent || ''
        if (!text.trim()) continue
        frags.push({ node: child, x: baseX, y: currentY, measure: null, width: 0 })
      } else if (child.nodeType === Node.ELEMENT_NODE && (child as Element).tagName === 'tspan') {
        const tspan = child as SVGTSpanElement
        const text = tspan.textContent || ''
        if (!text.trim()) continue
        const xAttr = tspan.getAttribute('x')
        const yAttr = tspan.getAttribute('y')
        if (yAttr) currentY = parseFloat(yAttr)
        const x = xAttr ? parseFloat(xAttr) : baseX
        frags.push({ node: child, x, y: currentY, measure: tspan, width: 0 })
      }
    }
    if (frags.length < 2) continue
    for (const frag of frags) {
      if (frag.measure) continue
      const tmp = document.createElementNS('http://www.w3.org/2000/svg', 'tspan')
      tmp.textContent = frag.node.textContent
      textEl.insertBefore(tmp, frag.node.nextSibling)
      frag.measure = tmp
    }
    perText.push({ textEl, fontSize, frags, temps: frags.filter(f => f.node !== f.measure).map(f => f.measure!) })
  }

  // Pass 2 (reads): measure every fragment against a single layout.
  for (const { frags } of perText) {
    for (const frag of frags) frag.width = frag.measure!.getComputedTextLength()
  }

  // Pass 3 (writes): remove the temporary tspans and insert the spaces.
  for (const { textEl, fontSize, frags, temps } of perText) {
    for (const tmp of temps) textEl.removeChild(tmp)

    // Insert space text nodes (iterate backwards to preserve DOM indices).
    // dvisvgm gap distribution is cleanly bimodal: kerns < 0.05em, word spaces > 0.23em.
    // Threshold of 0.15em cleanly separates them with wide margin on both sides.
    const threshold = fontSize * 0.15
    for (let i = frags.length - 1; i >= 1; i--) {
      if (frags[i].y !== frags[i - 1].y) {
        // Different baseline = line break within same <text> element
        textEl.insertBefore(document.createTextNode(' '), frags[i].node)
        continue
      }
      const gap = frags[i].x - (frags[i - 1].x + frags[i - 1].width)
      if (gap > threshold) {
        textEl.insertBefore(document.createTextNode(' '), frags[i].node)
      }
    }
  }
}
