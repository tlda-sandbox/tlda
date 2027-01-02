// The layer that holds the chats renders on every step of a zoom. The panels in
// it read this context, so a new value each time redrew every chat in full.
import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'

registerHooks({ load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
  return next(url, context)
} })
const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { pretendToBeVisual: true, url: 'https://example.test/' })
Object.assign(dom.window, { __TLDA_CONFIG__: { name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' }, store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '', pages: 'store', basePath: '/' } })
Object.assign(globalThis, { window: dom.window, document: dom.window.document, location: dom.window.location,
  localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window), MutationObserver: dom.window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(fn, 0), cancelAnimationFrame: (id: number) => clearTimeout(id) })
// tldraw opens this on import to share preferences between tabs. In Node the
// open channel keeps the process alive after the test has passed.
Reflect.deleteProperty(globalThis, 'BroadcastChannel')
const { act, createElement, memo } = await import('react')
const { createRoot } = await import('react-dom/client')
const { VisibilityViewportProvider, useVisibilityViewportId } = await import('../src/shapes/useIsInViewport')

test('a panel is not redrawn when its layer renders with nothing changed', () => {
  const seen: unknown[] = []
  const Panel = memo(function Panel() { seen.push(useVisibilityViewportId()); return null })
  const panel = createElement(Panel)
  const root = createRoot(document.getElementById('root')!)
  const layer = (id: string) => act(() => root.render(createElement(VisibilityViewportProvider, { viewportId: id as never, children: panel })))
  layer('one')
  assert.deepEqual(seen, ['one'])
  for (let step = 0; step < 5; step++) layer('one')
  assert.deepEqual(seen, ['one'], 'five renders of the layer redrew the panel')
  layer('two')
  assert.deepEqual(seen, ['one', 'two'], 'a real change still reaches the panel')
  act(() => root.unmount())
})
