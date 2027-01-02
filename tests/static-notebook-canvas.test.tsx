import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'

registerHooks({ load(url, context, next) {
  if (/\.css(?:[?#]|$)/i.test(url)) return { format: 'module', source: 'export default ""', shortCircuit: true }
  if (/\/bundledKatexCss\.ts(?:[?#]|$)/.test(url)) return { format: 'module', source: 'export const bundledKatex = { css: "", fonts: {} }', shortCircuit: true }
  return next(url, context)
} })

const NodeBroadcastChannel = globalThis.BroadcastChannel
globalThis.BroadcastChannel = class extends NodeBroadcastChannel {
  constructor(name: string) { super(name); this.unref() }
}
const origSetInterval = globalThis.setInterval
globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
  const handle = origSetInterval(...args)
  handle.unref?.()
  return handle
}) as typeof setInterval

const dom = new JSDOM('<!doctype html><main id="original">Plain Quarto page</main>', {
  pretendToBeVisual: true,
  url: 'https://author.github.io/book/ch1.html',
})
test.after(() => dom.window.close())

Object.assign(dom.window, {
  __TLDA_CONFIG__: {
    name: 'static-notebook',
    database: { http: '', ws: '' },
    store: { http: '', ws: '' },
    licenseKey: 'tldraw-test-key',
    pages: 'files',
    basePath: '/',
  },
})
dom.window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never
dom.window.Image.prototype.decode = async () => {}
dom.window.HTMLCanvasElement.prototype.getContext = (() => ({
  fillStyle: '',
  globalCompositeOperation: 'source-over',
  lineCap: 'butt',
  lineWidth: 1,
  fillRect() {},
  clearRect() {},
  beginPath() {},
  moveTo() {},
  lineTo() {},
  stroke() {},
  fill() {},
  save() {},
  restore() {},
  scale() {},
  translate() {},
  setTransform() {},
  drawImage() {},
  measureText: () => ({ width: 0 }),
})) as never
dom.window.HTMLCanvasElement.prototype.toBlob = (cb => cb(new Blob([''], { type: 'image/png' }))) as never
dom.window.HTMLCanvasElement.prototype.toDataURL = (() => 'data:image/png;base64,') as never
if (!globalThis.URL.createObjectURL) {
  globalThis.URL.createObjectURL = () => 'blob:stub'
  globalThis.URL.revokeObjectURL = () => {}
}
class StubFontFace {
  family: string
  status = 'loaded'
  constructor(family: string, _source: unknown, descriptors?: Record<string, string>) {
    this.family = family
    Object.assign(this, descriptors)
  }
  async load() { return this }
}
const fontSet = Object.assign(new Set(), { ready: Promise.resolve(), add(face: unknown) { Set.prototype.add.call(this, face); return this } })
Object.defineProperty(dom.window.document, 'fonts', { value: fontSet, configurable: true })
const stubFetch = (async () => Response.json({})) as typeof fetch
dom.window.fetch = stubFetch
globalThis.fetch = stubFetch
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true })
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  location: dom.window.location,
  history: dom.window.history,
  localStorage: dom.window.localStorage,
  sessionStorage: dom.window.sessionStorage,
  Image: dom.window.Image,
  FontFace: StubFontFace,
  matchMedia: dom.window.matchMedia,
  Node: dom.window.Node,
  Element: dom.window.Element,
  Document: dom.window.Document,
  SVGElement: dom.window.SVGElement,
  DOMParser: dom.window.DOMParser,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  MouseEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  FocusEvent: dom.window.FocusEvent,
  HTMLElement: dom.window.HTMLElement,
  HTMLCanvasElement: dom.window.HTMLCanvasElement,
  MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (callback: FrameRequestCallback) => {
    const t = setTimeout(() => callback(Date.now()), 0)
    t.unref?.()
    return t as unknown as number
  },
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
})

test('mountStaticNotebookCanvas leaves DOM untouched and returns null when key is missing or unlicensed', async () => {
  const { mountStaticNotebookCanvas } = await import('../src/classroom/StaticNotebookCanvas')

  const empty = await mountStaticNotebookCanvas({
    tldrawKey: '',
    title: 'Chapter 1',
    pageUrl: 'https://author.github.io/book/ch1.html?_tldaCanvasInner=1',
    checkLicense: async () => true,
  })
  assert.equal(empty, null)
  assert.ok(dom.window.document.getElementById('original'), 'DOM must stay untouched when key is empty')

  const unlicensed = await mountStaticNotebookCanvas({
    tldrawKey: 'tldraw-invalid-key',
    title: 'Chapter 1',
    pageUrl: 'https://author.github.io/book/ch1.html?_tldaCanvasInner=1',
    checkLicense: async () => false,
  })
  assert.equal(unlicensed, null)
  assert.ok(dom.window.document.getElementById('original'), 'DOM must stay untouched when unlicensed')
})

test('mountStaticNotebookCanvas lifts page into PaperReader-style static canvas root when licensed and unmounts cleanly', async () => {
  const { mountStaticNotebookCanvas } = await import('../src/classroom/StaticNotebookCanvas')
  const React = await import('react')
  ;(globalThis as { React?: unknown }).React = React
  const { act } = React

  let handle: { unmount: () => void } | null = null
  await act(async () => {
    handle = await mountStaticNotebookCanvas({
      tldrawKey: 'tldraw-valid-key',
      title: 'Chapter 1',
      pageUrl: 'https://author.github.io/book/ch1.html?_tldaCanvasInner=1',
      headings: [{ title: 'Introduction', level: 'section', id: 'intro', page: 1, y: 100 }],
      checkLicense: async key => key === 'tldraw-valid-key',
    })
    await new Promise(resolve => setTimeout(resolve, 25))
  })
  assert.ok(handle, 'expected mounted static canvas handle')
  const rootEl = dom.window.document.getElementById('tlda-static-notebook-canvas-root')
  assert.ok(rootEl, 'expected static canvas container mounted')
  assert.ok(rootEl.querySelector('.classroom-app.paper-reader'), 'reuses PaperReader static canvas shell')
  assert.ok(rootEl.querySelector('#classroom-notebook-overlay-host'), 'provides overlay host for inner notebook')

  await act(async () => {
    handle!.unmount()
  })
  assert.equal(dom.window.document.getElementById('tlda-static-notebook-canvas-root'), null)
})
