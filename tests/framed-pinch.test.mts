import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { attachFramedPinch } from '../src/framedPinch.ts'

function page({ gestures = true, touchPoints = 0 } = {}) {
  const { window } = new JSDOM('<div class="tl-canvas"><div><iframe></iframe></div></div>')
  const iframe = window.document.querySelector('iframe')!
  // jsdom's own window has touch handlers, which a Mac's Safari doesn't.
  Object.defineProperty(iframe, 'ownerDocument', { value: { defaultView: { Event: window.Event, navigator: { maxTouchPoints: touchPoints }, ...(gestures ? { GestureEvent: class {} } : {}) } } })
  // An 800-wide page drawn at half size, 100 across and 50 down.
  Object.defineProperty(iframe, 'offsetWidth', { value: 800 })
  iframe.getBoundingClientRect = () => ({ left: 100, top: 50, width: 400, height: 300 }) as DOMRect
  const seen: any[] = []
  for (const name of ['gesturestart', 'gesturechange', 'gestureend']) window.document.querySelector('.tl-canvas')!.addEventListener(name, e => seen.push(e))
  const doc = iframe.contentDocument!
  const pinch = (name: string, scale: number) => {
    const event = Object.assign(new (doc.defaultView as any).Event(name, { bubbles: true, cancelable: true }), { scale, rotation: 0, clientX: 200, clientY: 40, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false })
    doc.body.dispatchEvent(event)
    return event as Event
  }
  return { doc, iframe, seen, pinch }
}

test('a Safari pinch in a frame reaches the canvas, where the pointer is', () => {
  const { doc, iframe, seen, pinch } = page()
  const detach = attachFramedPinch(doc, iframe)
  assert.ok(pinch('gesturestart', 1).defaultPrevented, 'or Safari zooms the whole window')
  pinch('gesturechange', 1.5); pinch('gestureend', 1.5)
  assert.deepEqual(seen.map(e => [e.type, e.scale, e.clientX, e.clientY]), [['gesturestart', 1, 200, 70], ['gesturechange', 1.5, 200, 70], ['gestureend', 1.5, 200, 70]])
  detach(); pinch('gesturechange', 2)
  assert.equal(seen.length, 3)
})

test('on a touch screen the touches are read instead, and other browsers have no such events', () => {
  for (const options of [{ touchPoints: 5 }, { gestures: false }]) {
    const { doc, iframe, seen, pinch } = page(options)
    attachFramedPinch(doc, iframe)
    assert.equal(pinch('gesturechange', 1.5).defaultPrevented, false)
    assert.equal(seen.length, 0)
  }
})
