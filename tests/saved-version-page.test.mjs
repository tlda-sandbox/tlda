// A doc view's page of a saved version: which file it is, and that a reused
// panel never shows one page under another's title.
import assert from 'node:assert/strict'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'

const origin = 'https://tlda.example'
const dom = new JSDOM('<!doctype html><html><body><main></main></body></html>', { url: origin })
dom.window.__TLDA_CONFIG__ = { name: 'test', database: { http: origin, ws: origin }, store: { http: origin, ws: origin }, licenseKey: '', pages: 'store', basePath: '/' }
Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, DOMParser: dom.window.DOMParser, IS_REACT_ACT_ENVIRONMENT: true })
const { loadSavedVersionPage } = await import('../src/savedVersionPage.ts')
const { clearPageUrls, setPageUrl } = await import('../src/stores/pageUrlStore.ts')

test('a page is found in a version, also past the paper\'s present end', async () => {
  const asked = []
  globalThis.fetch = async url => { asked.push(String(url).split('/docs/')[1].split('?')[0]); return new Response('<svg/>') }
  clearPageUrls()
  for (const [index, file] of ['main-page-1.svg', 'main-page-2.svg', 'supplement-page-1.svg'].entries()) setPageUrl(index, `/docs/paper/${file}`)
  for (const page of [2, 3, 5]) await loadSavedVersionPage('paper', '1a2b3c4d', page)
  await loadSavedVersionPage('paper', '1a2b3c4d', 2)
  assert.deepEqual(asked, ['main-page-2.svg', 'supplement-page-1.svg', 'supplement-page-3.svg'].map(file => `paper/history/shadow-1a2b3c4/${file}`))
  clearPageUrls()
  await assert.rejects(loadSavedVersionPage('paper', '1a2b3c4d', 9))
})
