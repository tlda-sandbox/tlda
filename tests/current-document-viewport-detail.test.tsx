import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import React from 'react'
import { JSDOM } from 'jsdom'

test('Current-document detail renders the document below map zoom while ordinary panels retain map LOD', async () => {
  const source = readFileSync(new URL('../src/document-pages/HtmlPageView.tsx', import.meta.url), 'utf8')
  const parsed = ts.createSourceFile('HtmlPageView.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const component = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'SpatialLodHtmlPage')
  assert.ok(component)
  const compiled = ts.transpileModule(component.getText(parsed), {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const dom = new JSDOM('<div id="root"></div>')
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const { createRoot } = await import('react-dom/client')
  let fullDetail = false, zoom = 0.2003867539976604
  const Render = vm.runInNewContext(`${compiled}; SpatialLodHtmlPage`, {
    React,
    useEditor: () => ({}), useVisibilityViewportId: () => 'document-panel',
    useViewportFullDetail: () => fullDetail, useValue: (_name: string, read: () => unknown) => read(),
    getOptionalVisibilityViewport: () => ({ camera: { z: zoom } }),
    spatialLodLevelForZoom: (z: number) => z <= 0.28 ? 'map' : z <= 0.5 ? 'mid' : 'full',
    isDeckPresentationActive: () => false,
    HTMLContainer: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
    MapPagePlaceholder: () => <div data-map-placeholder />,
    HtmlPageComponent: () => <iframe title="document" />,
  })
  // The front end's side of the page: not exporting, and its mid-zoom companion.
  const host = { useExporting: () => false, pageCompanions: (_shape: unknown, level: string) => level === 'mid' ? <div data-mid-level /> : null }
  const root = createRoot(document.getElementById('root')!)
  const render = () => React.act(async () => root.render(<Render shape={{ id: 'shape:deck', props: { url: '/deck?_tldaDeck=1' } }} host={host} />))
  try {
    await render()
    assert.ok(document.querySelector('[data-map-placeholder]'), 'ordinary panels keep their existing map behavior')
    fullDetail = true
    await render()
    const frame = document.querySelector('iframe')
    assert.ok(frame, 'the measured Writing viewer zoom must render the actual document')
    for (zoom of [0.1, 0.2, 0.4, 0.8]) {
      await render()
      assert.equal(document.querySelector('iframe'), frame, 'changing panel zoom retains the document frame')
      assert.equal(document.querySelector('[data-map-placeholder], [data-mid-level]'), null)
    }
    fullDetail = false
    zoom = 0.2
    await render()
    assert.ok(document.querySelector('[data-map-placeholder]'), 'ordinary map LOD remains available')
  } finally {
    await React.act(async () => root.unmount())
    dom.window.close()
  }
})
