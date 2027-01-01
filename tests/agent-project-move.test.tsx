import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

const dom = new JSDOM('<div id="picker"></div>')
Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })

// Exercise the mounted picker across a lost reply, replacing only its transport.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/AgentProjectMove.tsx')) {
      if (specifier === 'tldraw') return { url: 'data:text/javascript,export function stopEventPropagation(e){e.stopPropagation()}', shortCircuit: true }
      if (specifier === '../fleet/fleet-data.mjs') return { url: 'data:text/javascript,export const fleetEphemeral=globalThis.readMove,fleetDurable=globalThis.sendMove', shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
const waiting = { state: 'waiting', id: 'one', project: 'notes', title: 'Notes', canMoveNow: true, waitFor: undefined as string | undefined }
const calls: string[] = []
let saved = false
let offline = false
let queued = false
Object.assign(globalThis, {
  readMove: async (type: string) => {
    calls.push(type)
    if (type === 'agent-move-options') return {
      projects: [{ name: 'paper', here: true }, { name: 'appendix', here: true }, { name: 'notes', canStart: true }],
      uncommitted: [], move: saved ? waiting : null,
    }
    if (offline) throw new Error('daemon disconnected')
    return { move: saved ? { ...waiting } : null }
  },
  sendMove: async (type: string, body: { move_id?: string }) => {
    calls.push(type)
    if (type === 'move-agent-project') {
      saved = true
      offline = true
      if (queued) return { ok: true, queued: true }
      throw new Error('daemon disconnected')
    }
    assert.equal(body.move_id, waiting.id)
    if (type === 'clear-agent-project-move') saved = false
    return { move: saved ? waiting : null }
  },
})
const { AgentMoveReview } = await import('../src/shapes/AgentProjectMove.tsx')
hooks.deregister()

const picker = document.getElementById('picker')!
const mount = async (t: test.TestContext) => {
  calls.length = 0
  const root = createRoot(picker)
  t.after(async () => { await act(async () => root.unmount()) })
  await act(async () => root.render(createElement(AgentMoveReview, {
    agent: { id: 'fleet:one', friendly_name: 'gardener', labels: ['project:appendix'] }, project: 'notes', close() {},
  })))
}
async function press(label: string) {
  const button = Array.from(picker.querySelectorAll('button')).find(b => b.textContent === label)
  assert.ok(button, picker.textContent || label)
  await act(async () => button.click())
}

test('the waiting line gives the current reason while the same Cancel button stays in place', async t => {
  saved = true
  offline = false
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await mount(t)
  const cancel = picker.querySelector('.fleet-move-wait ~ button')
  assert.equal(cancel?.textContent, 'Cancel')
  for (const [waitFor, line] of [
    ['turn', 'when it finishes what it’s doing'],
    ['job', 'when its background job finishes'],
    ['terminal', 'once its terminal is closed'],
    [undefined, 'once it’s been idle a while'],
  ]) {
    waiting.waitFor = waitFor
    waiting.canMoveNow = !waitFor
    await act(async () => t.mock.timers.tick(2500))
    const visible = picker.querySelectorAll('.fleet-move-wait > [aria-hidden="false"]')
    assert.equal(visible.length, 1)
    assert.equal(visible[0].textContent, 'gardener moves to Notes ' + line)
    assert.equal(picker.querySelector('.fleet-move-wait ~ button'), cancel)
    assert.equal([...picker.querySelectorAll('button')].some(b => b.textContent === 'Move now'), !waitFor)
    if (waitFor === 'terminal') {
      offline = true
      await act(async () => t.mock.timers.tick(2500))
      assert.match(picker.querySelector('.fleet-move-wait > [aria-hidden="false"]')!.textContent!, /once it’s been idle a while/)
      assert.equal(picker.querySelector('.fleet-move-wait ~ button'), cancel)
      offline = false
    }
  }
})

test('Move now has its own operation so an old server cannot mistake it for Hibernate', async t => {
  saved = true
  await mount(t)
  await press('Move now')
  assert.deepEqual([...calls], ['agent-move-options', 'move-agent-now'])
})

for (const outcome of ['disconnected daemon', 'queued browser write']) {
  test(`a lost reply recovers by status alone and offers Cancel without reopening (${outcome})`, async t => {
    queued = outcome === 'queued browser write'
    saved = false
    t.mock.timers.enable({ apis: ['setTimeout'] })
    await mount(t)
    await press('Move')
    await act(async () => t.mock.timers.tick(2500))
    assert.equal(picker.querySelectorAll('[role=alert]').length, 0, picker.textContent!)
    offline = false
    await act(async () => t.mock.timers.tick(2500))
    assert.match(picker.textContent!, /gardener moves to Notes/)
    assert.deepEqual(calls.slice(0, 2), ['agent-move-options', 'move-agent-project'])
    assert.ok(calls.length >= 4 && calls.slice(2).every(type => type === 'agent-move-status'))
    await press('Cancel')
    assert.equal(saved, false)
  })
}

test('confirmation names the current project even when two share the folder', async t => {
  saved = false
  await mount(t)
  assert.match(picker.textContent!, /Move gardener from appendix to notes/)
})
