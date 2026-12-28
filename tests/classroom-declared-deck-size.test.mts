import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  load(url, context, next) {
    if (url.endsWith('/bundledKatexCss.ts')) {
      return { format: 'module', shortCircuit: true, source: 'export const bundledKatex = { css: "", fonts: {} }' }
    }
    if (/\.css(?:\?raw)?$/.test(url)) {
      return { format: 'module', shortCircuit: true, source: 'export default ""' }
    }
    return next(url, context)
  },
})

test('published slides deck takes declared page-info size, restores a shrunk persisted shape, ignores a slide\'s own height, and takes its strip once the deck is presented', async t => {
  const getActiveHandles = () => (process as unknown as { _getActiveHandles: () => object[] })._getActiveHandles()
  const handlesBefore = new Set(getActiveHandles())
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'https://reader.example.test/course/app.html?course=qtm285&location=slides/lecture-01.html#/2',
    pretendToBeVisual: true,
  })
  const previousFetch = globalThis.fetch
  const previousSetInterval = globalThis.setInterval
  globalThis.setInterval = dom.window.setInterval.bind(dom.window) as typeof globalThis.setInterval
  const pageInfo = [
    { file: 'slides/lecture-01.html', variant: 'slides', width: 1290, height: 1000 },
    { file: 'chapters/intro.html', variant: 'book', width: 1290, height: 1000 },
    { file: 'homework/hw-solutions.html', variant: 'solutions', width: 1290, height: 1000, source: { file: 'homework/hw.qmd' } },
  ]
  Object.assign(dom.window, {
    __TLDA_CONFIG__: {
      name: 'publication',
      pages: 'files',
      basePath: '/course/',
      publicationUrl: 'https://reader.example.test/course/',
      database: { http: 'https://api.example.test', ws: 'wss://api.example.test' },
      store: { http: 'https://api.example.test', ws: 'wss://api.example.test' },
      licenseKey: '',
    },
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    history: dom.window.history,
    sessionStorage: dom.window.sessionStorage,
    localStorage: dom.window.localStorage,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    MessageEvent: dom.window.MessageEvent,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: RequestInfo | URL) => {
      const url = new URL(String(input), dom.window.location.href).pathname
      if (url === '/course/manifest.json') return Response.json({ documents: { qtm285: {} } })
      if (url === '/course/page-info.json') return Response.json(pageInfo)
      if (url === '/docs/lecture-2/page-info.json') return Response.json([{ file: 'deck.html', width: 1050, height: 700, slides: [{ id: 'one' }] }])
      if (url === '/docs/course/page-info.json') return Response.json([
        { file: 'deck.html', variant: 'slides', width: 1050, height: 700, slides: [{ id: 'one' }] }, { file: 'main.html', width: 800, height: 900 }])
      if (url === '/docs/broken/page-info.json') return new Response('<html>', { status: 200 })
      if (url === '/docs/offline/page-info.json') throw new TypeError('Failed to fetch')
      return new Response('', { status: 404 })
    },
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })

  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { EditorContext, createShapeId } = await import('tldraw')
  const { openClassroomPage } = await import('../src/classroom/ClassroomApp')
  const { ClassroomNavigation } = await import('../src/classroom/ClassroomNavigation')
  const { classroomReaderHost } = await import('../src/classroom/classroomReaderHost')
  const { ClassroomDeckNavigator } = await import('../src/classroom/ClassroomDeck')
  const { deckPresentation, isDeckNavActive, setDeckNavActive } = await import('../src/deckNavHandshake')

  // (a) Opening a slides location reads declared width/height and sets fixedSize: true;
  // opening a non-slides location keeps default width 1041 without fixedSize.
  const deckPage = await openClassroomPage()
  assert.deepEqual(deckPage, {
    documentKey: 'qtm285',
    file: 'slides/lecture-01.html',
    sourceUrl: 'https://reader.example.test/course/slides/lecture-01.html',
    width: 1290,
    height: 1000,
    fixedSize: true,
    anchor: '/2',
  })

  dom.window.history.replaceState(null, '', '/course/app.html?course=qtm285&location=chapters/intro.html')
  const chapterPage = await openClassroomPage()
  assert.deepEqual(chapterPage, {
    documentKey: 'qtm285',
    file: 'chapters/intro.html',
    sourceUrl: 'https://reader.example.test/course/chapters/intro.html',
    width: 1041,
    anchor: '',
  })
  assert.equal(chapterPage?.fixedSize, undefined)

  // A posted solution keeps its declaration, which is what pairs it with the
  // student's own hand-in (handedInBeside).
  dom.window.history.replaceState(null, '', '/course/app.html?course=qtm285&location=homework/hw-solutions.html')
  assert.deepEqual(await openClassroomPage(), {
    documentKey: 'qtm285',
    file: 'homework/hw-solutions.html',
    sourceUrl: 'https://reader.example.test/course/homework/hw-solutions.html',
    width: 1041,
    anchor: '',
    variant: 'solutions',
    source: { file: 'homework/hw.qmd' },
  })

  // A page of a project on the server is asked about too: a deck there was opened
  // as an ordinary page first, and so loaded twice.
  const open = async (query: string) => {
    dom.window.history.replaceState(null, '', `/course/app.html?course=qtm285&${query}`)
    return openClassroomPage()
  }
  const size = { width: 1050, height: 700, fixedSize: true }
  assert.deepEqual(await open('document=lecture-2&file=deck.html#/2'), { documentKey: 'lecture-2', file: 'deck.html', anchor: '/2', ...size }, 'a deck built alone')
  assert.deepEqual(await open('document=course&file=deck.html'), { documentKey: 'course', file: 'deck.html', anchor: '', ...size }, 'a deck built with other pages')
  assert.deepEqual(await open('privateProject=lecture-2&location=deck.html'), { documentKey: 'lecture-2', file: 'deck.html', anchor: '', ...size })
  for (const [documentKey, file] of [['course', 'main.html'], ['broken', 'deck.html'], ['offline', 'deck.html'], ['missing', 'deck.html'], ['lecture-2', 'notes.pdf']])
    assert.deepEqual(await open(`document=${documentKey}&file=${file}`), { documentKey, file, anchor: '' }, `${documentKey}/${file} opens as it did`)

  // (b) & (c) Persisted shape restoration, a slide's own height ignored on a fixedSize deck,
  // and the multi-slide strip kept once the navigator presents, not clobbered back to 1000.
  //
  // The page view hears the page's bridge and tells the reader's host what the
  // page measured (PageHost.setMeasuredSize); the host decides what is written.
  // This drives the host as the view does.
  const shapeId = createShapeId('classroom-slides%2Flecture-01.html')
  let record = {
    id: shapeId,
    type: 'html-page' as const,
    typeName: 'shape' as const,
    x: 16,
    y: 16,
    rotation: 0,
    index: 'a1',
    parentId: 'page:page',
    isLocked: true,
    opacity: 1,
    meta: {},
    props: {
      w: 1041,
      h: 200,
      url: 'https://reader.example.test/course/slides/lecture-01.html',
    },
  }
  const editor = {
    getCurrentToolId: () => 'select',
    user: { getIsDarkMode: () => false },
    getShape: (id: string) => (id === shapeId ? record : undefined),
    getViewportScreenBounds: () => ({ x: 0, y: 0, w: 1440, h: 900 }),
    getViewportPageBounds: () => ({ x: 0, y: 0, w: 1440, h: 900 }),
    setCamera: () => {},
    centerOnPoint: () => {},
    store: {
      put: (records: Array<typeof record>) => {
        for (const next of records) {
          if (next.id === shapeId) record = next
        }
      },
    },
  }

  const page = { editor: editor as unknown as import('tldraw').Editor, shapeId, frame: () => document.querySelector<HTMLIFrameElement>('iframe') }
  let host!: import('../src/document-pages/readerHost').PageHost
  function ReaderPage() {
    host = classroomReaderHost.usePage(page)
    return null
  }
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => {
    setDeckNavActive(shapeId, false)
    await act(async () => root.unmount())
    dom.window.close()
    globalThis.setInterval = previousSetInterval
    globalThis.fetch = previousFetch
    for (const handle of getActiveHandles()) {
      if (!handlesBefore.has(handle) && handle.constructor?.name === 'MessagePort' && 'close' in handle) {
        ;(handle as { close: () => void }).close()
      }
    }
  })

  const renderShape = async (fixedSize: { w: number; h: number } | undefined) => {
    await act(async () => {
      root.render(
        createElement(
          EditorContext.Provider,
          { value: editor as unknown as import('tldraw').Editor },
          createElement(
            ClassroomNavigation.Provider,
            { value: { anchor: deckPage?.anchor, fixedSize, open: () => {} } },
            createElement(
              'div',
              { 'data-shape-id': shapeId },
              createElement(ReaderPage),
              createElement('iframe', { src: record.props.url }),
              createElement(ClassroomDeckNavigator, {
                editor: editor as unknown as import('tldraw').Editor,
                shapeId,
                anchor: deckPage?.anchor,
                documentKey: 'qtm285',
              }),
            ),
          ),
        ),
      )
    })
  }

  // Mount with persisted shrunk dimensions { w: 1041, h: 200 } and declared fixedSize { w: 1290, h: 1000 }.
  const fixedSize = deckPage?.fixedSize && deckPage.width && deckPage.height
    ? { w: deckPage.width, h: deckPage.height }
    : undefined
  await renderShape(fixedSize)
  assert.deepEqual(
    { w: record.props.w, h: record.props.h },
    { w: 1290, h: 1000 },
    'persisted 200px deck shape is restored to declared 1290x1000 on mount',
  )

  const frame = document.querySelector<HTMLIFrameElement>('iframe')!
  assert.ok(frame)

  // (c) One slide reports its own height (200): a deck with a declared size keeps it.
  await act(async () => { host.setMeasuredSize({ w: 1290, h: 200 }, 'slide') })
  assert.deepEqual(
    { w: record.props.w, h: record.props.h },
    { w: 1290, h: 1000 },
    'a slide\'s own height does not shrink a fixedSize deck shape',
  )

  // The deck reports a 3-slide extent. The navigator starts presenting and
  // claims the deck; the page view lays the strip out and reports its size.
  await act(async () => {
    dom.window.dispatchEvent(
      new dom.window.MessageEvent('message', {
        origin: 'https://reader.example.test',
        source: frame.contentWindow,
        data: {
          type: 'tlda-deck-extent',
          shapeId,
          width: 1290,
          height: 1000,
          slides: [
            { indexh: 0, indexv: 0, id: 'title' },
            { indexh: 1, indexv: 0, id: 'methods', measuredHeight: 1600 },
            { indexh: 2, indexv: 0, id: 'results' },
          ],
        },
      }),
    )
  })
  assert.equal(deckPresentation(page.editor)?.shapeId, shapeId, 'the navigator claims the deck it presents, so the page view keeps it live at any zoom')
  await act(async () => { host.setMeasuredSize({ w: 5160, h: 1600 }, 'deck') })
  assert.equal(isDeckNavActive(shapeId), true)
  const stripSize = { w: record.props.w, h: record.props.h }
  assert.deepEqual(stripSize, { w: 5160, h: 1600 })
  await renderShape(fixedSize)
  assert.deepEqual(
    { w: record.props.w, h: record.props.h },
    stripSize,
    'a presented deck keeps its strip: the declared single-slide size is not written back over it',
  )

  // Finally, verify an ordinary non-fixedSize page takes the size the page view measured.
  setDeckNavActive(shapeId, false)
  record = { ...record, props: { ...record.props, w: 1041, h: 1100 } }
  await renderShape(undefined)
  await act(async () => { host.setMeasuredSize({ w: 1300, h: 640 }, 'page') })
  assert.equal(record.props.h, 640, 'an ordinary page without a declared size follows its measured height')
  assert.equal(record.props.w, 1300, 'and its measured width, as it does in the writing app')
})
