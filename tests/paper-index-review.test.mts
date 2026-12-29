import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

test('opening a filtered paper refreshes its statements and leaves the other papers alone', async t => {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === './indexTags.css') return { url: 'data:text/javascript,', shortCircuit: true }
    if (specifier === './fleet/fleet-data.mjs') return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(
      'export const fleetDurable=()=>{throw Error("unexpected write")}, fleetEphemeral=async()=>({review:{a:{paper:"A",formal:"F"}}})',
    ) }
    return next(specifier, context)
  } })
  const dom = new JSDOM('<main></main>')
  const document = dom.window.document
  const before = Object.getOwnPropertyDescriptors(globalThis)
  const reads: string[] = []
  let statement = 'A'
  let pause: Promise<void> | undefined
  Object.assign(globalThis, { React, window: dom.window, document, IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url: string) => {
      const name = url.split('/').at(-2)!
      reads.push(name)
      const paper = name === 'first' ? statement : 'A'
      if (name === 'first') await pause
      return Response.json({ results: [{ key: 'a', name: 'Theorem', paper, formal: 'F', checked: true }] })
    },
  })
  const main = document.querySelector('main')!
  const root = createRoot(main)
  t.after(async () => {
    await act(async () => root.unmount())
    hooks.deregister()
    dom.window.close()
    for (const key of ['React', 'window', 'document', 'IS_REACT_ACT_ENVIRONMENT', 'fetch']) {
      if (before[key]) Object.defineProperty(globalThis, key, before[key])
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  const { useIndexTags } = await import('../src/IndexTags.tsx')
  const names = ['first', 'second']
  function Index() {
    const ui = useIndexTags('', 'reader', names, { first: { kind: 'Paper' }, second: { kind: 'Paper' } }, assert.fail)
    return createElement('div', null, ui.controls(names.filter(ui.matches)), ui.button('first'), ui.editor)
  }
  await act(async () => root.render(createElement(Index)))
  const click = (label: string) => act(async () => {
    const button = [...main.querySelectorAll('button')].find(b => b.textContent === label)
    assert.ok(button, label)
    button.click()
  })
  await click('Paper')
  await click('Lean ✓')
  assert.equal(main.querySelector('output')?.textContent, '2 of 2 papers')
  statement = 'Weaker assumption'
  await act(async () => main.querySelector<HTMLButtonElement>('.index-tag-edit')!.click())
  assert.equal(main.querySelector('dialog'), null, 'tag popover is non-modal (no <dialog>)')
  assert.deepEqual(reads, ['first', 'second', 'first'])
  assert.equal(main.querySelector('output')?.textContent, '1 of 2 papers')
  assert.match(main.querySelector('.index-tag-popover')!.textContent!, /Review Theorem/)
  await click('Review statements →')
  assert.match(main.querySelector('.index-review-drawer')!.textContent!, /Review Theorem.*Weaker assumption/)

  // Start another scan, then open the editor before its first result arrives.
  await act(async () => main.querySelector<HTMLButtonElement>('button[aria-label="Close Lean review"]')!.click())
  await click('Cancel')
  await click('Lean ✓')
  const pending = Promise.withResolvers<void>()
  pause = pending.promise
  await click('Lean ✓')
  statement = 'Latest statement'
  pause = undefined
  await act(async () => main.querySelector<HTMLButtonElement>('.index-tag-edit')!.click())
  await click('Review statements →')
  assert.match(main.querySelector('.index-review-drawer')!.textContent!, /Latest statement/)
  await act(async () => pending.resolve())
  assert.match(main.querySelector('.index-review-drawer')!.textContent!, /Latest statement/)
  assert.equal(main.querySelector('output')?.textContent, '1 of 2 papers')
})
