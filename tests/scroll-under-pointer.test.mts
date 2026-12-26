import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { panelUnder, scrollerUnder } from '../src/scrollUnderPointer.ts'

const { window } = new JSDOM(`
  <div class="tl-canvas"><p id="page">Text</p><div id="card" class="scroll"><p id="in-card"></p></div></div>
  <div class="fleet-shape fleet-agents-shape" id="agents"><button id="heading"></button>
    <div class="scroll" id="list"><div class="scroll" id="inner"><p id="row"></p></div></div></div>
  <div class="fleet-shape fleet-chat-shape" id="chat"><div class="fleet-chat-log scroll" id="log"><pre class="scroll" id="code"></pre></div><textarea id="composer"></textarea></div>
  <div class="fleet-docview" id="viewer"><p id="in-viewer"></p></div>
  <div class="fleet-docview" data-document-view="true"><p id="in-document"></p></div>`)
Object.assign(globalThis, { HTMLElement: window.HTMLElement, getComputedStyle: (el: Element) => ({ overflowY: el.classList.contains('scroll') ? 'auto' : 'visible' }) })
const $ = (id: string) => window.document.getElementById(id)!
const size = (id: string, shown: number, all: number, top = 0) => { Object.defineProperties($(id), { clientHeight: { value: shown, configurable: true }, scrollHeight: { value: all, configurable: true } }); $(id).scrollTop = top }
const over = (id: string, dy: number) => { const panel = panelUnder($(id)); return panel && (scrollerUnder($(id), panel, dy)?.id ?? 'nothing') }

test('over the document there is no panel, and over a panel there always is', () => {
  for (const id of ['page', 'in-card', 'in-document']) assert.equal(panelUnder($(id)), null, id)
  for (const [id, panel] of [['row', 'agents'], ['heading', 'agents'], ['composer', 'chat'], ['in-viewer', 'viewer']]) assert.equal(panelUnder($(id))?.id, panel)
})

test('the innermost part with room that way scrolls, and then what holds it', () => {
  size('list', 100, 500, 50); size('inner', 40, 80, 0)
  assert.deepEqual([over('row', 5), over('row', -5)], ['inner', 'list'])
  size('inner', 40, 80, 40)
  assert.deepEqual([over('row', 5), over('row', -5)], ['list', 'inner'])
  size('inner', 40, 40); size('list', 100, 500, 400)
  assert.equal(over('row', 5), 'nothing', 'at its end it stays, and so does the document')
  assert.equal(over('heading', 5), 'nothing')
  size('list', 100, 100)
  assert.equal(over('row', -5), 'nothing', 'a list that fits')
})

test('over a message the conversation scrolls, not a code block in it', () => {
  size('log', 100, 900, 300); size('code', 50, 400, 0)
  assert.deepEqual([over('code', 5), over('code', -5)], ['log', 'log'])
})
