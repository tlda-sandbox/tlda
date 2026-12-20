import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import ts from 'typescript'

const source = readFileSync(new URL('../src/DocumentPanel.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('DocumentPanel.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const fn = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'DocumentPanel')
const compiled = ts.transpileModule(fn.getText(ast), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React } }).outputText

test('outside pointer and frame clicks dismiss a drag-open TOC; a stopped drag also closes it', async () => {
  const dom = new JSDOM('<div id="root"></div><div id="canvas"></div><iframe></iframe>', { url: 'https://example.test/' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const states = []
  let buttonMode = true
  window.addEventListener('toc-open-change', event => states.push(event.detail.open))
  const exports = {}
  runInNewContext(compiled, { exports, React, ...React, window, document,
    CustomEvent: window.CustomEvent, setTimeout, clearTimeout,
    HTML_PAGE_FORMATS: new Set(), ProjectContext: React.createContext(null),
    subscribePref: () => () => {}, getPref: () => buttonMode,
    stopEventPropagation: event => event.stopPropagation(), PanelSearch: () => null,
  })
  const root = createRoot(document.getElementById('root'))
  const isOpen = () => document.querySelector('.doc-panel').classList.contains('doc-panel-open')
  const hover = () => window.dispatchEvent(new window.CustomEvent('toc-drop-hover', { detail: { active: true } }))
  const renderPanel = () => root.render(React.createElement(exports.DocumentPanel, { documentTab: () => null, prefsTab: () => null }))
  await act(async () => renderPanel())
  try {
    const panel = document.querySelector('.doc-panel')
    assert.ok(panel.hasAttribute('inert'), 'closed controls cannot receive focus')
    await act(async () => window.dispatchEvent(new window.CustomEvent('toc-toggle', { detail: { open: true } })))
    assert.equal(panel.hasAttribute('inert'), false)
    await act(async () => window.dispatchEvent(new window.CustomEvent('toc-toggle', { detail: { open: false } })))
    assert.ok(panel.hasAttribute('inert'))
    await act(async () => hover())
    assert.equal(isOpen(), true)
    assert.equal(panel.hasAttribute('inert'), false)
    await act(async () => document.getElementById('canvas').dispatchEvent(new window.Event('pointerdown', { bubbles: true })))
    assert.equal(isOpen(), false)
    assert.equal(states.at(-1), false)
    await act(async () => hover())
    await act(async () => window.dispatchEvent(new window.MessageEvent('message', {
      data: { type: 'tlda-pointerdown' }, source: document.querySelector('iframe').contentWindow,
    })))
    assert.equal(isOpen(), false)
    const drag = new window.Event('dragover')
    Object.defineProperty(drag, 'dataTransfer', { value: { types: ['text/plain'] } })
    await act(async () => window.dispatchEvent(drag))
    assert.equal(isOpen(), true)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 550)) })
    assert.equal(isOpen(), false, 'opening must not cancel the drag-end timer')
    assert.ok(panel.hasAttribute('inert'))
    buttonMode = false
    await act(async () => renderPanel())
    assert.equal(panel.hasAttribute('inert'), false, 'CSS hover still opens the panel')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
