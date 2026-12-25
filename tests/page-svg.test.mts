import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { PAGE_SVG, visiblePaperInk } from '../src/pageSvg.ts'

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
