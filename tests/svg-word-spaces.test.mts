import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// injectWordSpaces measures every text fragment of a dvisvgm page. It must
// insert exactly the spaces the per-fragment implementation inserted, while
// asking the browser for layout once per page instead of once per fragment:
// a DOM write between two getComputedTextLength reads forces a fresh layout,
// and on a math-heavy page that cost up to a second of main thread.

const dom = new JSDOM('<!doctype html><body></body>')
for (const key of ['window', 'document', 'Node'] as const) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true })
}
const { injectWordSpaces } = await import('../src/svgWordSpaces')

const page = readFileSync(new URL('./fixtures/dvisvgm-word-spaces-page.svg', import.meta.url), 'utf8')
  .replace(/^<\?xml[^>]*>\s*/, '')

// jsdom has no layout. Each measurement returns an advance from the element's
// font size and text, and counts as a forced layout when the DOM was written
// since the previous measurement.
let dirty = true
let layouts = 0
const proto = dom.window.SVGElement.prototype as any
proto.getComputedTextLength = function (this: SVGElement) {
  if (dirty) { layouts++; dirty = false }
  const text = this.parentElement as SVGTextElement
  const size = parseFloat(text.style.fontSize) || 10
  return (this.textContent || '').length * size * 0.5
}
for (const method of ['insertBefore', 'removeChild'] as const) {
  const original = dom.window.Node.prototype[method] as (...args: unknown[]) => unknown
  ;(dom.window.Node.prototype as any)[method] = function (this: Node, ...args: unknown[]) {
    dirty = true
    return original.apply(this, args)
  }
}
const styleProto = Object.getPrototypeOf(dom.window.document.createElement('div').style)
for (const prop of ['fontFamily', 'fontSize']) {
  const desc = Object.getOwnPropertyDescriptor(styleProto, prop)!
  Object.defineProperty(styleProto, prop, { ...desc, set(v) { dirty = true; desc.set!.call(this, v) } })
}

// The implementation before the reads were batched, kept as the reference.
function injectWordSpacesPerFragment(svgEl: SVGSVGElement) {
  const fontInfoMap: Record<string, { family: string; size: number }> = {}
  const styleEl = svgEl.querySelector('style')
  if (styleEl) {
    const re = /text\.([\w-]+)\s*\{font-family:([\w-]+);font-size:([\d.]+)px\}/g
    let m
    while ((m = re.exec(styleEl.textContent || '')) !== null) fontInfoMap[m[1]] = { family: m[2], size: parseFloat(m[3]) }
  }
  const textEls = svgEl.querySelectorAll('text')
  for (const textEl of textEls) {
    const fi = fontInfoMap[textEl.getAttribute('class') || '']
    if (fi) { textEl.style.fontFamily = fi.family; textEl.style.fontSize = fi.size + 'px' }
  }
  for (const textEl of textEls) {
    const fontSize = fontInfoMap[textEl.getAttribute('class') || '']?.size || 10
    const frags: { node: Node; x: number; y: number; width: number }[] = []
    const baseX = parseFloat(textEl.getAttribute('x') || '0')
    let currentY = parseFloat(textEl.getAttribute('y') || '0')
    for (const child of textEl.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = child.textContent || ''
        if (!text.trim()) continue
        const tmp = document.createElementNS('http://www.w3.org/2000/svg', 'tspan')
        tmp.textContent = text
        textEl.insertBefore(tmp, child.nextSibling)
        const width = tmp.getComputedTextLength()
        textEl.removeChild(tmp)
        frags.push({ node: child, x: baseX, y: currentY, width })
      } else if (child.nodeType === Node.ELEMENT_NODE && (child as Element).tagName === 'tspan') {
        const tspan = child as SVGTSpanElement
        if (!(tspan.textContent || '').trim()) continue
        const yAttr = tspan.getAttribute('y')
        if (yAttr) currentY = parseFloat(yAttr)
        const xAttr = tspan.getAttribute('x')
        frags.push({ node: child, x: xAttr ? parseFloat(xAttr) : baseX, y: currentY, width: tspan.getComputedTextLength() })
      }
    }
    if (frags.length < 2) continue
    const threshold = fontSize * 0.15
    for (let i = frags.length - 1; i >= 1; i--) {
      if (frags[i].y !== frags[i - 1].y) { textEl.insertBefore(document.createTextNode(' '), frags[i].node); continue }
      if (frags[i].x - (frags[i - 1].x + frags[i - 1].width) > threshold) textEl.insertBefore(document.createTextNode(' '), frags[i].node)
    }
  }
}

function run(fn: (svg: SVGSVGElement) => void) {
  const host = document.createElement('div')
  host.innerHTML = page
  document.body.appendChild(host)
  dirty = true
  layouts = 0
  fn(host.querySelector('svg') as SVGSVGElement)
  const result = { html: host.innerHTML, layouts }
  host.remove()
  return result
}

test('a dvisvgm page gets the same word spaces as the per-fragment measurement', () => {
  const before = run(injectWordSpacesPerFragment)
  const after = run(injectWordSpaces)
  assert.equal(after.html, before.html)
  // The page exercises both outcomes: kerned splits stay joined, word gaps and
  // line breaks get a space.
  assert.match(after.html, /In<tspan x="63\.49523">teger/)
  assert.match(after.html, /non<\/tspan> <tspan x="111\.00774">enim/)
  assert.ok((after.html.match(/> </g) || []).length > 100)
  assert.ok(!/<tspan>/.test(after.html), 'temporary measuring tspans are removed')
})

test('a dvisvgm page is laid out once, not once per fragment', () => {
  const before = run(injectWordSpacesPerFragment)
  const after = run(injectWordSpaces)
  assert.ok(before.layouts > 50, `per-fragment reference forced ${before.layouts} layouts`)
  assert.equal(after.layouts, 1)
})
