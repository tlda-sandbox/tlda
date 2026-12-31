import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import { anchorKey } from '../src/stores/anchorIndex.ts'

// Exercise the callback installed by the document, rather than a parallel
// implementation of its navigation. SVG <view> bounds describe a viewport;
// source-map bounds describe the passage the reader clicked.
const path = process.env.PAPER_REFERENCE_SOURCE || new URL('../src/SvgDocument.tsx', import.meta.url)
const source = readFileSync(path, 'utf8')
const ast = ts.createSourceFile('SvgDocument.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
let callback
function visit(node) {
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'setNavigateToAnchor') {
    callback = node.arguments[0].getText(ast)
  }
  ts.forEachChild(node, visit)
}
visit(ast)
assert.ok(callback, 'the document must install its reference callback')
const compiled = ts.transpileModule(`const navigate = ${callback}`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText

function navigateWith(match, opts = {}) {
  const updates = []
  const went = []
  const document = {
    targets: [{ name: 'appendix' }],
    pages: opts.pages || [{ shapeId: 'page:one', targetName: 'appendix' }, { shapeId: 'page:two', targetName: 'appendix' }],
  }
  const dependencies = {
    document,
    sourceMap: { resolveReference: () => match },
    anchorIndex: opts.anchorIndex || new Map([[anchorKey('page:one', 'loc426'), { pageShapeId: 'page:one', viewBox: '-9 482.812 486 663.862' }]]),
    anchorKey,
    getSvgViewBox: () => ({ minY: -72, height: 792 }),
    PDF_HEIGHT: 792,
    SYNCTEX_VIEWBOX_OFFSET: 72,
    anchorIdToLabel: title => ({ displayLabel: title }),
    updateReferenceDocviews: (_editor, reference) => { updates.push(reference); return opts.viewers ?? 1 },
    isFleetHudHidden: () => !!opts.hidden,
    referenceViewerOnScreen: () => true,
    goToPaperReference: (_editor, page, yTop) => went.push([page, yTop]),
    editor: { getCamera: () => ({ x: 0, y: 0, z: 1 }) },
    log: { metric: () => {} },
  }
  const navigate = new Function(...Object.keys(dependencies), `${compiled}\nreturn navigate`)(...Object.values(dependencies))
  assert.equal(navigate(opts.anchorId || 'loc426', opts.title || 'equation.7.1', 'appendix'), true)
  assert.deepEqual(went, opts.goes ?? [])
  return updates[0]
}

test('a paper reference shifts SyncTeX passage bounds by the TeX viewBox offset and ignores off-page SVG views', () => {
  assert.deepEqual(navigateWith({ label: 'eq:restriction', type: 'eq', number: 'S7.1', page: 2, yTop: 462.2, yBottom: 519.5 }), {
    label: 'eq:restriction', page: 2, yTop: 534.2, yBottom: 591.5, title: 'eq.S7.1',
  })
})

test('a same-page hyperref <view> trims preceding-paragraph bleed from SyncTeX without adopting the page-sized view height', () => {
  // Mirrors eq:assign_model (3.15) on p. 23 of idio-lean-test:
  // SyncTeX region is yTop=145.9, yBottom=253.2 (+72 => 217.9..325.2);
  // loc135 <view> starts at svgY=214.399 (- (-72) => 286.399) with height 664.173.
  const reference = navigateWith(
    { label: 'eq:assign_model', type: 'eq', number: '3.15', page: 1, yTop: 145.9, yBottom: 253.2 },
    {
      anchorId: 'loc135',
      title: 'equation.3.15',
      anchorIndex: new Map([[anchorKey('page:one', 'loc135'), { pageShapeId: 'page:one', viewBox: '-8.99999 214.399 487.309 664.173' }]]),
    },
  )
  assert.equal(reference.label, 'eq:assign_model')
  assert.equal(reference.page, 1)
  assert.ok(Math.abs(reference.yTop - 286.399) < 0.001, `expected tightened yTop ~286.4, got ${reference.yTop}`)
  assert.ok(Math.abs(reference.yBottom - 325.2) < 0.001, `expected preserved passage yBottom 325.2, got ${reference.yBottom}`)
})

test('a passage SyncTeX records below its own equation starts at the link destination', () => {
  const reference = navigateWith(
    { label: 'eq:depth', type: 'eq', number: '1', page: 1, yTop: 152.7, yBottom: 182.7 },
    { anchorIndex: new Map([[anchorKey('page:one', 'loc426'), { pageShapeId: 'page:one', viewBox: '-9 120 486 663.862' }]]) },
  )
  assert.deepEqual([reference.yTop, reference.yBottom], [192, 254.7])
})

test('an unmapped SVG anchor still navigates through its rendered destination', () => {
  const reference = navigateWith(null)
  assert.equal(reference.page, 1)
  assert.equal(reference.label, 'loc426')
  assert.ok(Math.abs(reference.yTop - 554.812) < 0.001)
})

test('a source-map page outside the document does not suppress a rendered destination', () => {
  const reference = navigateWith({ label: 'eq:absent', type: 'eq', number: 'S7.1', page: 99 })
  assert.equal(reference.page, 1)
  assert.equal(reference.label, 'loc426')
})

test('a reference with no viewer on screen takes the reader to the place', () => {
  const match = { label: 'sec:frost', type: 'section', number: '2', page: 2, yTop: 100, yBottom: 180 }
  navigateWith(match, { viewers: 0, goes: [['page:two', 172]] })
  navigateWith(match, { viewers: 1, hidden: true, goes: [['page:two', 172]] })
  navigateWith(match, { viewers: 1, goes: [] })
})

test('a paper and its supplement can name their own destinations alike', () => {
  const [paper, supplement] = ['shape:p-body-page-3', 'shape:p-appendix-page-0']
  assert.equal(anchorKey(paper, 'loc4'), anchorKey('shape:p-body-page-0', 'loc4'), 'one document, wherever in it the destination is now')
  const anchorIndex = new Map([paper, supplement].map((pageShapeId, i) => [anchorKey(pageShapeId, 'loc4'), { pageShapeId, viewBox: `-9 ${100 + i * 100} 486 663` }]))
  const reference = navigateWith(null, {
    anchorId: 'loc4', title: 'cite.beds2020', anchorIndex,
    pages: [{ shapeId: paper, targetName: 'body' }, { shapeId: supplement, targetName: 'appendix' }],
  })
  assert.deepEqual([reference.page, Math.round(reference.yTop)], [2, 272])
})
