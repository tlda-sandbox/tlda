// Someone with no panels Command-clicks a sentence and clicks where the editor
// should go. The panel layer starts with that first panel, so it has to be told
// where the panel was put; otherwise it opens above a deck or left of a paper.
import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'
import type { Editor } from 'tldraw'

registerHooks({ load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
  return next(url, context)
} })
after(() => { setImmediate(() => process.exit(process.exitCode || 0)) })
const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true, url: 'https://example.test/' })
Object.assign(dom.window, { __TLDA_CONFIG__: { name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' }, store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '', pages: 'store', basePath: '/' } })
Object.assign(globalThis, { window: dom.window, document: dom.window.document, location: dom.window.location, CustomEvent: dom.window.CustomEvent,
  localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window), MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(fn, 0), cancelAnimationFrame: (id: number) => clearTimeout(id) })
const { HUD_FIRST_PANEL_EVENT, isFirstPanel, placeFirstPanel } = await import('../src/shapes/fleet-placement')
const { writeFleetHudExpanded } = await import('../src/wm/fleet-hud-state')

writeFleetHudExpanded(true)

// Pages down the canvas are a paper; pages across it are a deck.
function documentOf(direction: 'down' | 'across', zoom = 1) {
  const pages = [0, 1, 2].map(n => ({ id: `shape:page-${n}`, type: 'svg-page', props: { w: 600, h: 800 }, meta: {},
    x: direction === 'across' ? n * 700 : 0, y: direction === 'down' ? n * 900 : 0 }))
  return {
    getCurrentPageShapes: () => pages,
    getShape: (id: string) => pages.find(p => p.id === id),
    getShapePageBounds: (id: string) => { const p = pages.find(p => p.id === id)!; return { x: p.x, y: p.y, w: 600, h: 800, minX: p.x, minY: p.y, maxX: p.x + 600, maxY: p.y + 800 } },
    getViewportScreenBounds: () => ({ x: 0, y: 0, w: 1440, h: 900 }),
    getViewportPageBounds: () => ({ x: -100, y: 0, w: 1440, h: 900, minX: -100, minY: 0, maxX: 1340, maxY: 900, center: { x: 620, y: 450 } }),
    getZoomLevel: () => zoom,
    pageToScreen: (p: { x: number; y: number }) => ({ x: (p.x + 100) * zoom, y: p.y * zoom }),
  } as unknown as Editor
}

for (const [direction, zoom] of [['down', 1], ['across', 1], ['down', 1.6], ['across', 0.5]] as const) {
  test(`a first panel is drawn where it was put: pages ${direction}, zoom ${zoom}`, () => {
    const editor = documentOf(direction, zoom)
    const rect = { x: 699, y: 190, w: 560, h: 520 }
    const told: { x: number; y: number }[] = []
    const listen = (event: Event) => told.push((event as CustomEvent).detail.origin)
    window.addEventListener(HUD_FIRST_PANEL_EVENT, listen)
    const position = placeFirstPanel(editor, rect)
    window.removeEventListener(HUD_FIRST_PANEL_EVENT, listen)
    assert.ok(position)
    assert.equal(told.length, 1)
    assert.deepEqual({ x: position.x + told[0].x, y: position.y + told[0].y }, { x: rect.x, y: rect.y })
  })
}

test('with panels off, nothing is told to the layer', () => {
  assert.equal(isFirstPanel(documentOf('down')), true)
  writeFleetHudExpanded(false)
  assert.equal(isFirstPanel(documentOf('down')), false)
  assert.equal(placeFirstPanel(documentOf('down'), { x: 0, y: 0, w: 1, h: 1 }), null)
  writeFleetHudExpanded(true)
})
