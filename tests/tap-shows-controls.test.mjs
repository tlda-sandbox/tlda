import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'

test('a finger’s tap on a panel marks it, nothing else does, and a double tap presses nothing that just appeared', async () => {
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
  const pressed = []
  window.document.querySelector('button').addEventListener('pointerup', () => pressed.push('close'))
  assert.deepEqual(press('#a p'), ['a'])
  press('[data-fleet-chrome-owner] button')
  assert.deepEqual(pressed, [], 'the second half of a double tap')
  await new Promise(resolve => setTimeout(resolve, 450))
  assert.deepEqual(press('[data-fleet-chrome-owner] button'), ['a'], 'its own buttons, drawn outside it')
  assert.deepEqual(pressed, ['close'])
  assert.deepEqual(press('#b'), ['b'], 'another panel takes over')
  window.document.querySelector('#b').classList.add('fleet-inbox-shape')
  window.document.querySelector('#b').innerHTML = '<div class="fleet-inbox-conv-panel"><div class="fleet-shape" id="chat"><p></p></div></div>'
  assert.deepEqual(press('#chat p'), ['b'], 'an embedded conversation reveals its Inbox buttons')
  assert.deepEqual(press('main'), [], 'the page')
  window.close()
})
