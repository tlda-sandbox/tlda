/**
 * A canvas drawn before its project was renamed holds html pages whose IDs
 * carry the former name. Opening it has to end with one set of pages, with
 * nothing else on the canvas lost or cut loose from its page.
 *
 * Measured 2026-12-26: two renamed papers held every Lean page twice.
 */
import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><body><div id="editor"></div></body>', { pretendToBeVisual: true, url: 'https://example.test' })
for (const key of ['window', 'document', 'localStorage', 'sessionStorage', 'location', 'navigator', 'Element', 'HTMLElement', 'Node', 'DOMParser', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, key, { value: (dom.window as never)[key], configurable: true, writable: true })
}
window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as never
Object.defineProperty(document, 'fonts', { value: { add() {}, delete() {}, check: () => true, ready: Promise.resolve() } })
Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined, configurable: true })

const td = await import('tldraw')
const { T } = td
const { createHtmlShapes } = await import('../src/loaders/createShapes')
const { setCurrentDocumentInfo } = await import('../src/loaders/types')
const { trackReviewMarks } = await import('../src/shapes/source-editor-review')
after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref())

class HtmlPageUtil extends td.BaseBoxShapeUtil<never> {
  static type = 'html-page' as never
  static props = { w: T.number, h: T.number, url: T.string, source: T.string } as never
  getDefaultProps() { return { w: 800, h: 600, url: '', source: '' } as never }
  component() { return null }
  indicator() { return null }
}
const shapeUtils = [...td.defaultShapeUtils, HtmlPageUtil] as never

type Shape = { id: string; type: string; x: number; y: number; props: Record<string, unknown>; meta: Record<string, unknown> }
const newEditor = () => new td.Editor({
  store: td.createTLStore({ shapeUtils }), shapeUtils, bindingUtils: td.defaultBindingUtils,
  tools: [...td.defaultTools, ...td.defaultShapeTools], getContainer: () => document.getElementById('editor')!, initialState: 'select',
})
const shapesOf = (editor: InstanceType<typeof td.Editor>) => editor.getCurrentPageShapes() as unknown as Shape[]
const pagesOf = (editor: InstanceType<typeof td.Editor>, name: string) => shapesOf(editor).filter(shape => shape.id.startsWith(`shape:${name}-page-`))
const url = (project: string, file: string) => `https://example.test/docs/${project}/${file}?t=1`

const oldPage = (project: string, number: number, file: string, y: number, h = 700) => ({
  id: `shape:${project}-page-${number}`, type: 'html-page', x: 1010, y, isLocked: true,
  props: { w: 820, h, url: url(project.replace(/--parts$/, ''), file), source: '' }, meta: {},
})
const segments = () => [{ type: 'straight', points: [{ x: 0, y: 0, z: 0.5 }, { x: 60, y: 0, z: 0.5 }] }]
const highlight = (id: string, x: number, y: number, meta: Record<string, unknown>) => ({ id: `shape:${id}`, type: 'highlight', x, y, meta: { made: id, ...meta } })

/** What opening the renamed paper asks for: its Lean column, under the new name. */
const leanColumn = (files: string[], formerNames?: string[]) => ({
  name: 'new-name--parts', formerNames, format: 'html',
  pages: files.map((file, i) => ({
    src: url('new-name', file), file, tldaRole: 'paper-lean', bounds: new td.Box(900, i * 1000, 800, 600),
    shapeId: td.createShapeId(`new-name--parts-page-${i}`), width: 800, height: 600,
  })),
}) as never
const open = (editor: InstanceType<typeof td.Editor>, files: string[], formerNames = ['old-name--parts']) =>
  createHtmlShapes(editor, leanColumn(files, formerNames), { reuseDefaultPage: false })

function put(editor: InstanceType<typeof td.Editor>, shapes: object[]) {
  editor.createShapes(shapes.map(shape => (shape as Shape).type === 'highlight'
    ? { ...shape, props: { segments: td.compressLegacySegments ? td.compressLegacySegments(segments() as never) : segments() } } : shape) as never)
  for (const shape of shapes) assert.ok(editor.getShape((shape as Shape).id as never), `${(shape as Shape).id} is on the canvas`)
}

test('Lean pages drawn under a former name become the current ones, in place', () => {
  const editor = newEditor()
  put(editor, [oldPage('old-name--parts', 0, 'lean/p7.html', 40), oldPage('old-name--parts', 1, 'lean/p8.html', 900, 1300)])
  open(editor, ['lean/p7.html', 'lean/p8.html'])
  assert.equal(pagesOf(editor, 'old-name--parts').length, 0)
  assert.deepEqual(pagesOf(editor, 'new-name--parts').map(({ x, y, props }) => ({ x, y, h: props.h, url: props.url })), [
    { x: 1010, y: 40, h: 700, url: url('new-name', 'lean/p7.html') },
    { x: 1010, y: 900, h: 1300, url: url('new-name', 'lean/p8.html') },
  ])
})

test('a canvas already holding both sets ends with one', () => {
  const editor = newEditor()
  put(editor, [oldPage('old-name--parts', 0, 'lean/p7.html', 40), oldPage('older-name--parts', 0, 'lean/p7.html', 40), oldPage('new-name--parts', 0, 'lean/p7.html', 45)])
  open(editor, ['lean/p7.html'], ['older-name--parts', 'old-name--parts'])
  assert.deepEqual(shapesOf(editor).map(({ id, y }) => ({ id, y })), [{ id: 'shape:new-name--parts-page-0', y: 45 }])
  assert.equal(open(editor, ['lean/p7.html'], ['older-name--parts', 'old-name--parts']), true, 'opening it again changes nothing')
})

test('marks stay, over the same words, and follow their page by file when its number changed', () => {
  const editor = newEditor()
  put(editor, [
    oldPage('old-name--parts', 0, 'lean/p7.html', 40), oldPage('old-name--parts', 1, 'lean/p9.html', 900),
    highlight('on-lean', 1100, 1000, { htmlPageShapeId: 'shape:old-name--parts-page-1', sourceAnchor: { anchored: true, file: 'Main.lean', line: 12, shapeId: 'shape:old-name--parts-page-1' }, highlightText: 'compact' }),
    highlight('on-paper', 200, 300, { pageShapeId: 'shape:old-name-main-page-5', projectName: 'old-name' }),
    highlight('loose', 10, 20, {}),
  ])
  const before = new Map(shapesOf(editor).filter(shape => shape.type === 'highlight').map(shape => [shape.id, structuredClone(shape)]))
  // The paper now has Lean on page 8 too, so page 9's section is third.
  open(editor, ['lean/p7.html', 'lean/p8.html', 'lean/p9.html'])
  const page = pagesOf(editor, 'new-name--parts').find(shape => shape.props.url === url('new-name', 'lean/p9.html'))!
  assert.equal(page.id, 'shape:new-name--parts-page-2')
  assert.deepEqual([page.x, page.y], [1010, 900], 'the page under the highlight has not moved')
  const now = (id: string) => editor.getShape(`shape:${id}` as never) as unknown as Shape
  assert.deepEqual(now('on-lean'), { ...before.get('shape:on-lean')!, meta: {
    ...before.get('shape:on-lean')!.meta, htmlPageShapeId: page.id, sourceAnchor: { anchored: true, file: 'Main.lean', line: 12, shapeId: page.id },
  } })
  assert.deepEqual(now('on-paper'), before.get('shape:on-paper'), 'a mark on the paper is left as it was')
  assert.deepEqual(now('loose'), before.get('shape:loose'))
})

test('pages of other projects, and other shapes with the old name, are left alone', () => {
  const editor = newEditor()
  const others = [
    oldPage('another-paper--parts', 0, 'lean/p7.html', 40), oldPage('old-name-two--parts', 0, 'lean/p7.html', 40),
    { ...oldPage('old-name--parts', 0, 'lean/p7.html', 40), id: 'shape:old-name--parts-page-0-copy' },
    { ...oldPage('old-name--parts', 0, 'notes.html', 40), id: 'shape:old-name-materialized-note' },
  ]
  put(editor, [...others, oldPage('old-name--parts', 0, 'lean/p7.html', 40)])
  open(editor, ['lean/p7.html'])
  for (const { id } of others) assert.ok(editor.getShape(id as never), `${id} is still there`)
  assert.equal(editor.getShape('shape:old-name--parts-page-0' as never), undefined)
})

test('a project that was never renamed keeps every page it does not own', () => {
  const editor = newEditor()
  put(editor, [oldPage('old-name--parts', 0, 'lean/p7.html', 40)])
  open(editor, ['lean/p7.html'], [])
  assert.equal(shapesOf(editor).length, 2)
})

test('a reader who cannot write sees one set, and changes nothing for others', async () => {
  const editor = newEditor()
  put(editor, [oldPage('old-name--parts', 0, 'lean/p7.html', 40), highlight('on-lean', 1100, 100, { htmlPageShapeId: 'shape:old-name--parts-page-0' })])
  await new Promise(resolve => setTimeout(resolve, 60))
  editor.updateInstanceState({ isReadonly: true })
  const sent: string[] = []
  const stop = editor.store.listen(({ changes }) => sent.push(...Object.keys(changes.added), ...Object.keys(changes.updated), ...Object.keys(changes.removed)), { source: 'user', scope: 'document' })
  open(editor, ['lean/p7.html'])
  await new Promise(resolve => setTimeout(resolve, 60))
  stop()
  assert.deepEqual(shapesOf(editor).map(shape => shape.id).sort(), ['shape:new-name--parts-page-0', 'shape:on-lean'])
  assert.equal((editor.getShape('shape:on-lean' as never) as unknown as Shape).meta.htmlPageShapeId, 'shape:new-name--parts-page-0')
  assert.deepEqual(sent.filter(id => id.startsWith('shape:')), [])
})

test("the source editor's review shows highlights made under a former name, and no other project's", () => {
  const editor = newEditor()
  const line = { anchored: true, highlighted: true, file: 'main.tex', line: 3 }
  put(editor, ['old-name', 'new-name', 'another-paper'].map((projectName, i) => highlight(projectName, 0, i * 50, { projectName, sourceLines: [line] })))
  const shown = (formerNames?: string[]) => {
    setCurrentDocumentInfo({ name: 'new-name', formerNames, pages: [] })
    let marks: string[] = []
    trackReviewMarks(editor, { dispatch: ({ effects }: { effects: { value: Array<{ id: string }> } }) => { marks = effects.value.map(mark => mark.id) } } as never, 'new-name', 'main.tex', () => 'yellow')()
    return marks.sort()
  }
  assert.deepEqual(shown(['old-name']), ['shape:new-name', 'shape:old-name'])
  assert.deepEqual(shown(), ['shape:new-name'])
})
