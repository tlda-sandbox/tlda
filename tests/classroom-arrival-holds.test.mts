import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  load(url, context, next) {
    if (url.endsWith('/bundledKatexCss.ts')) return { format: 'module', shortCircuit: true, source: 'export const bundledKatex = { css: "", fonts: {} }' }
    if (/\.css(?:\?raw)?$/.test(url)) return { format: 'module', shortCircuit: true, source: 'export default ""' }
    return next(url, context)
  },
})

// A page opened at a heading is placed when its headings are first reported.
// That report is early: the page's column is not in yet and its figures have
// not loaded, so the heading ends up somewhere else. The reader's camera is put
// again at each later report, and stops following the moment the reader moves it.
test('a page opened at a heading keeps that heading in place while the page settles, until the reader moves', async t => {
  const getActiveHandles = () => (process as unknown as { _getActiveHandles: () => object[] })._getActiveHandles()
  const handlesBefore = new Set(getActiveHandles())
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'https://reader.example.test/course/app.html?location=chapters/sampling.html#the-binomial-distribution', pretendToBeVisual: true,
  })
  const previousSetInterval = globalThis.setInterval
  globalThis.setInterval = dom.window.setInterval.bind(dom.window) as typeof globalThis.setInterval
  Object.assign(dom.window, { __TLDA_CONFIG__: { name: 'publication', pages: 'files', basePath: '/course/',
    database: { http: 'https://api.example.test', ws: 'wss://api.example.test' },
    store: { http: 'https://api.example.test', ws: 'wss://api.example.test' }, licenseKey: '' } })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, location: dom.window.location,
    history: dom.window.history, sessionStorage: dom.window.sessionStorage, localStorage: dom.window.localStorage,
    Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, MessageEvent: dom.window.MessageEvent,
    MutationObserver: dom.window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
  // JSDOM lays nothing out; the frame is as wide as the page is drawn.
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 1041 })

  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { EditorContext, createShapeId } = await import('tldraw')
  const { ClassroomNavigation } = await import('../src/classroom/ClassroomNavigation')
  const { classroomReaderHost } = await import('../src/classroom/classroomReaderHost')
  const { htmlHeadingPositions } = await import('../src/document-pages/htmlPageRegistries')
  const { setHtmlHeadingOutline } = await import('../src/htmlHeadingOutline')

  const id = createShapeId('classroom-chapters%2Fsampling.html')
  const record = { id, type: 'html-page' as const, typeName: 'shape' as const, x: 16, y: 16, rotation: 0, index: 'a1', parentId: 'page:page',
    isLocked: true, opacity: 1, meta: {}, props: { w: 1041, h: 10000, url: 'https://reader.example.test/course/chapters/sampling.html' } }
  // A canvas 1180 by 820 at zoom 1, whose camera goes where it is sent.
  const camera = { x: 0, y: 0, z: 1 }
  const placed: { y: number; glide: boolean }[] = []
  const editor = {
    getCurrentToolId: () => 'select', user: { getIsDarkMode: () => false },
    getShape: () => record, store: { put: () => {} },
    getViewportScreenBounds: () => ({ x: 0, y: 0, w: 1180, h: 820 }),
    getViewportPageBounds: () => ({ x: -camera.x, y: -camera.y, w: 1180, h: 820 }),
    getCamera: () => ({ ...camera }), setCamera: () => {},
    centerOnPoint: (point: { x: number; y: number }, options?: { animation?: unknown }) => {
      camera.x = -(point.x - 590); camera.y = -(point.y - 410)
      placed.push({ y: point.y, glide: !!options?.animation })
    },
  }
  // One page for the life of the mounted copy, as the page view keeps it.
  const page = { editor: editor as unknown as import('tldraw').Editor, shapeId: id as import('tldraw').TLShapeId,
    frame: () => document.querySelector<HTMLIFrameElement>('iframe') }
  function ReaderPage() {
    classroomReaderHost.usePage(page)
    return createElement('iframe', { src: record.props.url })
  }
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
    globalThis.setInterval = previousSetInterval
    for (const handle of getActiveHandles())
      if (!handlesBefore.has(handle) && handle.constructor?.name === 'MessagePort' && 'close' in handle) (handle as { close: () => void }).close()
  })
  await act(async () => {
    root.render(createElement(EditorContext.Provider, { value: editor as unknown as import('tldraw').Editor },
      createElement(ClassroomNavigation.Provider, { value: { addressShape: id, anchor: 'the-binomial-distribution', open: () => {} } }, createElement(ReaderPage))))
  })
  // The page's headings, as the page view files them when its bridge reports them.
  const headings = async (top: number) => act(async () => {
    htmlHeadingPositions.set(id, { 'the-binomial-distribution': top })
    setHtmlHeadingOutline(id, [{ id: 'the-binomial-distribution' }] as Parameters<typeof setHtmlHeadingOutline>[1])
  })
  // Where the camera's centre goes for a heading `top` px down the page: the heading 35% from the top of an 820 px view.
  const centreFor = (top: number) => 16 + top + 820 * 0.35

  // The first report, before the column is in: the heading is said to be 8,400 px down.
  await headings(8400)
  assert.deepEqual(placed, [{ y: centreFor(8400), glide: true }])

  // The page settles and the heading is 8,005 px down: the camera follows, at once.
  await headings(8005)
  assert.deepEqual(placed.at(-1), { y: centreFor(8005), glide: false })
  await headings(8010)
  assert.deepEqual(placed.at(-1), { y: centreFor(8010), glide: false })
  assert.equal(placed.length, 3)

  // The reader scrolls. A later report leaves the camera where they put it, and so does every report after.
  await new Promise(resolve => setTimeout(resolve, 350))
  camera.y += 600
  await headings(8100)
  await headings(8200)
  assert.equal(placed.length, 3, 'the camera is not moved once the reader has moved it')
})
