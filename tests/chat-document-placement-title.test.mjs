// A document opened from a chat chip lands in free space and is titled by its
// file name. Both failed on a project canvas holding a preview whose filing
// was never confirmed: the new document was placed exactly on the preview, and
// the preview was titled with the sender's whole absolute path.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import ts from 'typescript'
import * as chipHover from '../src/shapes/markdown-chip-hover.mjs'
import * as layout from '../src/spatial-document-layout.mjs'

const require = createRequire(import.meta.url)
// Load a TypeScript module with its imports stubbed, except the ones named.
function load(path, real) {
  const code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText
  const exports = {}
  const stub = new Proxy({}, { get: (_, key) => key === '__esModule' ? false : () => ({}) })
  new Function('exports', 'require', code)(exports, id => real[id] ?? (id.startsWith('.') ? stub : require(id)))
  return exports
}

const page = (id, x, meta = {}) => ({ id, type: 'html-page', parentId: 'page:page', x, y: 0, props: { w: 800, h: 1400 }, meta })
const world = load('../src/spatialDocumentWorld.ts', { './spatial-document-layout.mjs': layout, tldraw: { createShapeId: id => `shape:${id}` } })

test('the return button measures the main pages without the longer side column or history', () => {
  const first = { ...page('shape:first', 0), type: 'svg-page' }
  const last = { ...page('shape:last', 0), type: 'svg-page', y: 329429 }
  const side = { ...page('shape:part', 858), props: { w: 800, h: 339117 } }
  const history = page('shape:history', 1750, { managedKind: 'page-column' })
  const preview = page('shape:preview', 90800, { spatialWorldDocument: true, markdownPartState: 'filing' })
  const editor = { getCurrentPageShapes: () => [first, last, side, history, preview] }
  const [paper, note] = world.spatialNavigationDocuments(editor, new Set([first.id, last.id]))
  assert.deepEqual(paper.bounds, { x: 0, y: 0, w: 800, h: 330829 })
  assert.deepEqual(note.bounds, { x: 90800, y: 0, w: 800, h: 1400 })
  assert.deepEqual(world.spatialNavigationDocuments(editor)[0].bounds, world.spatialWorldDocuments(editor)[0].bounds)
  assert.equal(world.spatialWorldDocuments(editor)[0].bounds.h, 339117)
})

test('a Markdown preview is the same navigation target before and after filing, and only then joins the map', () => {
  const preview = page('shape:spatial-document-preview', 90800, {
    temporaryMarkdownColumn: true, spatialWorldDocument: true, markdownPartState: 'filing', materializedFile: null,
  })
  const other = page('shape:unfiled', 181600, { spatialWorldDocument: true })
  const editor = { getCurrentPageShapes: () => [preview, other] }
  for (const state of ['filing', 'unconfirmed']) {
    preview.meta.markdownPartState = state
    assert.deepEqual(world.spatialWorldDocuments(editor), [])
    const destinations = world.spatialNavigationDocuments(editor)
    assert.deepEqual(destinations.map(node => node.id), [preview.id])
    assert.deepEqual(destinations[0].bounds, { x: preview.x, y: preview.y, ...preview.props })
    assert.equal(destinations[0].documentRef.path, undefined)
  }
  preview.meta.markdownPartState = null
  preview.meta.materializedFile = 'notes.html'
  const destinations = world.spatialNavigationDocuments(editor)
  assert.deepEqual(destinations.map(node => node.id), [preview.id])
  assert.deepEqual(destinations[0].bounds, { x: preview.x, y: preview.y, ...preview.props })
  assert.equal(destinations[0].documentRef.path, 'notes.html')
  assert.deepEqual(world.spatialWorldDocuments(editor), destinations)
})

test('a new document is not placed on a preview whose filing is unconfirmed', () => {
  const preview = page('shape:spatial-document-preview', 181600, {
    temporaryMarkdownColumn: true, spatialWorldDocument: true, markdownPartState: 'unconfirmed', materializedFile: null,
    spatialWorldIdentity: JSON.stringify(['message', 'notes', 10937534, '/tmp/agent-scratch/jensen-part2.md']),
  })
  const shapes = [
    page('shape:notes-page-0', 0),
    page('shape:spatial-document-handoff', 90800, { temporaryMarkdownColumn: true, spatialWorldDocument: true, materializedFile: 'handoff.html' }),
    preview,
  ]
  const editor = { getCurrentPageShapes: () => shapes, getViewportPageBounds: () => ({ x: 0, y: 0, w: 1600, h: 900, center: { x: 800, y: 450 } }) }
  const primary = world.spatialWorldDocuments(editor, 'notes').find(node => node.documentRef.kind === 'primary')
  const placed = world.placeSpatialDocument(editor, 'spring-plan.html', primary, { w: 800, h: 1200 })
  const overlaps = placed.x < preview.x + preview.props.w && placed.x + 800 > preview.x && placed.y < preview.props.h && placed.y + 1200 > 0
  assert.equal(overlaps, false, `placed at ${JSON.stringify(placed)}, on the preview at x ${preview.x}`)
})

// A chat chip as the renderer writes it, reduced to what the click reads.
function chip({ path = '', fileRef = '', url = '', text }) {
  const dataset = { ...(path ? { path } : {}), ...(fileRef ? { fileRef } : {}), ...(url ? { url } : {}) }
  const element = {
    dataset, textContent: text,
    classList: { contains: () => false, add() {}, remove() {} },
    setAttribute() {}, removeAttribute() {},
    matches: selector => selector === chipHover.MARKDOWN_CHIP_SELECTOR || selector.includes(path ? '[data-path]' : '[data-file-ref]'),
    querySelector: () => null,
    closest: () => element,
  }
  return element
}

test('a chip opens its document titled by the file name, not the chip text', async () => {
  const open = load('../src/shapes/fleet-chat-markdown-open.ts', {
    './markdown-chip-hover.mjs': chipHover,
    '../logger': { log: { error() {}, warn() {}, info() {} } },
    '../../shared/inflight-coalesce.mjs': { coalesceInflight: (_, __, run) => run() },
  })
  const titles = []
  const run = element => open.openMarkdownChipFromTarget({
    target: element, stopPropagation() {}, openMarkdownColumn: title => { titles.push(title) },
  })
  run(chip({ fileRef: '/tmp/agent-scratch/jensen-part2.md', text: '/tmp/agent-scratch/jensen-part2.md' }))
  run(chip({ path: '/work/plans/spring-2027-plan.md', url: '/api/file?path=%2Fuploads%2F1796467655994-spring-2027-plan.md', text: '📄spring-2027-plan.md' }))
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(titles, ['jensen-part2.md', 'spring-2027-plan.md'])
  assert.equal(chipHover.chipFileTitle('notes/week-1.md:12-20'), 'week-1.md')
})
