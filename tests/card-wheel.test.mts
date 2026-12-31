import assert from 'node:assert/strict'
import test from 'node:test'
import { boxTakesWheel } from '../src/fleet/cardWheel'

// A box 100 tall round 300 of text, scrolled to the middle.
const box = () => {
  let top = 100
  const el = { isConnected: true, get scrollTop() { return top }, set scrollTop(v: number) { top = Math.max(0, Math.min(200, Math.round(v))) } } as unknown as HTMLElement
  return { el, target: { closest: () => el } as unknown as EventTarget }
}
const chat = { closest: () => null } as unknown as EventTarget
const wheel = (target: EventTarget, deltaY: number, x: number, deltaX = 0) => boxTakesWheel({ target, deltaY, deltaX, clientX: x, clientY: 0 })

test('the wheel is the box’s when the pointer stops in it, and the chat’s from its end until the pointer moves', () => {
  const { el, target } = box()
  assert.equal(wheel(target, 60, 10), true)
  assert.equal(wheel(target, 60, 10), true)
  assert.equal(el.scrollTop, 200)
  assert.equal(wheel(target, 60, 10), false, 'at its end')
  assert.equal(wheel(target, -60, 11), false, 'and back, with the pointer where it was')
  assert.equal(el.scrollTop, 200)
  assert.equal(wheel(target, -60, 30), true, 'the pointer has moved')
  assert.equal(el.scrollTop, 140)
})

test('a chat being scrolled does not catch on a box that comes under the pointer', () => {
  const { el, target } = box()
  assert.equal(wheel(chat, 60, 100), false)
  assert.equal(wheel(target, 60, 100), false)
  assert.equal(el.scrollTop, 100)
  assert.equal(wheel(target, 60, 120), true)
})

test('a slow wheel adds up, and one across is nobody’s here', () => {
  const { el, target } = box()
  for (let i = 0; i < 10; i++) assert.equal(wheel(target, 0.4, 200), true)
  assert.equal(el.scrollTop, 104)
  assert.equal(wheel(target, 5, 200, 40), false)
})
