import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { JSDOM } from 'jsdom'
import ts from 'typescript'
import * as fence from '../shared/markdown-fence-wheel.mjs'

test('a skewed iframe clock cannot trap a new chat gesture or split one in progress', t => {
  const { window } = new JSDOM('<aside><div class="fleet-chat-log"></div></aside><iframe></iframe>')
  t.after(() => window.close())
  const source = readFileSync(new URL('../src/overlays/fleet-hud-wheel.ts', import.meta.url), 'utf8')
  const api = {}
  runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText, {
    exports: api, Element: window.Element,
    require: name => name === 'tldraw' ? { Vec: class {}, tlenv: {} } : name.endsWith('/canvasWheel') ? { canvasWheelDelta: () => ({}) }
      : name.endsWith('/cardWheel') ? { boxTakesWheel: () => false } : fence,
  })
  const { document } = window
  const frame = document.querySelector('iframe').contentWindow
  const log = document.querySelector('.fleet-chat-log')
  Object.defineProperties(log, { clientHeight: { value: 100 }, scrollHeight: { value: 1000 } })
  // The frame is 900 ms younger. Its reported origin is also 10 s ahead.
  let now = 1100
  Object.defineProperties(window.performance, { timeOrigin: { value: 0 }, now: { value: () => now } })
  Object.defineProperties(frame.performance, { timeOrigin: { value: 10900 }, now: { value: () => now - 900 } })
  const canvas = []
  const editor = { getContainer: () => document.body, focus() {}, dispatch: e => canvas.push(e) }
  const detach = api.attachFleetHudWheel(editor, () => document.querySelector('aside'))
  const detachFrame = api.attachFleetHudDocumentWheel(editor, frame.document)
  const wheel = (target, timeStamp) => {
    const event = new target.ownerDocument.defaultView.WheelEvent('wheel', { deltaY: 24, bubbles: true, cancelable: true })
    Object.defineProperty(event, 'timeStamp', { value: timeStamp })
    target.dispatchEvent(event)
  }
  wheel(frame.document.body, 100) // main clock 1000, delivered 100 ms late
  wheel(log, 1249)
  assert.equal(canvas.length, 1)
  assert.equal(log.scrollTop, 0)
  wheel(log, 1499)
  assert.equal(log.scrollTop, 24)
  now = 1510
  wheel(frame.document.body, 610)
  assert.equal(log.scrollTop, 48)
  now = 1860
  wheel(frame.document.body, 860) // main clock 1760, 250 ms since the last event
  assert.equal(log.scrollTop, 48)

  const press = target => target.dispatchEvent(new target.ownerDocument.defaultView.PointerEvent(
    'pointerdown', { bubbles: true, isPrimary: true, button: 0 }))
  press(log)
  wheel(log, 1861)
  assert.equal(log.scrollTop, 72, 'pressing chat takes the next wheel from the page')
  now = 1870
  wheel(frame.document.body, 970)
  assert.equal(log.scrollTop, 96, 'crossing into the page without a press keeps chat momentum')
  press(frame.document.body)
  wheel(frame.document.body, 971)
  assert.equal(log.scrollTop, 96, 'pressing the page takes the next wheel from chat')
  detachFrame()
  press(frame.document.body)
  wheel(log, 1872)
  assert.equal(log.scrollTop, 96, 'a detached frame cannot break a wheel gesture')
  detach()
})
