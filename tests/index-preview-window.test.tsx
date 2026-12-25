// The index has no canvas. Its preview window has to work with no editor at
// all, not with a stand-in for one. The frames' own content is a browser check.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'
import { JSDOM } from 'jsdom'

after(() => { setImmediate(() => process.exit(process.exitCode || 0)) })
registerHooks({ load(url, context, next) {
  const stub = (source: string) => ({ format: 'module' as const, shortCircuit: true, source })
  if (url.endsWith('/src/overlays/SlideIframePreview.tsx')) return stub('export const SlideIframePreview = ({ frame }) => React.createElement("p", null, frame.mode)')
  if (url.endsWith('/src/overlays/PaperItemFrame.tsx')) return stub('export const PaperItemFrame = () => React.createElement("p", null, "paper")')
  // The chat's own contents are not under test; its Maximize control is.
  if (url.endsWith('/src/shapes/FleetChatShape.tsx')) return stub('export const FleetChatMounted = ({ maximize }) => React.createElement("button", { id: "maximize", onClick: maximize.toggle })')
  // What its links do is tested in svg-and-index-link-navigation.test.ts.
  if (url.endsWith('/src/fleet/index-chat-links.ts')) return stub('export const indexChatLinks = () => ({})')
  if (url.endsWith('/src/fleet-data-adapter.ts')) return stub('export const useFleetIdentity = () => ({ id: null })')
  if (url.endsWith('/src/livePerfUpload.ts')) return stub('export const postLivePerf = () => {}')
  if (/\.css(?:\?raw)?$/.test(url)) return stub('export default ""')
  return next(url, context)
} })

const dom = new JSDOM('<!doctype html><button id="outside"></button><div id="root"></div>', { url: 'https://tlda.invalid/', pretendToBeVisual: true })
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement, CustomEvent: dom.window.CustomEvent, localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true,
})
Object.assign(dom.window, { __TLDA_CONFIG__: {
  name: 'test', pages: 'store', basePath: '/', licenseKey: '',
  database: { http: 'https://example.test', ws: 'wss://example.test' },
  store: { http: 'https://example.test', ws: 'wss://example.test' },
} })
document.elementsFromPoint = () => []
const tabs: string[] = []
dom.window.open = ((url: string) => { tabs.push(url); return null }) as typeof dom.window.open

const React = await import('react')
Object.assign(globalThis, { React })
const { act } = React
const { createRoot } = await import('react-dom/client')
const { IndexPreviewWindow } = await import('../src/overlays/IndexPreviewWindow')
const { dispatchManagedAnnotationViewerRequest } = await import('../src/wm/annotation-viewer-surface')
type Frame = import('../src/wm/annotation-viewer-surface').AnnotationViewerFrame

const root = createRoot(document.getElementById('root')!)
await act(async () => root.render(<IndexPreviewWindow />))
// Text, not elements: a failed comparison prints both sides, and jsdom elements print without end.
const shown = () => document.querySelector('.annotation-viewer p')?.textContent
const has = (selector: string) => !!document.querySelector(selector)
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 260)) })
const place = { kind: 'slide' as const, slideId: 'intro' }
const slide: Frame = { mode: 'slide', path: '/docs/talk/deck.html', href: 'https://tlda.invalid/docs/talk/deck.html#intro', at: { indexh: 0, indexv: 0 }, place }
const paper: Frame = { mode: 'paper', href: '/?project=paper&item=thm%3Amain' }
const upload = '/api/file?path=%2Ftmp%2Fnotes.md'
const markdown: Frame = { mode: 'section', path: '', href: upload, at: null, srcDoc: '<p>notes</p>', markdownSource: { path: '/tmp/notes.md', url: upload }, place }
let key = 0
const request = (frame: Frame | undefined, pinned = true) => act(async () => {
  dispatchManagedAnnotationViewerRequest({
    surfaceKey: `test:${key++}`, bounds: { x: 0, y: 0, w: 1, h: 1 }, pinned, frame,
    chipRect: { left: 10, top: 10, right: 30, bottom: 30, width: 20, height: 20 }, owner: { userId: 'reader', deviceId: 'device' },
  })
})
const click = (selector: string) => act(async () => { document.querySelector<HTMLElement>(selector)!.click() })

test('each kind of framed preview opens with no editor, and Go opens its page in a new tab', async () => {
  for (const [frame, url] of [[slide, slide.href], [paper, `https://tlda.invalid${paper.href}`]] as const) {
    await request(frame)
    assert.equal(shown(), frame.mode)
    assert.equal(has('.jump-controls'), false, 'no canvas history to step through')
    await click('[aria-label="Open document"]')
    assert.equal(tabs.pop(), url)
    assert.equal(shown(), undefined)
  }
})

test('a Markdown file shared from disk opens and closes, with no Go', async () => {
  await request(markdown)
  assert.equal(shown(), 'section')
  assert.equal(has('[aria-label="Open document"]'), false)
  await click('[aria-label="Close viewer"]')
  assert.equal(shown(), undefined)
})

test('Escape or a press elsewhere closes a preview that is not pinned', async () => {
  for (const event of [
    () => document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    () => document.getElementById('outside')!.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true })),
  ]) {
    await request(slide, false)
    assert.equal(shown(), 'slide')
    await act(async () => { event() })
    await settle()
    assert.equal(shown(), undefined)
  }
})

test('a click with no press pins a preview, and a drag does not', async () => {
  const canvas = () => document.querySelector('.annotation-viewer-canvas')!
  const send = (type: string, x: number) => canvas().dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, clientX: x, clientY: 0 }))
  await request(slide, false)
  await act(async () => { send('pointerdown', 0); send('pointerup', 80); send('click', 80) })
  assert.equal(has('[aria-label="Close viewer"]'), false, 'dragged')
  // A tap: the page inside the frame took the press, so only the click comes.
  await act(async () => { send('click', 0) })
  assert.equal(has('[aria-label="Close viewer"]'), true, 'tapped')
  await click('[aria-label="Close viewer"]')
})

test('a place on a canvas opens nothing, and leaves an open preview alone', async () => {
  await request(undefined)
  assert.equal(shown(), undefined)
  await request(slide)
  await request(undefined)
  assert.equal(shown(), 'slide')
  await click('[aria-label="Close viewer"]')
})

test('Escape over a maximized chat closes the preview, and the next Escape restores the chat', async () => {
  const { IndexChatPanel } = await import('../src/fleet/StandaloneChatPanel')
  await act(async () => root.render(<IndexChatPanel filter={[]} onFilterCommit={() => {}} />))
  const escape = async () => {
    await act(async () => { document.body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await settle()
    return { preview: shown(), maximized: has('.index-chat-maximized') }
  }
  await click('#maximize')
  await request(slide, false)
  assert.equal(shown(), 'slide')
  assert.deepEqual(await escape(), { preview: undefined, maximized: true })
  assert.deepEqual(await escape(), { preview: undefined, maximized: false })
})

test('the window neither imports tldraw nor takes an editor', () => {
  for (const file of ['PreviewWindow', 'IndexPreviewWindow']) {
    const source = readFileSync(new URL(`../src/overlays/${file}.tsx`, import.meta.url), 'utf8')
    const editor = source.match(/from '(@?tldraw|[^']*(editor|fleet-chat-markdown-open|canvasJump)[^']*)'|__tldraw|\bmainEditor\b|: Editor\b/)
    assert.equal(editor?.[0], undefined, `${file}.tsx reaches for an editor`)
  }
})
