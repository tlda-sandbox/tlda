// "The doc-view surface simply accepted no click" (Skip, 2026-12-11). A clip
// panel's pan cover lay over its content and took every click, so the printed
// "(3.15)" in a HUD document view could not be followed. A completed click on
// the cover now reaches the element under it; a drag still pans and clicks
// nothing.
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

const dom = new JSDOM(`<!doctype html><body>
  <div class="clip-panel"><div class="content"><a class="doc-link" href="#eq-3-15">(3.15)</a></div>
  <div class="clip-panel-wheel-capture"></div></div></body>`, { pretendToBeVisual: true, url: 'https://tlda.test/' })
Object.assign(globalThis, { window: dom.window, document: dom.window.document })
const { installCoverClickThrough } = await import('../src/clipCoverClick.ts')

const doc = dom.window.document
const panel = doc.querySelector('.clip-panel') as HTMLElement
const cover = doc.querySelector('.clip-panel-wheel-capture') as HTMLElement
const link = doc.querySelector('.doc-link') as HTMLElement
// No layout in jsdom: the cover is on top unless it lets pointers through.
doc.elementFromPoint = () => (cover.style.pointerEvents === 'none' ? link : cover)

const clicks: Array<{ x: number; y: number }> = []
link.addEventListener('click', e => { clicks.push({ x: (e as MouseEvent).clientX, y: (e as MouseEvent).clientY }); e.preventDefault() })

const PointerEvent = class extends dom.window.MouseEvent {
  pointerId: number
  constructor(type: string, init: MouseEventInit & { pointerId?: number }) { super(type, init); this.pointerId = init.pointerId ?? 1 }
}
const press = (x: number, y: number) => cover.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 1 }))
const moveTo = (x: number, y: number) => cover.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x, clientY: y, buttons: 1, pointerId: 1 }))
// The pan handler captures the pointer, so the click lands on the panel.
const release = (x: number, y: number) => panel.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, clientX: x, clientY: y, button: 0 }))

test('a completed click on the cover reaches the link under it; a drag does not', () => {
  const uninstall = installCoverClickThrough(panel, cover, { dragDistanceSquared: () => 16, enabled: () => true })

  press(100, 50); release(101, 51)
  assert.deepEqual(clicks, [{ x: 101, y: 51 }], 'a click on the cover must reach the link under it')
  assert.equal(cover.style.pointerEvents, '', 'the cover keeps taking presses afterwards')

  press(100, 50); moveTo(140, 50); release(140, 50)
  assert.equal(clicks.length, 1, 'a drag pans the clip and clicks nothing')

  cover.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 50, button: 0, ctrlKey: true, pointerId: 1 }))
  panel.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, clientX: 100, clientY: 50, button: 0, ctrlKey: true }))
  assert.equal(clicks.length, 1, 'a modified click is left to its own handlers (ctrl-click opens source)')

  uninstall()
  press(100, 50); release(100, 50)
  assert.equal(clicks.length, 1)
})

test('with a drawing tool out, a click does not click through', () => {
  const uninstall = installCoverClickThrough(panel, cover, { dragDistanceSquared: () => 16, enabled: () => false })
  const before = clicks.length
  press(100, 50); release(100, 50)
  assert.equal(clicks.length, before)
  uninstall()
})
