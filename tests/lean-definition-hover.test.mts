import test from 'node:test'
import assert from 'node:assert/strict'
import { attachLeanDefinitionHover, frameRectOnScreen, placeCard } from '../src/leanDefinitionHover.ts'

test('a card sits below its identifier, above it when only that fits, and inside the viewport', () => {
  const viewport = { width: 1000, height: 800 }
  assert.deepEqual(placeCard({ left: 100, top: 100, bottom: 120 }, { width: 400, height: 200 }, viewport), { left: 100, top: 126 })
  assert.deepEqual(placeCard({ left: 100, top: 700, bottom: 720 }, { width: 400, height: 200 }, viewport), { left: 100, top: 494 })
  assert.deepEqual(placeCard({ left: 900, top: 100, bottom: 120 }, { width: 400, height: 200 }, viewport), { left: 592, top: 126 })
  // Fits neither way: below, from the identifier down.
  assert.deepEqual(placeCard({ left: 10, top: 100, bottom: 120 }, { width: 400, height: 760 }, viewport), { left: 10, top: 126 })
})

test("an identifier in a zoomed frame is placed where the canvas draws it", () => {
  const frame = { offsetWidth: 800, getBoundingClientRect: () => ({ left: 50, top: 20, width: 400, height: 1000 }) } as unknown as HTMLIFrameElement
  assert.deepEqual(frameRectOnScreen(frame, { left: 100, top: 200, width: 60, height: 20 }), { left: 100, top: 120, width: 30, height: 10, bottom: 130 })
})

test('hovering a project identifier opens its card over the canvas, without touching the section; leaving or Escape closes it', async () => {
  const { JSDOM } = await import('jsdom')
  const host = new JSDOM('<!doctype html><body><iframe></iframe></body>', { pretendToBeVisual: true })
  const g = globalThis as Record<string, unknown>
  g.CSS = { escape: (s: string) => s.replace(/["\\]/g, '\\$&') }
  const frame = host.window.document.querySelector('iframe')!
  const doc = frame.contentDocument!
  doc.body.innerHTML = `<main><pre><code><span class="line">structure DGP (s : <span class="lean-def" data-lean-def="P.S64.Restated.Population" data-lean-file="checks/Objects.lean" data-lean-line="318">Population</span> n) (x : <span class="lean-def" data-lean-def="P.Body.sigmaG" data-lean-file="checks/Body.lean" data-lean-line="91">sigmaG</span>)</span></code></pre>
<template data-lean-def-card="P.S64.Restated.Population"><div>structure <strong>Restated.Population</strong> · <span role="button" data-lean-file="checks/Objects.lean" data-lean-line="318">checks/Objects.lean:318</span></div></template>
<template data-lean-def-card="P.Body.sigmaG"><div>abbrev <strong>sigmaG</strong></div></template></main>`
  const before = doc.body.innerHTML
  const wired: HTMLElement[] = []
  let unwired = 0
  const detach = attachLeanDefinitionHover(doc, frame, card => { wired.push(card); return () => { unwired++ } })
  const [population, sigma] = [...doc.querySelectorAll<HTMLElement>('[data-lean-def]')]
  const over = (el: Element, related: Element | null = null) => el.dispatchEvent(new host.window.MouseEvent('pointerover', { bubbles: true, relatedTarget: related }))
  const out = (el: Element, related: Element | null = null) => el.dispatchEvent(new host.window.MouseEvent('pointerout', { bubbles: true, relatedTarget: related }))
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

  over(population)
  assert.equal(host.window.document.querySelector('.lean-def-card'), null, 'not before the hover delay')
  await wait(300)
  const card = host.window.document.querySelector<HTMLElement>('.lean-def-card')!
  assert.ok(card, 'the card is drawn in the app document, not the section')
  assert.equal(card.parentElement, host.window.document.body)
  assert.equal(card.style.display, 'block')
  assert.equal(card.style.visibility, 'visible')
  assert.equal(card.style.position, 'fixed')
  assert.match(card.textContent!, /structure Restated\.Population · checks\/Objects\.lean:318/)
  assert.deepEqual(wired, [card], "the card's links are wired as the section's are")
  assert.equal(doc.body.innerHTML, before, 'the section is untouched')

  // Straight on to the next identifier: the card swaps at once.
  out(population, sigma)
  over(sigma, population)
  assert.match(card.textContent!, /abbrev sigmaG/)

  // Into the card and back out of it.
  out(sigma, card)
  card.dispatchEvent(new host.window.MouseEvent('pointerenter'))
  await wait(250)
  assert.equal(card.style.display, 'block', 'the card stays while the pointer is on it')
  card.dispatchEvent(new host.window.MouseEvent('pointerleave'))
  await wait(250)
  assert.equal(card.style.display, 'none')

  over(population)
  await wait(300)
  assert.equal(card.style.display, 'block')
  doc.dispatchEvent(new host.window.KeyboardEvent('keydown', { key: 'Escape' }))
  assert.equal(card.style.display, 'none')

  // A press in the section (following the identifier's link) closes it too.
  over(sigma)
  await wait(300)
  sigma.dispatchEvent(new host.window.MouseEvent('pointerdown', { bubbles: true }))
  assert.equal(card.style.display, 'none')
  // and it stays closed over that identifier until the pointer leaves it.
  over(sigma)
  await wait(300)
  assert.equal(card.style.display, 'none')
  out(sigma, null)
  over(sigma)
  await wait(300)
  assert.equal(card.style.display, 'block')
  // Following a link in the card closes it, even though the link's handler stops the click.
  const link = card.querySelector('strong')!
  card.addEventListener('click', event => event.stopImmediatePropagation(), true)
  link.dispatchEvent(new host.window.MouseEvent('click', { bubbles: true }))
  await wait(10)
  assert.equal(card.style.display, 'none')

  detach()
  assert.equal(host.window.document.querySelector('.lean-def-card'), null)
  assert.equal(unwired, 1)
  over(population)
  await wait(300)
  assert.equal(host.window.document.querySelector('.lean-def-card'), null, 'detached frames show nothing')
})

test('a section with no project identifiers attaches nothing', async () => {
  const { JSDOM } = await import('jsdom')
  const host = new JSDOM('<!doctype html><body><iframe></iframe></body>')
  const frame = host.window.document.querySelector('iframe')!
  frame.contentDocument!.body.innerHTML = '<main><pre>theorem t : True</pre></main>'
  let wired = 0
  attachLeanDefinitionHover(frame.contentDocument!, frame, () => { wired++; return () => {} })()
  assert.equal(wired, 0)
})
