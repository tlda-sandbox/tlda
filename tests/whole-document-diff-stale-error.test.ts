/**
 * Stale `Diff failed` after the failing condition is gone.
 *
 * Intention: prove the user-visible stuck state in `useWholeDocumentDiff`
 * before repairing it. The effect's early-return path (hidden diff, no hash,
 * no column, or no pages) clears shapes and loading but never clears the
 * error, while the proceed path does (`setError(null)`). So once a whole-
 * document diff fails, the scrubber button can keep reading `Diff failed`
 * after the cause is gone.
 *
 * Instrument: render the real hook behind a button whose label is the exact
 * expression from the scrubber (`src/panels/TocTab.tsx`, the
 * `wholeDocumentDiffLoading ? 'Diffing…' : wholeDocumentDiffError
 * ? 'Diff failed' : …` line). Fail the diff via a mocked `fetch`, remove the
 * failure, then take the early-return path the way a person does — by
 * clicking the button, which toggles the diff off. The button must read
 * `Show diff` again. On unfixed `main` it still reads `Diff failed`.
 *
 * Reachability: the `!visible` early-return leg is one click away. The click
 * sequence below (show → fail → click the failed button) is the natural thing
 * a person does after a failure; no reload, no devtools. The fetch mock means
 * this test does not depend on the real ENOENT/500 behind the current
 * failures continuing to exist.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Editor, TLShapeId } from 'tldraw'

const FAIL_ONCE = new Response('{}', { status: 500 })
const side = (extra = {}) => ({ pages: ['f'.repeat(64)], marks: [] as unknown[], figures: [] as number[], unreadable: [] as unknown[], ...extra })
const RECOVERED = Response.json({ changes: [], current: side(), historical: side({ first: 1 }) })
const pages = [{ shapeId: 'shape:test-page' as TLShapeId }]

let projects = 0
async function setup(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>, paper = pages, viewportY = () => 0, files = ['notes-page-1.svg']) {
  const { clearPageUrls, setPageUrl } = await import('../src/stores/pageUrlStore')
  clearPageUrls()
  files.forEach((file, i) => setPageUrl(i, `/docs/test-proj/${file}?v=3`))
  const published: unknown[] = []
  const positions = new Map<string, number>(paper.map(({ shapeId }, i) => [shapeId, i * 1000]))
  const editor = {
    getShape: (id: string) => positions.has(id) ? { id, type: 'svg-page', x: 0, y: positions.get(id) } : undefined,
    getViewportPageBounds: () => ({ y: viewportY() }),
    // A filed note is present on the canvas but has no row in the paper.
    getCurrentPageShapes: () => [{ id: 'shape:note', type: 'html-page', props: { source: 'note.md' } }],
    createShapes: (shapes: unknown[]) => published.push(...shapes),
  } as unknown as Editor
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://example.invalid/' })
  const http = 'https://example.invalid', ws = 'wss://example.invalid'
  Object.assign(dom.window, { __TLDA_CONFIG__: { name: 'test', database: { http, ws }, store: { http, ws }, licenseKey: '', pages: 'store' } })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: fetchImpl,
  })
  const react = await import('react')
  const { act, createElement, useRef } = react
  Object.assign(globalThis, { React: react })
  const { createRoot } = await import('react-dom/client')
  const { useWholeDocumentDiff } = await import('../src/hooks/useWholeDocumentDiff')

  let notes: { says: string; pane?: string; pages?: number[] }[] = []
  // The page keeps a comparison it has already made; each test starts without one.
  const project = `test-proj-${++projects}`
  function Harness() {
    const editorRef = useRef(editor)
    const {
      wholeDocumentDiffVisible,
      wholeDocumentDiffLoading,
      wholeDocumentDiffError,
      wholeDocumentDiffNotes,
      toggleWholeDocumentDiff,
    } = useWholeDocumentDiff(editorRef, project, 'abcdef123456', paper, 500, 0)
    // Same expression as the scrubber button in src/panels/TocTab.tsx.
    const label = wholeDocumentDiffLoading
      ? 'Diffing…'
      : wholeDocumentDiffError
        ? 'Diff failed'
        : wholeDocumentDiffVisible
          ? 'Hide diff'
          : 'Show diff'
    notes = wholeDocumentDiffNotes
    return createElement('button', { type: 'button', onClick: toggleWholeDocumentDiff }, label)
  }

  const root = createRoot(dom.window.document.getElementById('root')!)
  await act(async () => { root.render(createElement(Harness)) })
  const button = () => dom.window.document.querySelector('button')!
  async function flush(ticks = 4) {
    for (let i = 0; i < ticks; i += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    }
  }
  async function click() {
    await act(async () => {
      button().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    })
    await flush()
  }
  return { button, click, flush, published, notes: () => notes, cleanup: () => { act(() => root.unmount()); dom.window.close() } }
}

const asked = (url: string) => new URL(url, 'https://example.invalid').searchParams.get('target')

test('the document you are looking at is compared first, and moving brings another forward', async () => {
  const files = ['paper', 'paper', 'supplement', 'supplement', 'letter', 'combined'].map((name, i, all) => `${name}-page-${i - all.indexOf(name) + 1}.svg`)
  const paper = files.map((_, i) => ({ shapeId: `shape:p${i}` as TLShapeId }))
  let y = 2100
  const requests: (string | null)[] = []
  const ui = await setup(async url => {
    requests.push(asked(url))
    if (requests.length === 1) y = 5000
    return RECOVERED.clone()
  }, paper, () => y, files)
  try {
    await ui.click()
    await ui.flush(8)
    assert.deepEqual(requests, ['supplement', 'combined', 'letter', 'paper'])
    assert.equal(ui.button().textContent, 'Hide diff')
    assert.deepEqual(ui.notes(), [{ says: 'Nothing printed has changed' }])
  } finally { ui.cleanup() }
})

test('one document failing, or missing from the old version, leaves the others compared', async () => {
  const files = ['paper-page-1.svg', 'supplement-page-1.svg', 'letter-page-1.svg']
  const ui = await setup(async url => asked(url) === 'paper' ? Response.json({ error: 'Could not compare paper with abcdef1: disk full' }, { status: 500 })
    : asked(url) === 'supplement' ? Response.json({ absent: true })
      : Response.json({ changes: [], current: side({ figures: [1] }), historical: side({ first: 2, unreadable: [{ page: 1, reason: 'invalid SVG markup' }] }) }),
  files.map((_, i) => ({ shapeId: `shape:p${i}` as TLShapeId })), () => 0, files)
  try {
    await ui.click()
    await ui.flush(8)
    assert.equal(ui.button().textContent, 'Hide diff')
    assert.deepEqual(ui.notes(), [
      { says: 'Could not compare paper with abcdef1: disk full' },
      { says: 'This version has no supplement' },
      { says: 'Figures new or changed', pane: 'current', pages: [3] },
      { says: 'Couldn’t be compared (invalid SVG markup)', pane: 'historical', pages: [2] },
    ])
  } finally { ui.cleanup() }
})

test('toggling the diff off after a failure clears the scrubber error', async () => {
  let calls = 0
  const ui = await setup(async () => (calls === 0 ? (calls += 1, FAIL_ONCE.clone()) : RECOVERED.clone()))
  try {
    assert.equal(ui.button().textContent, 'Show diff')
    await ui.click()
    assert.equal(ui.button().textContent, 'Diff failed', 'the mocked failure must surface first, or nothing below means anything')
    // The failing condition is now gone (fetch recovers) and the person
    // clicks the button, toggling the diff off through the early-return path.
    await ui.click()
    assert.equal(
      ui.button().textContent,
      'Show diff',
      'after the cause is gone and the diff is toggled off, the scrubber must not keep reading `Diff failed`',
    )
  } finally { ui.cleanup() }
})

test('positive control: re-showing the diff after recovery renders it', async () => {
  let calls = 0
  const ui = await setup(async () => (calls === 0 ? (calls += 1, FAIL_ONCE.clone()) : RECOVERED.clone()))
  try {
    await ui.click()
    assert.equal(ui.button().textContent, 'Diff failed')
    await ui.click()
    await ui.click()
    await ui.flush(6)
    assert.equal(ui.button().textContent, 'Hide diff', 'the instrument must be able to reach the rendered state once fetch recovers')
  } finally { ui.cleanup() }
})


test('Show diff marks nothing on a page other than the one compared', async () => {
  const { setSvgText, clearSvgTextStore } = await import('../src/stores/svgTextStore')
  setSvgText(pages[0].shapeId, 'a different displayed publication')
  const ui = await setup(async () => Response.json({
    changes: [{ page: 1, y: 0.3 }], current: side({ marks: [{ page: 1, x: 0.2, w: 0.1, y: 0.3, h: 0.01 }] }), historical: side({ first: 1 }),
  }))
  try {
    await ui.click()
    await ui.flush(8)
    assert.equal(ui.button().textContent, 'Hide diff', 'the page may still be on its way')
    assert.deepEqual(ui.published, [])
  } finally { ui.cleanup(); clearSvgTextStore() }
})
