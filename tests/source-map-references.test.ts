import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

test('paper links resolve compiled destinations in their target after a rebuild', async () => {
  const dom = new JSDOM('', { url: 'https://app.example.test' })
  Object.assign(globalThis, { window: dom.window, location: dom.window.location, localStorage: dom.window.localStorage })
  ;(dom.window as any).__TLDA_CONFIG__ = { database: { http: 'https://app.example.test' }, store: { http: 'https://app.example.test' } }
  const sourceMap = await import('../src/sourceMap.ts')
  const originalFetch = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (url: string) => {
    calls.push(url)
    return new Response(JSON.stringify({ labels: url.includes('main-source') ? [
      { label: 'prop:main', type: 'prop', number: '3.1', page: 21, title: '', anchor: 'theorem.3.1' },
    ] : [
      { label: 'prop:appendix', type: 'prop', number: 'S7.3', page: 105, title: '', anchor: 'lemma.S7.3' },
      { label: 'lem:appendix', type: 'lem', number: 'S7.3', page: 108, title: '', anchor: 'lemma.S7.6' },
      { label: 'eq:appendix', type: 'eq', number: 'S7.3', page: 100, title: '', anchor: 'equation.7.3' },
    ], pages: { 21: [{ y: 352.9, file: 'sections/estimator.tex', line: 136 }] } }))
  }) as typeof fetch
  try {
    const targets = [{ name: 'main', pages: 54 }, { name: 'supplement', pages: 110 }]
    for (let build = 0; build < 2; build++) {
      sourceMap.clear()
      await sourceMap.load('paper', targets)
      assert.equal(sourceMap.resolveReference('loc461', 'lemma.S7.3', 'supplement')?.label, 'prop:appendix')
      assert.equal(sourceMap.resolveReference('loc461', 'lemma.S7.3', 'supplement')?.page, 159)
      assert.equal(sourceMap.resolveReference('loc462', 'equation.7.3', 'supplement')?.page, 154)
      assert.equal(sourceMap.resolveReference('theorem.3.1', 'main.pdf#theorem.3.1', 'main')?.page, 21)
      assert.equal(sourceMap.resolveReference('theorem.3.1', 'theorem.3.1', 'supplement'), null)
      assert.equal(sourceMap.resolveReference('S7.3', 'S7.3', 'supplement'), null)
      // A link written in the paper to a destination only the supplement has.
      assert.equal(sourceMap.targetHolding('lemma.S7.3', 'main'), 'supplement')
      assert.equal(sourceMap.targetHolding('theorem.3.1', 'main'), undefined)
      assert.equal(sourceMap.targetHolding('section.9', 'main'), undefined)
      assert.deepEqual(sourceMap.resolveSourcePlace('/docs/paper/sections/estimator.html#L136'), {
        page: 21, y: 352.9, file: 'sections/estimator.tex', line: 136,
      })
      assert.equal(sourceMap.resolveSourcePlace('/docs/other/sections/estimator.html#L136'), null)
      assert.equal(sourceMap.resolveSourcePlace('https://other.example/docs/paper/sections/estimator.html#L136'), null)
      assert.equal(sourceMap.resolveSourcePlace('/docs/paper/sections/absent.html#L136'), null)
    }
    assert.equal(calls.length, 4)
  } finally {
    globalThis.fetch = originalFetch
    sourceMap.clear()
    dom.window.close()
  }
})

// The labels, numbers and pages below are the real ones from the project where a
// click on S4.22 inside the proof of Lemma S6.5 was reported to land in another
// document: reading-through-s7 reuses the supplement's \label's under different
// numbers, and all three targets lie in one document, one after another.
test('a link inside one target resolves to that target even when another target reuses its labels', async () => {
  const dom = new JSDOM('', { url: 'https://app.example.test' })
  Object.assign(globalThis, { window: dom.window, location: dom.window.location, localStorage: dom.window.localStorage })
  Object.assign(dom.window, { __TLDA_CONFIG__: { database: { http: 'https://app.example.test' }, store: { http: 'https://app.example.test' } } })
  const sourceMap = await import('../src/sourceMap.ts')
  const originalFetch = globalThis.fetch
  const maps: Record<string, unknown[]> = {
    'manuscript-source-map.json': [
      { label: 'th:main_result', type: 'thm', number: '3.1', page: 17, title: 'Linear representation', anchor: 'theorem.3.1', yTop: -16.1, yBottom: 656.5 },
    ],
    'supplementary_appendix-source-map.json': [
      { label: 'eq:flat-weights', type: 'eq', number: 'S3.23', page: 30, title: 'Effective Dimension Bounds', anchor: 'equation.3.23', yTop: 402.2, yBottom: 520.6 },
      { label: 'eq:chiprime-bregman-cases', type: 'eq', number: 'S4.22', page: 40, title: 'The Cubic Remainder at the Positive-Part Loss', anchor: 'equation.4.22', yTop: 132.4, yBottom: 285.3 },
      { label: 'lem:fcs-cubic', type: 'lem', number: 'S6.5', page: 74, title: 'Cubic remainder at equal odds', anchor: 'lemma.S6.5', yTop: 385.1, yBottom: 484.6 },
      { label: 'assum:design', type: 'a', number: 'S1.2', page: 11, title: 'Design', anchor: 'assumption.S1.2', yTop: -16.1, yBottom: 668.1 },
    ],
    'reading-through-s7-source-map.json': [
      { label: 'eq:chiprime-bregman-cases', type: 'eq', number: 'S3.23', page: 35, title: 'The Cubic Remainder at the Positive-Part Loss', anchor: 'equation.3.23', yTop: 132.4, yBottom: 285.3 },
      { label: 'assum:design', type: 'a', number: 'S1.2', page: 9, title: 'Design', anchor: 'assumption.S1.2', yTop: -16.1, yBottom: 644.9 },
    ],
  }
  globalThis.fetch = (async (url: string) => {
    const file = String(url).split('/').pop()!
    return new Response(JSON.stringify({ labels: maps[file] ?? [], pages: {} }))
  }) as typeof fetch
  try {
    sourceMap.clear()
    await sourceMap.load('idiosyncratic-randomization', [
      { name: 'manuscript', pages: 54 },
      { name: 'supplementary_appendix', pages: 199 },
      { name: 'reading-through-s7', pages: 118 },
    ])
    // The link on supplement page 74: href `supplementary_appendix-page-74.svg.tmp#loc257`, title `equation.4.22`.
    const fromSupplement = sourceMap.resolveReference('loc257', 'equation.4.22', 'supplementary_appendix')
    assert.equal(fromSupplement?.label, 'eq:chiprime-bregman-cases')
    assert.equal(fromSupplement?.targetName, 'supplementary_appendix')
    assert.equal(fromSupplement?.page, 54 + 40)
    assert.equal(fromSupplement?.yTop, 132.4)
    // The same label, from a link inside reading-through-s7 (S3.23 there), stays in s7.
    const fromReading = sourceMap.resolveReference('loc257', 'equation.3.23', 'reading-through-s7')
    assert.equal(fromReading?.targetName, 'reading-through-s7')
    assert.equal(fromReading?.page, 54 + 199 + 35)
    // The supplement's own equation.3.23 is a different equation (S3.23 `eq:flat-weights`).
    assert.equal(sourceMap.resolveReference('loc1', 'equation.3.23', 'supplementary_appendix')?.label, 'eq:flat-weights')
    assert.equal(sourceMap.resolveReference('loc1', 'equation.3.23', 'supplementary_appendix')?.page, 54 + 30)
    // A theorem, an assumption (the one a docview held) and a section-style printed number.
    assert.equal(sourceMap.resolveReference('loc2', 'assumption.S1.2', 'supplementary_appendix')?.page, 54 + 11)
    assert.equal(sourceMap.resolveReference('loc2', 'assumption.S1.2', 'supplementary_appendix')?.yBottom, 668.1)
    assert.equal(sourceMap.resolveReference('loc2', 'assumption.S1.2', 'reading-through-s7')?.page, 54 + 199 + 9)
    assert.equal(sourceMap.resolveReference('loc3', 'theorem.3.1', 'manuscript')?.page, 17)
    assert.equal(sourceMap.resolveReference('loc4', 'lemma.S6.5', 'supplementary_appendix')?.page, 54 + 74)
    // A same-page reference resolves where it stands.
    assert.equal(sourceMap.resolveReference('loc5', 'lemma.S6.5', 'reading-through-s7'), null)
  } finally {
    globalThis.fetch = originalFetch
    sourceMap.clear()
    dom.window.close()
  }
})

test('a citation goes to its item in the bibliography of its own document', async () => {
  const dom = new JSDOM('', { url: 'https://app.example.test' })
  Object.assign(globalThis, { window: dom.window, location: dom.window.location, localStorage: dom.window.localStorage })
  Object.assign(dom.window, { __TLDA_CONFIG__: { database: { http: 'https://app.example.test' }, store: { http: 'https://app.example.test' } } })
  const sourceMap = await import('../src/sourceMap.ts')
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (url: string) => new Response(JSON.stringify(url.includes('main-source')
    ? { labels: [], pages: {}, references: { birch2021: { page: 8, yTop: 240, yBottom: 274 } } }
    : { labels: [], pages: {}, references: { birch2021: { page: 36, yTop: 550, yBottom: 582 } } }))) as typeof fetch
  try {
    sourceMap.clear()
    await sourceMap.load('paper', [{ name: 'main', pages: 8 }, { name: 'supplement', pages: 37 }])
    const place = (target?: string) => { const at = sourceMap.resolveReference('loc4', 'cite.birch2021', target); return at && [at.page, at.yTop] }
    assert.deepEqual([place('main'), place('supplement')], [[8, 240], [44, 550]])
    assert.equal(place(), null, 'with no document named, two that have it leave it unknown')
    assert.equal(sourceMap.resolveReference('loc9', 'cite.ash2020', 'main'), null)
    assert.deepEqual(sourceMap.searchLabels('birch'), [], 'a reference is not one of the paper’s labels')
  } finally {
    globalThis.fetch = originalFetch
    sourceMap.clear()
    dom.window.close()
  }
})
