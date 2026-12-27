import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'
import { b64Vecs } from '@tldraw/tlschema'

registerHooks({ load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true }
  return next(url, context)
} })

function setupDomEnv(t: test.TestContext) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://example.test/', pretendToBeVisual: true })
  Object.assign(dom.window, { __TLDA_CONFIG__: {
    name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
    licenseKey: '', pages: 'store', basePath: '/',
  } })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
    MutationObserver: dom.window.MutationObserver,
    NodeFilter: dom.window.NodeFilter,
    DOMParser: dom.window.DOMParser,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true },
  })
  const originalSetInterval = globalThis.setInterval
  globalThis.setInterval = dom.window.setInterval.bind(dom.window) as unknown as typeof setInterval
  const originalBroadcastChannel = globalThis.BroadcastChannel
  Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined, configurable: true, writable: true })
  t.after(() => {
    globalThis.BroadcastChannel = originalBroadcastChannel
    globalThis.setInterval = originalSetInterval
    dom.window.close()
  })
  return dom
}

function makeFakeEditor(initialShapes: any[], boundsMap?: Map<string, { x: number; y: number; w: number; h: number; minX: number; minY: number; maxX: number; maxY: number }>) {
  const shapes = new Map<string, any>(initialShapes.map(s => [s.id, s]))
  const applyUpdate = (u: any) => {
    const prev = shapes.get(u.id)
    if (!prev) return
    const next = {
      ...prev,
      ...u,
      props: u.props ? { ...prev.props, ...u.props } : prev.props,
      meta: u.meta ? { ...prev.meta, ...u.meta } : prev.meta,
    }
    shapes.set(u.id, next)
  }
  const editor = {
    store: { get: () => undefined },
    getCurrentPageShapes: () => [...shapes.values()],
    getShape: (id: string) => shapes.get(id),
    getShapePageBounds: (id: string) => {
      if (boundsMap?.has(id)) return boundsMap.get(id)
      const s = shapes.get(id)
      if (!s) return null
      const w = s.props?.w ?? 120
      const h = s.props?.h ?? 20
      return { x: s.x, y: s.y, w, h, minX: s.x, minY: s.y, maxX: s.x + w, maxY: s.y + h }
    },
    run: (fn: () => void) => fn(),
    updateShape: (u: any) => applyUpdate(u),
    updateShapes: (updates: any[]) => updates.forEach(applyUpdate),
  }
  return { editor, shapes }
}

test('remapAnnotations moves margin clusters, math-notes, and cards; leaves on-text ink, highlights, and MCP highlights/arrows stationary', async t => {
  setupDomEnv(t)
  const { htmlIframeElements } = await import('../src/htmlIframeRegistry')
  const { remapAnnotations } = await import('../src/editorSetup')

  const page = { id: 'shape:page-0', type: 'html-page', x: 0, y: 0, meta: {}, props: { source: 'chapter.qmd', url: '/docs/p/chapter.html', w: 800, h: 1200 } }
  const render = new JSDOM('<p data-source-line="20">Moved paragraph inside the prose column</p>')
  t.after(() => render.window.close())
  // Prose column sits at x = 80..720 inside the 800px page (leaving 80px page margins + canvas margins outside 0..800).
  const lineTop = 420
  const pEl = render.window.document.querySelector('p')!
  Object.defineProperty(pEl, 'getClientRects', { value: () => [{ left: 80, top: lineTop, right: 720, bottom: lineTop + 20, width: 640, height: 20 }] })
  Object.defineProperty(pEl, 'getBoundingClientRect', { value: () => ({ left: 80, top: lineTop, right: 720, bottom: lineTop + 20, width: 640, height: 20 }) })

  ;(globalThis as unknown as { window: { __tldraw_editor__?: unknown } }).window.__tldraw_editor__ = { screenToPage: (pt: { x: number; y: number }) => pt }
  htmlIframeElements.set(page.id, {
    contentDocument: render.window.document,
    clientWidth: 800,
    clientHeight: 1200,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200 }),
    contentWindow: { location: { href: page.props.url }, scrollX: 0, scrollY: 0 },
  } as unknown as HTMLIFrameElement)
  t.after(() => { htmlIframeElements.delete(page.id) })

  const anchor = { anchored: true, shapeId: page.id, file: 'chapter.qmd', line: 20, page: 0 }
  // 1) Margin cluster (in right canvas margin x=840): SHOULD move vertically together by +120 (300 -> 420).
  const marginStroke1 = { id: 'shape:margin-1', type: 'draw', x: 840, y: 300, meta: { sourceAnchor: anchor, clusterId: 'margin-c1', clusterScope: 'margin', anchorCanvasX: 840, anchorCanvasY: 300 }, props: { segments: [{ type: 'free', path: 'm1' }] } }
  const marginStroke2 = { id: 'shape:margin-2', type: 'draw', x: 855, y: 325, meta: { sourceAnchor: anchor, clusterId: 'margin-c1', clusterScope: 'margin', anchorCanvasX: 840, anchorCanvasY: 300 }, props: { segments: [{ type: 'free', path: 'm2' }] } }
  // 2) Legacy margin cluster without clusterScope (in left white page margin x=20 < 80): SHOULD still move.
  const legacyMargin = { id: 'shape:legacy-margin', type: 'draw', x: 20, y: 305, meta: { sourceAnchor: anchor, clusterId: 'legacy-m', anchorCanvasX: 20, anchorCanvasY: 300 }, props: { segments: [{ type: 'free', path: 'lm' }] } }
  // 3) Legacy ON-TEXT pen stroke with clusterId (x=250 inside prose column 80..720): must NOT shift vertically!
  const onTextPen = { id: 'shape:on-text-pen', type: 'draw', x: 250, y: 300, meta: { sourceAnchor: anchor, clusterId: 'legacy-text', anchorCanvasX: 250, anchorCanvasY: 300 }, props: { segments: [{ type: 'free', path: 'u' }] } }
  // 4) Legacy highlight with clusterId (even if anchor was in margin): must NEVER move in remapAnnotations!
  const legacyHl = { id: 'shape:legacy-hl', type: 'highlight', x: 180, y: 300, meta: { sourceAnchor: anchor, clusterId: 'margin-c1', clusterScope: 'margin', anchorCanvasX: 840, anchorCanvasY: 300 }, props: { segments: [{ type: 'free', path: 'h' }] } }
  // 5) MCP highlight & arrow (no clusterId): must NEVER teleport to canvasY - 100!
  const mcpHighlight = { id: 'shape:mcp-hl', type: 'highlight', x: 120, y: 300, meta: { sourceAnchor: anchor }, props: { segments: [{ type: 'free', path: 'hl' }] } }
  const mcpArrow = { id: 'shape:mcp-arrow', type: 'arrow', x: -15, y: 300, meta: { sourceAnchor: anchor }, props: {} }
  // 6) Sticky notes & anchored card: SHOULD follow vertically, from wherever they sit beside their line.
  const openNote = { id: 'shape:note-open', type: 'math-note', x: 820, y: 275, meta: { sourceAnchor: anchor, anchorCanvasY: 300 }, props: { text: 'Note', collapsed: false } }
  const tagDot = { id: 'shape:note-dot', type: 'math-note', x: 820, y: 306, meta: { sourceAnchor: anchor, anchorCanvasY: 300 }, props: { text: 'Tag', collapsed: true } }
  const card = { id: 'shape:card', type: 'inline-doc', x: 820, y: 200, meta: { sourceAnchor: anchor, anchorCanvasY: 300 }, props: { w: 520, h: 420 } }

  const { editor, shapes } = makeFakeEditor([
    page, marginStroke1, marginStroke2, legacyMargin, onTextPen, legacyHl, mcpHighlight, mcpArrow, openNote, tagDot, card,
  ])
  const doc = { name: 'p', format: 'qmd', pages: [] } as never

  await remapAnnotations(editor as never, doc)

  // Margin clusters move together by deltaY = +120.
  assert.equal(shapes.get(marginStroke1.id).y, 420, 'margin cluster leader moves by +120')
  assert.equal(shapes.get(marginStroke2.id).y, 445, 'margin cluster member retains +25 offset')
  assert.equal(shapes.get(legacyMargin.id).y, 425, 'legacy white-margin cluster moves by +120')

  // On-text ink, highlights (clustered or unclustered), and MCP arrows stay stationary.
  assert.equal(shapes.get(onTextPen.id).y, 300, 'on-text pen stroke must NOT be blindly shifted vertically')
  assert.equal(shapes.get(legacyHl.id).y, 300, 'highlight with legacy clusterId must NEVER move in remapAnnotations')
  assert.equal(shapes.get(mcpHighlight.id).y, 300, 'MCP highlight must not teleport to canvasY - 100')
  assert.equal(shapes.get(mcpArrow.id).y, 300, 'MCP arrow must not teleport to canvasY - 100')

  // Notes & anchored cards move as far as their line did.
  assert.equal(shapes.get(openNote.id).y, 395, 'open math-note keeps its place beside its line')
  assert.equal(shapes.get(tagDot.id).y, 426, 'collapsed math-note tag keeps its place beside its line')
  assert.equal(shapes.get(card.id).y, 320, 'inline-doc card keeps its place beside its line')
})

test('anchorShape clusters margin strokes (including canvas margin beside HTML page), skips clustering on-text ink and highlights', async t => {
  setupDomEnv(t)
  const { htmlIframeElements } = await import('../src/htmlIframeRegistry')
  const { setCurrentDocumentInfo } = await import('../src/svgDocumentLoader')
  const { anchorShape, resetAnchorClusterState } = await import('../src/anchorCluster')
  resetAnchorClusterState()
  t.after(() => resetAnchorClusterState())

  const page = { id: 'shape:md-page', type: 'html-page', x: 0, y: 0, meta: {}, props: { source: 'notes.md', url: '/docs/md/index.html', w: 800, h: 1000 } }
  const render = new JSDOM('<p id="line-10">Top line prose</p><p id="line-40">Lower line prose</p>')
  t.after(() => render.window.close())
  // Text column sits at x = 80..720 inside the 800px page.
  const p1 = render.window.document.getElementById('line-10')!
  const p2 = render.window.document.getElementById('line-40')!
  Object.defineProperty(p1, 'getClientRects', { value: () => [{ left: 80, top: 100, right: 720, bottom: 120, width: 640, height: 20 }] })
  Object.defineProperty(p1, 'getBoundingClientRect', { value: () => ({ left: 80, top: 100, right: 720, bottom: 120, width: 640, height: 20 }) })
  Object.defineProperty(p2, 'getClientRects', { value: () => [{ left: 80, top: 450, right: 720, bottom: 470, width: 640, height: 20 }] })
  Object.defineProperty(p2, 'getBoundingClientRect', { value: () => ({ left: 80, top: 450, right: 720, bottom: 470, width: 640, height: 20 }) })

  ;(globalThis as unknown as { window: { __tldraw_editor__?: unknown } }).window.__tldraw_editor__ = { screenToPage: (pt: { x: number; y: number }) => pt }
  htmlIframeElements.set(page.id, {
    contentDocument: render.window.document,
    clientWidth: 800,
    clientHeight: 1000,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 1000, width: 800, height: 1000 }),
    contentWindow: { location: { href: page.props.url }, scrollX: 0, scrollY: 0 },
  } as unknown as HTMLIFrameElement)
  t.after(() => { htmlIframeElements.delete(page.id) })

  setCurrentDocumentInfo({
    name: 'md',
    format: 'markdown',
    pages: [{ bounds: { x: 0, y: 0, width: 800, height: 1000 }, width: 800, height: 1000 }],
  })
  t.after(() => setCurrentDocumentInfo(null))

  // Internal system geo shapes created at (0, 0) on boot must NEVER start/hijack a margin cluster!
  const hudAnchor = { id: 'shape:fleet-hud-anchor--tester--abc', type: 'geo', x: 0, y: 0, meta: { panOffset: 80 }, props: {} }
  const wmModel = { id: 'shape:wm-project-layer-model', type: 'geo', x: 0, y: 0, meta: { wmLayerModel: { version: 1 } }, props: {} }
  // Two strokes in the right CANVAS margin (x = 850, outside 0..800) within 5s -> share one margin cluster!
  const margin1 = { id: 'shape:m1', type: 'draw', x: 850, y: 110, meta: { createdAt: 1001 }, props: {} }
  const margin2 = { id: 'shape:m2', type: 'draw', x: 870, y: 135, meta: { createdAt: 1002 }, props: {} }
  // Stroke drawn directly ON THE TEXT COLUMN (x = 300 inside 80..720) right after -> must NOT join margin cluster!
  const onText = { id: 'shape:t1', type: 'draw', x: 300, y: 460, meta: { createdAt: 1003 }, props: {} }
  // Highlight drawn right after -> must get NO clusterId and NO pointer-down sourceAnchor!
  const hl = { id: 'shape:hl1', type: 'highlight', x: 300, y: 460, meta: { createdAt: 1004 }, props: {} }

  const { editor, shapes } = makeFakeEditor([page, hudAnchor, wmModel, margin1, margin2, onText, hl])

  await anchorShape(editor as never, hudAnchor as never)
  await anchorShape(editor as never, wmModel as never)
  await anchorShape(editor as never, margin1 as never)
  await anchorShape(editor as never, margin2 as never)
  await anchorShape(editor as never, onText as never)
  await anchorShape(editor as never, hl as never)

  // Internal system geo shapes must remain completely untouched.
  assert.equal(shapes.get(hudAnchor.id).meta.clusterId, undefined, 'fleet-hud-anchor must never start a margin cluster')
  assert.equal(shapes.get(wmModel.id).meta.clusterId, undefined, 'wm-project-layer-model must never start a margin cluster')

  // Canvas-margin strokes anchor to line 10 of notes.md and share one margin cluster.
  assert.equal(shapes.get(margin1.id).meta.sourceAnchor?.line, 10)
  assert.equal(shapes.get(margin1.id).meta.sourceAnchor?.shapeId, page.id)
  assert.equal(shapes.get(margin1.id).meta.clusterScope, 'margin')
  assert.equal(shapes.get(margin1.id).meta.anchorCanvasY, 100, 'anchorCanvasY records resolved block top (100), not stroke y (110)')
  assert.ok(shapes.get(margin1.id).meta.clusterId)
  assert.equal(shapes.get(margin2.id).meta.clusterId, shapes.get(margin1.id).meta.clusterId, 'second margin stroke joins margin cluster')
  assert.equal(shapes.get(margin1.id).meta.createdAt, 1001, 'concurrent metadata preserved')

  // On-text pen stroke gets read-only line 40 for MCP, and NO clusterId.
  assert.equal(shapes.get(onText.id).meta.sourceAnchor?.line, 40)
  assert.equal(shapes.get(onText.id).meta.clusterId, undefined, 'on-text stroke must NOT join margin cluster')
  assert.equal(shapes.get(onText.id).meta.clusterScope, undefined)

  // Highlight gets NO clusterId and NO pointer-down sourceAnchor.
  assert.equal(shapes.get(hl.id).meta.clusterId, undefined)
  assert.equal(shapes.get(hl.id).meta.sourceAnchor, undefined)
})

test('snapHtmlHighlightToText writes valid HtmlSourceLineAnchor with shapeId, exact span columns, and initial anchoredRects', async t => {
  setupDomEnv(t)
  const { htmlIframeElements } = await import('../src/htmlIframeRegistry')
  const { snapHtmlHighlightToText } = await import('../src/htmlSelection')

  const page = { id: 'shape:qmd-snap', type: 'html-page', x: 0, y: 0, meta: {}, props: { source: 'ch.qmd', url: '/docs/book/ch.html', w: 800, h: 1200 } }
  const render = new JSDOM('<p data-source-line="15">Alpha beta gamma delta</p>')
  t.after(() => render.window.close())

  const pEl = render.window.document.querySelector('p')!
  Object.defineProperty(pEl, 'getClientRects', { value: () => [{ left: 80, top: 200, right: 400, bottom: 220, width: 320, height: 20 }] })
  Object.defineProperty(pEl, 'getBoundingClientRect', { value: () => ({ left: 80, top: 200, right: 400, bottom: 220, width: 320, height: 20 }) })

  // Mock character ranges: characters 6..16 ("beta gamma") sit at x = 140..240.
  const origCreateRange = render.window.document.createRange.bind(render.window.document)
  render.window.document.createRange = () => {
    const r = origCreateRange()
    ;(r as never).getClientRects = () => [{ left: 140, top: 200, right: 240, bottom: 220, width: 100, height: 20 }]
    ;(r as never).getBoundingClientRect = () => {
      const s = r.startOffset
      const e = r.endOffset
      const left = 80 + s * 10
      const right = 80 + e * 10
      return { left, top: 200, right, bottom: 220, width: right - left, height: 20 }
    }
    return r
  }

  ;(globalThis as unknown as { window: { __tldraw_editor__?: unknown } }).window.__tldraw_editor__ = { screenToPage: (pt: { x: number; y: number }) => pt }
  htmlIframeElements.set(page.id, {
    contentDocument: render.window.document,
    clientWidth: 800,
    clientHeight: 1200,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200 }),
    contentWindow: { location: { href: page.props.url }, scrollX: 0, scrollY: 0 },
  } as unknown as HTMLIFrameElement)
  t.after(() => { htmlIframeElements.delete(page.id) })

  const hl = { id: 'shape:hl-snap', type: 'highlight', x: 140, y: 202, meta: { createdAt: 999 }, props: { w: 100, h: 16 } }
  const bounds = new Map([
    [page.id, { x: 0, y: 0, w: 800, h: 1200, minX: 0, minY: 0, maxX: 800, maxY: 1200 }],
    [hl.id, { x: 140, y: 202, w: 100, h: 16, minX: 140, minY: 202, maxX: 240, maxY: 218 }],
  ])
  const { editor, shapes } = makeFakeEditor([page, hl], bounds)

  const snapped = snapHtmlHighlightToText(editor as never, hl.id as never)
  assert.equal(snapped, true)
  const meta = shapes.get(hl.id).meta
  assert.equal(meta.sourceAnchor?.anchored, true)
  assert.equal(meta.sourceAnchor?.shapeId, page.id, 'HTML highlight sourceAnchor MUST carry shapeId')
  assert.equal(meta.sourceAnchor?.page, 0)
  assert.equal(meta.sourceAnchor?.line, 15)
  assert.equal(meta.clusterId, undefined)
  assert.equal(meta.sourceDetached, false)
  assert.ok(Array.isArray(meta.anchoredRects) && meta.anchoredRects.length === 1)
})

test('remapHighlights tracks HTML/Quarto highlight across half-line reflow & wrap, preserves untouched stroke, and marks deleted text detached', async t => {
  setupDomEnv(t)
  const { htmlIframeElements } = await import('../src/htmlIframeRegistry')
  const { remapHighlights } = await import('../src/highlightRemap')

  const page = { id: 'shape:qmd-page', type: 'html-page', x: 0, y: 0, meta: {}, props: { source: 'ch.qmd', url: '/docs/book/ch.html', w: 800, h: 1200 } }
  const render = new JSDOM('<p data-source-line="10">We prove the exact target phrase directly here.</p>')
  t.after(() => render.window.close())

  let rangeRects = [{ left: 140, top: 200, right: 310, bottom: 220, width: 170, height: 20 }]
  const origCreateRange = render.window.document.createRange.bind(render.window.document)
  render.window.document.createRange = () => {
    const r = origCreateRange()
    ;(r as never).getClientRects = () => rangeRects
    return r
  }
  const pEl = render.window.document.querySelector('p')!
  Object.defineProperty(pEl, 'getClientRects', { value: () => [{ left: 40, top: 200, right: 640, bottom: 220, width: 600, height: 20 }] })
  Object.defineProperty(pEl, 'getBoundingClientRect', { value: () => ({ left: 40, top: 200, right: 640, bottom: 220, width: 600, height: 20 }) })

  ;(globalThis as unknown as { window: { __tldraw_editor__?: unknown } }).window.__tldraw_editor__ = { screenToPage: (pt: { x: number; y: number }) => pt }
  htmlIframeElements.set(page.id, {
    contentDocument: render.window.document,
    clientWidth: 800,
    clientHeight: 1200,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200 }),
    contentWindow: { location: { href: page.props.url }, scrollX: 0, scrollY: 0 },
  } as unknown as HTMLIFrameElement)
  t.after(() => { htmlIframeElements.delete(page.id) })

  const handDrawnSegments = [{ type: 'free', path: b64Vecs.encodePoints([{ x: 0, y: 2, z: 0.5 }, { x: 85, y: -1, z: 0.5 }, { x: 170, y: 1, z: 0.5 }]) }]
  const hl = {
    id: 'shape:hl-qmd',
    type: 'highlight',
    x: 140,
    y: 210,
    props: { segments: handDrawnSegments, color: 'yellow', size: 'm', isComplete: true, isPen: false, scale: 1, scaleX: 1, scaleY: 1 },
    meta: {
      highlightText: 'exact target phrase',
      highlightedText: 'exact target phrase',
      htmlPageShapeId: page.id,
      sourceAnchor: { anchored: true, file: 'ch.qmd', line: 10, page: 0, shapeId: page.id },
      sourceLines: [{ anchored: true, file: 'ch.qmd', line: 10, content: 'We prove the exact target phrase directly here.', highlighted: true, hlStart: 13, hlEnd: 32 }],
      anchoredRects: [{ x: 140, y: 200, w: 170, h: 20 }],
    },
  }

  const { editor, shapes } = makeFakeEditor([page, hl])
  const doc = { name: 'book', format: 'qmd', pages: [] } as never

  // 1) Unchanged rebuild: hand-drawn stroke stays untouched!
  const r0 = await remapHighlights(editor as never, doc)
  assert.equal(r0.unchanged, 1)
  assert.equal(r0.remapped, 0)
  assert.deepEqual(shapes.get(hl.id).props.segments, handDrawnSegments, 'hand-drawn stroke preserved when text did not move')

  // 2) Half-line edit at start of paragraph + lines inserted above: phrase shifts right and wraps onto TWO lines!
  pEl.setAttribute('data-source-line', '14')
  pEl.textContent = 'After adding half a line of new introductory words, we prove the exact target phrase directly here.'
  rangeRects = [
    { left: 520, top: 260, right: 640, bottom: 280, width: 120, height: 20 },
    { left: 40, top: 284, right: 110, bottom: 304, width: 70, height: 20 },
  ]

  const r1 = await remapHighlights(editor as never, doc)
  assert.equal(r1.remapped, 1)
  const updated = shapes.get(hl.id)
  assert.equal(updated.props.segments.length, 2, 'wrapped highlight re-projects into 2 segments across the line break')
  assert.equal(updated.x, 40, 'origin X aligns to leftmost wrapped segment')
  assert.equal(updated.y, 270, 'origin Y aligns to first wrapped line centerline')
  const seg0 = b64Vecs.decodePoints(updated.props.segments[0].path)
  const seg1 = b64Vecs.decodePoints(updated.props.segments[1].path)
  assert.ok(Math.abs((updated.x + seg0[0].x) - 520) < 1 && Math.abs((updated.x + seg0[1].x) - 640) < 1, 'line 1 segment covers end of first line (520..640)')
  assert.ok(Math.abs((updated.x + seg1[0].x) - 40) < 1 && Math.abs((updated.x + seg1[1].x) - 110) < 1, 'line 2 segment covers start of second line (40..110)')
  assert.ok(Math.abs((updated.y + seg1[0].y) - 294) < 1, 'line 2 centerline sits at y=294')
  assert.equal(updated.meta.sourceLines[0].line, 14, 'sourceLines updated to new source line')
  assert.equal(updated.meta.sourceAnchor.line, 14, 'sourceAnchor updated to new source line')
  assert.equal(updated.meta.sourceAnchor.shapeId, page.id, 'sourceAnchor preserves shapeId')
  assert.equal(updated.meta.sourceDetached, false)

  // 3) Idempotent when re-run with no further reflow.
  const r2 = await remapHighlights(editor as never, doc)
  assert.equal(r2.unchanged, 1)
  assert.equal(r2.remapped, 0)

  // 4) Deleted highlighted text: stroke stays stationary and marks sourceDetached = true.
  const preDeleteX = updated.x
  const preDeleteY = updated.y
  pEl.textContent = 'Completely rewritten paragraph with different words.'
  const r3 = await remapHighlights(editor as never, doc)
  assert.equal(r3.detached, 1)
  assert.equal(shapes.get(hl.id).x, preDeleteX, 'detached highlight does not move')
  assert.equal(shapes.get(hl.id).y, preDeleteY, 'detached highlight does not move')
  assert.equal(shapes.get(hl.id).meta.sourceDetached, true)
})

test('marks follow the text of notes on the canvas, but stay put on a card pinned to one build', async t => {
  setupDomEnv(t)
  const { htmlIframeElements } = await import('../src/htmlIframeRegistry')
  const { setCurrentDocumentInfo } = await import('../src/svgDocumentLoader')
  const { anchorShape, resetAnchorClusterState } = await import('../src/anchorCluster')
  const { remapHighlights } = await import('../src/highlightRemap')
  t.after(() => { resetAnchorClusterState(); setCurrentDocumentInfo(null) })
  const doc = { name: 'notes', format: 'markdown', pages: [{ bounds: { x: 0, y: 0, width: 800, height: 1000 }, width: 800, height: 1000 }] }
  setCurrentDocumentInfo(doc as never)
  const box = (left: number, right: number) => ({ left, top: 200, right, bottom: 220, width: right - left, height: 20 })

  for (const [version, url] of [[null, '/docs/notes/main.html'], ['abcdef1', '/docs/notes/history/shadow-abcdef1/quarto/main.html']] as const) {
    resetAnchorClusterState()
    const page = { id: `shape:copy-${version}`, type: 'html-page', x: 9000, y: 3000, meta: { spatialWorldDocument: true }, props: { source: 'main.md', url, w: 800, h: 1000 } }
    const render = new JSDOM('<p id="line-7">There is a cracked blue bucket here.</p>')
    const line = render.window.document.getElementById('line-7')!
    Object.assign(line, { getClientRects: () => [box(80, 720)], getBoundingClientRect: () => box(80, 720) })
    const createRange = render.window.document.createRange.bind(render.window.document)
    render.window.document.createRange = () => Object.assign(createRange(), { getClientRects: () => [box(190, 340)] }) as never
    Object.assign((globalThis as any).window, { __tldraw_editor__: { screenToPage: (point: { x: number; y: number }) => point } })
    htmlIframeElements.set(page.id, {
      contentDocument: render.window.document, clientWidth: 800, clientHeight: 1000,
      getBoundingClientRect: () => ({ left: 9000, top: 3000, right: 9800, bottom: 4000, width: 800, height: 1000 }),
      contentWindow: { location: { href: url }, scrollX: 0, scrollY: 0 },
    } as unknown as HTMLIFrameElement)
    t.after(() => { htmlIframeElements.delete(page.id); render.window.close() })

    const highlight = {
      id: 'shape:hl', type: 'highlight', x: 9100, y: 3110,
      props: { segments: [{ type: 'free', path: b64Vecs.encodePoints([{ x: 0, y: 0, z: 0.5 }, { x: 150, y: 0, z: 0.5 }]) }], scaleX: 1, scaleY: 1 },
      meta: {
        onEmbedded: { project: 'notes', version, pageShapeId: page.id }, highlightText: 'cracked blue bucket', htmlPageShapeId: page.id,
        sourceAnchor: { anchored: true, file: 'main.md', line: 5, page: 0, shapeId: page.id }, anchoredRects: [{ x: 9100, y: 3100, w: 150, h: 20 }],
        sourceLines: [{ anchored: true, file: 'main.md', line: 5, content: 'There is a cracked blue bucket here.', highlighted: true, hlStart: 11, hlEnd: 30 }],
      },
    }
    const inside = { id: 'shape:inside', type: 'draw', x: 9020, y: 3210, meta: {}, props: {} }
    const beside = { id: 'shape:beside', type: 'draw', x: 9850, y: 3215, meta: {}, props: {} }
    const { editor, shapes } = makeFakeEditor([page, highlight, inside, beside])

    await remapHighlights(editor as never, doc as never)
    assert.equal(shapes.get('shape:hl').x, version ? 9100 : 9190)
    await anchorShape(editor as never, inside as never)
    const { onEmbedded, clusterScope, sourceAnchor } = shapes.get('shape:inside').meta
    assert.equal(onEmbedded.version, version)
    assert.deepEqual([clusterScope, sourceAnchor?.line], version ? [undefined, undefined] : ['margin', 7])
    if (version) continue
    await anchorShape(editor as never, beside as never)
    assert.equal(shapes.get('shape:beside').meta.clusterId, shapes.get('shape:inside').meta.clusterId, 'both margins of a copy belong to it, wherever it is on the canvas')
  }
})

test('remapHighlights puts paper highlights on their letters, whatever the server estimates, and says which it could check', async t => {
  setupDomEnv(t)
  const { remapHighlights } = await import('../src/highlightRemap')
  const doc = {
    name: 'paper',
    format: 'svg',
    pages: [0, 1].map(i => ({ shapeId: `shape:paper-page-${i}`, bounds: { x: 0, y: i * 800, width: 612, height: 792 }, width: 612, height: 792 })),
  } as never
  /** A page as dvisvgm writes one, its words 40 apart and its lines 12. */
  const page = (...lines: string[]) => `<svg xmlns='http://www.w3.org/2000/svg' viewBox='-72 -72 612 792'><style>text.f8 {font-family:cmr10;font-size:10px}</style><text class='f8' x='0' y='100'>${lines.map((line, i) =>
    line.split(' ').map((word, j) => `<tspan x='${j * 40}'${j ? '' : ` y='${100 + i * 12}'`}>${word}</tspan>`).join('')).join('')}</text></svg>`
  // Where `words` words from place `from` on line `line` are, on the canvas.
  const at = (from: number, line: number, w: number, on = 0) => ({ x: 72 + from * 40, y: on * 800 + 72 + 100 + line * 12 - 8.5, w, h: 11.5 })
  const highlight = (id: string, text: string, rect: { x: number; y: number; w: number; h: number }, more: object = {}) => ({
    id: `shape:${id}`, type: 'highlight', x: rect.x, y: rect.y + rect.h / 2,
    props: { segments: [{ type: 'free', path: b64Vecs.encodePoints([{ x: 0, y: 0, z: 0.5 }, { x: rect.w, y: 0, z: 0.5 }]) }], color: 'yellow', size: 'm', isComplete: true, isPen: false, scale: 1, scaleX: 1, scaleY: 1 },
    meta: {
      highlightText: text, highlightedText: text, pageShapeId: 'shape:paper-page-0', anchoredRects: [rect],
      sourceLines: [{ anchored: true, file: 'main.tex', line: 42, content: `It is ${text} here.`, highlighted: true, hlStart: 6, hlEnd: 6 + text.length }], ...more,
    },
  })
  const { editor, shapes } = makeFakeEditor([
    highlight('stays', 'gate', at(2, 0, 20)),
    highlight('wraps', 'cracked bucket', at(3, 0, 70)),
    highlight('gone', 'removed claim', at(0, 1, 70)),
    highlight('garbled', 'ladder', at(1, 3, 30)),
    highlight('elsewhere', 'harvest', at(0, 5, 35)),
    highlight('skipped', 'gate', at(2, 0, 20)),
  ])
  const nonsense = [{ page: 1, line: 45, xStart: 400, xEnd: 460, y: 200, h: 10 }]
  const answer = (highlights: { id: string; spanText: string }[]) => highlights.map(({ id, spanText }) => ['shape:gone', 'shape:garbled'].includes(id)
    ? { id, status: 'detached' }
    : { id, status: 'resolved', file: 'main.tex', startLine: 45, endLine: 45, page: 1, pdfSpans: nonsense, sourceLines: [{ anchored: true, file: 'main.tex', line: 45, content: `It is ${spanText} here.`, highlighted: true, hlStart: 6, hlEnd: 6 + spanText.length }] })
  // The server refuses the whole request for one path outside the project.
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const { highlights } = JSON.parse(String(init?.body))
    return highlights.some((item: { file: string }) => item.file.startsWith('/')) ? { ok: false, status: 500 } : { ok: true, json: async () => ({ results: answer(highlights) }) }
  }) as unknown as typeof fetch
  shapes.get('shape:gone').meta.sourceLines[0].file = '/srv/projects/its-old-name/source/main.tex'
  let secondPage: string | null = null
  const options = {
    fetchImpl, serverBase: 'https://example.test',
    only: new Set(['stays', 'wraps', 'gone', 'garbled', 'elsewhere'].map(id => `shape:${id}`)),
    readPage: async (index: number) => index === 0 ? page('By the gate a', 'cracked cup', 'and then cracked', 'bucket ladder') : secondPage,
    measure: async (_page: unknown, letters: { run: { x: number }; at: number }[]) => letters.map(({ run, at }) => [run.x + at * 5, run.x + at * 5 + 5] as [number, number]),
  }

  const first = await remapHighlights(editor as never, doc, options)
  assert.deepEqual([first.total, first.remapped, first.unchanged, first.detached], [5, 1, 2, 0])
  assert.deepEqual(first.placed.sort(), ['shape:garbled', 'shape:stays', 'shape:wraps'], 'a page that could not be read could hold the others')
  assert.equal(shapes.get('shape:stays').x, at(2, 0, 20).x)
  assert.equal(shapes.get('shape:stays').meta.sourceAnchor.line, 45)
  const wrapped = shapes.get('shape:wraps')
  assert.deepEqual(wrapped.meta.anchoredRects, [at(2, 2, 35), at(0, 3, 30)], 'on its letters, over two lines')
  assert.equal(wrapped.props.segments.length, 2)
  assert.equal(wrapped.meta.letters[0].ink, 'crackedbucket')
  assert.equal(shapes.get('shape:garbled').meta.sourceDetached, false, 'its words are right there, though the source match failed')
  assert.equal(shapes.get('shape:skipped').meta.letters, undefined)

  secondPage = page('so the harvest is in')
  const second = await remapHighlights(editor as never, doc, options)
  assert.deepEqual([second.remapped, second.unchanged, second.detached], [1, 3, 1])
  assert.equal(second.placed.length, 5)
  assert.deepEqual(shapes.get('shape:elsewhere').meta.anchoredRects, [at(2, 0, 35, 1)])
  assert.equal(shapes.get('shape:elsewhere').meta.pageShapeId, 'shape:paper-page-1')
  const gone = shapes.get('shape:gone')
  assert.deepEqual([gone.x, gone.meta.sourceDetached], [at(0, 1, 70).x, true])

  const failed = await remapHighlights(editor as never, doc, { ...options, fetchImpl: (async () => ({ ok: false, status: 503 })) as unknown as typeof fetch })
  assert.deepEqual(failed.placed, [])
})

test('a pen line under words on a paper goes with them and keeps its shape; other pen marks stay', async t => {
  setupDomEnv(t)
  const { remapHighlights } = await import('../src/highlightRemap')
  const doc = { name: 'paper', format: 'svg', pages: [{ shapeId: 'shape:paper-page-0', bounds: { x: 0, y: 0, width: 612, height: 792 }, width: 612, height: 792 }] } as never
  const page = (...lines: string[]) => `<svg xmlns='http://www.w3.org/2000/svg' viewBox='-72 -72 612 792'><style>text.f8 {font-family:cmr10;font-size:10px}</style><text class='f8' x='0' y='100'>${lines.map((line, i) =>
    line.split(' ').map((word, j) => `<tspan x='${j * 40}'${j ? '' : ` y='${100 + i * 12}'`}>${word}</tspan>`).join('')).join('')}</text></svg>`
  const at = (from: number, line: number, w: number) => ({ x: 72 + from * 40, y: 72 + 100 + line * 12 - 8.5, w, h: 11.5 })
  const wavy = (w: number) => [{ type: 'free', path: b64Vecs.encodePoints(Array.from({ length: 9 }, (_, i) => ({ x: w * i / 8, y: i % 2, z: 0.5 }))) }]
  const pen = (id: string, ink: string, rect: { x: number; y: number; w: number; h: number }, move = 0) => ({
    id: `shape:${id}`, type: 'draw', parentId: 'page:page', x: rect.x + move, y: rect.y + 10 + move, rotation: 0,
    props: { segments: wavy(rect.w), color: 'red', size: 's', isComplete: true, isPen: true, scaleX: 1, scaleY: 1 },
    meta: { highlightText: ink, pageShapeId: 'shape:paper-page-0', anchoredRects: [rect], letters: [{ before: 'Bythe', ink, after: '' }], sourceLines: [{ anchored: true, file: 'main.tex', line: 4, content: `the ${ink}`, highlighted: true, hlStart: 4, hlEnd: 4 + ink.length }] },
  })
  const plain = { ...pen('plain', 'gate', at(6, 1, 20)), meta: { sourceAnchor: { anchored: true, file: 'main.tex', line: 4 } } }
  const { editor, shapes } = makeFakeEditor([
    pen('moves', 'gate', at(2, 0, 20)), pen('wraps', 'crackedbucket', at(3, 0, 70)), pen('dragged', 'ladder', at(1, 0, 30), 60), pen('gone', 'removedclaim', at(0, 1, 60)), plain,
    pen('boxed', 'One', at(0, 5, 100)), { ...plain, id: 'shape:side', x: at(0, 5, 100).x + 98, y: at(0, 5, 100).y - 20, props: { ...plain.props, segments: [{ type: 'free', path: b64Vecs.encodePoints([{ x: 0, y: 0, z: 0.5 }, { x: 0, y: 33, z: 0.5 }]) }] } },
  ])
  const boundsOf = editor.getShapePageBounds
  Object.assign(editor, { getCurrentPageId: () => 'page:page', getShapePageBounds: (id: string) => id === 'shape:side' ? { ...boundsOf(id), maxX: shapes.get(id).x, maxY: shapes.get(id).y + 33 } : boundsOf(id), getShapePageTransform: (id: string) => ({ applyToPoint: ({ x, y }: { x: number; y: number }) => ({ x: x + shapes.get(id).x, y: y + shapes.get(id).y }) }) })
  const was = structuredClone(Object.fromEntries(shapes))
  const result = await remapHighlights(editor as never, doc, {
    serverBase: 'https://example.test',
    fetchImpl: (async (_url: string, init: RequestInit) => ({ ok: true, json: async () => ({ results: JSON.parse(String(init.body)).highlights.map(({ id }: { id: string }) => id === 'shape:gone'
      ? { id, status: 'detached' } : { id, status: 'resolved', file: 'main.tex', startLine: 5, endLine: 5, page: 1, pdfSpans: [], sourceLines: was[id].meta.sourceLines }) }) })) as unknown as typeof fetch,
    readPage: async () => page('One more line', 'By the ladder', 'by the gate a cracked', 'bucket'),
    measure: async (_page: unknown, letters: { run: { x: number }; at: number }[]) => letters.map(({ run, at }) => [run.x + at * 5, run.x + at * 5 + 5] as [number, number]),
  })
  assert.deepEqual([result.total, result.remapped], [5, 2])
  const moved = shapes.get('shape:moves')
  assert.deepEqual([moved.x, moved.y - was['shape:moves'].y, moved.props.segments], [at(2, 2, 20).x, 24, was['shape:moves'].props.segments], 'the same ink, two lines down')
  const wrapped = shapes.get('shape:wraps')
  assert.deepEqual(wrapped.meta.anchoredRects, [at(4, 2, 35), at(0, 3, 30)])
  assert.deepEqual([wrapped.props.segments.length, wrapped.x, wrapped.props.color], [2, 72, 'red'])
  assert.equal(shapes.get('shape:dragged').x, was['shape:dragged'].x, 'one a reader put somewhere else stays there')
  assert.equal(shapes.get('shape:gone').y, was['shape:gone'].y)
  assert.equal(shapes.get('shape:boxed').y, was['shape:boxed'].y, 'the bottom of a box stays with the box')
  assert.deepEqual(shapes.get('shape:plain'), was['shape:plain'])
})

test('a highlight whose words are not found is not counted as placed, and is looked for again', async t => {
  setupDomEnv(t)
  const { remapHighlights } = await import('../src/highlightRemap')
  const doc = { name: 'paper', format: 'svg', pages: [{ shapeId: 'shape:paper-page-0', bounds: { x: 0, y: 0, width: 612, height: 792 }, width: 612, height: 792 }] } as never
  // Drawn over "sparsity", but matched to "relies on" in the source.
  const mark = {
    id: 'shape:conflicting', type: 'highlight', x: 300, y: 300, props: { segments: [{ type: 'free', path: b64Vecs.encodePoints([{ x: 0, y: 0, z: 0.5 }, { x: 40, y: 0, z: 0.5 }]) }] },
    meta: {
      highlightText: 'sparsity', highlightedText: 'relies on', highlightLines: ['sparsity'], pageShapeId: 'shape:paper-page-0', anchoredRects: [{ x: 300, y: 294, w: 40, h: 11.5 }], sourceDetached: false,
      sourceLines: [{ anchored: true, file: 'main.tex', line: 42, content: 'Our proof relies on a few bounds.', highlighted: true, hlStart: 10, hlEnd: 19 }],
    },
  }
  const { editor, shapes } = makeFakeEditor([mark])
  const before = structuredClone(shapes.get(mark.id))
  const words = (text: string) => `<svg xmlns='http://www.w3.org/2000/svg' viewBox='-72 -72 612 792'><style>text.f8 {font-size:10px}</style><text class='f8' x='0' y='100'>${text}</text></svg>`
  let page = words('Our proof relies on a few bounds.')
  const options = {
    serverBase: 'https://example.test', readPage: async () => page,
    fetchImpl: (async () => ({ ok: true, json: async () => ({ results: [{ id: mark.id, status: 'resolved', file: 'main.tex', startLine: 42, endLine: 42, page: 1, pdfSpans: [], sourceLines: mark.meta.sourceLines }] }) })) as unknown as typeof fetch,
    measure: async (_page: unknown, letters: { run: { x: number }; at: number }[]) => letters.map(({ run, at }) => [run.x + at * 5, run.x + at * 5 + 5] as [number, number]),
  }
  assert.deepEqual((await remapHighlights(editor as never, doc, options)).placed, [])
  assert.deepEqual(shapes.get(mark.id), before, 'it is left as it was')
  page = words('Our proof uses sparsity and a few bounds.')
  assert.deepEqual((await remapHighlights(editor as never, doc, options)).placed, [mark.id], 'the word it was drawn over is back')
})

test('createSvgDocumentLayout preserves 72pt dvisvgm viewBoxOffset for LaTeX with pageSizes, and 0 for PDF', async () => {
  const { createSvgDocumentLayout } = await import('../src/loaders/svgLoader')
  const texDoc = createSvgDocumentLayout('tex-geom', '/docs/tex-geom/', [{
    name: 'main',
    title: 'main',
    pages: 1,
    basePath: '/docs/tex-geom/',
    pageSizes: [{ width: 612, height: 792 }],
  }])
  assert.equal(texDoc.pages[0].pdfWidth, 612)
  assert.equal(texDoc.pages[0].pdfHeight, 792)
  assert.equal(texDoc.pages[0].viewBoxOffset, undefined, 'LaTeX page with pageSizes keeps default 72pt dvisvgm offset')

  const pdfDoc = createSvgDocumentLayout('pdf-a4', '/docs/pdf-a4/', [{
    name: 'doc',
    title: 'doc',
    pages: 1,
    basePath: '/docs/pdf-a4/',
    pageSizes: [{ width: 595.276, height: 841.89 }],
    viewBoxOffset: 0,
  }])
  assert.equal(pdfDoc.pages[0].pdfWidth, 595.276)
  assert.equal(pdfDoc.pages[0].viewBoxOffset, 0, 'PDF page keeps 0pt pdftocairo offset')
})

test('remapHighlights keeps saved second repeated span across layout-only reflow and detaches when deleted while first survives', async t => {
  setupDomEnv(t)
  const { htmlIframeElements } = await import('../src/htmlIframeRegistry')
  const { remapHighlights } = await import('../src/highlightRemap')

  const original = 'The first estimate is noisy, and the second estimate is biased.'
  assert.equal(original.slice(10, 18), 'estimate')
  assert.equal(original.slice(44, 52), 'estimate')

  const page = { id: 'shape:qmd-repeat', type: 'html-page', x: 0, y: 0, meta: {}, props: { source: 'notes.md', url: '/docs/notes/index.html', w: 800, h: 1200 } }
  const render = new JSDOM(`<p id="line-7">${original}</p>`)
  t.after(() => render.window.close())

  // Simulate per-character Range rects so [10, 18) sits at x=100..180 and
  // [44, 52) wraps to a second visual line at (x=140..220, y=244..264).
  let wrappedSecondRects = [{ left: 440, top: 200, right: 520, bottom: 220, width: 80, height: 20 }]
  let firstRects = [{ left: 100, top: 200, right: 180, bottom: 220, width: 80, height: 20 }]
  const origCreateRange = render.window.document.createRange.bind(render.window.document)
  render.window.document.createRange = () => {
    const r = origCreateRange()
    ;(r as never).getClientRects = () => {
      if (r.startOffset === 10 && r.endOffset === 18) return firstRects
      if (r.startOffset === 44 && r.endOffset === 52) return wrappedSecondRects
      return [{ left: r.startOffset * 10, top: 244, right: r.endOffset * 10, bottom: 264, width: (r.endOffset - r.startOffset) * 10, height: 20 }]
    }
    return r
  }
  const pEl = render.window.document.querySelector('p')!
  Object.defineProperty(pEl, 'getClientRects', { value: () => [{ left: 40, top: 200, right: 640, bottom: 220, width: 600, height: 20 }] })
  Object.defineProperty(pEl, 'getBoundingClientRect', { value: () => ({ left: 40, top: 200, right: 640, bottom: 220, width: 600, height: 20 }) })

  ;(globalThis as unknown as { window: { __tldraw_editor__?: unknown } }).window.__tldraw_editor__ = { screenToPage: (pt: { x: number; y: number }) => pt }
  htmlIframeElements.set(page.id, {
    contentDocument: render.window.document,
    clientWidth: 800,
    clientHeight: 1200,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200 }),
    contentWindow: { location: { href: page.props.url }, scrollX: 0, scrollY: 0 },
  } as unknown as HTMLIFrameElement)
  t.after(() => { htmlIframeElements.delete(page.id) })

  const hl = {
    id: 'shape:hl-second-est',
    type: 'highlight',
    x: 440,
    y: 210,
    props: { segments: [{ type: 'free', path: 'ORIGINAL' }], scaleX: 1, scaleY: 1 },
    meta: {
      highlightedText: 'estimate',
      htmlPageShapeId: page.id,
      sourceAnchor: { anchored: true, file: 'notes.md', line: 7, page: 0, shapeId: page.id },
      sourceLines: [{ anchored: true, file: 'notes.md', line: 7, content: original, highlighted: true, hlStart: 44, hlEnd: 52 }],
      anchoredRects: [{ x: 440, y: 200, w: 80, h: 20 }],
      sourceDetached: false,
    },
  }
  const { editor, shapes } = makeFakeEditor([page, hl])
  const doc = { name: 'notes', format: 'markdown' as const, pages: [] }

  // Case 1: layout-only reflow with new wrapping on the exact unchanged paragraph ->
  // must stay on the saved SECOND occurrence [44, 52), NEVER jump to [10, 18).
  wrappedSecondRects = [{ left: 140, top: 244, right: 220, bottom: 264, width: 80, height: 20 }]
  const r1 = await remapHighlights(editor as never, doc as never)
  assert.equal(r1.remapped, 1)
  assert.equal(r1.detached, 0)
  const afterWrap = shapes.get(hl.id)
  assert.equal(afterWrap.x, 140, 'remapped X matches wrapped SECOND estimate, not first at 100')
  assert.equal(afterWrap.y, 254, 'remapped Y matches wrapped SECOND estimate baseline')
  assert.equal(afterWrap.meta.sourceLines[0].hlStart, 44, 'preserves second occurrence start offset [44, 52)')
  assert.equal(afterWrap.meta.sourceLines[0].hlEnd, 52)
  assert.equal(afterWrap.meta.sourceLines[0].ambiguous, undefined, 'positively pinned occurrence is not marked ambiguous')
  assert.equal(afterWrap.meta.sourceDetached, false)

  // Changed paragraph with positive disambiguating context (prefix inserted before paragraph):
  // still resolves to the second estimate (now shifted right by 20 chars).
  pEl.textContent = `In our simulation, ${original}`
  const r1b = await remapHighlights(editor as never, doc as never)
  assert.equal(r1b.remapped, 1)
  const afterInsert = shapes.get(hl.id)
  assert.equal(afterInsert.meta.sourceLines[0].hlStart, 19 + 44, 'tracks second occurrence via positive context after edit')
  assert.equal(afterInsert.meta.sourceLines[0].hlEnd, 19 + 52)
  assert.equal(afterInsert.meta.sourceDetached, false)

  // Case 2a: delete the selected second occurrence while the first survives (clause deleted) ->
  // highlight MUST stay stationary and mark sourceDetached = true instead of jumping to first!
  const beforeDeleteX = afterInsert.x
  const beforeDeleteY = afterInsert.y
  const beforeDeleteSegs = afterInsert.props.segments
  pEl.textContent = 'In our simulation, The first estimate is noisy.'
  const r2a = await remapHighlights(editor as never, doc as never)
  assert.equal(r2a.detached, 1)
  assert.equal(r2a.remapped, 0)
  const detachedA = shapes.get(hl.id)
  assert.equal(detachedA.x, beforeDeleteX, 'detached highlight stays stationary X (does not jump to first estimate)')
  assert.equal(detachedA.y, beforeDeleteY, 'detached highlight stays stationary Y')
  assert.deepEqual(detachedA.props.segments, beforeDeleteSegs, 'detached highlight preserves stroke geometry')
  assert.equal(detachedA.meta.sourceDetached, true)

  // Case 2b: replace the second occurrence word while keeping the rest of the paragraph ->
  // still stays stationary and detached rather than jumping to the surviving first occurrence!
  pEl.textContent = 'In our simulation, The first estimate is noisy, and the second estimator is biased.'
  const r2b = await remapHighlights(editor as never, doc as never)
  assert.equal(r2b.detached, 1)
  assert.equal(r2b.remapped, 0)
  assert.equal(shapes.get(hl.id).x, beforeDeleteX)
  assert.equal(shapes.get(hl.id).meta.sourceDetached, true)

  // Case 2c: changed text with ambiguous occurrences and NO positive context -> detaches!
  pEl.textContent = 'Alpha estimate beta, gamma estimate delta.'
  const r2c = await remapHighlights(editor as never, doc as never)
  assert.equal(r2c.detached, 1)
  assert.equal(r2c.remapped, 0)
  assert.equal(shapes.get(hl.id).x, beforeDeleteX)
  assert.equal(shapes.get(hl.id).meta.sourceDetached, true)
})

/** A rendered page whose blocks are 100 high, in order, and an editor holding it. */
async function pageOfBlocks(t: test.TestContext, blocks: Array<[line: number, text: string]>, marks: any[]) {
  setupDomEnv(t)
  const { htmlIframeElements } = await import('../src/htmlIframeRegistry')
  const { remapAnnotations } = await import('../src/editorSetup')
  const { setShownBuild } = await import('../src/annotationSourceAnchor')
  const page = { id: 'shape:notes-page', type: 'html-page', x: 0, y: 0, meta: {}, props: { source: 'notes.md', url: '/docs/p/notes.html', w: 800, h: 1200 } }
  ;(globalThis as unknown as { window: { __tldraw_editor__?: unknown } }).window.__tldraw_editor__ = { screenToPage: (point: { x: number; y: number }) => point }
  const show = (blocks: Array<[number, string]>) => {
    const render = new JSDOM(blocks.map(([line, text]) => `<p data-source-line="${line}">${text}</p>`).join(''))
    t.after(() => render.window.close())
    render.window.document.querySelectorAll('p').forEach((p, i) => {
      const box = { left: 80, top: i * 100, right: 720, bottom: i * 100 + 20, width: 640, height: 20 }
      Object.assign(p, { getClientRects: () => [box], getBoundingClientRect: () => box })
    })
    htmlIframeElements.set(page.id, {
      contentDocument: render.window.document, clientWidth: 800, clientHeight: 1200,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200 }),
      contentWindow: { location: { href: page.props.url }, scrollX: 0, scrollY: 0 },
    } as unknown as HTMLIFrameElement)
  }
  show(blocks)
  t.after(() => { htmlIframeElements.delete(page.id) })
  const { editor, shapes } = makeFakeEditor([page, ...marks])
  let writes = 0
  const apply = editor.updateShapes
  editor.updateShapes = updates => { writes += updates.length; apply(updates) }
  setShownBuild(editor as never, 'bbbbbbbb')
  const doc = { name: 'p', format: 'markdown', pages: [] } as never
  return { editor, shapes, show, writes: () => writes, open: () => remapAnnotations(editor as never, doc, undefined, { pageShapeId: page.id }), rebuild: () => remapAnnotations(editor as never, doc) }
}
const note = (id: string, y: number, meta: object) => ({ id: `shape:${id}`, type: 'math-note', x: 820, y, meta, props: { text: id } })
const at = (line: number, content?: string) => ({ anchored: true, shapeId: 'shape:notes-page', file: 'notes.md', line, page: 0, ...(content ? { content } : {}) })

test('on opening a rebuilt page, a mark goes with its words, once', async t => {
  // "The bucket" was line 3, at 100. A paragraph above it has taken that number.
  const drawn = note('dragged', 140, { sourceAnchor: at(3, 'The bucket'), anchorCanvasY: 100, anchorBuild: 'aaaaaaa' })
  const already = note('placed', 175, { sourceAnchor: at(5, 'The bucket'), anchorCanvasY: 200, anchorBuild: 'bbbbbbb' })
  const { shapes, open, writes } = await pageOfBlocks(t, [[1, 'First'], [3, 'Something new'], [5, 'The bucket']], [drawn, already])
  assert.deepEqual(await open(), { failed: 0, total: 1 })
  const moved = shapes.get(drawn.id)
  assert.equal(moved.y, 240, 'it kept its place, 40 below the line')
  assert.deepEqual([moved.meta.anchorCanvasY, moved.meta.anchorBuild, moved.meta.sourceAnchor.line], [200, 'bbbbbbb', 5])
  assert.equal(shapes.get(already.id).y, 175, 'another window had placed this one')
  assert.equal(writes(), 1)
  assert.deepEqual(await open(), { failed: 0, total: 0 }, 'nothing to do the next time')
  assert.equal(writes(), 1)
})

test('a mark from before marks recorded their line stays put, then follows', async t => {
  const old = note('old', 700, { sourceAnchor: at(3) })
  const { shapes, open, show, rebuild } = await pageOfBlocks(t, [[1, 'First'], [3, 'The bucket']], [old])
  await open()
  assert.equal(shapes.get(old.id).y, 700)
  assert.equal(shapes.get(old.id).meta.anchorCanvasY, 100)
  show([[1, 'First'], [3, 'Something new'], [5, 'The bucket']])
  assert.deepEqual(await rebuild(), { failed: 0, total: 1 })
  assert.equal(shapes.get(old.id).y, 800, 'by its words, though line 3 is other text now')
})

test('a mark moved by its reader while lines are being found keeps the move', async t => {
  const mark = note('moving', 140, { sourceAnchor: at(3, 'The bucket'), anchorCanvasY: 100, anchorBuild: 'aaaaaaa' })
  const { editor, shapes, open } = await pageOfBlocks(t, [[1, 'First'], [3, 'Something new'], [5, 'The bucket']], [mark])
  const placing = open()
  editor.updateShape({ id: mark.id, x: 900, y: 160 })
  await placing
  assert.deepEqual([shapes.get(mark.id).x, shapes.get(mark.id).y], [900, 260])
})

test('on opening, a line that is not there keeps its anchor, and a mark that need not move is no failure', async t => {
  const gone = note('gone', 140, { sourceAnchor: at(40, 'Deleted'), anchorCanvasY: 100, anchorBuild: 'aaaaaaa' })
  const still = note('still', 75, { sourceAnchor: at(3, 'The bucket'), anchorCanvasY: 100, anchorBuild: 'aaaaaaa' })
  const { shapes, open } = await pageOfBlocks(t, [[1, 'First'], [3, 'The bucket']], [gone, still])
  assert.deepEqual(await open(), { failed: 1, total: 2 })
  assert.equal(shapes.get(gone.id).meta.sourceAnchor.anchored, true)
  assert.equal(shapes.get(still.id).y, 75)
})

test('repeated words go to the nearest repeat, and the innermost block', async t => {
  const second = note('second', 200, { sourceAnchor: at(5, 'Same words'), anchorCanvasY: 200, anchorBuild: 'aaaaaaa' })
  const { shapes, open } = await pageOfBlocks(t, [[1, 'Same words'], [3, 'New'], [4, 'A list holding: Same words'], [6, 'Same words']], [second])
  await open()
  assert.equal(shapes.get(second.id).y, 300)
})

test('a mark stays with a paragraph that is edited, and then moved', async t => {
  const long = 'By the gate there is a cracked blue bucket that nobody has moved since the spring'
  const mark = note('edited', 140, { sourceAnchor: at(3, long), anchorCanvasY: 100, anchorBuild: 'bbbbbbb' })
  const { shapes, show, rebuild } = await pageOfBlocks(t, [[1, 'First'], [3, long]], [mark])
  const edited = long.replace('By the gate', 'Out by the old gate')
  show([[1, 'First'], [3, edited]]); await rebuild()
  assert.deepEqual([shapes.get(mark.id).y, shapes.get(mark.id).meta.sourceAnchor.content], [140, edited], 'it learns the new words')
  show([[1, 'First'], [3, 'Something new, that nobody has seen'], [5, edited]]); await rebuild()
  assert.equal(shapes.get(mark.id).y, 240)
  show([[1, 'One'], [3, 'Two'], [5, 'Something new, that nobody has seen'], [7, edited.replace('cracked blue bucket', 'broken bucket')]]); await rebuild()
  assert.deepEqual([shapes.get(mark.id).y, shapes.get(mark.id).meta.sourceAnchor.line], [340, 7], 'edited and moved at once')
  show([[1, 'One'], [3, 'Two'], [5, 'Something new, that nobody has seen'], [7, 'The hose runs along the wall']]); await rebuild()
  assert.equal(shapes.get(mark.id).meta.sourceAnchor.content.includes('broken bucket'), true, 'deleted: its words are kept, in case they come back')
})
