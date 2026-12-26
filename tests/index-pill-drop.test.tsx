// The front page's chat runs on a stand-in for the canvas's editor. The code a
// drop runs through is the canvas's, and each editor function it uses has to be
// on the stand-in as well: when `isShapeHidden` wasn't, a timestamp dragged to
// the message box did nothing.
import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'
import type { TLShapeId } from 'tldraw'

registerHooks({ load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
  return next(url, context)
} })
after(() => { setImmediate(() => process.exit(process.exitCode || 0)) })
const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true, url: 'https://example.test/' })
Object.assign(dom.window, { __TLDA_CONFIG__: { name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' }, store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '', pages: 'store', basePath: '/' } })
Object.assign(globalThis, { window: dom.window, document: dom.window.document, location: dom.window.location,
  localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window), MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(fn, 0), cancelAnimationFrame: (id: number) => clearTimeout(id) })
const { createIndexEditor, asEditorContextValue } = await import('../src/fleet/index-editor')
const { dropPillOnTarget, chatInsertBus } = await import('../src/shapes/FleetPillShape')
const { registerWMDropTarget } = await import('../src/wm/drop-targets')
const { fleetInteractionFrame } = await import('../src/wm/fleet-interaction-frame')

const CHAT = { id: 'shape:standalone-chat', type: 'fleet-chat', x: 0, y: 0, props: { w: 600, h: 400, filter: [], trafficMode: 'normal' } }
const composer = document.body.appendChild(document.createElement('div'))
registerWMDropTarget<{ commit: (chatId: string) => void }>(composer, {
  accepts: payload => payload.kind === 'chat-composer-item',
  drop: payload => payload.data.commit(CHAT.id),
})
document.elementsFromPoint = (_x, y) => y > 350 && y < 400 ? [composer] : []
document.elementFromPoint = () => document.body

const PILLS: [string, { pillType: string; value: string; displayName: string }, string | undefined][] = [
  ['a timestamp', { pillType: 'msg', value: 'chat#23', displayName: '12:31 PM' }, 'q1 It is.'],
  ['a document link', { pillType: 'doc', value: 'tlda:/docs/shed-notes/app/main.html', displayName: 'the shed notes' }, '/docs/shed-notes/app/main.html'],
  ['a name', { pillType: 'agent', value: 'gardener', displayName: 'gardener' }, undefined],
]
for (const [what, props, content] of PILLS) {
  test(`${what} dragged out of the front page's chat lands without an error wherever it is dropped`, async () => {
    const inserted: { chatId: string; text: string }[] = []
    const listen = (event: Event) => { inserted.push((event as CustomEvent).detail) }
    chatInsertBus.addEventListener('insert', listen)
    try {
      for (const [place, point] of [['the message box', { x: 300, y: 380 }], ['the messages', { x: 300, y: 200 }], ...content && what !== 'a timestamp' ? [] : [['outside the chat', { x: 300, y: 700 }]]] as [string, { x: number; y: number }][]) {
        inserted.length = 0
        const index = createIndexEditor([structuredClone(CHAT)])
        const editor = asEditorContextValue(index), id = 'shape:pill' as TLShapeId
        index.createShape({ id, type: 'fleet-pill', props })
        await dropPillOnTarget(editor, id, props.value, point, fleetInteractionFrame(editor, undefined), content)
        assert.equal(inserted.length, content && place === 'the message box' ? 1 : 0, place)
        if (inserted.length) assert.equal(inserted[0].chatId, CHAT.id)
        assert.deepEqual(index.getCurrentPageShapes().map(shape => shape.type), ['fleet-chat', 'fleet-pill'], `${place}: nothing new, for there is no canvas to put it on`)
        assert.deepEqual(index.getShape(CHAT.id)!.props.filter, [], place)
      }
    } finally {
      chatInsertBus.removeEventListener('insert', listen)
    }
  })
}
