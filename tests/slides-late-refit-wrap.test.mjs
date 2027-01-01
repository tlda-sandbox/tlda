import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { deckLayout, documentForFit, fitZoomForBox, slideCamera, withMeasuredHeights } from '../src/loaders/deckLayout.ts'
import { isDeckWritingShape } from '../src/loaders/deckWriting.ts'

const source = readFileSync(new URL('../src/SlidesNavigator.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('SlidesNavigator.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
function production(name) {
  let found
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node.getText(ast)
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) found = `const ${node.getText(ast)}`
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.ok(found, `production ${name} exists`)
  return found
}

// A deck reports its slide sizes when it loads, and again whenever they change.
// `landing` is a first visit, before the layout holds any slides.
function scenario({ landing = false, userMoved = false, viewingWriting = false } = {}) {
  const width = 1290, height = 1000, x = 23220
  const slides = [{ index: 0, indexh: 0, indexv: 0 }]
  const document = { name: 'example-deck', pages: [{ shapeId: 'deck', bounds: { x, y: 0 }, width, height }], deckLayout: { ...deckLayout(slides, { width, height }), ...(landing ? { rects: [] } : {}) } }
  let camera = { x: -x + (1534 / (834 / 1024) - width) / 2, y: 12, z: 834 / 1024 }
  const initialCamera = { ...camera }
  if (userMoved) camera.x += 50
  let fits = 0
  const frame = { contentWindow: { postMessage() {} } }
  const editor = {
    getShape: () => ({ id: 'deck', type: 'html-page' }),
    getCamera: () => ({ ...camera }),
    getViewportScreenBounds: () => ({ width: 1534, height: 834 }),
    setCamera: next => { camera = { ...next }; fits++ },
    updateShapes: () => assert.fail('a size report must not move a panel'),
  }
  const context = {
    editor, document, linked: false, totalSlides: 1, positionRef: { current: { index: 0, current: null } },
    reportedRectsRef: { current: null }, writingRectsRef: { current: null }, pendingWritingFragmentRef: { current: null },
    // The extent handler runs the production previewBoxes and noteRectSources,
    // so the scope carries what those need.
    useCallback: fn => fn, deckLoads: 0, warnedMismatchRef: { current: null },
    setRectSourceMismatch() {}, console: { warn() {} }, URLSearchParams, window: { location: { search: '' } },
    landingResolvedRef: { current: landing ? { total: 1, rects: false } : { total: 1, rects: true } },
    lastFitHeightsRef: { current: [1000] }, lastNavTargetRef: { current: initialCamera },
    setDeckLoads() {}, setCurrentSlide() {}, storeSlide() {}, readStoredSlide() {}, deckPositionKey() {}, resolveInitialSlide: () => 0,
    deckLayout, withMeasuredHeights, documentForFit, fitZoomForBox, slideCamera, DECK_FRAME_OUTSET: 12,
    slideIframe: () => frame, postSlideGoto: (_id, at) => frame.contentWindow?.postMessage({ type: 'tlda-slide-goto', indexh: at.indexh, indexv: at.indexv ?? 0 }, '*'),
    keepDeckPresentation() {}, isDeckWritingShape, fragmentState: new Map(), fragmentKeyForSlide() {},
    fragmentKeyForBox() {}, postFragmentGoto() {},
    spatialDeckStripInView: () => viewingWriting ? { shape: { type: 'html-page', meta: { managedKind: 'deck-writing', canonicalDeckShapeId: 'deck' } } } : null,
  }
  const compiled = ts.transpileModule([
    production('slideBoxes'), production('navigateToSlide'),
    production('previewBoxes'), production('noteRectSources'), production('onDeckExtent'),
    'globalThis.handleExtent = onDeckExtent',
  ].join('\n'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  runInNewContext(compiled, context)
  return {
    extent(contentHeight) { context.handleExtent({ source: frame.contentWindow, data: { type: 'tlda-deck-extent', shapeId: 'deck', width, height, slides: [{ ...slides[0], contentHeight }] } }) },
    heights: () => context.lastFitHeightsRef.current,
    state: () => ({ camera: { ...camera }, fits }),
  }
}

test('a slide that changes height moves neither the view nor the panels', () => {
  const run = scenario(), before = run.state()
  for (const height of [1059, 1034, 1400]) {
    run.extent(height)
    assert.deepEqual(run.state(), before)
    assert.deepEqual([...run.heights()], [height], 'the new height is kept for the next navigation')
  }
})

test('the first sizes a deck reports place its first slide, once', () => {
  const run = scenario({ landing: true })
  run.extent(1059)
  assert.equal(run.state().fits, 1)
  const landed = run.state()
  run.extent(1400)
  assert.deepEqual(run.state(), landed)
})

test('the first sizes do not move a view the reader has already moved', () => {
  const run = scenario({ landing: true, userMoved: true }), before = run.state()
  run.extent(1059)
  assert.deepEqual(run.state(), before)
})

test('the first sizes of a background preview do not leave the active Writing view', () => {
  const run = scenario({ landing: true, viewingWriting: true }), before = run.state()
  run.extent(1059)
  assert.deepEqual(run.state(), before)
})
