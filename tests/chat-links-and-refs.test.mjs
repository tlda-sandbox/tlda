import { coalesceInflight } from '../shared/inflight-coalesce.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { JSDOM } from 'jsdom'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import MarkdownIt from 'markdown-it'
import { marked } from 'marked'
import { normalizeChatDisplayMathDelimiters } from '../shared/chat-math-normalize.mjs'
import { renderChatMath, replaceChatMath } from '../shared/chat-math-render.mjs'
import { rewriteBareLocalPaths } from '../shared/chat-local-link-safety.mjs'
import { attachmentTokenHtml, renderChatLine, esc, timeShort } from '../src/fleet/chat-render.mjs'
import { localAppLink } from '../src/fleet/tldaUrl.mjs'
import { foldsPast } from '../shared/chat-fold.mjs'
import { groupFleetSearchResults } from '../shared/fleet-search-query.mjs'
import { autoDereferenceChatHtml, documentPreviewTarget, loadDocumentLinkPreview, slidePreviewTarget } from '../src/fleet/reference-preview.mjs'
import { renderActivityGroup } from '../src/fleet/activity-render.mjs'
import * as markdownChipHover from '../src/shapes/markdown-chip-hover.mjs'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import { parseDocPlace } from '../shared/doc-place.mjs'
import * as paperItemLink from '../shared/paper-item-link.mjs'
import * as projectLink from '../shared/project-link.mjs'
import * as canonical from '../shared/canonical-references.mjs'
import { fleetSearchResultAgentChatFilter, fleetSearchResultParticipantLabel } from '../shared/filter-semantics.mjs'
import { fleetFilterForPillDrop } from '../src/shapes/fleet-pill-drop-filter.ts'
import { MINI_CHAT_TYPE, miniChatClassName } from '../src/shapes/miniChatType.ts'

const read = name => readFileSync(new URL(`../src/shapes/${name}`, import.meta.url), 'utf8')
const chatSource = read('FleetChatShape.tsx')
const compile = source => ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React,
} }).outputText

// Execute production handlers with canvas/transport boundaries replaced. These
// regression checks are not a substitute for the deployed browser exercise.
function functionSource(file, name, marker = '') {
  const ast = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const matches = []
  const visit = node => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name && node.getText(ast).includes(marker)) matches.push(node.getText(ast))
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.equal(matches.length, 1, `${name}: unique production function`)
  return matches[0].replace(/^export /, '')
}

function evaluateFunction(file, name, globals, marker) {
  const out = {}
  runInNewContext(compile(`${functionSource(file, name, marker)}\nexports.run = ${name}`), { exports: out, ...globals })
  return out.run
}

function setup(html = '', overrides = {}, fetchImpl = null) {
  const dom = new JSDOM(`<main>${html}</main>`, { url: 'https://app.example.test/?project=course' })
  const opened = []
  const tabs = []
  dom.window.open = (...args) => { tabs.push(args); return null }
  const markdownPanels = []
  const requests = []
  const agents = [{ id: 'fleet:writer', friendly_name: 'writer' }, { id: 'fleet:reader', friendly_name: 'reader', human: true }]
  const globals = { window: dom.window, URL, Error, AbortController, fetch: fetchImpl ? (url, init) => { requests.push(url); return fetchImpl(url, init) } : async url => {
    requests.push(url)
    if (url.endsWith('/parts')) return { ok: true, json: async () => ({ ok: true, outputFile: 'notes/proposal.html' }) }
    if (url.endsWith('/parts/transient')) return { ok: true, json: async () => ({ ok: true, partId: 'transient-part', outputFile: 'parts/transient-part.html' }) }
    if (url.startsWith('/api/file')) return { ok: true, text: async () => '# Proposal\n' }
    return { ok: true, json: async () => ({ event: { id: 10000001, type: 'chat', from: 'fleet:writer' } }) }
  } }
  const docPlaceCard = evaluateFunction('InlineDocShape.tsx', 'docPlaceCard', {
    isRenderedPageUrl: url => url.startsWith('/docs/'),
    parseDocPlace,
  })
  const imports = {
    '../../shared/inflight-coalesce.mjs': { coalesceInflight },
    '../authToken': { appendToken: url => url },
    '../logger': { log: { error() {}, warn() {} } },
    './FleetPillShape': {
      createMarkdownDocviewFromContent: async (...args) => markdownPanels.push(args),
      // A click: the same document, in the open panel or the pinned viewer.
      showMarkdownDocument: async (editor, point, title, meta, url, place, identity) => markdownPanels.push([editor, point, title, '', meta, url, place, identity]),
      createTemporaryMarkdownColumn: async (...args) => {
        markdownPanels.push(args)
        return { shapeId: 'shape:document', bounds: { x: 400, y: 500, w: 800, h: 1200 },
          surface: { surfaceId: 'markdown:document', owner: { userId: 'reader', deviceId: 'device' }, payload: { title: args[2] } } }
      },
      MARKDOWN_DOCVIEW_W: 650, MARKDOWN_DOCVIEW_H: 450,
    },
    '../wm/editor-host-bridge': { getHudEditor: () => null },
    '../wm/fleet-hud-layer': { FLEET_HUD_VIEWPORT_ID: 'wm:fleet-hud' },
    './document-download.mjs': { documentSourceFile: async () => ({ owner: 'course', file: 'chapter.qmd' }) },
    '../fleet/fleet-data.mjs': { getAgents: () => agents, getDeviceId: () => 'test-device', getHumanId: () => 'test-reader', whenDeviceReady: async () => {}, fleetEphemeral: async (operation, args) => {
      requests.push({ operation, ...args })
      if (operation === 'task-by-id') return { task: { id: args.task_id, agent: 'fleet:writer' } }
      return { events: [{ id: 102, type: 'delegate', from: 'fleet:reader' }, { id: 101, type: 'delegate', from: 'fleet:reader' }] }
    } },
    '../wm/annotation-viewer-surface': { dispatchManagedAnnotationViewerRequest: request => opened.push(request) },
    '../fleet/reference-preview.mjs': { documentPreviewTarget, slidePreviewTarget, loadDocumentLinkPreview: (value, base) => loadDocumentLinkPreview(value, base, globals.fetch) },
    '../slideFramePlace': { resolveSlideFrame: async () => ({ deck: true, at: { indexh: 2, indexv: 0 } }) },
    // TeX source places are exercised in source-map-references.test.ts; these
    // addresses are not source places.
    '../sourceMap': { resolveSourcePlace: () => null, firstTypesetLine: () => null },
    '../paperLeanJump': {}, '../paperLeanVisibility': {}, '../leanCircuitPoints': {}, '../placeStack': {},
    '../canvasJump': { beginJump: editor => editor },
    '../spatialDocumentWorld': { SPATIAL_MAP_ZOOM: 0.28, SPATIAL_MID_ZOOM: 0.5 },
    // A .qmd page in the open workspace; these tests open no such page.
    '../panels/helpers': { navigateToSourcePage: () => false },
    '../docviewReference': { updateReferenceDocviews: () => 0 },
    '../synctexAnchor': { pdfToEditorCanvas: () => null, SYNCTEX_VIEWBOX_OFFSET: 0 },
    '../layoutConstants': { PDF_HEIGHT: 792 },
    '../htmlIframeRegistry': { htmlIframeElements: new Map(), whenHtmlIframeLoaded: () => ({ loaded: Promise.resolve(true), dispose() {} }) },
    '../wm/viewport-coordinates': { clientPointToPage: (_editor, point) => point },
    '../openProjectName': { openProjectName: project => project },
    '../../shared/markdown-title.mjs': {},
    '../../shared/doc-place.mjs': { parseDocPlace },
    '../../shared/paper-item-link.mjs': paperItemLink,
    '../../shared/project-link.mjs': projectLink,
    '../openHistoryVersion': { openHistoryVersion() {} },
    './InlineDocShape': { docPlaceCard, createDocCardBeside: (...args) => opened.push(args), createDocCard: (editor, point, card) => { opened.push([editor, point, null, card]); return 'shape:card' } },
    './MiniChatShape': { createMiniChat: async (...args) => { opened.push(args); return 'shape:card' } },
    './fleet-utils': {},
    './fleet-layout-sizing': {},
    './fleet-ownership': {},
    '../stores/composerDraftStore': {},
    './fleet-placement': {},
    './fleet-panel-registry': {},
    '../../shared/canonical-references.mjs': canonical,
    '../../shared/filter-semantics.mjs': { fleetSearchResultAgentChatFilter },
    './fleet-pill-drop-filter': { fleetFilterForPillDrop },
    './markdown-chip-hover.mjs': markdownChipHover,
    ...overrides,
  }
  const api = {}
  let links
  const requireFrom = name => {
    if (name === '../tlda-ui/chatLinks') {
      if (!links) runInNewContext(compile(read('../tlda-ui/chatLinks.ts')), { exports: links = {}, ...globals, require: requireFrom })
      return links
    }
    if (name === './shared-transient-part') {
      const transient = {}
      runInNewContext(compile(read('shared-transient-part.ts')), { exports: transient, ...globals, require: requireFrom })
      return transient
    }
    assert.ok(name in imports, name)
    return imports[name]
  }
  runInNewContext(compile(read('fleet-chat-markdown-open.ts')), { exports: api, ...globals, require: requireFrom })
  return { dom, globals, imports, api, links: requireFrom('../tlda-ui/chatLinks'), opened, tabs, markdownPanels, requests, target: dom.window.document.querySelector('main').firstElementChild }
}

const settled = () => new Promise(resolve => setImmediate(resolve))

test('paper Go embeds the reference at the viewed offset on this canvas without submitting source', async () => {
  const h = setup()
  const cards = []
  const editor = {
    getViewportPageBounds: () => ({ center: { x: 600, y: 418 } }),
    getCurrentPageShapes: () => cards,
    getShapePageBounds: id => cards[id],
  }
  // The painted chat panel reaches past the host paper. At half zoom its
  // right edge is twice as far across the canvas as on the screen.
  const panel = { getBoundingClientRect: () => ({ width: 360, height: 580, right: 1136, bottom: 685 }) }
  h.imports['./InlineDocShape'].paperCardPoint = evaluateFunction('InlineDocShape.tsx', 'paperCardPoint', {
    CARD_W: 520, CARD_H: 420,
    document: { querySelectorAll: () => [panel] },
    getDocumentPageBounds: () => ({ maxRight: 1600 }), documentPageFlowAxis: () => 'y',
    clientPointToPage: (_, p) => ({ x: p.x * 2, y: p.y * 2 }),
    besideOpenCards: evaluateFunction('../classroom/paperLeanCard.ts', 'besideOpenCards', {}),
  })
  const point = { x: 50, y: 60 }
  const href = '/?project=other&item=lem:estimate&target=appendix'
  const open = (offset, before) => h.api.openAnnotationFrame(editor, point, { mode: 'paper', href, offset }, 'Lemma S1', before)
  await assert.rejects(open(null), /no visible passage/)
  await assert.rejects(open(1, () => { throw Error('preview closed') }), /preview closed/)
  assert.equal(h.opened.length, 0)
  for (const offset of [0, 1.25]) {
    assert.equal((await open(offset)).shapeId, 'shape:card')
    assert.deepEqual({ ...h.opened.at(-1)[3] }, { url: href, title: 'Lemma S1', paperOffset: offset })
    const { x, y } = h.opened.at(-1)[1]
    assert.equal(x, cards.length ? cards[0].maxX + 24 : 1136 * 2 + 16)
    assert.equal(y, 418 - 420 / 2)
    cards.push({ id: cards.length, type: 'inline-doc', x, y, maxX: x + 520, maxY: y + 420 })
  }
  assert.deepEqual(h.requests, [])
  assert.deepEqual(h.tabs, [])
  h.dom.window.close()
})

test('preview Go opens nonlocal, historical slide/frame and section addresses in a browser tab instead of an inline card', async () => {
  const h = setup()
  const resolved = []
  h.imports['../slideFramePlace'].resolveSlideFrame = async (path, place) => {
    resolved.push({ path, place })
    return path.includes('chapter') ? { deck: false, section: true } : { deck: true, at: { indexh: 2, indexv: 0 } }
  }
  for (const [href, expected] of [
    ['/docs/other/app/deck.html#argument:frame-3', 'https://app.example.test/docs/other/deck.html#argument:frame-3'],
    ['/docs/other/history/shadow-abcdef1/quarto/deck.html#argument:frame-2', 'https://app.example.test/docs/other/history/shadow-abcdef1/quarto/deck.html#argument:frame-2'],
    ['/docs/other/chapter.html#section-one', 'https://app.example.test/docs/other/chapter.html#section-one'],
    ['/docs/other/deck.html#L12@shared/lemma.qmd', 'https://app.example.test/docs/other/deck.html#L12@shared/lemma.qmd'],
    ['/docs/other/app/deck.html', 'https://app.example.test/docs/other/deck.html'],
  ]) {
    const opened = await h.api.openAnnotationFrame({}, { x: 50, y: 60 }, { href }, 'addressed document')
    assert.equal(opened.shapeId, undefined, 'must not spawn an InlineDocShape card')
    assert.equal(opened.externalUrl, expected)
    assert.equal(h.tabs.at(-1)[0], expected)
  }
  assert.deepEqual({ ...resolved[1].place }, { kind: 'slide', slideId: 'argument', frame: 2 })
  assert.equal(h.opened.length, 0, 'no inline-doc card created')
  assert.equal(h.dom.window.location.search, '?project=course')
  h.dom.window.close()
})

test('Markdown preview Go resolves the canvas document without creating a replacement panel', async () => {
  const h = setup()
  h.imports['./FleetPillShape'].createMarkdownDocviewFromContent = async () => { throw new Error('Go must not create a panel') }
  const eventId = 10724100
  const chip = h.dom.window.document.createElement('span')
  const editor = { getCurrentPageShapes: () => [], getShape: () => undefined }
  for (const url of ['/api/file?path=uploads/proposal.md', undefined]) {
    const content = await markdownChipHover.markdownChipViewerContent(editor, chip, { path: '/author/proposal.md', url }, {
      projectName: 'selected-project', sourceShapeId: 'shape:chat', eventId,
      base: h.dom.window.location.href, signal: new AbortController().signal,
    }, async () => Response.json({ html: '<p>preview bytes</p>' }))
    assert.equal(content.frame.markdownSource.eventId, eventId, 'the preview frame carries the message event through to open')
    const result = await h.api.openAnnotationFrame(editor, { x: 50, y: 60 }, content.frame, 'proposal')
    assert.equal(result.shapeId, 'shape:document')
    assert.equal(h.markdownPanels.at(-1)[4].materializedDoc, 'selected-project')
    assert.equal(h.markdownPanels.at(-1)[4].materializedSourcePath, '/author/proposal.md')
    assert.equal(h.markdownPanels.at(-1)[3], '', 'hover HTML is never used as the opened document')
  }
  // Both the upload and the recorded absolute path have an authorized preview.
  assert.deepEqual(h.requests.filter(url => !url.includes('/parts/transient-part')), [
    '/api/projects/selected-project/parts', '/api/projects/selected-project/parts/transient',
    '/api/projects/selected-project/parts', '/api/projects/selected-project/parts/transient',
  ])
  assert.equal(h.opened.length, 0)
  h.dom.window.close()
})

test('clicking a skill pins its Markdown viewer; Go opens the guidance source in the reading project', async () => {
  const file = 'skills/staffing/SKILL.md'
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url, body: init.body && JSON.parse(init.body) })
    return Response.json(init.method === 'POST' ? { ok: true, outputFile: 'parts/skill.html' } : { html: '<h1>Staffing</h1>' })
  }
  const h = setup(autoDereferenceChatHtml('[[staffing]]'), {
    './markdown-chip-hover.mjs': { ...markdownChipHover,
      markdownChipViewerContent: (...args) => markdownChipHover.markdownChipViewerContent(...args, fetcher) },
  }, fetcher)
  const editor = { getCurrentPageShapes: () => [] }
  try {
    let opening
    assert.equal(h.api.openMarkdownChipFromTarget({
      target: h.target, stopPropagation() {},
      openMarkdownColumn(title, sourceEl, source) {
        opening = h.api.openChatMarkdownColumn({
          title, editor, sourceEl, sourcePath: source.path, sourceShapeId: 'shape:chat', projectName: 'course',
        })
        return opening
      },
    }), true)
    await Promise.resolve()
    await opening
    const [viewer] = h.opened
    assert.ok(viewer.pinned)
    assert.equal(viewer.frame.srcDoc, '<h1>Staffing</h1>')
    assert.equal(calls.length, 1)
    const opened = await h.api.openAnnotationFrame(editor, { x: 0, y: 0 }, viewer.frame, 'Staffing')
    assert.equal(opened.shapeId, 'shape:document')
    assert.deepEqual(calls.slice(1), [{ url: '/api/projects/course/parts', body: { sourcePath: file, sourceProject: 'dot-claude' } }])
  } finally { h.dom.window.close() }
})

test('Go reports unresolved addresses, unavailable places and failed live-file resolution without another destination', async () => {
  const h = setup()
  for (const href of ['', '/?project=other', '/api/file?path=x.md', 'https://elsewhere.example/docs/course/deck.html']) {
    await assert.rejects(h.api.openAnnotationFrame({}, { x: 1, y: 1 }, { href }, 'missing'), /no resolvable document address/)
  }
  h.imports['../slideFramePlace'].resolveSlideFrame = async () => ({ deck: true, at: null, problem: 'No slide #gone in the recorded build.' })
  await assert.rejects(h.api.openAnnotationFrame({}, { x: 1, y: 1 }, { href: '/docs/course/deck.html#gone' }, 'gone'), /No slide #gone/)
  await assert.rejects(h.api.openAnnotationFrame({}, { x: 1, y: 1 }, {
    markdownSource: { path: '', projectName: 'course' },
  }, 'missing'), /no source path/)
  assert.equal(h.opened.length, 0)
  assert.equal(h.markdownPanels.length, 0)
  h.dom.window.close()
})

test('a closed preview cannot create a destination after its source lookup, and failed panel focus is not reported as success', async () => {
  const h = setup()
  let finishRead
  h.imports['./document-download.mjs'].documentSourceFile = () => new Promise(resolve => { finishRead = resolve })
  const opening = h.api.openAnnotationFrame({}, { x: 1, y: 1 }, { href: '/docs/course/deck.html#claim' }, 'claim', () => { throw new Error('preview closed') })
  await settled()
  finishRead({ owner: 'course', file: 'deck.qmd' })
  await assert.rejects(opening, /preview closed/)
  assert.equal(h.opened.length, 0)
  h.imports['./document-download.mjs'].documentSourceFile = async () => ({ owner: 'course', file: 'notes.md' })
  const opens = open => Object.assign(h.imports['./FleetPillShape'], { createMarkdownDocviewFromContent: open, showMarkdownDocument: open })
  opens(async () => ({ shapeId: 'shape:panel', focusError: 'section #claim could not be located' }))
  await assert.rejects(h.api.openAnnotationFrame({}, { x: 1, y: 1 }, {
    href: '/docs/course/notes.html#claim',
  }, 'claim'), /section #claim could not be located/)
  opens(async () => null)
  await assert.rejects(h.api.openAnnotationFrame({}, { x: 1, y: 1 }, {
    href: '/docs/course/notes.html#claim',
  }, 'claim'), /no document panel could be created/)
  h.dom.window.close()
})

function markdownIdentityHarness(fetchImpl) {
  const h = setup('', {}, fetchImpl)
  const records = new Map()
  let serial = 0
  const editor = {
    getShape: id => records.get(id),
    run: fn => fn(),
    getViewportPageBounds: () => ({ center: { x: 0, y: 0 } }),
    createShape: shape => records.set(shape.id, shape),
    updateShape: update => {
      const old = records.get(update.id)
      records.set(update.id, { ...old, ...update, props: { ...old.props, ...update.props }, meta: { ...old.meta, ...update.meta } })
    },
  }
  const spatial = readFileSync(new URL('../src/spatialDocumentWorld.ts', import.meta.url), 'utf8')
  const ast = ts.createSourceFile('spatial.ts', spatial, ts.ScriptTarget.Latest, true)
  const fn = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'spatialDocumentIdentity')
  const out = {}
  runInNewContext(compile(fn.getText(ast)), { exports: out })
  const column = evaluateFunction('FleetPillShape.tsx', 'createTemporaryMarkdownColumn', {
    window: h.dom.window, URL,
    isTemporaryMarkdownProofFixture: () => false,
    spatialDocumentIdentity: out.spatialDocumentIdentity,
    spatialDocumentShapeId: identity => `shape:document:${identity}`,
    findSpatialSourceShape: () => null,
    placeSpatialDocument: () => ({ x: 1000, y: 1000 }),
    TEMP_MARKDOWN_W: 800, TEMP_MARKDOWN_H: 1200,
    lockPageShapeAndSendPagesToBack() {}, recordSpatialTraversal() {}, getShapeClipBounds: () => null,
    whenDeviceReady: async () => {}, getHumanId: () => 'reader', getDeviceId: () => 'device',
    createTemporaryMarkdownSurfaceRequest: input => ({ ...input, surfaceId: input.shapeId, payload: { title: input.title } }),
    requestManagedSurface: (_window, request) => request,
    temporaryMarkdownShapeMeta: () => ({}),
  })
  const panel = evaluateFunction('FleetPillShape.tsx', 'createMarkdownDocviewFromContent', {
    createTemporaryMarkdownColumn: column,
    createFleetShape: async (_editor, type, x, y, props) => {
      const id = `shape:panel:${++serial}`
      editor.createShape({ id, type, x, y, props, meta: {} })
      return id
    },
    MARKDOWN_DOCVIEW_W: 650, MARKDOWN_DOCVIEW_H: 450, markdownPlaceTop: async () => ({}),
  })
  h.imports['./FleetPillShape'].showMarkdownDocument = (editor, point, title, ...rest) => panel(editor, point, title, '', ...rest)
  h.imports['./FleetPillShape'].createTemporaryMarkdownColumn = column
  h.imports['./FleetPillShape'].createMarkdownDocviewFromContent = panel
  h.imports['./document-download.mjs'].documentSourceFile = async ({ url }) => ({ owner: parseDocPlace(new URL(url, h.dom.window.location.href).pathname).project, file: 'notes/proposal.md' })
  return { ...h, editor, records, panel }
}

test('two messages sharing one checkout file keep one live page at its measured size and scroll position', async t => {
  const checkout = { project: 'author', file: 'notes/proposal.md' }
  const sourcePath = '/author/notes/proposal.md'
  const outputFile = 'parts/live.html'
  const posts = []
  const h = markdownIdentityHarness(async (url, init) => {
    if (init.method === 'DELETE') return { ok: true }
    const body = JSON.parse(init.body)
    posts.push(body)
    const result = url.endsWith('/transient')
      ? { checkout, partId: body.event, outputFile: `parts/${body.event}.html` }
      : { kind: 'source-part', outputFile, sourceProject: checkout.project, sourcePath: checkout.file }
    return { ok: true, json: async () => ({ ok: true, ...result }) }
  })
  t.after(() => h.dom.window.close())
  const open = async event => {
    const sourceUrl = `/api/file?path=%2Fuploads%2F${event}-proposal.md`
    await h.api.openLiveMarkdownViewer({ mainEditor: h.editor, clientPoint: { x: 0, y: 0 }, title: 'proposal',
      sourcePath, sourceUrl, sourceEvent: event, projectName: 'course', logPrefix: 'test' })
    await settled()
    assert.equal(posts.length, 2)
    for (const post of posts.splice(0)) {
      assert.equal(post.event, event)
      assert.equal(post.sourceUrl, sourceUrl)
      assert.equal(post.sourcePath, sourcePath)
    }
  }
  await open('101')
  const [first] = h.records.values()
  assert.equal(first.meta.spatialWorldIdentity, JSON.stringify(['source', checkout.project, checkout.file]))
  assert.equal(first.meta.materializedFile, outputFile)
  assert.match(first.props.url, /^\/docs\/course\/parts\/live\.html/)
  const size = { w: 1030, h: 2975 }
  h.editor.updateShape({ id: first.id, props: size })
  const before = h.records.get(first.id).props
  const scrolls = []
  h.imports['../htmlIframeRegistry'].htmlIframeElements.set(first.id, {
    contentWindow: { scrollY: 650, scrollTo: (...args) => scrolls.push(args) },
  })
  await open('102')
  assert.equal(h.records.size, 1)
  assert.deepEqual(h.records.get(first.id).props, before)
  assert.deepEqual(scrolls, [])
  assert.deepEqual(h.opened.map(view => view.shapeIds[0]), [first.id, first.id])
})

test('rendered Markdown opens retain cross-project/history targets, reuse the same address regardless of label, and preserve existing panels', async () => {
  const h = markdownIdentityHarness()
  const urls = ['/docs/course-a/notes/proposal.html', '/docs/course-b/notes/proposal.html', '/docs/course-a/history/shadow-abcdef1/quarto/notes/proposal.html']
  const legacy = await h.panel(h.editor, { x: 0, y: 0 }, 'already open', '', {
    sharedDocPath: 'notes/proposal.md', materializedFile: 'notes/proposal.html',
  }, urls[0])
  const legacyTarget = h.records.get(legacy.shapeId).props.targetShapeId
  const legacyBefore = JSON.stringify(h.records.get(legacyTarget))
  const panels = []
  const targets = []
  for (const url of urls) {
    const opened = await h.api.openChatDocument(h.editor, { x: 1, y: 2 }, url, 'proposal')
    panels.push(opened.shapeId)
    targets.push(h.records.get(opened.shapeId).props.targetShapeId)
  }
  assert.equal(new Set(targets).size, 3, 'project and rendered version must distinguish parked documents')
  assert.equal(JSON.stringify(h.records.get(legacyTarget)), legacyBefore, 'a pre-existing filename-keyed document is not migrated or retargeted')
  assert.equal(h.records.get(legacy.shapeId).props.targetShapeId, legacyTarget)
  for (let i = 0; i < panels.length; i++) {
    assert.equal(h.records.get(panels[i]).props.targetShapeId, targets[i])
    assert.equal(h.records.get(targets[i]).props.url, urls[i], 'later opens must not retarget the earlier panel')
    assert.equal(h.records.get(targets[i]).meta.sharedDocPath, 'notes/proposal.md', 'source metadata remains a real source path')
  }
  const again = await h.api.openChatDocument(h.editor, { x: 5, y: 6 }, urls[0], 'a different label')
  assert.equal(h.records.get(again.shapeId).props.targetShapeId, targets[0])
  const query = await h.api.openChatDocument(h.editor, { x: 5, y: 6 }, `${urls[0]}?version=other&t=123`, 'query address')
  const queryAgain = await h.api.openChatDocument(h.editor, { x: 5, y: 6 }, `${urls[0]}?version=other&t=456`, 'another label')
  assert.notEqual(h.records.get(query.shapeId).props.targetShapeId, targets[0])
  assert.equal(h.records.get(query.shapeId).props.targetShapeId, h.records.get(queryAgain.shapeId).props.targetShapeId)
  h.dom.window.close()
})

test('rendered URL identity retains meaningful queries, strips cache-busters and fragments, while source chips keep their existing reuse', async () => {
  const h = markdownIdentityHarness()
  const meta = { sharedDocPath: 'notes/proposal.md', materializedFile: 'notes/proposal.html' }
  const target = result => h.records.get(result.shapeId).props.targetShapeId
  const first = await h.panel(h.editor, { x: 0, y: 0 }, 'one', '', meta, '/docs/course/notes/proposal.html?version=one&t=123#first', null, 'rendered-url')
  const same = await h.panel(h.editor, { x: 0, y: 0 }, 'two', '', meta, 'https://app.example.test/docs/course/notes/proposal.html?version=one&t=456#second', null, 'rendered-url')
  const other = await h.panel(h.editor, { x: 0, y: 0 }, 'two', '', meta, '/docs/course/notes/proposal.html?version=two', null, 'rendered-url')
  assert.equal(target(first), target(same))
  assert.notEqual(target(first), target(other))
  await h.api.openLiveMarkdownViewer({ mainEditor: h.editor, clientPoint: { x: 0, y: 0 }, title: 'first label', sourcePath: '/author/proposal.md', projectName: 'course', logPrefix: 'test' })
  const source = [...h.records.values()].find(shape => shape.type === 'html-page' && shape.meta.materializedSourcePath)
  await h.api.openLiveMarkdownViewer({ mainEditor: h.editor, clientPoint: { x: 0, y: 0 }, title: 'second label', sourcePath: '/author/proposal.md', projectName: 'course', logPrefix: 'test' })
  assert.equal([...h.records.values()].filter(shape => shape.type === 'html-page' && shape.meta.materializedSourcePath).length, 1)
  assert.equal(source.meta.spatialWorldIdentity, 'notes/proposal.html')
  h.dom.window.close()
})

function searchMarkdownHarness(html) {
  const h = setup(html)
  const errors = []
  const source = read('FleetSearchShape.tsx')
  const ast = ts.createSourceFile('FleetSearchShape.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let callback, wired = false
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'handleResultClick') callback = node.initializer
    if (ts.isJsxAttribute(node) && node.name.text === 'onClick'
      && node.initializer?.expression?.getText(ast) === 'handleResultClick') wired = true
    ts.forEachChild(node, visit)
  }
  visit(ast)
  // With the old host there is no listener: dispatch still exercises the
  // anchor, but its default raw-file navigation remains uncancelled.
  if (wired && callback) {
    const out = {}
    runInNewContext(compile(`exports.run = ${callback.getText(ast)}`), {
      exports: out,
      useCallback: fn => fn,
      openMarkdownChipFromTarget: h.api.openMarkdownChipFromTarget,
      openChatMarkdownColumn: h.api.openChatMarkdownColumn,
      openChatPlaceLink: h.api.openChatPlaceLink,
      followLink: h.links.followLink,
      editor: { markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main', getShape: () => undefined }, shape: { id: 'shape:search' },
      containerRef: { current: h.dom.window.document.querySelector('main') },
      docCtx: { projectName: 'selected-project' },
      addToast: error => errors.push(error),
    })
    h.dom.window.document.querySelector('main').addEventListener('click', out.run)
  }
  return { ...h, errors, click(extra = {}, target = h.target) {
    const event = new h.dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...extra })
    ;(target.querySelector('em') || target).dispatchEvent(event)
    return event
  } }
}

test('task and chat copy sources retain quotes, literal entities, indentation and repeated spaces', () => {
  const { ctx, renderChatMarkdown } = renderedSearchHarness([])
  const base = { from: 'fleet:helper', to: ['fleet:reader'], timestamp: '2026-01-01T12:00:00Z' }
  const notice = { ...base, _evType: 'delegate', text: 'Check the command' }
  for (const command of ['printf "%s" "red  blue"', '  echo "&lt; &gt; &quot;"\n  echo "a  b" > file', 'echo "beekeeper"']) {
    const body = '```sh\n' + command + '\n```'
    for (const message of [
      { ...base, text: body },
      { ...notice, _message: body },
      { ...notice, _taskId: 'task-id' },
      { ...notice, text: notice.text + '\n\n' + body },
    ]) {
      const html = renderChatLine(message, {
        ...ctx, getTasks: () => [{ id: 'task-id', message: body }], renderMarkdown: renderChatMarkdown,
      })
      const doc = JSDOM.fragment(autoDereferenceChatHtml(html, { agents: [{ id: 'fleet:helper', friendly_name: 'beekeeper' }] }))
      assert.equal(doc.querySelector('template.code-block-copy-source')?.content.textContent, command)
    }
  }
})

// Render the actual Search result component, its Markdown function and Chat's
// document-link decorator. Only canvas/transport boundaries are replaced.
function renderedSearchHarness(results) {
  const h = searchMarkdownHarness('')
  const utilitySource = readFileSync(new URL('../src/fleet/utils.mjs', import.meta.url), 'utf8')
  const utilityAst = ts.createSourceFile('utils.mjs', utilitySource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const utilityBody = utilityAst.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(utilityAst)).join('\n')
  const utility = {}
  runInNewContext(compile(utilityBody), { exports: utility, URL, window: h.dom.window, parseDocPlace, foldsPast,
    _markedFallback: marked, getActiveMacros: () => ({}), normalizeChatDisplayMathDelimiters, renderChatMath, replaceChatMath, rewriteBareLocalPaths,
    isTldaUrl: href => new URL(href, h.dom.window.location.href).origin === h.dom.window.location.origin,
    localAppLink,
  })
  const renderMarkdown = evaluateFunction('FleetSearchShape.tsx', 'searchRenderMarkdown', {
    md: new MarkdownIt({ html: true, breaks: true, linkify: true }), getActiveMacros: () => ({}), esc,
    decodeMarkdownInput: utility.decodeMarkdownInput,
  })
  const renderChatMarkdown = evaluateFunction('FleetChatShape.tsx', 'tldaRenderMarkdown', { esc, renderMarkdownUtil: utility.renderMarkdown })
  const ctx = { agentLabel: id => id, getNickClass: () => '', getAgentColor: () => '',
    isHumanId: id => id === 'fleet:reader', getAgents: () => [], getTasks: () => [], tldaToken: null, renderMarkdown }
  const cards = [], chats = [], tabs = []
  h.dom.window.open = (...args) => tabs.push(args)
  h.dom.window.__tldraw_editor__ = { markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main', getShape: () => undefined }
  const arrow = {}
  runInNewContext(compile(read('FleetDiagonalArrow.tsx')), { exports: arrow, React })
  const imports = {
    react: React,
    './FleetDiagonalArrow': arrow,
    tldraw: { stopEventPropagation: event => event.stopPropagation() },
    './InlineDocShape': { docPlaceCard: (url, title) => ({ url, title }), createDocCardBeside: (...args) => cards.push(args) },
    '../authToken': { appendToken: url => url },
    '../fleet/fleet-data.mjs': { convertChatEvent },
    '../fleet/chat-render.mjs': { renderChatLine, esc, timeShort },
    '../fleet/utils.mjs': { docPlaceChips: utility.docPlaceChips },
    '../fleet/search-query': { groupFleetSearchResults },
    '../../shared/filter-semantics.mjs': { fleetSearchResultParticipantLabel },
    '../../shared/canonical-references.mjs': canonical,
  }
  const view = {}
  runInNewContext(compile(read('FleetSearchResultsView.tsx')), { exports: view, React, window: h.dom.window, require: name => {
    assert.ok(name in imports, name)
    return imports[name]
  } })
  const tree = view.FleetSearchResultsView({ results, loading: false, searched: true,
    expandedSearchGroups: {}, setExpandedSearchGroups() {}, ctx, agents: [], onOpenChatForResult: result => chats.push(result) })
  h.dom.window.document.querySelector('main').innerHTML = renderToStaticMarkup(tree)
  // SSR keeps the actual markup; attach the component's real row/control
  // pointer callbacks so the separate document-row and Open-in-chat controls run.
  const elements = []
  function walk(node) {
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (!React.isValidElement(node)) return
    if (node.props.onPointerDown || node.props.onPointerUp) elements.push(node)
    walk(node.props.children)
  }
  walk(tree)
  for (const node of elements) {
    const selector = '.' + node.props.className.split(' ').join('.')
    const candidates = [...h.dom.window.document.querySelectorAll(selector)]
    const element = candidates.find(el => !el.dataset.testWired)
    assert.ok(element, selector)
    element.dataset.testWired = 'true'
    for (const [name, type] of [['onPointerDown', 'pointerdown'], ['onPointerUp', 'pointerup']]) {
      if (node.props[name]) element.addEventListener(type, node.props[name])
    }
  }
  return { ...h, cards, chats, tabs, ctx, renderChatMarkdown, press(target) {
    for (const type of ['pointerdown', 'pointerup']) target.dispatchEvent(new h.dom.window.MouseEvent(type, { bubbles: true, clientX: 2, clientY: 3 }))
  } }
}

const sharedProposalHref = '/docs/other/app/notes/proposal.html#whole-proposal'
const conversationResult = text => ({ id: 10000001, type: 'chat', from: 'fleet:writer', to: 'fleet:reader', text, timestamp: '2026-01-01T00:00:00Z' })

test('Search conversation renders and opens the identical authored Chat document link at its addressed place', async () => {
  const result = conversationResult(`Here is [one proposal for the whole revision](${sharedProposalHref}).`)
  const h = renderedSearchHarness([result])
  const link = h.dom.window.document.querySelector('.message-body a')
  assert.ok(link.matches('a.chat-link[data-doc-url]'), 'actual result markup carries the normal Chat document address')
  assert.equal(link.getAttribute('href'), sharedProposalHref)
  assert.equal(link.target, '_blank', 'modified-click browser destination is retained')
  const chat = setup(renderChatLine(convertChatEvent(result), { ...h.ctx, renderMarkdown: h.renderChatMarkdown }))
  const chatLink = chat.dom.window.document.querySelector('.message-body a')
  for (const state of [h, chat]) state.imports['./document-download.mjs'].documentSourceFile = async () => ({ owner: 'other', file: 'notes/proposal.md' })
  assert.equal(chat.api.openChatPlaceLink({ markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main' }, chatLink), true)
  assert.equal(h.click({}, link).defaultPrevented, true)
  assert.equal(h.click({}, link).defaultPrevented, true)
  await settled()
  assert.equal(h.markdownPanels.length, 1, 'repeated click opens once')
  assert.equal(chat.markdownPanels.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(h.markdownPanels[0].slice(2))), JSON.parse(JSON.stringify(chat.markdownPanels[0].slice(2))))
  assert.equal(h.markdownPanels[0][5], sharedProposalHref.replace('/app/', '/').split('#')[0])
  assert.equal(h.markdownPanels[0][6].slideId, 'whole-proposal')
  assert.equal(h.markdownPanels[0][7], 'rendered-url')
  assert.equal(h.dom.window.location.search, '?project=course')
  assert.equal(h.opened.length + h.cards.length + h.tabs.length, 0)
  h.dom.window.close(); chat.dom.window.close()
})

test('Search conversation keeps modified and external links native and reports document-open failures', async () => {
  const h = renderedSearchHarness([conversationResult(`[proposal](${sharedProposalHref}) [external](https://outside.example/page)` )])
  const links = h.dom.window.document.querySelectorAll('.message-body a')
  for (const extra of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    assert.equal(h.click(extra, links[0]).defaultPrevented, false)
  }
  assert.equal(h.click({}, links[1]).defaultPrevented, false)
  await settled()
  assert.equal(h.markdownPanels.length + h.opened.length, 0)
  assert.equal(links[1].href, 'https://outside.example/page')
  h.imports['./document-download.mjs'].documentSourceFile = async () => { throw new Error('source unavailable') }
  assert.equal(h.click({}, links[0]).defaultPrevented, true)
  await settled()
  assert.ok(h.errors.some(error => error.severity === 'error' && error.title.includes('source unavailable')))
  assert.equal(h.markdownPanels.length + h.opened.length, 0)
  h.dom.window.close()
})

test('Search conversation document links retain source lines, reveal frames and historical versions without creating inline cards', async () => {
  for (const [href, expectedUrl] of [
    ['/docs/other/deck.html#L12@shared/lemma.qmd', 'https://app.example.test/docs/other/deck.html#L12@shared/lemma.qmd'],
    ['/docs/other/app/deck.html#argument:frame-3', 'https://app.example.test/docs/other/deck.html#argument:frame-3'],
    ['/docs/other/history/shadow-abcdef1/quarto/deck.html#argument:frame-2', 'https://app.example.test/docs/other/history/shadow-abcdef1/quarto/deck.html#argument:frame-2'],
  ]) {
    const h = renderedSearchHarness([conversationResult(`[place](${href})`)])
    const link = h.dom.window.document.querySelector('.message-body a')
    assert.equal(h.click({}, link).defaultPrevented, true)
    await settled()
    assert.equal(h.opened.length, 0, 'no inline-doc card created')
    assert.equal(h.tabs.length, 1)
    assert.equal(h.tabs[0][0], expectedUrl)
    assert.equal(h.dom.window.location.search, '?project=course')
    h.dom.window.close()
  }
})

test('Search rendered Markdown attachment chips still use the existing live-file open', async () => {
  const h = renderedSearchHarness([conversationResult('[proposal](/api/file?path=uploads/proposal.md)')])
  const chip = h.dom.window.document.querySelector('.message-body .ref-chip-doc')
  assert.ok(chip, 'the actual conversation renderer makes the Markdown file chip')
  assert.equal(h.click({}, chip).defaultPrevented, true)
  await settled()
  assert.equal(h.markdownPanels.length, 1)
  assert.equal(h.markdownPanels[0][4].materializedSourcePath, 'uploads/proposal.md')
  assert.ok(h.requests.includes('/api/projects/selected-project/parts'))
  assert.equal(h.opened.length, 1)
  h.dom.window.close()
})

test('Search Open-in-chat and document-content card/project actions remain separate from conversation links', async () => {
  const message = conversationResult(`[proposal](${sharedProposalHref})`)
  const h = renderedSearchHarness([message,
    { id: 'doc1', type: 'document_content', project: 'other', file: 'chapter.qmd', line: 12, cardUrl: '/docs/other/chapter.html', text: 'match' },
    { id: 'doc2', type: 'document_content', project: 'other', file: 'paper.tex', text: `[proposal](${sharedProposalHref})` },
  ])
  const opener = h.dom.window.document.querySelector('.search-result-open')
  h.press(opener)
  assert.equal(h.click({}, opener).defaultPrevented, false)
  assert.deepEqual(h.chats, [message])
  const rows = h.dom.window.document.querySelectorAll('.fleet-search-result-documents')
  h.press(rows[0])
  assert.equal(h.cards.length, 0, 'document result opens in a tab instead of spawning an InlineDocShape card')
  assert.equal(h.tabs.length, 1)
  assert.equal(h.tabs[0][0], 'https://app.example.test/docs/other/chapter.html#L12')
  h.press(rows[1])
  assert.equal(h.tabs.length, 2)
  assert.equal(h.tabs[1][0], 'https://app.example.test/?project=other')
  const documentLink = rows[1].querySelector('a')
  assert.equal(documentLink.hasAttribute('data-doc-url'), false, 'document-content markup was not changed')
  assert.equal(h.click({}, documentLink).defaultPrevented, false)
  await settled()
  assert.equal(h.markdownPanels.length + h.opened.length, 0)
  h.dom.window.close()
})

test('Search Markdown chips open once in the existing panel and cancel raw-file navigation', async () => {
  const h = searchMarkdownHarness('<a class="ref-chip ref-chip-doc" data-path="/author/proposal.md" data-url="/api/file?path=uploads/proposal.md" href="/api/file?path=uploads/proposal.md"><em>proposal</em></a>')
  assert.equal(h.click().defaultPrevented, true)
  assert.equal(h.click().defaultPrevented, true, 'a repeated click is consumed while the same file opens')
  await settled()
  assert.equal(h.markdownPanels.length, 1)
  assert.equal(h.opened.length, 1, 'the existing annotation viewer is opened')
  assert.ok(h.requests.includes('/api/projects/selected-project/parts'), 'the open ProjectContext wins over the URL project')
  assert.equal(new URL(h.markdownPanels[0][5], 'https://app.example.test').pathname, '/docs/selected-project/parts/transient-part.html', 'the upload shows at once from its transient part')
  assert.equal(h.errors.length, 0)
  h.dom.window.close()
})

test('simultaneous clicks on the same relative Markdown path in two messages open both shares', async t => {
  const h = searchMarkdownHarness([101, 102].map(id =>
    `<div data-msg-id="${id}"><span class="ref-chip" data-file-ref="notes/proposal.md">proposal</span></div>`).join(''))
  t.after(() => h.dom.window.close())
  const [first, second] = h.dom.window.document.querySelectorAll('[data-file-ref]')
  for (const chip of [first, first, second]) assert.equal(h.click({}, chip).defaultPrevented, true)
  assert.equal(first.getAttribute('aria-busy'), 'true')
  assert.equal(second.getAttribute('aria-busy'), 'true')
  await settled()
  assert.equal(h.opened.length, 2)
  assert.equal(h.requests.filter(url => url.endsWith('/parts')).length, 2)
  assert.equal(h.errors.length, 0)
})

test('Search leaves every other kind of link alone, and opens a page only from a conversation', async () => {
  const page = '<a class="chat-link" data-doc-url="/docs/other/chapter.html" href="/docs/other/chapter.html#L7"><em>chapter</em></a>'
  for (const html of [
    page,
    '<a class="chat-link" href="https://example.org/"><em>page</em></a>',
    '<a class="chat-link" href="/?project=course&page=2"><em>page 2</em></a>',
    '<a class="chat-link" href="/?project=course&outline=main.tex"><em>outline</em></a>',
    '<a class="chat-link file-line-ref" data-file="chapter.qmd" href="/docs/course/chapter.html"><em>chapter.qmd:7</em></a>',
    '<span class="ref-chip ref-chip-annotation"><em>Proof note</em></span>',
    '<span class="agent-nick" data-agent-id="fleet:writer"><em>writer</em></span>',
    '<span class="agent-nick" data-agent-id="fleet:writer"><em class="agent-mode-glyph">●</em></span>',
    '<span class="doc-link"><em>Theorem 4</em></span>',
    autoDereferenceChatHtml('chat#10000001'),
    autoDereferenceChatHtml('fleet:abcd-mw123456'),
  ]) {
    const h = searchMarkdownHarness(html)
    let reached = 0, tabs = 0
    h.dom.window.document.body.addEventListener('click', () => { reached++ })
    h.dom.window.open = () => { tabs++; return {} }
    const pressed = h.dom.window.document.querySelector('main').firstElementChild
    assert.equal(h.click({}, pressed).defaultPrevented, false, html)
    assert.equal(reached, 1, `${html} still reaches what is behind it`)
    assert.equal(tabs, 0, `${html} is left to the browser`)
    await settled()
    assert.equal(h.opened.length + h.markdownPanels.length + h.requests.length + h.errors.length, 0, html)
    h.dom.window.close()
  }
})

test('Search preserves modified links and reports a failed Markdown open visibly', async () => {
  const h = searchMarkdownHarness('<a class="ref-chip ref-chip-doc" data-path="/author/proposal.md" data-url="/api/file?path=uploads/proposal.md" href="/api/file?path=uploads/proposal.md"><em>proposal</em></a>')
  for (const extra of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    assert.equal(h.click(extra).defaultPrevented, false)
  }
  await settled()
  assert.equal(h.requests.length, 0)
  assert.equal(h.markdownPanels.length, 0)
  // Exercise the production host's error callback after source resolution.
  h.imports['./FleetPillShape'].createTemporaryMarkdownColumn = async () => { throw new Error('document refused') }
  assert.equal(h.click().defaultPrevented, true)
  await settled()
  assert.equal(h.markdownPanels.length, 0)
  assert.ok(h.errors.some(error => error.severity === 'error' && error.title))
  h.dom.window.close()
})

function pointerHarness(html) {
  const state = setup(html)
  const claimed = []
  const globals = {
    ...state.globals, CHAT_DOC_LINK_SELECTOR: state.links.CHAT_DOC_LINK_SELECTOR, chatPlaceLink: state.links.chatPlaceLink, chatRecordReference: state.links.chatRecordReference,
    logEl: state.dom.window.document.querySelector('main'),
    editor: { getCurrentToolId: () => 'select', markEventAsHandled() {}, getShape: () => undefined },
    isSelectedRef: { current: false }, agentNamesRef: { current: {} }, agentExactNamesRef: { current: {} },
    liveEvents: [], isTouchLikePointer: () => false, senderDragEditor: undefined, senderDragFrame: undefined,
    ctxRef: { current: {} }, getFleetAgentNickColor: () => '#888',
    claimDrag: drag => claimed.push(drag), timeShort, canonicalEventReference: canonical.canonicalEventReference,
  }
  const down = evaluateFunction('FleetChatShape.tsx', 'onPointerDown', globals, 'const isDraggable')
  return { ...state, claimed, down: (button, extra = {}) => down({ target: state.target, button, clientX: 5, clientY: 6, pointerId: 1, ...extra }) }
}

test('a chat drag only follows its own pointer while pressed and ends on a missed release', () => {
  const { window } = new JSDOM()
  const { document } = window
  const exports = {}
  runInNewContext(compile(read('dragCoordinator.ts')), { exports, window, document })
  const drag = exports.dragCoordinator
  const events = []
  const claim = () => drag.claim(() => events.push('move'), () => events.push('drop'), () => events.push('cancel'), 5)
  const emit = (type, pointerId, buttons) => document.dispatchEvent(Object.assign(new window.Event(type), { pointerId, pointerType: 'mouse', buttons }))
  claim()
  emit('pointermove', 6, 1)
  emit('pointerup', 6, 0)
  emit('pointercancel', 6, 0)
  assert.deepEqual(events, [])
  emit('pointermove', 5, 0)
  emit('pointerup', 5, 0)
  assert.deepEqual(events, ['cancel'])
  assert.equal(drag.isActive, false)
  claim()
  emit('pointermove', 5, 1)
  emit('pointerup', 5, 0)
  assert.deepEqual(events, ['cancel', 'move', 'drop'])
  window.close()
})

test('only primary presses claim agent and reference drags; modified links remain native', () => {
  for (const html of [
    '<span class="agent-nick" data-agent-id="fleet:writer">writer</span>',
    autoDereferenceChatHtml('<p>chat#10000001</p>').slice(3, -4),
    '<a class="chat-link" data-doc-url="/docs/course/page.html" data-line="420" href="/docs/course/page.html#L420">place</a>',
  ]) {
    const h = pointerHarness(html)
    h.down(2)
    h.down(1)
    assert.equal(h.claimed.length, 0)
    if (h.target.tagName === 'A') {
      h.down(0, { ctrlKey: true })
      h.down(0, { metaKey: true })
      assert.equal(h.claimed.length, 0)
    }
    h.down(0)
    assert.equal(h.claimed.length, 1, 'positive control: primary press claims the same element')
  }
})

test('rendered message and task references carry their own identity through drag', () => {
  for (const [text, type] of [['chat#10000001', 'msg'], ['#10000001', 'msg'], ['fleet:abcd-mw123456', 'task']]) {
    const h = pointerHarness(autoDereferenceChatHtml(text))
    h.down(0)
    assert.equal(h.claimed[0].pillType, type)
    assert.equal(h.claimed[0].value, text)
    assert.equal(h.claimed[0].content, text)
  }
})

test('current, historical and included-file place links open in a browser tab without spawning inline cards', async () => {
  for (const [href, expectedUrl] of [
    ['/docs/course/decks/lecture.html#L420', 'https://app.example.test/docs/course/decks/lecture.html#L420'],
    ['/docs/course/history/shadow-abcdef1/quarto/chapter.html#L420', 'https://app.example.test/docs/course/history/shadow-abcdef1/quarto/chapter.html#L420'],
    ['/docs/course/chapter.html#L420-L440@shared/example.qmd', 'https://app.example.test/docs/course/chapter.html#L420@shared/example.qmd'],
  ]) {
    const h = pointerHarness(`<a class="chat-link" data-doc-url="${href.split('#')[0]}" data-line="420" href="${href}"><em>this place</em></a>`)
    h.down(0)
    const place = h.links.chatPlaceLink(h.target.firstElementChild)
    assert.equal(h.claimed[0].value, `tlda:${place.placeHref}`)
    assert.equal(place.placeHref, new URL(expectedUrl).pathname + new URL(expectedUrl).hash)
    assert.equal(place.title, 'this place')
    const editor = { markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main' }
    assert.equal(h.api.openChatPlaceLink(editor, h.target), true)
    await settled()
    assert.equal(h.opened.length, 0, 'no inline-doc card created')
    assert.equal(h.tabs[0][0], expectedUrl)
    assert.equal(h.target.getAttribute('href'), href, 'native link destination stays intact')
  }
})

test('slide and fragment links retain their exact place when opened in a browser tab', async () => {
  for (const href of ['/docs/course/deck.html#their-peers', '/docs/course/deck.html#their-peers:frame-2', '/docs/course/history/shadow-abcdef1/quarto/deck.html#their-peers:frame-2']) {
    const h = pointerHarness(`<a class="chat-link" data-doc-url="${href.split('#')[0]}" data-slide="their-peers" href="${href}">Peers</a>`)
    h.down(0)
    const place = h.links.chatPlaceLink(h.target)
    assert.equal(h.claimed[0].value, `tlda:${href}`)
    assert.equal(place.placeHref, href)
    assert.equal(h.api.openChatPlaceLink({ markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main' }, h.target), true)
    await settled()
    assert.equal(h.opened.length, 0, 'no inline-doc card created')
    assert.equal(h.tabs[0][0], `https://app.example.test${href}`)
  }
})

test('external, project, and build-internal _assets links are not document place links', () => {
  for (const html of [
    '<a class="chat-link" data-doc-url="/docs/course/chapter.html" data-line="420" href="https://elsewhere.example/docs/course/chapter.html#L420">link</a>',
    '<a class="chat-link" href="/?project=course">link</a>',
    '<a class="chat-link" data-doc-url="/docs/nsw-book-demo/_assets/mx89ylos-1/reader/decks/nsw-identification-nov03.html" href="/docs/nsw-book-demo/_assets/mx89ylos-1/reader/decks/nsw-identification-nov03.html">deck</a>',
  ]) {
    const h = setup(html)
    assert.equal(h.links.chatPlaceLink(h.target), null)
  }
  assert.equal(parseDocPlace('/docs/nsw-book-demo/_assets/mx89ylos-1/reader/decks/nsw-identification-nov03.html'), null)
  const h = renderedSearchHarness([conversationResult('[deck](/docs/nsw-book-demo/_assets/mx89ylos-1/reader/decks/nsw-identification-nov03.html)')])
  const assetLink = h.dom.window.document.querySelector('.message-body a')
  assert.equal(assetLink.hasAttribute('data-doc-url'), false, '_assets link must not be tagged as a doc-place link')
  assert.equal(h.click({}, assetLink).defaultPrevented, false, '_assets link stays a native browser link')
  h.dom.window.close()
})

test('a non-Markdown document link opens its rendered page in a browser tab instead of an inline card', async () => {
  for (const [route, page, expectedUrl] of [
    ['/docs/course/app/chapters/chapter.html', '/docs/course/chapters/chapter.html', 'https://app.example.test/docs/course/chapters/chapter.html'],
    ['/docs/other/app/chapters/chapter.html#L420', '/docs/other/chapters/chapter.html', 'https://app.example.test/docs/other/chapters/chapter.html#L420'],
    ['/docs/course/app/chapters/chapter.html#warm-up', '/docs/course/chapters/chapter.html', 'https://app.example.test/docs/course/chapters/chapter.html#warm-up'],
    ['/docs/course/chapters/chapter.html', '/docs/course/chapters/chapter.html', 'https://app.example.test/docs/course/chapters/chapter.html'],
  ]) {
    const h = pointerHarness(`<a class="chat-link" target="_blank" data-doc-url="${page}" href="${route}">the chapter</a>`)
    h.down(0)
    assert.equal(h.claimed.length, 1, `${route}: a primary press claims the link`)
    assert.equal(h.api.openChatPlaceLink({ markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main' }, h.target), true)
    await settled()
    assert.equal(h.opened.length, 0, `${route}: no inline-doc card created`)
    assert.equal(h.tabs[0][0], expectedUrl)
    assert.equal(h.target.getAttribute('href'), route, 'a modified click still opens the workspace')
    h.down(0, { metaKey: true })
    assert.equal(h.claimed.length, 1, 'a modified press stays the browser\'s')
  }
})

test('Markdown links from either project and source chips all open the native Markdown panel', async () => {
  for (const owner of ['course', 'other']) {
    const href = `/docs/${owner}/app/notes/proposal.html#whole-proposal`
    const h = setup(`<a class="chat-link" data-doc-url="/docs/${owner}/notes/proposal.html" href="${href}">proposal</a>`)
    h.imports['./document-download.mjs'].documentSourceFile = async () => ({ owner, file: 'notes/proposal.md' })
    const editor = { markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main' }
    assert.equal(h.api.openChatPlaceLink(editor, h.target), true)
    assert.equal(h.api.openChatPlaceLink(editor, h.target), true, 'a repeated click is consumed while opening')
    await settled()
    assert.equal(h.opened.length, 0, 'no inline document card is created')
    assert.equal(h.markdownPanels.length, 1)
    assert.equal(h.markdownPanels[0][5], `/docs/${owner}/notes/proposal.html`)
    assert.deepEqual({ ...h.markdownPanels[0][6] }, { kind: 'slide', slideId: 'whole-proposal' })
    assert.equal(h.markdownPanels[0][4].sharedDocPath, 'notes/proposal.md')
    assert.equal(h.requests.length, 0, 'a rendered link does not attach or synchronize another source')
    await h.api.openChatDocument(editor, { x: 5, y: 6 }, `/docs/${owner}/notes/proposal.html#L12`, 'proposal')
    assert.equal(h.markdownPanels.length, 2, 'the drag action uses the same panel')
    assert.deepEqual({ ...h.markdownPanels[1][6] }, { kind: 'line', line: 12 })
  }
  const h = setup()
  for (const sourcePath of ['notes/proposal.md', '/author/checkout/notes/proposal.md']) {
    await h.api.openLiveMarkdownViewer({ mainEditor: { getShape: () => undefined }, clientPoint: { x: 5, y: 6 }, title: 'proposal', sourcePath,
      sourceUrl: '/api/file?path=uploads/proposal.md', projectName: 'course', logPrefix: 'test' })
  }
  assert.equal(h.markdownPanels.length, 2, 'relative and sender-local chips resolve live documents')
  assert.equal(h.opened.length, 2, 'both open the annotation viewer')
})

test('clicked Markdown links open beside the chat, and dropped ones make a panel where they are dropped', async () => {
  const h = setup('<a class="chat-link" data-doc-url="/docs/course/proposal.html" href="/docs/course/app/proposal.html#whole-proposal">proposal</a>')
  h.dom.window.innerWidth = 1200
  h.dom.window.innerHeight = 836
  h.imports['../wm/editor-host-bridge'].getHudEditor = () => ({})
  h.imports['../wm/viewport-coordinates'].clientPointToPage = (_editor, point, viewport) => viewport === 'wm:fleet-hud'
    ? { x: point.x - 57467, y: point.y + 59588 }
    : { x: point.x / 2 - 100, y: point.y / 2 - 500 }
  h.imports['./document-download.mjs'].documentSourceFile = async () => ({ owner: 'course', file: 'proposal.md' })
  const rect = { left: 267, right: 1027, top: 700, bottom: 717, width: 760, height: 17 }
  h.target.getBoundingClientRect = () => rect
  const editor = { markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main', getShape: () => undefined }
  h.api.openChatPlaceLink(editor, h.target)
  await settled()
  assert.deepEqual({ ...h.markdownPanels[0][1] }, { x: 1043, y: 700 }, 'the viewer is placed on the screen')
  await h.api.openChatMarkdownColumn({ editor, sourceShapeId: 'shape:chat', title: 'uploaded', sourceEl: h.target,
    sourcePath: '/author/proposal.md', sourceUrl: '/api/file?path=uploads/proposal.md', projectName: 'course', logPrefix: 'test' })
  assert.deepEqual({ ...h.markdownPanels[1][1] }, { x: 1043 / 2 - 100, y: 700 / 2 - 500 }, 'source chips create a document in the document viewport')
  await h.api.openChatDocument(editor, { x: 1043, y: 700 }, '/docs/course/proposal.html', 'dropped')
  assert.deepEqual({ ...h.markdownPanels[2][1] }, { x: 1043 - 57467, y: 700 + 59588 }, 'a drop keeps its exact pointer position in the destination frame')
  h.imports['../wm/editor-host-bridge'].getHudEditor = () => null
  h.api.openChatPlaceLink(editor, h.target)
  await settled()
  assert.deepEqual({ ...h.markdownPanels[3][1] }, { x: 1043, y: 700 })
  h.imports['./document-download.mjs'].documentSourceFile = async () => ({ owner: 'course', file: 'chapter.qmd' })
  const openedBefore = h.opened.length
  h.api.openChatPlaceLink(editor, h.target)
  await settled()
  assert.equal(h.opened.length, openedBefore, 'non-Markdown links do not create inline-doc cards')
  assert.equal(h.tabs.at(-1)[0], 'https://app.example.test/docs/course/proposal.html#whole-proposal')
})

test('dropping a Markdown chip opens the same native panel, carrying its uploaded source through resolution', async t => {
  const resolutions = []
  const refused = 'The sender’s checkout is unavailable on mini:testing.'
  const h = markdownIdentityHarness(async (_url, init) => {
    const { event } = JSON.parse(init.body)
    if (event === '36') return Response.json({ error: refused }, { status: 502 })
    const result = event
      ? { kind: 'source-part', sourceProject: 'paper', sourcePath: 'notes/proposal.md', outputFile: 'sources/link.html' }
      : { outputFile: 'notes/proposal.html' }
    return { ok: true, json: async () => ({ ok: true, ...result }) }
  })
  t.after(() => h.dom.window.close())
  const open = evaluateFunction('FleetPillShape.tsx', 'createMarkdownDocviewShapeFromPill', {
    reportArtifactNameCandidate: (_url, path) => path,
    openProjectName: () => 'course',
    resolveLiveMarkdown: (...args) => { resolutions.push(args); return h.api.resolveLiveMarkdown(...args) },
    createMarkdownDocviewFromContent: h.panel,
    markdownBasenameFallback: () => 'proposal',
    chatFileOpenError: h.api.chatFileOpenError,
    console: { error() {} },
    createDocCard: () => assert.fail('Markdown drops must not open an inline card'),
  })
  const pill = { props: { value: 'file:/author/proposal.md' }, meta: { fileUrl: '/api/file?path=uploads/proposal.md' } }
  const point = { x: 10, y: 20 }
  assert.equal(await open(h.editor, point, pill), true)
  assert.equal(await open(h.editor, point, { ...pill, meta: { ...pill.meta, sourceMessage: '35' } }), true)
  const errors = []
  assert.equal(await open(h.editor, point, { ...pill, meta: { ...pill.meta, sourceMessage: '36' } }, undefined, message => errors.push(message)), true)
  const args = ['course', '/author/proposal.md', 'proposal.md', pill.meta.fileUrl, undefined]
  assert.deepEqual(resolutions, [[...args, undefined], [...args, '35'], [...args, '36']])
  assert.deepEqual(errors, [`Could not open proposal.md: ${refused}`])
  const panels = [...h.records.values()].filter(shape => shape.type === 'fleet-docview')
  assert.equal(panels.length, 2)
  const [local, linked] = panels.map(panel => h.records.get(panel.props.targetShapeId))
  assert.equal(local.props.url, '/docs/course/notes/proposal.html')
  assert.equal(linked.props.url, '/docs/course/sources/link.html')
  assert.equal(linked.meta.spatialWorldIdentity, JSON.stringify(['source', 'paper', 'notes/proposal.md']))
})

test('hover starts the existing source lookup; clicking consumes it and leaving discards it', async () => {
  const h = setup('<a class="chat-link" data-doc-url="/docs/course/proposal.html" href="/docs/course/app/proposal.html">proposal</a>')
  let reads = 0, finishRead
  h.imports['./document-download.mjs'].documentSourceFile = () => {
    reads++
    return new Promise(resolve => { finishRead = resolve })
  }
  h.api.prefetchChatDocument(h.target)
  h.api.prefetchChatDocument(h.target)
  assert.equal(reads, 1, 'pointer movement within the same link does not duplicate the read')
  h.api.openChatPlaceLink({ markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main' }, h.target)
  assert.equal(reads, 1, 'the click shares the pending hover lookup')
  assert.equal(h.markdownPanels.length, 0)
  finishRead({ owner: 'course', file: 'proposal.md' })
  await settled()
  assert.equal(h.markdownPanels.length, 1)
  h.api.prefetchChatDocument(h.target)
  h.api.forgetPrefetchedChatDocument(h.target)
  h.api.prefetchChatDocument(h.target)
  assert.equal(reads, 3, 'a new hover reads current source metadata, not an old cached result')
})

test('a document shared in a live message is pre-opened on arrival, bounded and evicted', async () => {
  const link = n => `<a class="chat-link" data-doc-url="/docs/course/doc${n}.html" href="/docs/course/app/doc${n}.html">doc${n}</a>`
  const h = setup(`<div class="chat-line" data-msg-id="7" data-msg-from="fleet:writer">${link(0)}</div>`
    + `<div class="chat-line" data-msg-id="8" data-msg-from="reader">${link(1)}</div>`)
  const reads = []
  h.imports['./document-download.mjs'].documentSourceFile = async ({ url }) => { reads.push(url); return { owner: 'course', file: 'doc.md' } }
  const root = h.dom.window.document.querySelector('main')
  const editor = { markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main' }
  const shared = root.querySelector('a')
  h.api.noteSharedChatMessages([{ _dbId: 7, from: 'fleet:writer' }, { _dbId: 8, from: 'reader' }], ['reader-id', 'reader'])
  h.api.preopenSharedChatDocuments(root)
  assert.deepEqual(reads, ['/docs/course/doc0.html'], 'the arriving share runs the click\'s lookup; my own message does not')
  h.api.preopenSharedChatDocuments(root)
  assert.equal(reads.length, 1, 'a re-render does not pre-open the same message again')
  h.api.openChatPlaceLink(editor, shared)
  await settled()
  assert.equal(reads.length, 1, 'the click uses the pre-opened lookup')
  assert.equal(h.markdownPanels.length, 1)
  h.api.openChatPlaceLink(editor, shared)
  await settled()
  assert.equal(reads.length, 2, 'a click consumes the pre-open')

  // Bound: a burst keeps only the newest SHARED_PREOPEN_LIMIT pre-opens.
  const limit = h.api.SHARED_PREOPEN_LIMIT
  const burst = Array.from({ length: limit + 2 }, (_, i) => `<div data-msg-id="${100 + i}">${link(10 + i)}</div>`).join('')
  root.insertAdjacentHTML('beforeend', burst)
  h.api.noteSharedChatMessages(Array.from({ length: limit + 2 }, (_, i) => ({ _dbId: 100 + i, from: 'fleet:writer' })), ['reader'])
  reads.length = 0
  h.api.preopenSharedChatDocuments(root)
  assert.equal(reads.length, limit, 'no more than the limit are pre-opened at once')
  const oldest = root.querySelector('[data-msg-id="102"] a'), newest = root.querySelector(`[data-msg-id="${101 + limit}"] a`)
  reads.length = 0
  h.api.openChatPlaceLink(editor, newest)
  await settled()
  assert.equal(reads.length, 0, 'a held pre-open serves the click')

  // Eviction: once the TTL has passed, the next arrival evicts the held
  // pre-opens and a click reads current metadata again.
  root.insertAdjacentHTML('beforeend', `<div data-msg-id="200">${link(99)}</div>`)
  h.api.noteSharedChatMessages([{ _dbId: 200, from: 'fleet:writer' }], ['reader'])
  h.api.preopenSharedChatDocuments(root, Date.now() + h.api.SHARED_PREOPEN_TTL_MS)
  reads.length = 0
  h.api.openChatPlaceLink(editor, oldest)
  await settled()
  assert.deepEqual(reads, ['/docs/course/doc12.html'], 'an expired pre-open is evicted')

  // Wiring: live arrivals are noted and rendered rows pre-open.
  assert.match(chatSource, /meta\.reason === 'live'\) noteSharedChatMessages\(/)
  assert.match(chatSource, /applyChatMarks\(el\)\n\s*preopenSharedChatDocuments\(el\)/)
})

test('a place link to a page the server does not have reports the hover\'s 404 on click, not a "Not built" card', async () => {
  // Row 9: a LaTeX project's preamble line has no page. Row 13: a PDF project
  // has no `.html` route. Both projects are built; the address is what is missing.
  for (const [href, file] of [['/docs/paper/main.html#L40', 'main.tex'], ['/docs/paper-pdf/paper.html', 'paper.pdf']]) {
    const heads = []
    const [page, hash = ''] = href.split('#')
    const route = page.replace(/^\/docs\/([^/]+)\//, '/docs/$1/app/') + (hash ? `#${hash}` : '')
    const h = setup(`<a class="chat-link" target="_blank" data-doc-url="${page}" href="${route}">place</a>`, {}, async (url, init) => {
      if (init?.method === 'HEAD') { heads.push(url); return { ok: false, status: 404 } }
      return { ok: true, json: async () => ({}) }
    })
    h.imports['./document-download.mjs'].documentSourceFile = async () => ({ owner: href.split('/')[2], file })
    const errors = []
    assert.equal(h.api.openChatPlaceLink({ markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main' }, h.target, null, error => errors.push(error)), true)
    for (let i = 0; i < 5; i++) await settled()
    assert.deepEqual(heads, [`https://app.example.test${href}`], `${href}: the click checks the address the hover checks`)
    assert.deepEqual(errors, ['Could not open place: Document unavailable (HTTP 404).'], `${href}: the click reports the hover's finding`)
    assert.equal(h.opened.length, 0, `${href}: no card that can only say "Not built"`)
  }
})

test('chat and paper report a missing Markdown destination even when the panel opened', async () => {
  const url = '/docs/course/notes.html'
  const href = url + '#line-656'
  const h = setup(`<a class="chat-link" data-doc-url="${url}" href="${href}">Section 6</a>`)
  const editor = { markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main' }
  const errors = []
  const report = message => errors.push(message)
  const focusError = 'The document opened, but line 656 was missing.'
  h.imports['./document-download.mjs'].documentSourceFile = async () => ({ owner: 'course', file: 'notes.md' })
  h.imports['./FleetPillShape'].showMarkdownDocument = async () => ({ shapeId: 'shape:page', focusError })
  assert.equal(h.api.openChatPlaceLink(editor, h.target, null, report), true)
  await settled()
  assert.deepEqual(errors, [focusError])
  h.api.openPaperDocumentLink(editor, { x: 1, y: 2 }, href, report)
  await settled()
  assert.deepEqual(errors, [focusError, focusError])
  h.imports['./FleetPillShape'].showMarkdownDocument = async () => ({ shapeId: 'shape:page' })
  h.api.openChatPlaceLink(editor, h.target, null, report)
  await settled()
  assert.equal(errors.length, 2)
  assert.equal(h.tabs.length, 0)
  h.dom.window.close()
})

test('a failed hover lookup is reported on click without opening a misleading card', async () => {
  const h = setup('<a class="chat-link" data-doc-url="/docs/course/proposal.html" href="/docs/course/proposal.html">proposal</a>')
  h.imports['./document-download.mjs'].documentSourceFile = async () => { throw new Error('Source metadata answered HTTP 503') }
  h.api.prefetchChatDocument(h.target)
  await settled()
  const errors = []
  h.api.openChatPlaceLink({ markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main' }, h.target, null, error => errors.push(error))
  await settled()
  assert.deepEqual(errors, ['Could not open proposal: Source metadata answered HTTP 503'])
  assert.equal(h.opened.length, 0)
  assert.equal(h.markdownPanels.length, 0)
  assert.equal(h.target.hasAttribute('aria-busy'), false)
})

test('the native Markdown panel waits for its document load before focusing, even with an existing iframe', async () => {
  const dom = new JSDOM('<h2 id="whole-proposal">The whole proposal</h2>', { url: 'https://app.example.test/' })
  const element = dom.window.document.querySelector('h2')
  let parentLaidOut = false
  element.getBoundingClientRect = () => ({ top: parentLaidOut ? 400 : 0 })
  const panels = [], updates = []
  let finishLoad
  const loaded = new Promise(resolve => { finishLoad = resolve })
  const page = {
    window: dom.window, URL,
    createTemporaryMarkdownColumn: async () => ({ shapeId: 'shape:page', url: '/docs/course/notes/proposal.html' }),
    createFleetShape: async (...args) => { panels.push(args); return 'shape:panel' },
    MARKDOWN_DOCVIEW_W: 650, MARKDOWN_DOCVIEW_H: 450,
    htmlIframeElements: new Map([['shape:page', { contentDocument: dom.window.document, contentWindow: { innerWidth: 800, scrollY: 0 },
      getBoundingClientRect: () => { parentLaidOut = true; return { width: 650, height: 450 } },
    }]]),
    appendToken: url => url,
    whenHtmlIframeLoaded: (_id, url) => {
      assert.equal(url, 'https://app.example.test/docs/course/notes/proposal.html?_tldaShape=shape:page')
      return { loaded, dispose() {} }
    },
    placeElement: (doc, place) => doc.getElementById(place.slideId),
  }
  for (const name of ['markdownPlaceTop', 'showDocviewFrom']) page[name] = evaluateFunction('FleetPillShape.tsx', name, page)
  const open = evaluateFunction('FleetPillShape.tsx', 'createMarkdownDocviewFromContent', page)
  const opening = open({ getShape: () => ({ props: { w: 800 } }), updateShape: update => updates.push(update) },
    { x: 10, y: 20 }, 'proposal', '', {}, '/docs/course/notes/proposal.html', { kind: 'slide', slideId: 'whole-proposal' })
  await settled()
  assert.equal(updates.length, 0, 'an existing iframe is not evidence that this document finished loading')
  finishLoad(true)
  await opening
  assert.equal(panels.length, 1)
  assert.equal(panels[0][1], 'fleet-docview')
  assert.equal(updates.length, 1)
  assert.equal(updates[0].id, 'shape:panel')
  assert.equal(updates[0].props.yTop, 376)
  assert.equal(updates[0].props.useFullBounds, false)
})

test('a shared file that is not Markdown opens in a browser tab instead of spawning an inline card', () => {
  for (const [path, icon] of [['report.pdf', '📕'], ['decks/deck.qmd', '📎'], ['plot.html', '📎'], ['data.csv', '📎'], ['proof.lean', '📎']]) {
    const url = `/api/file?path=${encodeURIComponent(`/uploads/${path}`)}`
    const h = setup(`<a class="ref-chip ref-chip-doc" href="${url}" data-path="${path}" data-url="${url}"><span class="ref-chip-doc-icon">${icon}</span>${path.split('/').pop()}</a>`)
    assert.equal(h.api.openChatFileCard({ markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main' }, h.target), true, path)
    assert.equal(h.opened.length, 0, `${path}: no inline-doc card created`)
    assert.equal(h.tabs[0][0], `https://app.example.test${url}`)
  }
  for (const html of [
    '<a class="ref-chip ref-chip-doc" data-path="notes.md" data-url="/api/file?path=%2Fuploads%2Fnotes.md">notes.md</a>',
    '<a class="ref-chip ref-chip-doc" data-path="x.pdf" data-url="https://elsewhere.example/x.pdf">x.pdf</a>',
    '<span class="ref-chip ref-chip-doc src-chip" data-path="x.qmd" data-url="/api/file?path=x.qmd">x.qmd</span>',
  ]) {
    const h = setup(html)
    assert.equal(h.api.openChatFileCard({ markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main' }, h.target), false, html)
    assert.equal(h.opened.length, 0)
    assert.equal(h.tabs.length, 0)
  }
})

test('message clicks resolve the exact event; task clicks resolve the original delegation', async () => {
  const h = setup()
  await h.api.openChatRecordReference('editor', { x: 12, y: 13 }, 'chat#10000001')
  assert.equal(h.requests[0], '/api/events/chat/10000001')
  assert.equal(h.opened[0][3], '10000001')
  await h.api.openChatRecordReference('editor', { x: 12, y: 13 }, 'fleet:abcd-mw123456')
  assert.equal(h.opened[1][3], '101', 'opens original delegation, not a later transfer')
  assert.equal(h.opened[1][2][0][0][1], 'writer', 'uses the task assignee conversation')
})

test('a pressed task opens beside the chat it was pressed in, and the next one in the same chat', async () => {
  const size = { w: 400, h: 600 }
  let shapes = [], drafts = []
  const made = [], removed = []
  const editor = { getCurrentPageShapes: () => shapes, getViewportScreenBounds: () => ({ w: 1400, h: 900 }), deleteShapes: ids => removed.push(...ids) }
  const h = setup('', {
    '../wm/editor-host-bridge': { getHudEditor: () => editor },
    './fleet-panel-registry': { FLEET_TOOL_DIMS: { 'fleet-chat': size } },
    './fleet-placement': { panelForPress: () => 'as before' },
    './fleet-layout-sizing': { currentVisibleViewportSize: () => null, fitPanelOnScreen: rect => rect },
    './fleet-ownership': { isMyFleetShape: () => true },
    '../stores/composerDraftStore': { chatDraftTargets: () => drafts },
    './fleet-utils': {
      createHudPanel: (_editor, _type, rect, _props, meta) => made.push({ rect, meta }),
      createOwnedFleetPanelShape: (_editor, shape) => made.push(shape),
    },
  })
  const press = (left, right) => h.api.openChatRecordReference(editor, { x: 0, y: 400 }, 'fleet:abcd-mw123456', 'press', { shapeId: 'shape:here', rect: { left, right } })
  await press(100, 600)
  assert.equal(made[0].rect.x, 616, 'on the right where there is room')
  await press(700, 1300)
  assert.equal(made[1].rect.x, 284, 'otherwise on the left')
  await press(200, 1300)
  assert.equal(made[2].rect, 'as before', 'and with room on neither side, as before')

  shapes = [{ id: 'shape:opened', x: 5, y: 6, meta: { openedByPress: true }, props: size }]
  await press(100, 600)
  assert.deepEqual([removed, made[3].x, made[3].y], [['shape:opened'], 5, 6])
  drafts = ['gardener']
  await press(100, 600)
  assert.deepEqual([made[4].rect.x, made[4].rect.y], [656, 140], 'a chat with something half-written is left alone, and in sight')
  assert.deepEqual(removed, ['shape:opened'])
})

test('a shared message in the HUD opens a chat at the client point with its message anchor', async () => {
  const editor = {}
  const point = { x: 730, y: 340 }
  const size = { w: 400, h: 600 }
  const rect = { x: 530, y: 40, ...size }
  const dropRect = { x: 530, y: 640, ...size }
  const place = result => (ed, at, dims) => {
    assert.equal(ed, editor)
    assert.equal(at, point)
    assert.equal(dims, size)
    return result
  }
  const panels = []
  const h = setup('', {
    '../wm/editor-host-bridge': { getHudEditor: () => editor },
    '../wm/viewport-coordinates': { clientPointToPage: () => assert.fail('document camera used for HUD opening') },
    './fleet-panel-registry': { FLEET_TOOL_DIMS: { 'fleet-chat': size } },
    './fleet-placement': {
      panelForPress: place(rect),
      panelPreview: place(dropRect),
    },
    './fleet-utils': { createHudPanel: (...args) => panels.push(args) },
  })
  await h.api.openChatRecordReference(editor, point, 'chat#10000001')
  assert.equal(h.opened.length, 0)
  assert.equal(panels.length, 1)
  const [ed, type, bounds, props, meta] = panels[0]
  assert.equal(ed, editor)
  assert.equal(type, 'fleet-chat')
  assert.equal(bounds, rect)
  assert.equal(props.filter[0][0][1], 'writer')
  assert.equal(meta.homeMessage, '10000001')
  // A drop lands where its outline showed, even partly off screen.
  await h.api.openChatRecordReference(editor, point, 'chat#10000001', 'drop')
  assert.equal(panels[1][2], dropRect)
})

test('unavailable records do not create misleading empty conversations', async () => {
  const h = setup()
  await assert.rejects(h.api.openChatRecordReference('editor', { x: 0, y: 0 }, 'chat#10000002'), /message unavailable/)
  assert.equal(h.opened.length, 0)
})

// The production createMiniChat, with the canvas and anchor lookup replaced.
function realMiniChat(created) {
  const exports = {}
  runInNewContext(compile(readFileSync(new URL('../src/shapes/MiniChatShape.tsx', import.meta.url), 'utf8')), {
    exports, Date, require: name => ({
      tldraw: { BaseBoxShapeUtil: class {}, createShapeId: () => `shape:mini${created.length}` },
      react: React,
      '../../shared/shapes/fleet-panel-schema.mjs': { fleetChatProps: {} },
      '../fleet/fleet-data.mjs': { getHumanId: () => 'reader' },
      './FleetChatShape': { FleetChatComponent: () => null },
      '../noteSourceAnchor': { noteSourceAnchorMeta: async () => ({ anchor: 'line' }) },
      './miniChatType': { MINI_CHAT_TYPE, miniChatClassName },
    })[name],
  })
  return exports.createMiniChat
}

// Whether the chat root the shape renders shows its composer under the app's
// stylesheet (FleetHUD.css carries the mini-chat composer rule).
function composerShown(shape) {
  const css = readFileSync(new URL('../src/overlays/FleetHUD.css', import.meta.url), 'utf8')
  const dom = new JSDOM(`<style>${css}</style><div class="fleet-shape fleet-chat-shape${miniChatClassName(shape)}"><div class="fleet-chat-input-area"><textarea></textarea></div></div>`)
  const area = dom.window.document.querySelector('.fleet-chat-input-area')
  return dom.window.getComputedStyle(area).display !== 'none'
}

test('a chat opened from a reference renders its composer; a peeled message stays history only', async () => {
  const created = []
  const editor = { createShape: shape => created.push(shape) }
  const createMiniChat = realMiniChat(created)
  const h = setup('', { './MiniChatShape': { createMiniChat } })
  // Without a HUD, opening a reference still gives the reader a composer.
  await h.api.openChatRecordReference(editor, { x: 12, y: 13 }, 'chat#10000001')
  await h.api.openChatRecordReference(editor, { x: 12, y: 13 }, 'fleet:abcd-mw123456')
  for (const shape of created) {
    assert.equal(shape.type, MINI_CHAT_TYPE)
    assert.ok(shape.meta.homeMessage, 'still opens at the referenced message')
    assert.equal(composerShown(shape), true, `${shape.meta.homeMessage}: composer renders`)
  }
  // Control: a message dragged out of a chat peels a history-only card.
  await createMiniChat(editor, { x: 0, y: 0 }, [[['to', 'writer']]], '42')
  assert.equal(composerShown(created.at(-1)), false, 'peeled mini chat has no composer')
  assert.equal(composerShown({ type: 'fleet-chat' }), true, 'an ordinary chat has its composer')
})

function dropHarness(value, pillType, overChat, hit = null) {
  const inserts = [], destinations = [], opened = []
  const pill = { id: 'shape:pill', type: 'fleet-pill', props: { pillType, value, displayName: value }, meta: {} }
  const chat = { id: 'shape:chat', type: 'fleet-chat' }
  const editor = {
    getShape: () => pill, markHistoryStoppingPoint() {},
    getCurrentPageShapes: () => overChat ? [chat] : [],
    isShapeHidden: () => false,
    getShapeAtPoint: () => hit,
    getShapePageBounds: () => ({ x: 0, y: 0, w: 400, h: 600 }),
    screenToPage: point => point,
  }
  const globals = {
    window: {}, isFleetPillRecord: shape => shape === pill,
    filterDropPreview: {}, FLEET_TYPES: new Set(['fleet-chat']),
    fleetShapesUnderPointer: () => overChat ? [{ shape: chat }] : [],
    ...canonical, chipContentStore: new Map(),
    chatInsertBus: { dispatchEvent: event => {
      inserts.push(event.detail.text)
      destinations.push(event.detail.chatId)
    } },
    CustomEvent: class { constructor(_, options) { this.detail = options.detail } },
    pagePointToClient: (_, point, viewport) => viewport === 'hud' ? { x: point.x, y: point.y + 100 } : point,
    finishWMDrop: (payload, point) => {
      if (!overChat || payload.kind !== 'chat-composer-item' || point.y < composerTop || point.y > 695) return false
      payload.data.commit(chat.id)
      return true
    },
    openChatRecordReference: async (...args) => opened.push(args),
  }
  globals.isChatCanvasDrop = evaluateFunction('FleetPillShape.tsx', 'isChatCanvasDrop', {
    FLEET_TYPES: globals.FLEET_TYPES,
    document: { elementFromPoint: () => ({ closest: selector => selector === '.tl-canvas' }) },
  })
  const drop = evaluateFunction('FleetPillShape.tsx', 'dropPillOnTarget', globals)
  let composerTop = 665
  return { inserts, destinations, opened, run: (y = 590, top = 665) => {
    composerTop = top
    return drop(editor, pill.id, value, { x: 10, y }, { viewportId: 'hud' }, value)
  } }
}

test('timestamp drops follow the visible composer as a draft grows and shrinks', async () => {
  const ref = 'chat#10000001'
  const h = dropHarness(ref, 'msg', true)
  await h.run(480, 570) // Upper line of the expanded field, 120 page units from the bottom.
  assert.deepEqual(h.inserts, [ref])
  assert.deepEqual(h.destinations, ['shape:chat'])
  await h.run(555, 665) // Message log just above the collapsed field, within the last 60 units.
  assert.deepEqual(h.inserts, [ref])
  assert.deepEqual(h.opened, [])
})

test('composer drops insert canonical refs; canvas drops open records rather than file columns', async () => {
  for (const [value, type] of [['chat#10000001', 'msg'], ['#10000001', 'msg'], ['fleet:abcd-mw123456', 'task']]) {
    const composer = dropHarness(value, type, true)
    await composer.run()
    assert.deepEqual(composer.inserts, [value])
    const canvas = dropHarness(value, type, false)
    await canvas.run()
    assert.equal(canvas.opened[0][2], value)
  }
  const place = dropHarness('tlda:/docs/course/chapter.html#L420', 'doc', true)
  await place.run()
  assert.deepEqual(place.inserts, ['/docs/course/chapter.html#L420'])
})

test('a reference dropped on a mini chat or annotation cannot open another chat through it', async () => {
  for (const type of ['mini-chat', 'math-note', 'geo', 'svg-page']) {
    const h = dropHarness('chat#10000001', 'msg', false, { type })
    await h.run()
    assert.equal(h.opened.length, type === 'svg-page' ? 1 : 0, type)
    assert.equal(h.inserts.length, 0)
  }
})

test('a name tap can switch a conversation but cannot create one on desktop', () => {
  const existing = { id: 'shape:chat', type: 'fleet-chat' }
  const focus = evaluateFunction('FleetPillShape.tsx', 'focusExistingAgentChat', {
    defaultAgentChatTarget: () => ({ filter: [] }),
    fleetFilterForPillDrop: () => [],
    chatWithFilter: chats => chats[0],
    isMyFleetShape: () => true,
    retargetOwnedFleetChat: (_, chat) => chat.id,
  })
  const editor = { getShape: () => null, getCurrentPageShapes: () => [] }
  assert.equal(focus(editor, 'writer'), null)
  editor.getCurrentPageShapes = () => [existing]
  assert.equal(focus(editor, 'writer'), existing.id)
})

// The shared list, run with actions that record what was asked for.
const nothingHere = { goToProjectPlace: () => false, openOutline: () => false, openFile: () => false, showReference: () => false }
function followsWith(actions = {}, open = () => ({})) {
  const h = setup('')
  const calls = []
  h.dom.window.open = href => { calls.push(`tab ${href}`); return open(href) }
  const said = target => target.id || target.href || (target.element ? target.placeHref : target)
  const recorded = Object.fromEntries(['openPage', 'goToProjectPlace', 'openOutline', 'showAnnotation', 'openFile', 'openTask', 'openAgent', 'openAgentMode', 'showReference']
    .map(name => [name, target => {
      const answer = { ...nothingHere, ...actions }[name]?.(target)
      if (answer !== false) calls.push(`${name} ${said(target)}`)
      return answer
    }]))
  return { calls, follow: html => {
    h.dom.window.document.body.innerHTML = html
    return h.links.followLink(h.dom.window.document.querySelector('[data-pressed]') || h.dom.window.document.body.firstElementChild, recorded)
  } }
}

test('a link in chat opens once: here, in a tab, or left to the browser when it refuses the tab', () => {
  const outside = '<a class="chat-link" href="https://example.org/"><b data-pressed>page</b></a>'
  const allowed = followsWith()
  assert.equal(allowed.follow(outside), 'opened')
  assert.deepEqual(allowed.calls, ['tab https://example.org/'])
  assert.equal(followsWith({}, () => null).follow(outside), 'browser')
  const outline = followsWith({ openOutline: href => href.includes('outline=') })
  assert.equal(outline.follow('<a class="chat-link" href="https://example.org/?outline=main.tex">outline</a>'), 'opened')
  assert.deepEqual(outline.calls, ['openOutline https://example.org/?outline=main.tex'])
  const place = followsWith({ goToProjectPlace: () => true })
  assert.equal(place.follow('<a class="chat-link" id="here" href="/?project=course&page=2">page 2</a>'), 'opened')
  assert.deepEqual(place.calls, ['goToProjectPlace here'])
})

test('each kind of link asks the frontend for one thing', () => {
  const claims = { openFile: () => true, showReference: () => true }
  for (const [html, asked] of [
    ['<a class="chat-link" data-doc-url="/docs/course/chapter.html" href="/docs/course/app/chapter.html#L7">chapter</a>', 'openPage /docs/course/app/chapter.html#L7'],
    ['<span class="ref-chip ref-chip-annotation" id="note"><i data-pressed>Proof note</i></span>', 'showAnnotation note'],
    ['<span class="ref-chip ref-chip-doc" id="file" data-path="notes/proposal.md">proposal.md</span>', 'openFile file'],
    ['<span class="file-line-ref" id="line" data-file="chapter.qmd" data-line="7">chapter.qmd:7</span>', 'openFile line'],
    ['<span class="agent-nick" data-agent-id="fleet:writer"><b data-pressed>writer</b></span>', 'openAgent fleet:writer'],
    ['<span class="agent-nick" data-agent-id="fleet:writer"><i class="agent-mode-glyph" data-pressed>●</i></span>', 'openAgentMode fleet:writer'],
    ['<span class="doc-link" id="theorem">Theorem 4</span>', 'showReference theorem'],
  ]) {
    const link = followsWith(claims)
    assert.equal(link.follow(html), 'opened')
    assert.deepEqual(link.calls, [asked])
  }
})

test('plain words, and a reference to nothing here, open nothing', () => {
  for (const html of ['<p>words</p>', '<span class="doc-link">Theorem 99</span>', '<span class="ref-chip-doc">file</span>']) {
    const words = followsWith()
    assert.equal(words.follow(html), null)
    assert.deepEqual(words.calls, [])
  }
})

test('a shared message tap is consumed without opening a panel, while a task tap opens the task', () => {
  const tap = followsWith()
  for (const ref of ['chat#10000001', '#10000001', 'fleet:abcd-mw123456']) assert.equal(tap.follow(autoDereferenceChatHtml(ref)), 'opened')
  assert.deepEqual(tap.calls, ['openTask fleet:abcd-mw123456'])
})

test('a click and a press that never became a drag use the same list, and the browser does not repeat a link they followed', () => {
  const body = functionSource('FleetChatShape.tsx', 'onPointerUp', 'const drag = dragRef.current')
  assert.ok(body.includes('followChatLinkRef.current(downTargetEl)'))
  const handler = chatSource.slice(chatSource.indexOf('const handleDocLinkClick ='), chatSource.indexOf('  }, [followChatLink])'))
  assert.ok(handler.includes('followChatLink(e.target as HTMLElement)'))
  assert.ok(body.indexOf('suppressNativeChipClickUntilRef.current =') < body.indexOf('if (!drag.started)'), 'both tap and drag consume a synthesized click')
  const click = chatSource.slice(chatSource.indexOf('const onClick = (e: Event) => {'), chatSource.indexOf("el.addEventListener('pointerdown', onPointerDown)"))
  assert.ok(click.includes('closest?.(CHAT_DOC_LINK_SELECTOR)'), 'document links are recognized by the shared selector')
  assert.ok(click.indexOf('closest?.(CHAT_DOC_LINK_SELECTOR)') < click.indexOf('suppressNativeChipClickUntilRef.current'), 'cancel navigation even when suppressing a click')

  // Run the click that follows a press, for a followed link and for an unfollowed one.
  for (const followed of [true, false]) {
    let cancelled = 0
    const onClick = runInNewContext(compile(click.slice(0, click.lastIndexOf('}') + 1) + '\nonClick'), {
      CHAT_DOC_LINK_SELECTOR: 'a.chat-link[data-doc-url]', lastTouchHandled: 1000, Date,
      suppressNativeChipClickUntilRef: { current: 0 }, pressFollowedLinkRef: { current: followed },
      handleDocLinkClick: () => assert.fail('the press already handled this link'),
    })
    const target = new JSDOM('<a class="chat-link" href="https://example.org/">page</a>').window.document.querySelector('a')
    onClick({ target, timeStamp: 1100, button: 0, preventDefault: () => { cancelled++ } })
    assert.equal(cancelled, followed ? 1 : 0)
  }
})

test('a mini chat reads its old home record on remount without changing the subscription paging boundary', async () => {
  for (let mount = 0; mount < 2; mount++) {
    const reads = [], received = [], errors = []
    const hook = evaluateFunction('FleetChatShape.tsx', 'useReferencedChatMessage', {
      AbortController,
      useToasts: () => ({ addToast: error => errors.push(error) }),
      useEffect: fn => fn(), useState: () => [[], event => received.push(event)],
      convertChatEvent,
      receiveFilterEvents: () => assert.fail('an isolated record is not a page of subscription history'),
      fetch: async url => {
        reads.push(url)
        return { ok: true, json: async () => ({ event: { id: 10000001, type: 'chat', text: 'referenced message' }, amendments: [{ id: 10000002, type: 'amend', text: 'V2', metadata: { amends: 10000001 } }, { id: 10000003, type: 'amend', text: 'V3', metadata: { amends: 10000001 } }] }) }
      },
    })
    hook('10000001')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(reads, ['/api/events/by-id/10000001?versions=1'])
    assert.equal(received.length, 1)
    assert.equal(received[0][0].text, 'referenced message')
    assert.equal(received[0][0]._dbId, 10000001)
    assert.deepEqual(Array.from(received[0], e => e._dbId), [10000001, 10000002, 10000003])
    assert.deepEqual(errors, [])
  }
})


test('mini reference hydration merges outside paging, preferring live IDs and retaining a newer live amendment', () => {
  const start = chatSource.indexOf('    if (!homeEvents) return liveEvents')
  const end = chatSource.indexOf('\n  }, [homeEvents, liveEvents])', start)
  const merge = new Function('homeEvents', 'liveEvents', chatSource.slice(start, end))
  const home = [{ _dbId: 1, text: 'V1' }, { _dbId: 2, text: 'V2' }, { _dbId: 3, text: 'V3' }]
  const live = [{ _dbId: 3, text: 'V3 live' }, { _dbId: 4, text: 'V4 live' }]
  const merged = merge(home, live)
  assert.deepEqual(merged.map(e => e._dbId).sort(), [1, 2, 3, 4])
  assert.equal(merged.find(e => e._dbId === 3), live[0])
  assert.deepEqual(live.map(e => e._dbId), [3, 4], 'subscription paging input is untouched')
  assert.equal(merge(null, live), live)
})

// One behavior for every shared document: the click path commits it into the
// open project exactly as before (POST /parts), while a transient part shows it
// at once and is deleted once the committed document is served.
function transientHarness({ html = '', open = 'course', source = null } = {}) {
  const calls = []
  let finishCommit
  const commit = new Promise(resolve => { finishCommit = resolve })
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET'
    calls.push({ url, method, body: init.body ? JSON.parse(init.body) : null })
    if (url.startsWith('/api/file')) return { ok: true, text: async () => '# Shared\n' }
    if (url.endsWith('/parts/transient')) return { ok: true, json: async () => ({ ok: true, partId: 'p1', outputFile: 'parts/p1.html' }) }
    if (url.endsWith('/parts') && method === 'POST') return commit
    if (method === 'DELETE') return { ok: true, json: async () => ({ ok: true }) }
    return { ok: true, json: async () => ({}) }
  }
  const h = setup(html, { '../openProjectName': { openProjectName: () => open } }, fetchImpl)
  if (source) h.imports['./document-download.mjs'].documentSourceFile = async () => source
  const shapes = new Map([['shape:panel', { id: 'shape:panel', type: 'fleet-docview', props: { targetShapeId: 'shape:document' }, meta: {} }],
    ['shape:document', { id: 'shape:document', type: 'html-page', props: { url: '' }, meta: {} }]])
  const updates = []
  const editor = {
    markHistoryStoppingPoint() {}, getCurrentPageId: () => 'page:main',
    getShape: id => shapes.get(id), run: fn => fn(), updateShape: update => {
      updates.push(update)
      const old = shapes.get(update.id)
      shapes.set(update.id, { ...old, props: { ...old.props, ...update.props }, meta: { ...old.meta, ...update.meta } })
    },
  }
  h.imports['./FleetPillShape'].createMarkdownDocviewFromContent = async (...args) => { h.markdownPanels.push(args); return { shapeId: 'shape:panel' } }
  const refused = error => finishCommit({ ok: false, status: 409, json: async () => ({ error }) })
  const served = (outputFile, projectPath) => finishCommit({ ok: true, json: async () => ({ ok: true, outputFile, projectPath }) })
  return { ...h, calls, editor, updates, served, refused }
}

test('a missing transient preview still opens the original successful filing', async () => {
  const posts = []
  const h = setup('', {}, async (route, init) => {
    posts.push([route, init.method])
    if (route.endsWith('/transient')) return { ok: false, status: 503, json: async () => ({ error: 'preview unavailable' }) }
    return { ok: true, json: async () => ({ ok: true, outputFile: '991-note.html', projectPath: '991-note.markdown' }) }
  })
  await h.api.openLiveMarkdownViewer({ mainEditor: {}, clientPoint: { x: 50, y: 50 }, title: 'note',
    sourceUrl: '/api/file?path=%2Fuploads%2F991-note.markdown', projectName: 'course', logPrefix: 'test' })
  assert.deepEqual(posts, [['/api/projects/course/parts', 'POST'], ['/api/projects/course/parts/transient', 'POST']])
  assert.equal(h.markdownPanels.length, 1)
  assert.equal(h.markdownPanels[0][4].materializedProjectPath, '991-note.markdown')
  assert.equal(h.markdownPanels[0][4].markdownPartState, null)
})

test('clicking a refused Markdown share shows the filing reason without opening a panel', async t => {
  const path = '/author/proposal.md'
  const url = '/api/file?path=uploads/proposal.md'
  const reason = `${path}: message #35 (current correction #36) from fleet:writer does not name this path and upload URL together`
  const html = attachmentTokenHtml({}, [{ type: 'file', path, url }], 0).html
  const posts = []
  const h = setup(`<div data-msg-id="35">${html}</div>`, {}, async (route, init) => {
    posts.push({ route, body: JSON.parse(init.body) })
    return Response.json({ error: route.endsWith('/transient') ? 'preview unavailable' : reason }, { status: 400 })
  })
  t.after(() => h.dom.window.close())
  const { claimed, errors } = clickStoredMarkdown(h)
  assert.equal(claimed, true)
  await settled()
  assert.deepEqual(posts.map(post => post.route), ['/api/projects/course/parts', '/api/projects/course/parts/transient'])
  assert.ok(posts.every(({ body }) => body.event === '35' && body.sourcePath === path && body.sourceUrl === url))
  assert.deepEqual(errors, [`Could not open proposal.md: ${reason}`])
  assert.deepEqual(h.markdownPanels, [])
  assert.deepEqual(h.opened, [])
})

test('a confirmed local checkout supplies the page identity even when its preview fails', async t => {
  const h = setup('', {}, async route => route.endsWith('/transient')
    ? { ok: false, status: 503, json: async () => ({ error: 'preview unavailable' }) }
    : { ok: true, json: async () => ({ ok: true, outputFile: 'notes.html', projectPath: 'notes.md', adoption: { path: 'notes.md' } }) })
  t.after(() => h.dom.window.close())
  await h.api.openLiveMarkdownViewer({ mainEditor: {}, clientPoint: { x: 50, y: 50 }, title: 'notes',
    sourcePath: '/author/notes.md', sourceEvent: 35, projectName: 'course', logPrefix: 'test' })
  assert.equal(h.markdownPanels[0][4].spatialWorldIdentity, 'notes.html')
})

test('a click without an open project reads the stored Markdown and creates no part; Go reports the absent destination', async () => {
  const url = '/api/file?path=%2Fuploads%2F99-note.md'
  const h = setup('', { '../openProjectName': { openProjectName: () => null } }, async (href, init) => {
    assert.equal(init?.method || 'GET', 'GET')
    assert.equal(new URL(href).pathname, '/api/file')
    return { ok: true, json: async () => ({ html: '<h1>Recorded note</h1>' }) }
  })
  const errors = []
  await h.api.openLiveMarkdownViewer({ mainEditor: {}, clientPoint: { x: 50, y: 50 }, title: 'note.md', sourceUrl: url, logPrefix: 'test', showError: e => errors.push(e) })
  assert.equal(h.requests.length, 1)
  assert.equal(h.markdownPanels.length, 0)
  assert.deepEqual(errors, [])
  assert.equal(h.opened[0].frame.srcDoc, '<h1>Recorded note</h1>')
  await assert.rejects(h.api.openAnnotationFrame({}, { x: 0, y: 0 }, h.opened[0].frame, 'note.md'), /No open project/)
  assert.equal(h.requests.length, 1)
})

function clickStoredMarkdown(h) {
  const chip = h.dom.window.document.querySelector('.ref-chip-doc, .md-file-card')
  const errors = []
  const claimed = h.api.openMarkdownChipFromTarget({
    target: chip, stopPropagation() {}, showError: e => errors.push(e),
    openMarkdownColumn: (title, sourceEl, source) => h.api.openChatMarkdownColumn({
      editor: h.editor, sourceShapeId: 'shape:chat', projectName: 'course', title, sourceEl,
      sourcePath: source.path, sourceUrl: source.url, logPrefix: 'test', showError: e => errors.push(e),
    }),
  })
  return { claimed, errors }
}

test('a stored upload with only its URL opens and files exactly once on the original click', async () => {
  const url = '/api/file?render=markdown&path=%2Fuploads%2F991-one.markdown'
  const html = attachmentTokenHtml({}, [{ type: 'file', name: 'unrelated-label.md', url }], 0).html
  const h = transientHarness({ html })
  assert.equal(clickStoredMarkdown(h).claimed, true)
  assert.equal(clickStoredMarkdown(h).claimed, true)
  await settled(); await settled()
  assert.equal(h.markdownPanels.length, 1)
  assert.equal(h.markdownPanels[0][4].markdownPartState, 'filing')
  const commits = h.calls.filter(c => c.url.endsWith('/parts'))
  assert.equal(commits.length, 1)
  assert.equal(commits[0].body.sourceUrl, url)
  assert.notEqual(commits[0].body.sourcePath, 'unrelated-label.md')
  h.served('991-one.html')
  await settled(); await settled()
  assert.equal(h.updates.at(-1).meta.markdownPartState, null)
  assert.match(h.updates.at(-1).props.url, /991-one\.html/)
})

test('a recorded absolute Markdown path stays readable when checkout filing is refused', async () => {
  const sourcePath = '/fixture/sender/notes.markdown'
  const h = transientHarness({ html: `<div data-msg-id="35"><span class="md-file-card" data-path="${sourcePath}">notes</span></div>` })
  const { claimed, errors } = clickStoredMarkdown(h)
  assert.equal(claimed, true)
  await settled(); await settled()
  assert.equal(h.markdownPanels.length, 1, 'the original click shows the owner preview while filing is held')
  assert.deepEqual(h.calls.find(c => c.url.endsWith('/parts/transient')).body, { sourcePath, event: '35', title: 'notes.markdown', clicked: true })
  const meta = h.markdownPanels[0][4]
  assert.equal(meta.materializedSourcePath, sourcePath)
  assert.ok(!meta.materializedFile && !meta.materializedProjectPath, 'the sender path is not a destination')
  assert.equal(meta.markdownPartState, 'filing')
  h.refused('checkout filing refused')
  await settled(); await settled()
  assert.equal(h.updates.at(-1).meta.markdownPartState, 'unconfirmed')
  assert.equal(h.updates.at(-1).meta.markdownPartError, 'checkout filing refused')
  assert.match(errors.join(' '), /checkout filing refused/)
  assert.equal(h.calls.filter(c => c.method === 'DELETE').length, 0)
})

test('successful absolute-path filing keeps the original reader and scrolls it to the same position', async () => {
  const h = transientHarness({ html: '<div data-msg-id="35"><span class="md-file-card" data-path="/fixture/sender/notes.md">notes</span></div>' })
  const scrolls = []
  const { errors } = clickStoredMarkdown(h)
  await settled(); await settled()
  const [id] = h.opened[0].shapeIds
  h.imports['../htmlIframeRegistry'].htmlIframeElements.set(id, {
    contentWindow: { scrollX: 16, scrollY: 245, scrollTo: (x, y) => scrolls.push([x, y]) },
  })
  h.served('accepted/selected.html', 'accepted/selected.markdown')
  await settled(); await settled()
  assert.equal(h.opened.length, 1)
  assert.equal(h.updates.length, 1)
  assert.equal(h.updates[0].id, id)
  assert.equal(h.updates[0].meta.markdownPartState, null)
  assert.equal(h.updates[0].meta.materializedFile, 'accepted/selected.html')
  assert.equal(h.updates[0].props.source, 'accepted/selected.markdown')
  assert.deepEqual(scrolls, [[16, 245]])
  assert.deepEqual(errors, [])
})

test('an absolute path without a canonical message can only resolve through checkout filing', async () => {
  const h = transientHarness({ html: '<span class="md-file-card" data-path="/fixture/sender/notes.md">notes</span>' })
  const { errors } = clickStoredMarkdown(h)
  await settled(); await settled()
  assert.deepEqual(h.calls.map(c => c.url), ['/api/projects/course/parts'])
  assert.equal(h.markdownPanels.length, 0)
  h.refused('no checkout')
  await settled(); await settled()
  assert.equal(h.markdownPanels.length, 0)
  assert.equal(errors.length, 1)
})

test('a relative path in its original message previews before filing and retains a truthful preview on refusal', async () => {
  const h = transientHarness({ html: '<div data-msg-id="35"><span class="md-file-card" data-path="notes/outline.markdown">outline</span></div>' })
  const { claimed, errors } = clickStoredMarkdown(h)
  assert.equal(claimed, true)
  await settled(); await settled()
  assert.equal(h.markdownPanels.length, 1, 'preview visible with commit held')
  assert.equal(h.markdownPanels[0][4].markdownPartState, 'filing')
  assert.deepEqual(h.calls.find(c => c.url.endsWith('/parts/transient')).body, { sourcePath: 'notes/outline.markdown', event: '35', title: 'outline.markdown', clicked: true })
  assert.deepEqual(h.calls.find(c => c.url.endsWith('/parts')).body, { sourcePath: 'notes/outline.markdown', sourceUrl: '', event: '35' })
  h.refused('source revision changed')
  await settled(); await settled()
  assert.equal(h.updates.at(-1).meta.markdownPartState, 'unconfirmed')
  assert.match(errors.join(' '), /source revision changed/)
  assert.equal(h.calls.filter(c => c.method === 'DELETE').length, 0, 'the currently displayed preview remains readable')
})

test('a shared Markdown upload or a link to another project\'s Markdown writes nothing on arrival and opens nothing', async () => {
  const h = transientHarness({
    html: '<div class="chat-line" data-msg-id="31"><span class="md-file-card" data-url="/api/file?path=%2Fuploads%2F1795-notes.md" data-path="notes.md">notes.md</span>'
      + '<a class="chat-link" data-doc-url="/docs/notes/week-1.html" href="/docs/notes/app/week-1.html">week 1</a></div>',
    source: { owner: 'notes', file: 'week-1.md', version: null },
  })
  h.api.noteSharedChatMessages([{ _dbId: 31, from: 'fleet:writer' }], ['reader'])
  h.api.preopenSharedChatDocuments(h.dom.window.document.querySelector('main'))
  await settled(); await settled()
  assert.deepEqual(h.calls, [], 'reading a message writes to no project')
  assert.equal(h.markdownPanels.length, 0, 'no column opens by itself')
})

test('50 live shares render nothing on the canvas: no shape, column, card or iframe, and no part page is fetched, until a click', async () => {
  const N = 50
  const lines = Array.from({ length: N }, (_, i) => i % 2
    ? `<div class="chat-line" data-msg-id="${500 + i}"><span class="md-file-card" data-url="/api/file?path=%2Fuploads%2F17955${i}-notes-${i}.md" data-path="notes-${i}.md">notes-${i}.md</span></div>`
    : `<div class="chat-line" data-msg-id="${500 + i}"><a class="chat-link" data-doc-url="/docs/notes/week-${i}.html" href="/docs/notes/app/week-${i}.html">week ${i}</a></div>`)
  const h = transientHarness({ html: lines.join('') })
  h.imports['./document-download.mjs'].documentSourceFile = async ({ url }) => ({ owner: 'notes', file: url.replace(/^\/docs\/notes\/(.*)\.html$/, '$1.md'), version: null })
  // Every way this module reaches the canvas, recorded: the HUD editor and the
  // page's main editor are proxies that log any call at all.
  const editorCalls = []
  const spyEditor = new Proxy({}, { get: (_target, key) => (...args) => { editorCalls.push(String(key)); return undefined } })
  h.imports['../wm/editor-host-bridge'].getHudEditor = () => spyEditor
  h.dom.window.__tldraw_editor__ = spyEditor
  const root = h.dom.window.document.querySelector('main')
  // Messages arrive live one at a time, as the chat notes and renders them.
  for (let i = 0; i < N; i++) {
    h.api.noteSharedChatMessages([{ _dbId: 500 + i, from: 'fleet:writer' }], ['reader'])
    h.api.preopenSharedChatDocuments(root)
    await settled()
  }
  await settled(); await settled()
  assert.deepEqual(h.calls, [], 'a share is not a use: no part, no commit, no part page')
  assert.equal(h.requests.filter(url => typeof url === 'string' && /^\/docs\/[^/]+\/parts\/.+\.html/.test(url)).length, 0, 'no /docs/<p>/parts/*.html is fetched')
  assert.equal(h.markdownPanels.length, 0, 'no column or panel')
  assert.equal(h.opened.length, 0, 'no card, chat or viewer')
  assert.deepEqual(editorCalls, [], 'no editor call of any kind, so no shape')
  assert.equal(h.dom.window.document.querySelectorAll('iframe').length, 0, 'no iframe')
  // Positive control: the same instruments see a click render.
  h.api.openLiveMarkdownViewer({ mainEditor: spyEditor, clientPoint: { x: 0, y: 0 }, title: 'notes-1.md', sourcePath: 'notes-1.md', sourceUrl: '/api/file?path=%2Fuploads%2F179551-notes-1.md', projectName: 'course', logPrefix: 'test' })
  await settled(); await settled()
  assert.equal(h.markdownPanels.length, 1, 'a click opens the column')
  assert.match(h.markdownPanels[0][5], /^\/docs\/course\/parts\/p1\.html/, 'and only then addresses the part page')
})

for (const via of ['click', 'Go']) {
  test(`${via} on a shared Markdown upload shows it before the commit finishes, commits it as before, then swaps and deletes the transient part`, async () => {
    const h = transientHarness()
    const sourceUrl = '/api/file?path=%2Fuploads%2F1795-notes.md'
    const opening = via === 'click'
      ? h.api.openLiveMarkdownViewer({ mainEditor: h.editor, clientPoint: { x: 0, y: 0 }, title: 'notes.md', sourcePath: 'notes.md', sourceUrl, projectName: 'course', logPrefix: 'test' })
      : h.api.openAnnotationFrame(h.editor, { x: 0, y: 0 }, { href: sourceUrl, markdownSource: { path: 'notes.md', url: sourceUrl, projectName: 'course' } }, 'notes.md')
    await opening
    await settled()
    assert.equal(h.markdownPanels.length, 1, 'the column is on screen while the commit is still pending')
    assert.match(h.markdownPanels[0][5], /^\/docs\/course\/parts\/p1\.html\?t=\d+$/)
    const commit = h.calls.find(call => call.url === '/api/projects/course/parts')
    assert.deepEqual(commit.body, { sourcePath: 'notes.md', sourceUrl }, 'the click path commits exactly as before')
    assert.deepEqual(h.calls.find(call => call.url.endsWith('/parts/transient')).body, { sourceUrl, title: 'notes.md', clicked: true }, 'a click is a use of the cached part')
    assert.equal(h.updates.length, 0)
    h.served('1795-notes.html')
    await settled(); await settled()
    assert.match(h.updates[0].props.url, /^\/docs\/course\/1795-notes\.html\?t=\d+$/, 'the column swaps to the committed document')
    assert.ok(h.calls.some(call => call.method === 'DELETE' && call.url === '/api/projects/course/parts/p1'), 'the transient part is deleted after the swap')
  })
}

for (const via of ['chat link', 'paper link']) {
  test(`a ${via} to another project's Markdown document opens it as a live window, with no copy here`, async () => {
    const h = transientHarness({
      html: '<a class="chat-link" data-doc-url="/docs/notes/week-1.html" href="/docs/notes/app/week-1.html">week 1</a>',
      source: { owner: 'notes', file: 'week-1.md', version: null },
    })
    if (via === 'chat link') h.api.openChatPlaceLink(h.editor, h.target)
    else h.api.openPaperDocumentLink(h.editor, { x: 0, y: 0 }, '/docs/notes/week-1.html')
    await settled(); await settled()
    assert.deepEqual(h.calls.map(call => [call.method, call.url, call.body]), [
      ['POST', '/api/projects/course/parts', { sourcePath: 'week-1.md', sourceProject: 'notes' }],
    ], 'one source part, and no transient copy')
    assert.equal(h.markdownPanels.length, 0, 'nothing shows until the part has an address')
    h.served('sources/p1.html')
    await settled(); await settled()
    assert.equal(h.markdownPanels.length, 1)
    assert.match(h.markdownPanels[0][5], /^\/docs\/course\/sources\/p1\.html/, 'shown in the open project, not as the other project\'s card')
  })
}

test('a paper link outside tlda documents still opens a browser tab, and the paper uses the shared open', () => {
  const h = transientHarness()
  const tabs = []
  h.dom.window.open = (...args) => tabs.push(args)
  h.api.openPaperDocumentLink(h.editor, { x: 0, y: 0 }, 'https://example.org/paper.pdf')
  assert.equal(tabs.length, 1)
  assert.match(read('appReaderHost.tsx'), /href => openPaperDocumentLink\(editor,/)
})

for (const file of ['chapter.qmd', 'paper.tex', 'handout.pdf']) {
  test(`a paper link to another project's ${file.split('.').pop()} page opens in a browser tab without spawning an inline card or adding a part`, async () => {
    const h = transientHarness({ source: { owner: 'notes', file, version: null } })
    const tabs = []
    h.dom.window.open = (...args) => tabs.push(args)
    h.api.openPaperDocumentLink(h.editor, { x: 0, y: 0 }, '/docs/notes/chapter.html#L4')
    await settled(); await settled()
    assert.equal(tabs.length, 1)
    assert.equal(tabs[0][0], 'https://app.example.test/docs/notes/chapter.html#L4')
    assert.equal(h.opened.length, 0, 'no inline-doc card created')
    assert.deepEqual(h.calls.filter(call => call.method !== 'HEAD'), [], 'the click path for this type adds nothing to the project')
  })
}

// Every agent label that shows the agent card on hover (.agent-nick[data-agent-id])
// drags as that agent: pillType 'agent' with the agent's exact name, the payload
// the Agents panel's startDrag(e, 'agent', exactName, ...) sends. The activity
// card is drawn by its real renderer and dereferenced as postProcess does.
const labelAgents = [
  { id: 'fleet:builder', friendly_name: 'idio-build-check' },
  { id: 'fleet:lead', friendly_name: 'cloud-lead-ii' },
]
const activityCtx = {
  agentLabel: id => labelAgents.find(agent => agent.id === id)?.friendly_name || id,
  getNickClass: () => 'nick-agent-1',
  getAgents: () => labelAgents,
  renderMarkdown: s => s,
}
const activityCardHtml = () => autoDereferenceChatHtml(renderActivityGroup([
  { from: 'fleet:builder', timestamp: '2026-11-23T18:00:00Z', _dbId: 10690001, _toolName: 'mcp__tlda__chat', _toolInput: { to: 'cloud-lead-ii', message: 'build ok' }, _toolStatus: 'completed' },
  { from: 'fleet:builder', timestamp: '2026-11-23T18:00:01Z', _dbId: 10690002, _isText: true, _text: 'idio-build-check reported to cloud-lead-ii' },
], activityCtx, { proseFoldId: 'update' }), { agents: labelAgents })

function pressInActivityCard(selector) {
  const h = pointerHarness(activityCardHtml())
  const target = h.dom.window.document.querySelector(selector)
  assert.ok(target, `${selector}: the renderer draws this form`)
  h.down(0, { target })
  assert.equal(h.claimed.length, 1)
  return h.claimed[0]
}

for (const [form, selector, name] of [
  ['activity card header name', '.activity-header .activity-latest-prose .agent-nick[data-agent-id="fleet:builder"]', 'idio-build-check'],
  ['activity card header summary name', '.activity-header .activity-latest-prose .agent-nick[data-agent-id="fleet:lead"]', 'cloud-lead-ii'],
  ['activity card badge name', '.activity-badge .agent-nick[data-agent-id]', 'idio-build-check'],
  ['tool-call row argument name', '.tool-line .tool-arg .agent-nick[data-agent-id]', 'cloud-lead-ii'],
]) {
  test(`an agent label in the ${form} drags as that agent`, () => {
    const drag = pressInActivityCard(selector)
    assert.equal(drag.pillType, 'agent')
    assert.equal(drag.value, name)
  })
}

test('the activity card and tool row drag handles still drag the card and the call', () => {
  assert.equal(pressInActivityCard('.chat-activity-card > .drag-handle').pillType, 'activity')
  assert.equal(pressInActivityCard('.tool-line > .drag-handle').pillType, 'tool')
})
