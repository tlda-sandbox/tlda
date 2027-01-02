// Which file a doc view's page is, in a saved version and in the paper as it is now.
import assert from 'node:assert/strict'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'

const origin = 'https://tlda.example'
const dom = new JSDOM('<!doctype html><html><body><main></main></body></html>', { url: origin })
dom.window.__TLDA_CONFIG__ = { name: 'test', database: { http: origin, ws: origin }, store: { http: origin, ws: origin }, licenseKey: '', pages: 'store', basePath: '/',
  historyClock: { stretches: [{ from: '2026-01-02T03:00:00Z', to: '2026-01-02T03:10:00Z' }], papers: [{ from: '2026-01-02T03:00:00Z', project: 'copied paper', version: '1111111' }] } }
Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, DOMParser: dom.window.DOMParser, IS_REACT_ACT_ENVIRONMENT: true })
const { loadSavedVersionPage } = await import('../src/savedVersionPage.ts')
const { savedVersionUrl } = await import('../src/historyClock.ts')
const { loadMissingPage } = await import('../src/missingPageSvg.ts')
const { clearSvgTextStore, getSvgText, setSvgText } = await import('../src/stores/svgTextStore.ts')
const { clearPageUrls, setPageUrl } = await import('../src/stores/pageUrlStore.ts')

const { HISTORICAL_TEX_RECIPE } = await import('../shared/historical-tex.mjs')
const pageOf = url => String(url).split('/docs/')[1]?.split('?')[0]

test("a saved version's own documents and lengths say which file its page is", async () => {
  const asked = []
  globalThis.fetch = async url => {
    if (String(url).includes('/meta')) return Response.json({ targets: [{ texBase: 'main', pages: 3 }, { texBase: 'supplement', pages: 2 }] })
    asked.push(String(url).split('/docs/')[1])
    return new Response('<svg/>')
  }
  // The paper as it is now: a shorter main document.
  clearPageUrls()
  for (const [index, file] of ['main-page-1.svg', 'main-page-2.svg', 'supplement-page-1.svg'].entries()) setPageUrl(index, `/docs/paper/${file}`)
  for (const page of [2, 3, 5, 2]) await loadSavedVersionPage('paper', '1a2b3c4d', page)
  assert.deepEqual(asked, ['main-page-2.svg', 'main-page-3.svg', 'supplement-page-2.svg'].map(file => `paper/history/shadow-1a2b3c4/${file}?typeset=${HISTORICAL_TEX_RECIPE}`))
  await assert.rejects(loadSavedVersionPage('paper', '1a2b3c4d', 6), /it had 5 pages/)
})

test('the address of a saved page names how old versions are typeset, and a copied one is the copy\'s own', () => {
  assert.equal(savedVersionUrl('a paper', '1a2b3c4d', 'main-page-3.svg'), `/docs/a%20paper/history/shadow-1a2b3c4/main-page-3.svg?typeset=${HISTORICAL_TEX_RECIPE}`)
  assert.equal(savedVersionUrl('copied paper', '1111111', 'main-page-3.svg'), '/docs/copied%20paper/at-1111111/main-page-3.svg')
  // Another version of a copied paper didn't come along.
  assert.equal(savedVersionUrl('copied paper', '2222222', 'main-page-3.svg'), `/docs/copied%20paper/history/shadow-2222222/main-page-3.svg?typeset=${HISTORICAL_TEX_RECIPE}`)
})

/** Each request waits until it is answered by page file. */
function heldPages() {
  const waiting = new Map()
  globalThis.fetch = url => new Promise(resolve => waiting.set(pageOf(url), text => resolve(new Response(text))))
  return async (file, text) => { waiting.get(file)(text); await new Promise(resolve => setTimeout(resolve, 0)) }
}

test('a page the panel has left is dropped, whichever comes first', async () => {
  const answer = heldPages()
  clearPageUrls(); clearSvgTextStore()
  setPageUrl(0, '/docs/paper/a.svg'); setPageUrl(1, '/docs/paper/b.svg')
  let onA = true
  const a = loadMissingPage('shape:a', 0, () => onA)
  onA = false
  const b = loadMissingPage('shape:b', 1, () => true)
  await answer('paper/a.svg', 'A')
  assert.equal(await a, false)
  assert.deepEqual([getSvgText('shape:a'), getSvgText('shape:b')], [undefined, undefined])
  await answer('paper/b.svg', 'B')
  assert.equal(await b, true)
  assert.equal(getSvgText('shape:b'), 'B')
})

test("a page whose address changed meanwhile is asked for at the new one, and one that came by itself stays", async () => {
  const answer = heldPages()
  clearPageUrls(); clearSvgTextStore()
  setPageUrl(0, '/docs/paper/old.svg')
  const page = loadMissingPage('shape:a', 0, () => true)
  setPageUrl(0, '/docs/paper/new.svg')
  await answer('paper/old.svg', 'old')
  assert.equal(getSvgText('shape:a'), undefined)
  await answer('paper/new.svg', 'new')
  assert.equal(await page, true)
  assert.equal(getSvgText('shape:a'), 'new')

  clearSvgTextStore()
  const late = loadMissingPage('shape:a', 0, () => true)
  setSvgText('shape:a', 'newer build')
  await answer('paper/new.svg', 'new')
  assert.equal(await late, true)
  assert.equal(getSvgText('shape:a'), 'newer build')
})
