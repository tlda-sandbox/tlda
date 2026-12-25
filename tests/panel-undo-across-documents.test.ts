// Skip, 2026-12-24, in `dot-claude`: opening a Markdown file carried the chats
// to its column, then one undo put two of them back at the positions they had
// beside the previous document, about a million pixels from the others.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'
import type { Editor, TLShapeId } from 'tldraw'

registerHooks({ resolve(specifier, context, next) {
  if (specifier.endsWith('/fleet-ownership')) return { shortCircuit: true,
    url: 'data:text/javascript,export const isMyFleetShape = shape => !!shape.meta.panel' }
  return next(specifier, context)
} })
after(() => { setImmediate(() => process.exit(process.exitCode || 0)) })

const FIRST = { x: 0, y: 0, w: 800, h: 1000 }
// A wider document, so the two margins do not move by the same amount.
const SECOND = { x: 90_800, y: 0, w: 1000, h: 1000 }
const LEFT = 'shape:left' as TLShapeId
const RIGHT = 'shape:right' as TLShapeId
const NOTE = 'shape:note' as TLShapeId

let editor: Editor
let wrap: typeof import('../src/shapes/fleet-layout-wrap').wrapFleetLayoutAroundDocument
const at = (id: TLShapeId) => editor.getShape(id)?.x
const width = (id: TLShapeId) => (editor.getShape(id)!.props as { w: number }).w
const edit = (change: () => void) => { editor.markHistoryStoppingPoint(); change() }
const resize = (id: TLShapeId, w: number) => editor.updateShape({ id, type: 'geo', props: { w } })

test.before(async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="canvas"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  const { window } = dom
  Object.assign(globalThis, {
    window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement,
    getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window), localStorage: window.localStorage, sessionStorage: window.sessionStorage,
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator })
  const td = await import('tldraw')
  ;({ wrapFleetLayoutAroundDocument: wrap } = await import('../src/shapes/fleet-layout-wrap'))
  editor = new td.Editor({
    store: td.createTLStore({ shapeUtils: td.defaultShapeUtils, bindingUtils: td.defaultBindingUtils }),
    shapeUtils: td.defaultShapeUtils, bindingUtils: td.defaultBindingUtils, tools: td.defaultTools,
    getContainer: () => window.document.getElementById('canvas')!,
  })
})

test.beforeEach(() => {
  editor.deleteShapes([...editor.getCurrentPageShapeIds()])
  const panel = (id: TLShapeId, x: number, fleetMargin: string) => (
    { id, type: 'geo' as const, x, y: 0, props: { w: 400, h: 500 }, meta: { panel: true, fleetMargin } })
  editor.createShapes([
    panel(LEFT, -450, 'left'), panel(RIGHT, 850, 'right'),
    { id: NOTE, type: 'geo', x: 100, y: 100, props: { w: 50, h: 50 } },
  ])
  editor.clearHistory()
})

test('undoing a resize keeps the panel beside the document you moved to', () => {
  edit(() => resize(LEFT, 600))
  wrap(editor, FIRST, SECOND)
  editor.undo()
  assert.equal(width(LEFT), 400, 'the resize is undone')
  assert.equal(at(LEFT), 90_350, 'and the panel stays')
  editor.redo()
  assert.deepEqual([width(LEFT), at(LEFT)], [600, 90_350])
})

test('each margin follows its own edge, and an undone drag is relative to it', () => {
  edit(() => editor.updateShapes([{ id: LEFT, type: 'geo', x: -500 }, { id: RIGHT, type: 'geo', x: 900 }]))
  wrap(editor, FIRST, SECOND)
  assert.deepEqual([at(LEFT), at(RIGHT)], [90_300, 91_900])
  editor.undo()
  assert.deepEqual([at(LEFT), at(RIGHT)], [90_350, 91_850])
})

test('undoing a close reopens the panel beside the current document', () => {
  edit(() => { editor.deleteShape(RIGHT) })
  wrap(editor, FIRST, SECOND)
  editor.undo()
  assert.equal(at(RIGHT), 91_850)
})

test('redoing an added panel puts it beside the current document', () => {
  const ADDED = 'shape:added' as TLShapeId
  edit(() => { editor.createShape({ id: ADDED, type: 'geo', x: -900, y: 0, props: { w: 400, h: 500 }, meta: { panel: true, fleetMargin: 'left' } }) })
  editor.undo()
  wrap(editor, FIRST, SECOND)
  editor.redo()
  assert.equal(at(ADDED), 89_900)
})

test('several moves, an undo and a return all agree', () => {
  edit(() => resize(LEFT, 500))
  wrap(editor, FIRST, SECOND)
  edit(() => resize(LEFT, 600))
  wrap(editor, SECOND, FIRST)
  editor.undo()
  assert.deepEqual([width(LEFT), at(LEFT)], [500, -450])
  editor.undo()
  assert.deepEqual([width(LEFT), at(LEFT)], [400, -450])
  wrap(editor, FIRST, SECOND)
  editor.redo().redo()
  assert.deepEqual([width(LEFT), at(LEFT)], [600, 90_350])
})

test('a mark on the page is undone where it was made, in as many steps as before', () => {
  edit(() => resize(LEFT, 600))
  edit(() => editor.updateShape({ id: NOTE, type: 'geo', x: 200 }))
  wrap(editor, FIRST, SECOND)
  editor.undo()
  assert.deepEqual([at(NOTE), width(LEFT)], [100, 600], 'one step, one edit')
  assert.equal(at(LEFT), 90_350)
})
