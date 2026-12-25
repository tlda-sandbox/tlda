import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { PAGE_SVG, pageTextColumn, visiblePaperInk } from '../src/pageSvg.ts'

test("a paper page's own SVG is found past the download button's icon", () => {
  const { document } = new JSDOM(`<div data-shape-id="shape:p1">
    <div class="document-download-host">
      <button class="document-download-button"><svg viewBox="0 0 24 24"><path d="M0 0"/></svg></button>
      <div><div class="svg-page-content"><svg viewBox="-72 -72 612 792"><text>Assumption 2.2</text></svg></div></div>
    </div></div>`).window
  const shape = document.querySelector('[data-shape-id="shape:p1"]')!
  // What the snap used to read: the icon, with no text to snap to.
  assert.equal(shape.querySelector('svg')!.getAttribute('viewBox'), '0 0 24 24')
  const page = shape.querySelector(PAGE_SVG)!
  assert.equal(page.getAttribute('viewBox'), '-72 -72 612 792')
  assert.equal(page.querySelectorAll('text').length, 1)
})

test('pan evidence distinguishes an empty page from its icons and a mounted panel copy', () => {
  const dom = new JSDOM('<div data-shape-id="page"><button><svg><path/></svg></button><div class="svg-page-content"></div></div>')
  const { document } = dom.window
  const shape = document.querySelector('div')!
  const content = shape.querySelector('.svg-page-content')!
  content.innerHTML = '<svg><text>Paper</text></svg>'
  const panel = document.createElement('section')
  panel.dataset.viewportId = 'preview'
  panel.append(shape.cloneNode(true))
  document.body.append(panel)
  const measure = () => visiblePaperInk(document, new Set(['page']), { x: 0, y: 0, w: 100, h: 100 })
  content.getBoundingClientRect = () => new dom.window.DOMRect(0, 0, 80, 80)
  panel.querySelector('.svg-page-content')!.getBoundingClientRect = content.getBoundingClientRect
  assert.deepEqual(measure(), { pages: 1, nodes: 1, emptyPageContainers: 0 })
  content.replaceChildren()
  assert.deepEqual(measure(), { pages: 0, nodes: 0, emptyPageContainers: 1 })
  content.getBoundingClientRect = () => new dom.window.DOMRect(0, 110, 80, 80)
  assert.deepEqual(measure(), { pages: 0, nodes: 0, emptyPageContainers: 0 })
  dom.window.close()
})

test("a page's text column is as wide as its lines are drawn, not as long as its paragraphs", () => {
  const { document } = new JSDOM('<svg><defs><text id="glyph"/></defs><text id="paragraph" x="42"/><text id="line"/><text id="empty"/><text id="hidden"/></svg>').window
  const svg = document.querySelector('svg')! as unknown as SVGSVGElement
  const measures = (id: string, getBBox: () => unknown, length = 0) => Object.assign(document.getElementById(id)!, { getBBox, getComputedTextLength: () => length })
  Object.defineProperty(svg, 'viewBox', { value: { baseVal: { x: -72, y: -72, width: 612, height: 792 } } })
  assert.equal(pageTextColumn(svg), null, 'nothing can be measured yet')
  // Measured on a real paper: one paragraph, 3176 units end to end.
  measures('paragraph', () => ({ x: 27, width: 416 }), 3176)
  measures('line', () => ({ x: 0, width: 471 }), 471)
  measures('empty', () => ({ x: -500, width: 0 }))
  measures('hidden', () => { throw new Error('not rendered') })
  measures('glyph', () => ({ x: -900, width: 5000 }))
  assert.deepEqual(pageTextColumn(svg), { left: 72 / 612, right: (72 + 471) / 612 })
})
