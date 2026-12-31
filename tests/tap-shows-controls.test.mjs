import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'

test('a finger’s tap on a panel marks it, and nothing else does', async () => {
  const { window } = new JSDOM('<div class="fleet-shape" id="a"><p></p></div><div class="fleet-shape" id="b"></div><div data-fleet-chrome-owner="a"><button></button></div><main></main>')
  Object.assign(globalThis, { window, Element: window.Element })
  const { installTapShowsControls } = await import('../src/tapShowsControls.ts')
  installTapShowsControls()
  const send = (type, target, { pointerType = 'touch', x = 0, isPrimary = true } = {}) => {
    const event = new window.Event(type, { bubbles: true })
    for (const [key, value] of Object.entries({ pointerType, isPrimary, pointerId: 1, clientX: x, clientY: 0 })) Object.defineProperty(event, key, { value })
    target.dispatchEvent(event)
  }
  const press = (selector, options = {}, lift = {}) => {
    const target = window.document.querySelector(selector)
    send('pointerdown', target, options); send('pointerup', target, { ...options, ...lift })
    return [...window.document.querySelectorAll('[data-tapped]')].map(element => element.id)
  }
  assert.deepEqual(press('#a p', { pointerType: 'mouse' }), [], 'a mouse')
  assert.deepEqual(press('#a p', {}, { x: 40 }), [], 'a scroll')
  assert.deepEqual(press('#a p', { isPrimary: false }), [], 'a second finger')
  assert.deepEqual(press('#a p'), ['a'])
  assert.deepEqual(press('[data-fleet-chrome-owner] button'), ['a'], 'its own buttons, drawn outside it')
  assert.deepEqual(press('#b'), ['b'], 'another panel takes over')
  assert.deepEqual(press('main'), [], 'the page')
  window.close()
})
