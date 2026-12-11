// "The doc-view surface simply accepted no click" (Skip, 2026-12-11). A clip
// panel's pan cover lay over its content and took every click, so the printed
// "(3.15)" in a HUD document view could not be followed. A completed click on
// the cover now reaches the link under it, past the overlays drawn between;
// a drag still pans and clicks nothing.
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// The stack at the click point on the real copy (viewer-stress-test 11353344,
// client 04b773b), top first: the cover, tldraw's overlay canvas, the
// line-number overlay, a div, and the page's svg text inside its link.
const dom = new JSDOM(`<!doctype html><body>
  <div class="clip-panel"><div class="clip-panel-canvas">
    <div class="page"><svg><a data-anchor="eq:3.15" data-title="(3.15)"><text><tspan class="ref">(3.15)</tspan></text></a></svg></div>
    <div class="line-overlay-host"><div class="line-number-overlay"></div></div>
    <canvas class="tl-canvas-overlays"></canvas>
    <div class="clip-panel-wheel-capture"></div>
  </div></div>
  <div class="outside"></div></body>`, { pretendToBeVisual: true, url: 'https://tlda.test/' })
Object.assign(globalThis, { window: dom.window, document: dom.window.document })
const { installCoverClickThrough } = await import('../src/clipCoverClick.ts')

const doc = dom.window.document
const panel = doc.querySelector('.clip-panel') as HTMLElement
const cover = doc.querySelector('.clip-panel-wheel-capture') as HTMLElement
const tspan = doc.querySelector('tspan.ref') as Element
const stack = () => [cover, doc.querySelector('canvas.tl-canvas-overlays')!, doc.querySelector('.line-number-overlay')!,
  doc.querySelector('.line-overlay-host')!, tspan, doc.querySelector('.outside')!]
  .filter(el => (el as HTMLElement).style?.pointerEvents !== 'none')
// No layout in jsdom: hit testing answers with the measured stack.
doc.elementsFromPoint = () => stack()
doc.elementFromPoint = () => stack()[0] ?? null

// What the svg page's own handler does: it finds the link from the click's target.
const clicks: Array<{ x: number; y: number; anchor: string | null }> = []
panel.addEventListener('click', e => {
  const anchor = (e.target as Element).closest?.('[data-anchor]')
  if (anchor) clicks.push({ x: (e as MouseEvent).clientX, y: (e as MouseEvent).clientY, anchor: anchor.getAttribute('data-anchor') })
})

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
  assert.deepEqual(clicks, [{ x: 101, y: 51, anchor: 'eq:3.15' }], 'a click on the cover must reach the link under the overlays')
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
