import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { htmlIframeElements } from '../src/htmlIframeRegistry.ts'
import { markSlideMeta, moveMarksWithSlides, recordMarkSlides, sameSlide } from '../src/slideMarks.ts'

const STEP = 1575
const page = { id: 'shape:deck', type: 'html-page', x: 0, y: 0, parentId: 'page:page', meta: {}, props: { source: 'deck.qmd', url: '/docs/p/deck.html?_tldaDeck=1' } }
type Slide = [id: string, words: string, title?: string]
/** Shows a deck: each slide 1050 by 700, side by side or one under another. */
function show(slides: Slide[], down = false) {
  const { window: frame } = new JSDOM(slides.map(([id, words, title = id]) => `<div class="scroll-page" style="--tlda-section-top: 0px"><section id="${id}"><h2>${title}</h2><p>${words}</p></section></div>`).join(''))
  frame.document.querySelectorAll('.scroll-page').forEach((el, i) => {
    const [left, top] = down ? [0, i * 800] : [i * STEP, 0]
    Object.assign(el, { getBoundingClientRect: () => ({ left, top, right: left + 1050, bottom: top + 700, width: 1050, height: 700 }) })
  })
  htmlIframeElements.set(page.id, {
    contentDocument: frame.document, clientWidth: 9000, clientHeight: 6000, src: page.props.url,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 9000, bottom: 6000, width: 9000, height: 6000 }),
    contentWindow: { location: { href: page.props.url }, scrollX: 0, scrollY: 0 },
  } as unknown as HTMLIFrameElement)
}
function editorWith(marks: any[]) {
  Object.assign(globalThis, { window: { __tldraw_editor__: { screenToPage: (point: object) => point } } })
  const shapes = new Map<string, any>([page, ...marks].map(shape => [shape.id, { parentId: 'page:page', props: {}, ...shape }]))
  return { shapes, editor: {
    getCurrentPageShapes: () => [...shapes.values()], getCurrentPageId: () => 'page:page', getBindingsFromShape: () => [],
    getShapePageBounds: (id: string) => { const s = shapes.get(id); return { midX: s.x + 10, midY: s.y + 10 } },
    run: (fn: () => void) => fn(),
    updateShapes: (updates: any[]) => { for (const u of updates) { const s = shapes.get(u.id); shapes.set(u.id, { ...s, ...u, meta: { ...s.meta, ...u.meta } }) } },
  } as never }
}
const A: Slide = ['first', 'First'], B: Slide = ['second', 'Second slide'], C: Slide = ['third', 'Third']

test('a mark goes with its slide, tied to a line or not, and keeps its place on it', () => {
  show([A, B, C])
  const { editor, shapes } = editorWith([
    { id: 'shape:ink', type: 'draw', x: STEP + 100, y: 300, meta: {} },
    { id: 'shape:note', type: 'math-note', x: STEP + 400, y: 200, meta: { anchorCanvasX: STEP, anchorCanvasY: 210 } },
    { id: 'shape:other', type: 'draw', x: 50, y: 50, meta: {} },
    { id: 'shape:card', type: 'draw', x: STEP + 100, y: 300, meta: { onEmbedded: { version: 'abc1234' } } },
  ])
  moveMarksWithSlides(editor)
  assert.deepEqual([shapes.get('shape:ink').x, shapes.get('shape:other').x], [STEP + 100, 50], 'the first time, it only records the slide')
  show([A, ['new', 'New'], B, C]); moveMarksWithSlides(editor)
  assert.deepEqual([shapes.get('shape:ink').x, shapes.get('shape:ink').y], [2 * STEP + 100, 300])
  assert.deepEqual([shapes.get('shape:note').x, shapes.get('shape:note').meta.anchorCanvasX, shapes.get('shape:note').meta.anchorCanvasY], [2 * STEP + 400, 2 * STEP, 210])
  assert.equal(shapes.get('shape:other').x, 50)
  assert.equal(shapes.get('shape:card').x, STEP + 100, 'a pinned card does not move')
  moveMarksWithSlides(editor)
  assert.equal(shapes.get('shape:ink').x, 2 * STEP + 100, 'once')
  show([B, A, C]); moveMarksWithSlides(editor)
  assert.equal(shapes.get('shape:ink').x, 100, 'moved to another place in the deck')
  show([A, C, ['renamed', 'Second slide', 'A new title']]); moveMarksWithSlides(editor)
  assert.equal(shapes.get('shape:ink').x, 2 * STEP + 100, 'moved and given a new title')
})

test('a new mark reads only the slide it is on: reading formulas on all of them held up every pen stroke', () => {
  show([A, B, C].map(([id, words]) => [id, `${words} <span class="katex">x</span>`]))
  const read: string[] = []
  htmlIframeElements.get(page.id)!.contentDocument!.querySelectorAll('.scroll-page').forEach(el => {
    const find = el.querySelector.bind(el), clone = el.cloneNode.bind(el), id = find('section')!.id
    Object.assign(el, {
      querySelector: (what: string) => { read.push(id); return find(what) },
      cloneNode: (deep: boolean) => { read.push(id); return clone(deep) },
    })
  })
  assert.equal(markSlideMeta(editorWith([]).editor, STEP + 100, 300).anchorSlide?.words, 'Second slide')
  assert.deepEqual([...new Set(read)], ['second'])
})

test('the Writing arrangement moves down', () => {
  show([A, B], true)
  const { editor, shapes } = editorWith([{ id: 'shape:ink', type: 'draw', x: 100, y: 900, meta: {} }])
  moveMarksWithSlides(editor); show([A, ['new', 'New'], B], true); moveMarksWithSlides(editor)
  assert.deepEqual([shapes.get('shape:ink').x, shapes.get('shape:ink').y], [100, 1700])
})

test('a slide is known by its words or its title, and otherwise its marks stay', () => {
  const at = (slides: Slide[]) => slides.map(([id, words], n) => ({ pageShapeId: page.id, id, words, n, x: n * STEP, y: 0, w: 1050, h: 700 }))
  const was = { pageShapeId: page.id, id: 'second', words: 'Second slide', n: 1, x: STEP, y: 0 }
  const found = (slides: Slide[], mark = was) => sameSlide(at(slides), mark)?.n
  assert.equal(found([A, ['renamed', 'Second slide'], C]), 1, 'a new title')
  assert.equal(found([A, C, ['second', 'Second slide, with more']]), 2, 'new words')
  assert.equal(found([A, ['second', 'Another of that title'], ['second-1', 'Second slide']]), 2, 'a slide of the same title added before it')
  assert.equal(found([A, ['renamed', 'All new']]), undefined)
  assert.equal(found([A, ['section-1', 'All new']], { ...was, id: 'section-1' }), undefined, 'an untitled slide’s number is not a title')
})

test('a mark dragged to another slide goes with that one, but not while it is still to be moved', () => {
  show([A, B, C])
  const { editor, shapes } = editorWith([{ id: 'shape:ink', type: 'draw', x: 100, y: 300, meta: {} }])
  moveMarksWithSlides(editor)
  shapes.get('shape:ink').x = 2 * STEP + 100
  recordMarkSlides(editor); show([A, ['new', 'New'], B, C]); moveMarksWithSlides(editor)
  assert.equal(shapes.get('shape:ink').x, 3 * STEP + 100)
  show([A, B, C]); recordMarkSlides(editor); moveMarksWithSlides(editor)
  assert.equal(shapes.get('shape:ink').x, 2 * STEP + 100)
})
