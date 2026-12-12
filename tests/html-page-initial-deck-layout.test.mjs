import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { deckLayout, deckArrangementOptions, withMeasuredHeights } from '../src/loaders/deckLayout.ts'
import { createHtmlBridgeDispatcher } from '../src/document-pages/htmlBridgeDispatcher.ts'

const source = readFileSync(new URL('../src/document-pages/HtmlPageView.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('HtmlPageView.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const recordSource = readFileSync(new URL('../src/document-pages/htmlPageRecord.ts', import.meta.url), 'utf8')
const recordAst = ts.createSourceFile('htmlPageRecord.ts', recordSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
// The production extent row behind the production dispatcher call: the own-frame
// gate is the dispatcher's, the reply-to-its-own-frame check is the row's.
let recordGuard, extentRow, dispatcherCall
function visit(node) {
  if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name) && node.name.text === 'tlda-deck-extent') extentRow = node.getText(ast)
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'createHtmlBridgeDispatcher') dispatcherCall = node.getText(ast)
  ts.forEachChild(node, visit)
}
visit(ast)
recordGuard = recordAst.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'isHtmlPageShapeRecord')?.getText(recordAst).replace(/^export /, '')
assert.ok(recordGuard && extentRow && dispatcherCall, 'extract the actual production extent path')
const production = ts.transpileModule(`${recordGuard}\nconst messages = { ${extentRow} }\nglobalThis.handleExtent = ${dispatcherCall}`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText

function scenario({ committed = false, viewportId = null, mainExists = true } = {}) {
  const sent = [], effects = { frameRects: 0, geometryWrites: 0, mainLookups: 0 }
  const main = { contentWindow: { postMessage: message => sent.push({ recipient: 'main', message }) } }
  const clip = { contentWindow: { postMessage: message => sent.push({ recipient: 'clip', message }) } }
  const replacement = { contentWindow: {} }
  const frame = viewportId ? clip : main
  let shape = { id: 'shape:deck', type: 'html-page', x: 0, y: 0, props: { w: 1290, h: 1000, url: '/deck.html?_tldaDeck=1' } }
  const context = {
    shape, viewportId, iframeRef: { current: committed ? frame : null },
    createHtmlBridgeDispatcher, ownsPageLayout: true, mirrorDocviewFragmentState: () => false,
    slideIframe: id => { assert.equal(id, shape.id); effects.mainLookups++; return mainExists ? main : null },
    deckLayout, deckArrangementOptions, withMeasuredHeights,
    setDeckFrameRects: () => effects.frameRects++,
    recordLiveDeckLayout() {}, holdDeckStill() {},
    // The strip's size goes to the host, which decides who may write it.
    pageHost: { setMeasuredSize: () => { effects.geometryWrites++ } },
    editor: { store: { get: () => shape } },
  }
  runInNewContext(production, context)
  return {
    sent, effects, main, clip, replacement,
    extent(from) {
      context.handleExtent({ source: from.contentWindow, data: {
        type: 'tlda-deck-extent', shapeId: shape.id, width: 1290, height: 1000,
        slides: [{ index: 0, indexh: 0, indexv: 0 }, { index: 1, indexh: 1, indexv: 0 }],
      } })
    },
  }
}

test('the initial main frame receives its strip layout before commit publishes its ref', () => {
  const run = scenario()
  run.extent(run.main)
  assert.equal(run.sent.length, 1)
  assert.equal(run.sent[0].recipient, 'main')
  assert.equal(run.sent[0].message.type, 'tlda-deck-layout')
  assert.equal(run.sent[0].message.layout.rects[1].x, 1935)
})

test('an initial main copy does not consume a different copy\'s extent', () => {
  const run = scenario()
  run.extent(run.clip)
  assert.equal(run.sent.length, 0)
  assert.equal(run.effects.frameRects, 0)
  assert.equal(run.effects.geometryWrites, 0)
})

test('a missing initial main frame cannot accept an orphan extent', () => {
  const run = scenario({ mainExists: false })
  run.extent(run.main)
  assert.equal(run.sent.length, 0)
  assert.equal(run.effects.frameRects, 0)
  assert.equal(run.effects.geometryWrites, 0)
})

test('a committed main frame keeps its existing layout reply', () => {
  const run = scenario({ committed: true })
  run.extent(run.main)
  assert.equal(run.sent.length, 1)
  assert.equal(run.sent[0].recipient, 'main')
  assert.equal(run.effects.mainLookups, 0)
})

test('a buffered replacement cannot steer the committed frame before handover', () => {
  const run = scenario({ committed: true })
  run.extent(run.replacement)
  assert.equal(run.sent.length, 0)
  assert.equal(run.effects.frameRects, 0)
  assert.equal(run.effects.geometryWrites, 0)
})

test('a committed clip retains its independent reply without looking up the main frame', () => {
  const run = scenario({ committed: true, viewportId: 'clip' })
  run.extent(run.clip)
  assert.equal(run.sent.length, 1)
  assert.equal(run.sent[0].recipient, 'clip')
  assert.equal(run.effects.mainLookups, 0)
})

test('an initial clip waits for its own committed frame', () => {
  const run = scenario({ viewportId: 'clip' })
  run.extent(run.main)
  assert.equal(run.sent.length, 0)
  assert.equal(run.effects.mainLookups, 0)
  assert.equal(run.effects.frameRects, 0)
  assert.equal(run.effects.geometryWrites, 0)
})
