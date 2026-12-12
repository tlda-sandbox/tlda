import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import { createHtmlBridgeDispatcher } from '../src/document-pages/htmlBridgeDispatcher.ts'

// The gates each message type declares, read from the page's own table. Its
// handlers are closures over a mounted page; the declarations are what decide
// whether a handler is reached, so they are run here through the real
// dispatcher with a recording handler in each row.
const source = readFileSync(new URL('../src/document-pages/HtmlPageView.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('HtmlPageView.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
function find(match) {
  const found = []
  const visit = node => { if (match(node)) found.push(node); ts.forEachChild(node, visit) }
  visit(ast)
  return found
}
const [table, ...otherTables] = find(node => ts.isVariableDeclaration(node) && node.name.getText(ast) === 'messages'
  && !!node.initializer && ts.isObjectLiteralExpression(node.initializer))
assert.ok(table && otherTables.length === 0, 'the HTML page view declares one bridge message table')
const rows = table.initializer.properties.map(row => {
  assert.ok(ts.isPropertyAssignment(row) && ts.isStringLiteral(row.name) && ts.isObjectLiteralExpression(row.initializer),
    `a row is a message type and its declaration: ${row.getText(ast).slice(0, 60)}`)
  const field = name => row.initializer.properties.find(property => property.name?.getText(ast) === name)
  const shape = field('shape')?.initializer
  assert.ok(shape && ts.isStringLiteral(shape), `${row.name.text} declares its shape rule as a literal`)
  assert.ok(field('handle'), `${row.name.text} has a handler`)
  const layout = field('layout')
  if (layout) assert.equal(layout.initializer.kind, ts.SyntaxKind.TrueKeyword, `${row.name.text}: layout is written true or left out`)
  return { type: row.name.text, shape: shape.text, layout: !!layout }
})

const own = { name: 'own frame' }, other = { name: 'another frame' }
function page({ ownsPageLayout = true, frame = own, foreign } = {}) {
  const handled = []
  const messages = Object.fromEntries(rows.map(row => [row.type, {
    shape: row.shape, ...(row.layout ? { layout: true } : {}), handle: e => handled.push(e.data.type),
  }]))
  const dispatch = createHtmlBridgeDispatcher({ shapeId: 'shape:page', ownWindow: () => frame, ownsPageLayout, foreign, messages })
  return { handled, post: (type, { source = own, shapeId = 'shape:page' } = {}) => {
    handled.length = 0
    dispatch({ source, data: { type, ...(shapeId === null ? {} : { shapeId }) } })
    return handled.length === 1
  } }
}

// As the branches read at 677340367, before they became rows: which copy may
// hear each type, and which shape id it must carry. A change here is a change
// to what the app does with a message, never a tidy-up.
test('each message type keeps the gates its branch had', () => {
  const required = { shape: 'required', layout: false }, optional = { shape: 'optional', layout: false }
  const layout = { shape: 'required', layout: true }
  assert.deepEqual(Object.fromEntries(rows.map(({ type, ...gates }) => [type, gates])), {
    'tlda-page-link-hover': optional,
    'tlda-page-link-out': optional,
    'tlda-pointerdown': optional,
    'tlda-doc-link-hover': optional,
    'tlda-doc-link-out': required,
    'tlda-doc-link-click': { shape: 'handler', layout: false },
    'tlda-touches': required,
    'tlda-wheel': required,
    'tlda-text-selection': required,
    'tlda-navigate': optional,
    'tlda-navigate-rel': optional,
    'tlda-doc-health': required,
    'tlda-headings': layout,
    'tlda-scrolly-regions': layout,
    'tlda-fragment-state': required,
    'tlda-figures': layout,
    'tlda-mermaid-diagrams': layout,
    'tlda-element-position': required,
    'tlda-slide-ready': required,
    'tlda-slide-background': required,
    'tlda-deck-extent': required,
    'tlda-resize': layout,
  })
})

test('every message type reaches its handler from the copy\'s own frame', () => {
  const ui = page()
  for (const { type } of rows) assert.equal(ui.post(type), true, type)
})

test('no message type is taken from another copy\'s frame', () => {
  const ui = page()
  for (const { type } of rows) assert.equal(ui.post(type, { source: other }), false, type)
})

test('a message with no source, or arriving before the copy has a frame, is still the copy\'s own', () => {
  // The second pass of a navigation is posted with the copy's frame as its
  // source, which is null until the frame commits.
  for (const { type } of rows) {
    assert.equal(page().post(type, { source: null }), true, `${type} without a source`)
    assert.equal(page({ frame: null }).post(type, { source: other }), true, `${type} before a frame`)
  }
})

test('a layout report is taken only by the copy that owns the page\'s layout', () => {
  const ui = page({ ownsPageLayout: false })
  for (const { type, layout } of rows) assert.equal(ui.post(type), !layout, type)
})

test('the shape id is checked by each row\'s rule', () => {
  const ui = page()
  for (const { type, shape } of rows) {
    assert.equal(ui.post(type, { shapeId: 'shape:another' }), shape === 'handler', `${type} under another page's id`)
    assert.equal(ui.post(type, { shapeId: null }), shape !== 'required', `${type} with no id`)
  }
})

test('the foreign hook hears a message before the own-frame gate, and the gates still stand when it declines', () => {
  const heard = []
  const takes = page({ foreign: e => { heard.push(e.data.type); return e.source === other } })
  assert.equal(takes.post('tlda-fragment-state', { source: other }), false, 'taken by the hook, not by the row')
  assert.equal(takes.post('tlda-fragment-state'), true, 'declined by the hook, so the row handles it')
  assert.deepEqual(heard, ['tlda-fragment-state', 'tlda-fragment-state'])
  const declines = page({ foreign: () => false })
  assert.equal(declines.post('tlda-fragment-state', { source: other }), false)
})

test('anything that is not a row is ignored', () => {
  const handled = []
  const dispatch = createHtmlBridgeDispatcher({ shapeId: 'shape:page', ownWindow: () => own, ownsPageLayout: true,
    messages: { 'tlda-wheel': { shape: 'required', handle: () => handled.push('wheel') } } })
  for (const data of [null, undefined, 'tlda-wheel', 7, {}, { type: 'tlda-unknown' }, { type: 'constructor' }, { type: 'toString' }, { type: 7 }, { type: ['tlda-wheel'] }]) {
    dispatch({ source: own, data })
  }
  assert.deepEqual(handled, [])
})

test('the page hears window messages through the dispatcher and nothing else', () => {
  const dispatchers = find(node => ts.isVariableDeclaration(node) && !!node.initializer && ts.isCallExpression(node.initializer)
    && node.initializer.expression.getText(ast) === 'createHtmlBridgeDispatcher')
  assert.equal(dispatchers.length, 1)
  const name = dispatchers[0].name.getText(ast)
  const listeners = find(node => ts.isCallExpression(node) && node.expression.getText(ast) === 'window.addEventListener'
    && node.arguments[0]?.getText(ast) === "'message'")
  assert.deepEqual(listeners.map(node => node.arguments[1].getText(ast)), [name])
})
