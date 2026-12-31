import assert from 'node:assert/strict'
import test from 'node:test'

import { guardDoubleTapZoom } from '../src/double-tap-zoom-guard.ts'

// A phone zoomed the index page on ✓ then Send, 0.4s apart in the same place.

const globals = globalThis as Record<string, unknown>
globals.window ??= globalThis
globals.MouseEvent ??= class extends Event {
  detail: number
  constructor(type: string, init: EventInit & { detail?: number }) { super(type, init); this.detail = init.detail ?? 0 }
}

type Kind = 'control' | 'disabled' | 'text' | 'field' | 'new-tab'

function page() {
  const root = new EventTarget()
  const clicks: Array<{ name: string; detail: number }> = []
  const detach = guardDoubleTapZoom(root as unknown as HTMLElement)
  const element = (name: string, kind: Kind) => ({
    closest(selector: string) {
      const wantsField = selector.startsWith('input')
      if (wantsField) return kind === 'field' ? this : null
      if (selector.startsWith('a[target]')) return kind === 'new-tab' ? this : null
      return kind === 'control' || kind === 'disabled' || kind === 'new-tab' ? this : null
    },
    matches: () => kind === 'disabled',
    dispatchEvent(event: { detail: number }) { clicks.push({ name, detail: event.detail }); return true },
  })
  const fire = (type: string, target: unknown, at: number, touches: unknown[], changedTouches: unknown[]) => {
    const event = new Event(type, { cancelable: true })
    for (const [key, value] of Object.entries({ target, touches, changedTouches, timeStamp: at })) Object.defineProperty(event, key, { value })
    root.dispatchEvent(event)
    return event.defaultPrevented
  }
  const tap = (target: unknown, at: number, x = 320, y = 740, endX = x) => {
    fire('touchstart', target, at - 60, [{ clientX: x, clientY: y }], [])
    return fire('touchend', target, at, [], [{ clientX: endX, clientY: y }])
  }
  return { element, tap, fire, clicks, detach }
}

test('✓ then Send in the same place cancels the second tap and still clicks Send once', () => {
  const p = page()
  assert.equal(p.tap(p.element('finish', 'control'), 1000), false, 'the first tap is left to the browser')
  assert.equal(p.tap(p.element('send', 'control'), 1400), true)
  assert.deepEqual(p.clicks, [{ name: 'send', detail: 1 }])
})

test('a second tap that lands on what a closing list uncovered is canceled without clicking anything', () => {
  const p = page()
  p.tap(p.element('agent', 'control'), 1000, 200, 150)
  assert.equal(p.tap(p.element('message', 'text'), 1300, 205, 152), true)
  assert.deepEqual(p.clicks, [])
})

test('slow, distant, dragged and two-finger taps are left alone', () => {
  const p = page(), a = p.element('a', 'control'), b = p.element('b', 'control')
  p.tap(a, 1000); assert.equal(p.tap(b, 2600), false, 'slow')
  p.tap(a, 5000, 30, 30); assert.equal(p.tap(b, 5300, 320, 740), false, 'far apart')
  p.tap(a, 8000); assert.equal(p.tap(b, 8300, 320, 740, 280), false, 'a drag')
  p.tap(a, 11000)
  p.fire('touchstart', b, 11200, [{ clientX: 1, clientY: 1 }, { clientX: 2, clientY: 2 }], [])
  assert.equal(p.fire('touchend', b, 11300, [], [{ clientX: 1, clientY: 1 }]), false, 'two fingers')
  assert.deepEqual(p.clicks, [])
})

test('double-tapping text, and tapping into a field after a button, keep their own behavior', () => {
  const p = page(), text = p.element('text', 'text')
  p.tap(text, 1000); assert.equal(p.tap(text, 1300), false, 'selecting a word')
  p.tap(p.element('finish', 'control'), 5000)
  assert.equal(p.tap(p.element('draft', 'field'), 5300), false, 'focusing the draft')
})

test('a link that opens a new tab keeps its own tap, which iOS may require', () => {
  const p = page()
  p.tap(p.element('a', 'control'), 1000)
  assert.equal(p.tap(p.element('paper', 'new-tab'), 1300), false)
  assert.deepEqual(p.clicks, [])
})

test('a disabled button is not clicked, and detaching stops the guard', () => {
  const p = page(), a = p.element('a', 'control')
  p.tap(a, 1000); assert.equal(p.tap(p.element('off', 'disabled'), 1300), true)
  assert.deepEqual(p.clicks, [])
  p.detach()
  p.tap(a, 5000); assert.equal(p.tap(a, 5300), false)
})
