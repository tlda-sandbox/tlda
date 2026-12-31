import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
    return nextLoad(url, context)
  },
})

test('SVG page link rewriting separates intra-document #anchors from external URLs with or without fragments', async () => {
  const { classifySvgLinkHref, handleSvgPageLinkClick, rewriteSvgPageLinks } = await import('../src/shapes/svgPageLinks.ts')

  assert.deepEqual(classifySvgLinkHref('#theorem.2'), { anchor: 'theorem.2', externalHref: null })
  assert.deepEqual(classifySvgLinkHref('https://arxiv.org/abs/2401.00001#sec2'), {
    anchor: null,
    externalHref: 'https://arxiv.org/abs/2401.00001#sec2',
  })
  assert.deepEqual(classifySvgLinkHref('https://example.com/paper.pdf'), {
    anchor: null,
    externalHref: 'https://example.com/paper.pdf',
  })
  assert.deepEqual(classifySvgLinkHref('mailto:author@example.com'), {
    anchor: null,
    externalHref: 'mailto:author@example.com',
  })
  assert.deepEqual(classifySvgLinkHref('javascript:alert(1)'), { anchor: null, externalHref: null })

  const dom = new JSDOM(`<!doctype html><div id="wrap"><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
    <a id="local" xlink:href="#page.4" xlink:title="Page 4"><text>p.4</text></a>
    <a id="ext-frag" href="https://arxiv.org/abs/2401.00001#sec2"><text>arXiv</text></a>
    <a id="ext-plain" xlink:href="https://example.com/ref"><text>Ref</text></a>
    <a id="unsafe" href="javascript:alert(1)"><text>Bad</text></a>
    <a id="companion" href="manuscript.pdf#theorem.3.1" xlink:title="manuscript.pdf#theorem.3.1"><text>3.1</text></a>
    <a id="generated" href="supplement-page-98.svg.tmp#loc461" xlink:title="lemma.S7.3"><text>S7.3</text></a>
    <a id="plain-companion" href="file:supplement.dvi#section.2"><text>2</text></a>
  </svg></div>`, { url: 'https://app.example.test/' })
  const previousElement = globalThis.Element
  Object.defineProperty(globalThis, 'Element', { configurable: true, value: dom.window.Element })
  try {
    const wrap = dom.window.document.getElementById('wrap')!
    rewriteSvgPageLinks(wrap, dom.window.document)

    const local = dom.window.document.getElementById('local')!
    const extFrag = dom.window.document.getElementById('ext-frag')!
    const extPlain = dom.window.document.getElementById('ext-plain')!
    const unsafe = dom.window.document.getElementById('unsafe')!

    assert.equal(local.getAttribute('data-anchor'), 'page.4')
    assert.equal(local.getAttribute('data-href'), null)
    assert.equal(local.hasAttribute('xlink:href'), false)

    assert.equal(extFrag.getAttribute('data-anchor'), null, 'external URL with #fragment must not become a local anchor')
    assert.equal(extFrag.getAttribute('data-href'), 'https://arxiv.org/abs/2401.00001#sec2')
    assert.equal(extPlain.getAttribute('data-href'), 'https://example.com/ref')

    assert.equal(unsafe.getAttribute('data-anchor'), null)
    assert.equal(unsafe.getAttribute('data-href'), null)
    assert.equal(unsafe.style.cursor, '')

    const anchors: Array<[string, string]> = []
    const externals: string[] = []
    const clickOn = (el: Element) => {
      const evt = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })
      Object.defineProperty(evt, 'target', { value: el.querySelector('text') ?? el })
      return handleSvgPageLinkClick(evt, (id, title) => anchors.push([id, title]), url => externals.push(url))
    }

    assert.equal(clickOn(local), true)
    assert.deepEqual(anchors, [['page.4', 'Page 4']])
    assert.deepEqual(externals, [])

    assert.equal(clickOn(extFrag), true)
    assert.equal(clickOn(extPlain), true)
    assert.equal(clickOn(unsafe), false)
    assert.deepEqual(anchors, [['page.4', 'Page 4']])
    assert.deepEqual(externals, ['https://arxiv.org/abs/2401.00001#sec2', 'https://example.com/ref'])
    const documentCalls: unknown[] = []
    for (const id of ['companion', 'generated', 'plain-companion']) {
      const link = dom.window.document.getElementById(id)!
      const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'target', { value: link.querySelector('text') })
      handleSvgPageLinkClick(event, (anchor, title, target) => { documentCalls.push([anchor, title, target]); return true }, url => externals.push(url))
    }
    assert.deepEqual(documentCalls, [
      ['theorem.3.1', 'manuscript.pdf#theorem.3.1', 'manuscript'],
      ['loc461', 'lemma.S7.3', 'supplement'],
      ['section.2', 'section.2', 'supplement'],
    ])
    assert.equal(externals.length, 2, 'known document targets stay inside the app')
    const legacy = dom.window.document.getElementById('generated')!
    const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'target', { value: legacy.querySelector('text') })
    const attempts: string[] = []
    handleSvgPageLinkClick(event, (anchor) => { attempts.push(anchor); return anchor === 'S7.3' }, url => externals.push(url))
    assert.deepEqual(attempts, ['loc461', 'S7.3'], 'older source maps may resolve an unambiguous printed number')
    assert.equal(externals.length, 2)
  } finally {
    Object.defineProperty(globalThis, 'Element', { configurable: true, value: previousElement })
    dom.window.close()
  }

  const browseIdleSource = readFileSync(new URL('../src/tools/BrowseTool/BrowseIdle.ts', import.meta.url), 'utf8')
  assert.match(browseIdleSource, /closest\('\[data-anchor\], \[data-href\]'\)/)
})

test('SVG link hit areas measure after link rewrites and before inserting any rectangles', async () => {
  const { rewriteSvgPageLinks } = await import('../src/shapes/svgPageLinks.ts')
  const dom = new JSDOM(`<svg>
    <a href="#local"><text>Local</text></a>
    <a href="#unmeasurable"><text>Unmeasurable</text></a>
    <a href="https://example.com/"><text>External</text></a>
    <a href="#empty" />
  </svg>`)
  try {
    const { document } = dom.window
    const links = [...document.querySelectorAll('svg a')]
    const measurements: string[] = []
    for (const link of links) {
      Object.defineProperty(link, 'getBBox', { value: () => {
        const href = link.getAttribute('data-anchor') ?? link.getAttribute('data-href') ?? ''
        measurements.push(`${href} ${document.querySelectorAll('a[href]').length} ${document.querySelectorAll('rect').length}`)
        if (href === 'unmeasurable') throw new Error('SVG geometry unavailable')
        return { x: 12, y: 20, width: 30, height: 8 }
      } })
    }

    rewriteSvgPageLinks(document, document)

    assert.deepEqual(measurements, ['local 0 0', 'unmeasurable 0 0', 'https://example.com/ 0 0'])
    assert.deepEqual(links.map(link => link.firstElementChild?.localName), ['rect', 'text', 'rect', undefined])
    for (const rect of document.querySelectorAll('rect')) {
      assert.deepEqual(['x', 'y', 'width', 'height', 'fill', 'pointer-events'].map(name => rect.getAttribute(name)),
        ['8', '16', '38', '16', 'transparent', 'all'])
    }
  } finally {
    dom.window.close()
  }
})

test('a paper frame resolves generated page paths only for its targets and opens only web links externally', async () => {
  const { handleSvgPageLinkClick, openPaperWebLink, rewriteSvgPageLinks } = await import('../src/shapes/svgPageLinks.ts')
  const dom = new JSDOM('<iframe></iframe>', { url: 'https://app.example.test/' })
  const doc = dom.window.document.querySelector('iframe')!.contentDocument!
  const previous = globalThis.window
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: dom.window })
  const tabs: unknown[][] = [], destinations: unknown[][] = []
  dom.window.open = (...args) => { tabs.push(args); return null }
  try {
    const click = (href: string) => {
      const link = doc.createElementNS('http://www.w3.org/2000/svg', 'a')
      link.setAttribute('xlink:href', href)
      link.setAttribute('xlink:title', 'theorem.7.2')
      doc.body.replaceChildren(link)
      rewriteSvgPageLinks(doc.body, doc, new Set(['supplement']))
      const event = new dom.window.MouseEvent('click', { cancelable: true })
      Object.defineProperty(event, 'target', { value: link })
      handleSvgPageLinkClick(event, (...args) => { destinations.push(args); return true }, openPaperWebLink)
    }
    click('../../../../tmp/build/main/projects/example/output/supplement-page-91.svg.tmp#loc93')
    click('../../../../tmp/build/main/projects/example/output/other-page-91.svg.tmp#loc93')
    click('https://papers.example.org/article#result')
    for (const url of ['https://example.org/page.svg.tmp#loc1', 'javascript:alert(1)', 'file:///tmp/output', 'data:text/plain,x', 'custom://open', '//example.org', 'https://me@example.org/']) click(url)
    assert.deepEqual(destinations, [['loc93', 'theorem.7.2', 'supplement']])
    assert.deepEqual(tabs, [['https://papers.example.org/article#result', '_blank', 'noopener,noreferrer']])
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: previous })
    dom.window.close()
  }
})

test('on the index, page and file links open a tab, a task opens nothing, and an agent name points the one chat at that agent', async () => {
  const dom = new JSDOM(`<!doctype html><div>
    <a id="doc-link" class="chat-link" data-doc-url="/docs/course/notes.html" href="/app/course/notes.html#intro">Intro notes</a>
    <span id="task" class="ref-chip" data-token="fleet:abcd-mw123456" data-task-ref="fleet:abcd-mw123456">a task</span>
    <span id="agent" class="agent-nick" data-agent-id="fleet:writer">writer</span>
    <span id="file-chip" class="ref-chip-doc" data-url="/api/file?path=%2Ftmp%2Ffigure.pdf">figure.pdf</span>
  </div>`, { url: 'https://app.example.test/' })
  ;(dom.window as unknown as { __TLDA_CONFIG__: Record<string, unknown> }).__TLDA_CONFIG__ = {
    name: 'testing',
    database: { http: 'https://app.example.test', ws: 'wss://app.example.test' },
    store: { http: 'https://app.example.test', ws: 'wss://app.example.test' },
    licenseKey: '',
  }
  const opened: Array<[string, string, string]> = []
  dom.window.open = ((url?: string | URL, target?: string, features?: string) => {
    opened.push([String(url ?? ''), String(target ?? ''), String(features ?? '')])
    return null
  }) as typeof dom.window.open

  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const timer = realSetInterval(...args)
    if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref()
    }
    return timer
  }) as typeof setInterval
  const RealBroadcastChannel = globalThis.BroadcastChannel
  if (RealBroadcastChannel) {
    globalThis.BroadcastChannel = class extends RealBroadcastChannel {
      constructor(name: string) {
        super(name)
        const unref = (this as unknown as { unref?: () => void }).unref
        unref?.call(this)
      }
    }
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Event: dom.window.Event,
    Blob: dom.window.Blob,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true },
  })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })

  const { asEditorContextValue, createIndexEditor } = await import('../src/fleet/index-editor.ts')
  const { openChatFileCard } = await import('../src/shapes/fleet-chat-markdown-open.ts')
  const { indexChatLinks } = await import('../src/fleet/index-chat-links.ts')
  const { followLink } = await import('../src/tlda-ui/chatLinks.ts')
  const { getAgents } = await import('../src/fleet/fleet-data.mjs')

  const indexEditor = createIndexEditor([{ id: 'shape:index-chat-test', type: 'fleet-chat', x: 0, y: 0, props: { filter: [] } }])
  assert.equal(indexEditor.markHistoryStoppingPoint(), 'index-mark')

  const editor = asEditorContextValue(indexEditor)
  const docLink = dom.window.document.getElementById('doc-link')!
  const fileChip = dom.window.document.getElementById('file-chip')!

  const unexpected = (name: string) => () => assert.fail(`${name} is not what was clicked`)
  const actions = {
    goToProjectPlace: () => false, openOutline: () => false, openFile: () => false, showReference: () => false,
    showAnnotation: unexpected('showAnnotation'), openAgentMode: unexpected('openAgentMode'),
    openPage: unexpected('openPage'), openTask: unexpected('openTask'), openAgent: unexpected('openAgent'),
    ...indexChatLinks(indexEditor, 'shape:index-chat-test'),
  }
  assert.equal(followLink(docLink, actions), 'opened')
  assert.equal(openChatFileCard(editor, fileChip), true)
  assert.equal(followLink(dom.window.document.getElementById('task')!, actions), 'opened')
  ;(getAgents() as unknown[]).push({ id: 'fleet:writer', friendly_name: 'writer' })
  assert.equal(followLink(dom.window.document.getElementById('agent')!, actions), 'opened')
  const shapes = indexEditor.getCurrentPageShapes()
  assert.equal(shapes.length, 1, 'must not create invisible canvas shapes in index editor')
  assert.match(JSON.stringify(shapes[0].props.filter), /writer/)
  assert.deepEqual(opened, [
    ['https://app.example.test/app/course/notes.html#intro', '_blank', 'noopener,noreferrer'],
    ['https://app.example.test/api/file?path=%2Ftmp%2Ffigure.pdf', '_blank', 'noopener,noreferrer'],
  ])
})

test('a link to another page of this build never opens a tab, and resolves once deferred pages are indexed', async () => {
  const { handleSvgPageLinkClick, rewriteSvgPageLinks } = await import('../src/shapes/svgPageLinks.ts')
  // dvisvgm writes its own output name into every link to another page; a
  // citation on page 5 points at the bibliography's <view> on page 8.
  const dom = new JSDOM(`<!doctype html><div id="wrap"><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
    <a id="cite" xlink:href="main-page-5.svg.tmp#loc41" xlink:title="cite.owen2001empirical"><text>Owen</text></a>
  </svg></div>`, { url: 'https://app.example.test/' })
  const previousElement = globalThis.Element
  Object.defineProperty(globalThis, 'Element', { configurable: true, value: dom.window.Element })
  try {
    rewriteSvgPageLinks(dom.window.document.getElementById('wrap')!, dom.window.document)
    const cite = dom.window.document.getElementById('cite')!
    const indexed = new Set<string>()
    const navigations: Array<[string, string, string | undefined]> = []
    const externals: string[] = []
    let indexCalls = 0
    const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'target', { value: cite.querySelector('text') })
    const handled = handleSvgPageLinkClick(
      event,
      (anchor, title, target) => { navigations.push([anchor, title, target]); return indexed.has(anchor) },
      url => externals.push(url),
      async () => { indexCalls++; indexed.add('loc41') },
    )
    assert.equal(handled, true)
    assert.deepEqual(externals, [], 'a page file of this build is not a URL; it must not open a tab')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(indexCalls, 1)
    assert.deepEqual(navigations.at(-1), ['loc41', 'cite.owen2001empirical', 'main'])
  } finally {
    Object.defineProperty(globalThis, 'Element', { configurable: true, value: previousElement })
    dom.window.close()
  }
})

// Clicking a link to a page, such as `[Open p.
// 21](/?project=<project>&page=21)`, in chat used to give a new browser tab. A
// link to a page of the project being read moves this reader there and records
// the place it left; a link to another project is not claimed. Runs in the
// window the test above installed.
test('a chat link to a page of the open project moves this reader there and opens no tab', async () => {
  const { openProjectPageLink } = await import('../src/shapes/fleet-chat-markdown-open.ts')
  const win = globalThis.window as unknown as Window
  const opened: string[] = []
  const priorOpen = win.open
  const priorCustomEvent = globalThis.CustomEvent
  Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, writable: true, value: (win as unknown as { CustomEvent: typeof CustomEvent }).CustomEvent })
  win.open = ((url?: string | URL) => { opened.push(String(url)); return null }) as typeof win.open
  const centered: Array<{ x: number; y: number }> = []
  const editor = {
    getShape: () => undefined, getPages: () => [], getCurrentPageShapes: () => [], getCurrentPageId: () => 'page:page',
    getCamera: () => ({ x: 0, y: 0, z: 1 }), getViewportPageBounds: () => ({ x: 0, y: 0, w: 800, h: 1000, minX: 0, minY: 0, maxX: 800, maxY: 1000, center: { x: 400, y: 500 } }),
    getViewportScreenBounds: () => ({ x: 0, y: 0, w: 800, h: 1000 }), getInstanceState: () => ({}), centerOnPoint: (point: { x: number; y: number }) => { centered.push(point) },
  }
  const pages = [1, 2, 3, 4, 5].map(n => ({ bounds: { x: 0, y: (n - 1) * 1000, width: 800, height: 1000 }, width: 800, height: 1000 }))
  const doc = { projectName: 'paper', pages }
  const link = (href: string) => {
    const a = win.document.createElement('a')
    a.className = 'chat-link'
    a.target = '_blank'
    a.setAttribute('href', href)
    a.innerHTML = '<span>Open p. 4</span>'
    win.document.body.append(a)
    return a.firstElementChild as HTMLElement
  }
  try {
    assert.equal(openProjectPageLink(editor as never, link('/?project=paper&page=4'), doc), true)
    assert.deepEqual(centered, [{ x: 400, y: 3500 }], 'page 4 is centred in this reader')
    assert.equal(openProjectPageLink(editor as never, link('/?project=other&page=4'), doc), false, 'another project is not claimed')
    assert.equal(openProjectPageLink(editor as never, link('/?project=paper'), doc), false, 'no page names no place')
    const errors: string[] = []
    assert.equal(openProjectPageLink(editor as never, link('/?project=paper&page=9'), doc, message => errors.push(message)), true)
    assert.match(errors[0], /paper has 5 pages in this reader, so page 9 cannot be shown/)
    assert.deepEqual(opened, [], 'no tab is opened')

    // A version opens beside the paper, in this tab, however it is written.
    const newer = 'a'.repeat(40), older = 'b'.repeat(40), scrubbed: Array<string | undefined> = [], priorFetch = globalThis.fetch
    ;(win as unknown as { __shadowScrubVersion: unknown }).__shadowScrubVersion = (version: { hash: string; timestamp: number }) => scrubbed.push(`${version.hash.slice(0, 7)} ${version.timestamp}`)
    globalThis.fetch = (async (url: string | URL) => String(url).endsWith('/version-index') ? Response.json({ hashes: newer + older, times: [300, -100] })
      : String(url).endsWith('/checkout-tags') ? Response.json({ tags: [{ name: 'submitted', named: false, hash: older, at: 1 }] })
        : String(url).endsWith('/version-called?name=submitted') ? Response.json({ version: { hash: older, timestamp: 200_000 } }) : Response.json({ versions: [], revisions: [] })) as typeof fetch
    const settled = () => new Promise(resolve => setTimeout(resolve, 50)), go = async (act: () => boolean) => { assert.equal(act(), true); await settled(); return scrubbed.pop() }
    try {
      centered.length = 0
      assert.equal(await go(() => openProjectPageLink(editor as never, link('/?project=paper&history=bbbbbbb&page=2'), doc)), 'bbbbbbb 200000')
      assert.deepEqual(centered, [{ x: 400, y: 1500 }], 'and goes to the page')
      assert.equal(await go(() => openProjectPageLink(editor as never, link('/?project=paper&history=submitted'), doc)), 'bbbbbbb 200000', 'by a Git tag')
      assert.equal(await go(() => openProjectPageLink(editor as never, link(`/?project=paper&history=${older}&historyTime=5000`), doc)), 'bbbbbbb 5000', 'an older link')
      const { openVersionReference } = await import('../src/shapes/fleet-chat-markdown-open.ts')
      const { openingVersion } = await import('../src/openHistoryVersion.ts')
      assert.equal(await go(() => openVersionReference('paper@bbbbbbb', 'paper')), 'bbbbbbb 200000')
      assert.equal(await go(() => openVersionReference('@aaaaaaa', 'paper')), 'aaaaaaa 300000')
      assert.equal(openingVersion.get(), null, 'once open, the version speaks for itself')
      const missing = go(() => openVersionReference('@ccccccc', 'paper'))
      assert.deepEqual(openingVersion.get(), { name: 'ccccccc' }, 'said at once, before anything is looked up')
      assert.equal(await missing, undefined)
      assert.match(openingVersion.get()?.error ?? '', /paper has no version “ccccccc”: it is not among its 2 builds/)
      assert.equal(openVersionReference('aaaaaaa', 'paper'), false, 'a bare hash can be a commit of anything')
      assert.deepEqual(opened, [], 'still no tab')
      assert.equal(openVersionReference('other@bbbbbbb', 'paper'), true)
      assert.match(opened.pop() || '', /\/\?project=other&history=bbbbbbb/, "another paper's version is in its own tab")
    } finally { globalThis.fetch = priorFetch }
  } finally {
    win.open = priorOpen
    Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, writable: true, value: priorCustomEvent })
  }
})

// An agent's plain "Definition S5.1" cannot be clicked. A link to a paper
// item by its \label moves this reader to where it is printed; a later
// target's label is found among that target's labels; an unknown label is
// reported, never a dead click.
test('a chat link to a paper item by its label moves this reader to the printed item', async () => {
  const { openProjectPageLink, paperItemViewerContent } = await import('../src/shapes/fleet-chat-markdown-open.ts')
  const sourceMap = await import('../src/sourceMap.ts')
  const win = globalThis.window as unknown as Window
  const priorFetch = globalThis.fetch
  const maps: Record<string, unknown> = {
    main: { labels: [{ label: 'thm:exact', type: 'thm', number: '1', page: 2, title: '', yTop: 300, yBottom: 330 }], pages: {} },
    supplement: { labels: [
      { label: 'prop:permutation', type: 'prop', number: 'S1', page: 2, title: '', yTop: 100, yBottom: 130 },
      { label: 'thm:exact', type: 'thm', number: 'S2', page: 2, title: '', yTop: 180 },
    ], pages: {} },
  }
  globalThis.fetch = (async (url: string) => {
    const name = /\/docs\/paper\/(\w+)-source-map\.json/.exec(String(url))?.[1]
    return name && maps[name] ? Response.json(maps[name]) : new Response('missing', { status: 404 })
  }) as typeof fetch
  const priorCustomEvent = globalThis.CustomEvent
  Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, writable: true, value: (win as unknown as { CustomEvent: typeof CustomEvent }).CustomEvent })
  try {
    sourceMap.clear()
    await sourceMap.load('paper', [{ name: 'main', pages: 3 }, { name: 'supplement', pages: 2 }])
    // Five 800×1035 page shapes stacked down the canvas: PDF 612×792 at a scale of 1.307.
    const shapes = [0, 1, 2, 3, 4].map(i => ({ id: `shape:page-${i}`, type: 'svg-page', props: { pageIndex: i } }))
    const centered: Array<{ x: number; y: number }> = []
    const editor = {
      getShape: () => undefined, getPages: () => [], getCurrentPageShapes: () => shapes, getCurrentPageId: () => 'page:page',
      getShapePageBounds: (id: string) => { const i = Number(id.split('-').pop()); return { x: 0, y: i * 1035, w: 800, h: 1035 } },
      getCamera: () => ({ x: 0, y: 0, z: 1 }), getViewportPageBounds: () => ({ x: 0, y: 0, w: 800, h: 900, minX: 0, minY: 0, maxX: 800, maxY: 900, center: { x: 400, y: 450 } }),
      getViewportScreenBounds: () => ({ x: 0, y: 0, w: 800, h: 900 }), getInstanceState: () => ({}),
      centerOnPoint: (point: { x: number; y: number }) => { centered.push(point) },
    }
    const doc = { projectName: 'paper', pages: [] }
    const link = (href: string) => {
      const a = win.document.createElement('a')
      a.className = 'chat-link'
      a.setAttribute('href', href)
      a.textContent = 'item'
      win.document.body.append(a)
      return a
    }
    const errors: string[] = []
    const scale = 1035 / 792
    const preview = (target: string | null) => paperItemViewerContent(editor as never, 'thm:exact', target)
    assert.deepEqual(preview(null)?.shapeIds, ['shape:page-1'])
    assert.equal(preview(null)?.bounds.y, 1035 + (300 + 72) * scale)
    const later = preview('supplement')
    assert.deepEqual(later?.shapeIds, ['shape:page-4'])
    assert.equal(later?.bounds.y, 4 * 1035 + (180 + 72) * scale)
    assert.equal(later?.label, 'Theorem S2')
    assert.equal(preview('unknown'), null)
    assert.deepEqual(centered, [], 'previewing leaves the reader in place')
    assert.equal(openProjectPageLink(editor as never, link('/?project=paper&item=thm:exact'), doc, m => errors.push(m)), true)
    // Page 2 (index 1), the label's top a sixth of the view above centre.
    assert.deepEqual(centered.at(-1), { x: 400, y: 1035 + (300 + 72) * scale + 900 / 6 })
    assert.equal(openProjectPageLink(editor as never, link('/?project=paper&item=prop:permutation&target=supplement'), doc, m => errors.push(m)), true)
    // The supplement's page 2 is the reader's page 5 (index 4).
    assert.deepEqual(centered.at(-1), { x: 400, y: 4 * 1035 + (100 + 72) * scale + 900 / 6 })
    assert.deepEqual(errors, [])
    assert.equal(openProjectPageLink(editor as never, link('/?project=paper&item=prop:permutation&target=main'), doc, m => errors.push(m)), true)
    assert.equal(openProjectPageLink(editor as never, link('/?project=paper&item=def:missing'), doc, m => errors.push(m)), true)
    assert.match(errors[0], /^paper has no item "prop:permutation" in main: none of the 3 labels/)
    assert.match(errors[1], /^paper has no item "def:missing": none of the 3 labels in this reader's source map is "def:missing"\.$/)
    assert.equal(centered.length, 2, 'an unknown item moves nothing')
    assert.equal(openProjectPageLink(editor as never, link('/?project=other&item=thm:exact'), doc), false, 'another project is not claimed')
  } finally {
    globalThis.fetch = priorFetch
    Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, writable: true, value: priorCustomEvent })
    sourceMap.clear()
  }
})

// A reader opened at `?item=` in a fresh tab landed on page 1: only the chat
// click handled the item. On load it goes there once, then the address loses
// `item` and `target` so a reload does not jump again.
test('a page opened at ?item=<label> goes to the item once and drops it from the address', async () => {
  const { openInitialPaperItem } = await import('../src/shapes/fleet-chat-markdown-open.ts')
  const { registerPaperLeanEditor, togglePaperLeanVisible } = await import('../src/paperLeanVisibility.ts')
  const sourceMap = await import('../src/sourceMap.ts')
  const win = globalThis.window as unknown as Window & { __tldaCameraRestoredAt?: number }
  const priorFetch = globalThis.fetch
  globalThis.fetch = (async (url: string) => {
    const name = /\/docs\/paper\/(\w+)-source-map\.json/.exec(String(url))?.[1]
    const maps: Record<string, unknown> = {
      main: { labels: [{ label: 'thm:exact', type: 'thm', number: '1', page: 2, title: '', yTop: 300 }], pages: {} },
      supplement: { labels: [{ label: 'prop:permutation', type: 'prop', number: 'S1', page: 2, title: '', yTop: 100 }], pages: {} },
    }
    return name && maps[name] ? Response.json(maps[name]) : new Response('missing', { status: 404 })
  }) as typeof fetch
  const priorCustomEvent = globalThis.CustomEvent
  Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, writable: true, value: (win as unknown as { CustomEvent: typeof CustomEvent }).CustomEvent })
  const priorHref = win.location.href
  try {
    sourceMap.clear()
    await sourceMap.load('paper', [{ name: 'main', pages: 3 }, { name: 'supplement', pages: 2 }])
    win.__tldaCameraRestoredAt = Date.now()
    const shapes = [0, 1, 2, 3, 4].map(i => ({ id: `shape:page-${i}`, type: 'svg-page', props: { pageIndex: i } }))
    const centered: Array<{ x: number; y: number }> = []
    const editor = {
      isDisposed: false, getShape: () => undefined, getPages: () => [], getCurrentPageShapes: () => shapes, getCurrentPageId: () => 'page:page',
      getShapePageBounds: (id: string) => { const i = Number(id.split('-').pop()); return { x: 0, y: i * 1035, w: 800, h: 1035 } },
      getCamera: () => ({ x: 0, y: 0, z: 1 }), getViewportPageBounds: () => ({ x: 0, y: 0, w: 800, h: 900, minX: 0, minY: 0, maxX: 800, maxY: 900, center: { x: 400, y: 450 } }),
      getViewportScreenBounds: () => ({ x: 0, y: 0, w: 800, h: 900 }), getInstanceState: () => ({}),
      centerOnPoint: (point: { x: number; y: number }) => { centered.push(point) },
    }
    const settle = async () => { for (let i = 0; i < 80 && !centered.length; i++) await new Promise(resolve => setTimeout(resolve, 100)) }
    win.history.replaceState(null, '', '/?project=paper&name=reader&item=prop:permutation&target=supplement')
    openInitialPaperItem(editor as never, 'paper')
    await settle()
    // No Paper ⇄ Lean column on this canvas: it waits a few seconds for one, then goes.
    assert.deepEqual(centered, [{ x: 400, y: 4 * 1035 + (100 + 72) * (1035 / 792) + 900 / 6 }])
    assert.equal(win.location.search, '?project=paper&name=reader', 'item and target leave the address')
    openInitialPaperItem(editor as never, 'paper')
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(centered.length, 1, 'a page without ?item= does not jump')

    const unregister = registerPaperLeanEditor(editor as never, 'paper', [{
      shapeId: 'shape:unloaded-lean', paperLeanEntries: [{ label: 'thm:exact', target: 'main' }],
    } as never])
    togglePaperLeanVisible('paper')
    try {
      win.history.replaceState(null, '', '/?project=paper&item=thm:exact&target=main')
      openInitialPaperItem(editor as never, 'paper')
      assert.equal(win.location.search, '?project=paper', 'a hidden column never delays paper navigation')
      assert.deepEqual(centered[1], { x: 400, y: 1035 + (300 + 72) * (1035 / 792) + 900 / 6 })

      const moves: Array<{ x: number; y: number; z: number }> = []
      const narrow = Object.assign(editor, {
        getCamera: () => ({ x: 0, y: 0, z: 0.2375 }),
        getViewportScreenBounds: () => ({ x: 0, y: 0, w: 390, h: 844 }),
        setCamera: (camera: { x: number; y: number; z: number }) => moves.push(camera),
      })
      win.history.replaceState(null, '', '/?project=paper&item=thm:exact')
      openInitialPaperItem(narrow as never, 'paper')
      assert.equal(moves.length, 1, 'map placeholders must give way to the addressed page')
      assert.equal(moves[0].z, 390 / 800)
      assert.equal(moves[0].x, 0)
      const top = 1035 + (300 + 72) * (1035 / 792)
      assert.ok(Math.abs((top + moves[0].y) * moves[0].z - 844 / 3) < 0.01)
      win.history.replaceState(null, '', '/?project=paper&item=thm:exact&cz=0.2375')
      openInitialPaperItem(narrow as never, 'paper')
      assert.equal(moves.length, 1, 'an explicit map zoom is preserved')
    } finally {
      togglePaperLeanVisible('paper')
      unregister()
    }
  } finally {
    globalThis.fetch = priorFetch
    Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, writable: true, value: priorCustomEvent })
    win.history.replaceState(null, '', priorHref)
    sourceMap.clear()
  }
})

// viewer-stress-test, real copy: Corollary 3.3's Lean sat 157 px from the item
// after an item link, because the link levelled it with the label's top and a
// margin marker click levels it with the marker's point. The link uses the
// marker's point once the page has drawn it.
test('an item link uses the printed marker and only levels Lean while visible', async t => {
  const { openProjectPageLink, paperItemViewerContent } = await import('../src/shapes/fleet-chat-markdown-open.ts')
  const sourceMap = await import('../src/sourceMap.ts')
  const { registerPaperLeanEditor, setPaperLeanVisible } = await import('../src/paperLeanVisibility.ts')
  const { setPaperLeanPoints } = await import('../src/leanCircuitPoints.ts')
  const win = globalThis.window as unknown as Window
  const priorFetch = globalThis.fetch
  globalThis.fetch = (async (url: string) => /\/docs\/paper\/(main-)?source-map\.json/.test(String(url))
    ? Response.json({ labels: [{ label: 'cor:two-way', type: 'cor', number: '3.3', page: 2, title: '', yTop: 300 }], pages: {} })
    : new Response('missing', { status: 404 })) as typeof fetch
  const priorCustomEvent = globalThis.CustomEvent
  Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, writable: true, value: (win as unknown as { CustomEvent: typeof CustomEvent }).CustomEvent })
  const shapes = [0, 1, 2].map(i => ({ id: `shape:page-${i}`, type: 'svg-page', props: { pageIndex: i } }))
  const centered: Array<{ x: number; y: number }> = []
  let columnLookups = 0
  const editor = {
    isDisposed: false, getShape: () => undefined, getPages: () => [], getCurrentPageShapes: () => shapes, getCurrentPageId: () => 'page:page',
    getShapePageBounds: (id: string) => {
      if (id === 'shape:column-p2') columnLookups++
      return /^shape:page-\d$/.test(id) ? { x: 0, y: Number(id.slice(-1)) * 1035, w: 800, h: 1035 } : undefined
    },
    getCamera: () => ({ x: 0, y: 0, z: 1 }), getViewportPageBounds: () => ({ x: 0, y: 0, w: 800, h: 900, minX: 0, minY: 0, maxX: 800, maxY: 900, center: { x: 400, y: 450 } }),
    getViewportScreenBounds: () => ({ x: 0, y: 0, w: 800, h: 900 }), getInstanceState: () => ({}),
    centerOnPoint: (point: { x: number; y: number }) => { centered.push(point) },
  }
  const unregister = registerPaperLeanEditor(editor as never, 'paper',
    [{ shapeId: 'shape:column-p2', paperLeanEntries: [{ target: 'main', label: 'cor:two-way' }] } as never])
  try {
    sourceMap.clear()
    await sourceMap.load('paper', [{ name: 'main', pages: 3 }])
    // The marker LeanReadingLinks drew for the item, 157 px below the label's top.
    const labelOffset = (300 + 72) * (1035 / 792)
    setPaperLeanPoints('shape:page-1' as never, 'main', [{ label: 'cor:two-way', x: 700, y: labelOffset + 157 }])
    const a = win.document.createElement('a')
    a.setAttribute('href', '/?project=paper&item=cor:two-way')
    win.document.body.append(a)
    const errors: string[] = []
    const click = () => openProjectPageLink(editor as never, a, { projectName: 'paper', pages: [] }, message => errors.push(message))
    setPaperLeanVisible('paper', false)
    const preview = () => paperItemViewerContent(editor as never, 'cor:two-way', null)
    assert.equal(preview()?.bounds.y, 1035 + labelOffset + 157)
    assert.deepEqual(centered, [])
    assert.equal(click(), true)
    assert.deepEqual(centered[0], { x: 400, y: 1035 + labelOffset + 157 + 900 / 6 })
    assert.deepEqual(errors, [], 'an item link uses its measured paper point without attempting a hidden Lean jump')
    setPaperLeanVisible('paper', true)
    setPaperLeanPoints('shape:page-1' as never, 'main', [])
    assert.equal(click(), true)
    setPaperLeanVisible('paper', false)
    setPaperLeanVisible('paper', true)
    setPaperLeanPoints('shape:page-1' as never, 'main', [{ label: 'cor:two-way', x: 700, y: labelOffset + 157 }])
    assert.deepEqual(errors, [], 'a late measurement cannot revive the jump after hide')
    assert.equal(columnLookups, 0)
    assert.equal(preview()?.bounds.y, 1035 + labelOffset + 157)
    assert.equal(columnLookups, 0, 'previewing with Lean visible leaves the column alone')
    t.mock.timers.enable({ apis: ['setTimeout'] })
    assert.equal(click(), true)
    assert.deepEqual(centered[2], centered[0])
    assert.equal(columnLookups, 1, 'the visible column still attempts alignment')
    await Promise.resolve()
    t.mock.timers.tick(300)
    await Promise.resolve()
    assert.equal(columnLookups, 2, 'the visible column realigns as the layout settles')
    await Promise.resolve()
    setPaperLeanVisible('paper', false)
    setPaperLeanVisible('paper', true)
    t.mock.timers.tick(300)
    await Promise.resolve()
    assert.equal(columnLookups, 2, 'hiding cancels the next retry even if shown again')
  } finally {
    setPaperLeanVisible('paper', true)
    unregister()
    setPaperLeanPoints('shape:page-1' as never, 'main', [])
    globalThis.fetch = priorFetch
    Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, writable: true, value: priorCustomEvent })
    sourceMap.clear()
  }
})

test('a page-file link reaches the resolver with its own target, and a printed-number retry is reported', async () => {
  const { handleSvgPageLinkClick, rewriteSvgPageLinks } = await import('../src/shapes/svgPageLinks.ts')
  const { log } = await import('../src/logger.ts')
  const dom = new JSDOM(`<!doctype html><div id="wrap"><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
    <a id="s422" xlink:href="supplementary_appendix-page-74.svg.tmp#loc257" xlink:title="equation.4.22"><text>S4.22</text></a>
  </svg></div>`, { url: 'https://app.example.test/' })
  const previousElement = globalThis.Element
  const originalMetric = log.metric
  const metrics: Array<{ ns: string; msg: string; data: unknown }> = []
  log.metric = (ns: string, msg: string, data?: unknown) => { metrics.push({ ns, msg, data }) }
  Object.defineProperty(globalThis, 'Element', { configurable: true, value: dom.window.Element })
  try {
    rewriteSvgPageLinks(dom.window.document.getElementById('wrap')!, dom.window.document)
    const link = dom.window.document.getElementById('s422')!
    const click = () => {
      const evt = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })
      Object.defineProperty(evt, 'target', { value: link.querySelector('text') })
      return evt
    }
    const calls: Array<[string, string, string | undefined]> = []
    assert.equal(handleSvgPageLinkClick(click(), (id, title, target) => { calls.push([id, title, target]); return true }, () => {}), true)
    assert.deepEqual(calls, [['loc257', 'equation.4.22', 'supplementary_appendix']])
    assert.deepEqual(metrics, [], 'a first-try resolution adds no retry record')

    calls.length = 0
    assert.equal(handleSvgPageLinkClick(click(), (id, title, target) => { calls.push([id, title, target]); return id === 'S4.22' }, () => {}), true)
    assert.deepEqual(calls, [['loc257', 'equation.4.22', 'supplementary_appendix'], ['S4.22', 'S4.22', 'supplementary_appendix']])
    assert.deepEqual(metrics, [{ ns: 'paper-link', msg: 'printed-number fallback', data: { printed: 'S4.22', targetName: 'supplementary_appendix', resolved: true } }])
  } finally {
    log.metric = originalMetric
    Object.defineProperty(globalThis, 'Element', { configurable: true, value: previousElement })
    dom.window.close()
  }
})
