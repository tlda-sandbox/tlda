import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'

const source = readFileSync(new URL('../src/overlays/PreviewWindow.tsx', import.meta.url), 'utf8')
const viewer = readFileSync(new URL('../src/overlays/AnnotationViewer.tsx', import.meta.url), 'utf8')
const jumps = readFileSync(new URL('../src/canvasJump.ts', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '').replace(/^export /gm, '')
const names = ['goToFrame', 'goToCanvas', 'onClose', 'handleGo', 'closeViewer']
const callbacks = new Map()
let htmlPageBounds
const visitIn = ast => function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'htmlPageBounds') htmlPageBounds = node.getText(ast)
  if (ts.isVariableDeclaration(node) && names.includes(node.name.getText(ast))) callbacks.set(node.name.getText(ast), node.initializer.getText(ast))
  ts.forEachChild(node, visit)
}
for (const text of [viewer, source]) {
  const ast = ts.createSourceFile('viewer.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  visitIn(ast)(ast)
}
const compiled = ts.transpileModule(jumps + '\n' + htmlPageBounds + '\n' + names.map(name => `const ${name} = ${callbacks.get(name)};`).join('\n')
  + '\nexports.handlers = { handleGo, closeViewer, jumpHistory, followJump, beginJump, world: { currentSpatialDocument, spatialNavigationDocuments, activateSpatialDocument } };', {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

// Run the actual wired callbacks with only editor/transport boundaries replaced.
// These are unit controls; no rendered application acceptance is claimed here.
function harness({ frame = { href: '/docs/other/deck.html#claim:frame-2' }, hud = false, open, markdown } = {}) {
  let currentDocument = { id: 'shape:source' }
  let camera = { x: 10, y: 20, z: 1.5 }, selection = ['shape:before'], page = 'page:current'
  const shapes = new Map([['shape:opened', { id: 'shape:opened', type: hud ? 'fleet-docview' : 'inline-doc' }], ['shape:before', { id: 'shape:before' }]])
  if (markdown) shapes.set('shape:opened', { id: 'shape:opened', type: 'html-page', meta: { temporaryMarkdownColumn: true } })
  const calls = { tabs: [], departures: 0, opens: 0, activated: [], deck: [], hides: 0 }
  const state = { viewer: 'pinned', opening: false, error: null, depth: { back: 0, forward: 0 } }
  const openingRef = { current: false }, sequence = { current: 0 }
  const editor = {
    markHistoryStoppingPoint() {},
    getCamera: () => camera,
    getCurrentPageId: () => page,
    getPage: id => id === page,
    setCurrentPage: id => { page = id },
    getShape: id => shapes.get(id),
    getShapePageBounds: () => ({ x: 400, y: 500, w: 520, h: markdown ? 14000 : 420, center: { x: 660, y: 710 } }),
    getSelectedShapeIds: () => [...selection],
    setSelectedShapes: ids => { selection = ids },
    select: id => { selection = [id] },
    centerOnPoint: point => { camera = { x: 500 - point.x, y: 350 - point.y, z: camera.z } },
    setCamera: cam => { camera = { ...cam } },
    getViewportPageBounds: () => ({ w: 1000, h: 700 }),
    store: { remove() {} },
  }
  const exports = {}
  const data = frame ? { frame, label: 'addressed document' } : {
    bounds: { x: 400, y: 500, w: 520, h: 420 }, shapeIds: ['shape:opened'], useFullBounds: true,
    deckPlace: markdown ? undefined : { shapeId: 'shape:opened', indexh: 2, indexv: 0, step: 1 },
  }
  if (markdown) data.bounds.h = 14000
  runInNewContext(compiled, {
    shownRef: { current: { camera: markdown?.camera } },
    canvasWrapRef: { current: { clientHeight: 450, querySelector: () => ({ clientHeight: markdown?.clipHeight }) } },
    exports, data, mainEditor: editor, paperOffset: { current: null }, size: { w: 650, h: 450 },
    openingRef, openSequenceRef: sequence,
    atom: (_, initial) => {
      let current = initial
      return { get: () => current, set: next => { current = next } }
    },
    hopsRef: { current: [] }, setHopDepth() {}, setRestoredCamera() {},
    useCallback: fn => fn, stopEventPropagation() {},
    setOpening: value => { state.opening = value }, setOpenError: value => { state.error = value },
    setState: value => { state.viewer = value }, setData() {},
    dispatchManagedAnnotationViewerHide: () => { calls.hides++ },
    openAnnotationFrame: async (...args) => { calls.opens++; return open ? open(...args) : { shapeId: 'shape:opened' } },
    recordPlaceDeparture: () => calls.departures++,
    currentSpatialDocument: () => currentDocument,
    spatialNavigationDocuments: () => [{ id: 'shape:source' }, { id: 'shape:opened' }],
    activateSpatialDocument: (_editor, from, to) => {
      calls.activated.push([from.id, to.id])
      currentDocument = to
    },
    recordSpatialTraversalToShape() {}, sendCanvasPageShapesToBack() {}, suppressFleetHudCameraTracking() {},
    goToDeckPlace: place => calls.deck.push(place), getHudEditor: () => hud ? editor : null,
    window: { innerWidth: 1200, innerHeight: 900, setTimeout() {}, open: (...args) => calls.tabs.push(args) },
  })
  const { jumpHistory, followJump } = exports.handlers
  const history = jumpHistory(editor, exports.handlers.world)
  const back = { get current() { return history.get().back } }
  Object.defineProperty(state, 'depth', { get: () => ({ back: back.current.length, forward: history.get().forward.length }) })
  return {
    ...exports.handlers, calls, state, back, editor, sequence,
    handleBack: () => followJump(editor, 'back'),
    handleForward: () => followJump(editor, 'forward'),
    recenter: () => followJump(editor, 'center'),
  }
}

test('the pinned Go control is wired to the tested action and errors have an in-place alert', () => {
  assert.match(source, /onClick=\{handleGo\}/)
  assert.doesNotMatch(source, /annotation-viewer-return-hud/)
  assert.match(source, /openError && <div[^>]+role="alert"/)
  assert.match(source, /disabled=\{opening\}/)
})

test('a camera jump across nearest documents leaves the Inbox in place through Back and Forward', () => {
  const h = harness()
  const before = { ...h.editor.getCamera() }
  const destination = { x: -389, y: -18914, z: 0.5 }
  h.beginJump(h.editor, { cameraOnly: true }).setCamera(destination)
  h.world.currentSpatialDocument = () => ({ id: 'shape:opened' })
  h.handleBack()
  assert.deepEqual(h.editor.getCamera(), before)
  h.world.currentSpatialDocument = () => ({ id: 'shape:source' })
  h.handleForward()
  assert.deepEqual(h.editor.getCamera(), destination)
  assert.deepEqual(h.calls.activated, [])
})

test('frame Go opens in the workspace, then Back/Forward restore previous and destination views', async () => {
  const h = harness()
  const before = { ...h.editor.getCamera() }
  await h.handleGo({})
  assert.equal(h.calls.tabs.length, 0, 'Go must never open a browser tab')
  assert.equal(h.calls.opens, 1)
  assert.equal(h.state.viewer, 'navigated')
  assert.equal(h.calls.departures, 1)
  assert.deepEqual(h.state.depth, { back: 1, forward: 0 })
  const destination = { ...h.editor.getCamera() }
  assert.notDeepEqual(destination, before)
  assert.deepEqual(h.editor.getSelectedShapeIds(), ['shape:opened'])
  h.handleBack({})
  assert.deepEqual(h.editor.getCamera(), before)
  assert.deepEqual(h.editor.getSelectedShapeIds(), ['shape:before'])
  assert.deepEqual(h.state.depth, { back: 0, forward: 1 })
  h.handleForward({})
  assert.deepEqual(h.editor.getCamera(), destination)
  assert.deepEqual(h.editor.getSelectedShapeIds(), ['shape:opened'])
  assert.equal(h.editor.getCurrentPageId(), 'page:current')
  assert.deepEqual(h.calls.activated, [
    ['shape:source', 'shape:opened'],
    ['shape:opened', 'shape:source'],
    ['shape:source', 'shape:opened'],
  ])
})

test('jumps preserve both reading positions and landings, including a late anchor measurement', async () => {
  const h = harness({ frame: null })
  const home = { ...h.editor.getCamera() }
  await h.handleGo({})
  const first = { ...h.editor.getCamera() }
  const reading = { ...first, y: first.y - 150, z: 2 }
  h.editor.setCamera(reading)
  const jump = h.beginJump(h.editor)
  jump.centerOnPoint({ x: 25, y: 500 })
  jump.centerOnPoint({ x: 25, y: 900 })
  const second = { ...h.editor.getCamera() }
  h.editor.setCamera({ ...second, x: 5, y: 7 })
  assert.deepEqual(h.state.depth, { back: 2, forward: 0 })
  h.handleBack()
  assert.deepEqual(h.editor.getCamera(), reading)
  jump.centerOnPoint({ x: 25, y: 950 })
  assert.deepEqual(h.editor.getCamera(), reading)
  h.recenter()
  assert.deepEqual(h.editor.getCamera(), first)
  assert.deepEqual(h.state.depth, { back: 1, forward: 1 })
  h.handleForward()
  assert.deepEqual(h.editor.getCamera(), { ...second, x: 5, y: 7 })
  h.recenter()
  assert.deepEqual(h.editor.getCamera(), second)
  h.handleBack()
  h.handleBack()
  assert.deepEqual(h.editor.getCamera(), home)
  h.beginJump(h.editor).centerOnPoint({ x: 20, y: 25 })
  assert.deepEqual(h.state.depth, { back: 1, forward: 0 })
})

test('Go keeps the visible Markdown passage at the canvas zoom, including after Back and Forward', async () => {
  for (const [y, clipHeight, center] of [[-480, 400, 880], [-11000, 600, 11450]]) {
    const h = harness({ frame: null, markdown: { camera: { x: -400, y, z: 0.5 }, clipHeight } })
    const before = { ...h.editor.getCamera() }
    await h.handleGo({})
    const destination = { x: 500 - 660, y: 350 - center, z: before.z }
    assert.deepEqual(h.editor.getCamera(), destination)
    h.handleBack()
    assert.deepEqual(h.editor.getCamera(), before)
    h.handleForward()
    assert.deepEqual(h.editor.getCamera(), destination)
  }
})

test('a native Markdown HUD panel uses its established placement and restores selection on Back', async () => {
  const h = harness({ hud: true })
  const before = { ...h.editor.getCamera() }
  await h.handleGo({})
  assert.deepEqual(h.editor.getCamera(), before, 'document-camera movement cannot focus a HUD panel')
  assert.deepEqual(h.editor.getSelectedShapeIds(), ['shape:opened'])
  h.handleBack({})
  assert.deepEqual(h.editor.getSelectedShapeIds(), ['shape:before'])
  assert.equal(h.calls.tabs.length, 0)
})

test('failed Go stays pinned, reports the specific failure and creates no return history', async () => {
  const h = harness({ open: async () => { throw new Error('The recorded page answered HTTP 404.') } })
  await h.handleGo({})
  assert.match(h.state.error, /recorded page answered HTTP 404/)
  assert.equal(h.state.viewer, 'pinned')
  assert.equal(h.state.opening, false)
  assert.equal(h.back.current.length, 0)
  assert.equal(h.calls.departures, 0)
  assert.equal(h.calls.tabs.length, 0)
})

test('pending Go cannot duplicate the open or navigate after the preview closes', async () => {
  let finish
  const h = harness({ open: () => new Promise(resolve => { finish = resolve }) })
  const first = h.handleGo({})
  await h.handleGo({})
  assert.equal(h.calls.opens, 1)
  h.closeViewer()
  finish({ shapeId: 'shape:opened' })
  await first
  assert.equal(h.state.viewer, 'hovering')
  assert.equal(h.calls.departures, 0)
  assert.equal(h.back.current.length, 0)
})

test('existing-canvas Go retains spatial activation, deck step and camera-only return', async () => {
  const h = harness({ frame: null })
  const before = { ...h.editor.getCamera() }
  await h.handleGo({})
  assert.equal(h.calls.opens, 0)
  assert.equal(h.calls.tabs.length, 0)
  assert.equal(h.calls.deck[0].step, 1)
  assert.deepEqual(h.calls.activated[0], ['shape:source', 'shape:opened'])
  assert.equal(h.back.current[0].selectedShapeIds, undefined, 'existing canvas history is unchanged')
  h.handleBack({})
  assert.deepEqual(h.editor.getCamera(), before)
})

test('external-tab Go dismisses the viewer cleanly without moving the camera or requiring a canvas card', async () => {
  const h = harness({ open: async () => ({ externalUrl: 'https://app.example.test/docs/other/deck.html#claim:frame-2' }) })
  const before = { ...h.editor.getCamera() }
  await h.handleGo({})
  assert.equal(h.calls.opens, 1)
  assert.equal(h.calls.hides, 1)
  assert.equal(h.state.viewer, 'hovering')
  assert.equal(h.state.error, null)
  assert.equal(h.calls.departures, 0)
  assert.equal(h.back.current.length, 0)
  assert.deepEqual(h.editor.getCamera(), before)
})
