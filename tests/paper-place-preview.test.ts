import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

// Only the parts that need a browser are replaced.
const modules: Record<string, string> = {
  './fleet/fleet-data.mjs': 'export const getDeviceId=()=>"",getHumanId=()=>"",isDeviceReady=()=>false',
  './wm/annotation-viewer-surface': 'export const dispatchManagedAnnotationViewerRequest=()=>{}',
}
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/src/paperPlacePreview.ts') && modules[specifier]) {
    return { url: `data:text/javascript,${encodeURIComponent(modules[specifier])}`, shortCircuit: true }
  }
  return next(specifier, context)
} })
Object.assign(globalThis, { window: {
  location: new URL('https://example.test/'),
  localStorage: { getItem: () => null },
  __TLDA_CONFIG__: { store: { http: 'https://store.invalid' }, database: { http: 'https://database.invalid' } },
} })
const { paperPlaceBounds } = await import('../src/paperPlacePreview')

// Two 612 x 792 pt pages, drawn at twice their size.
const pages = [
  { bounds: { x: 100, y: 0, width: 1224, height: 1584 }, width: 1224, height: 1584 },
  { bounds: { x: 100, y: 1600, width: 1224, height: 1584 }, width: 1224, height: 1584 },
]
const middle = (bounds: { y: number; h: number }) => bounds.y + bounds.h / 2

test('the part of the page asked for is centred on the place', () => {
  // The build measures from inside the top margin, 72 pt down the page.
  const bounds = paperPlaceBounds({ page: 2, pdfY: 300 }, pages)!
  assert.ok(Math.abs(middle(bounds) - (1600 + (300 + 72) * 2)) < 1e-6)
  assert.equal(bounds.x, 100)
  assert.equal(bounds.w, 1224)
})

test('a place at the top of the text is not mistaken for one with no height', () => {
  assert.ok(Math.abs(middle(paperPlaceBounds({ page: 1, pdfY: 0 }, pages)!) - 144) < 1e-6)
})

test('a page of another size uses its own height and margin', () => {
  const a4 = [{ bounds: { x: 0, y: 0, width: 1190, height: 1684 }, width: 1190, height: 1684, pdfWidth: 595, pdfHeight: 842, viewBoxOffset: 0 }]
  assert.ok(Math.abs(middle(paperPlaceBounds({ page: 1, pdfY: 300 }, a4)!) - 600) < 1e-6)
})

test('a page on its own asks for its middle, and a page that is not there asks for nothing', () => {
  assert.ok(Math.abs(middle(paperPlaceBounds({ page: 1 }, pages)!) - 792) < 1e-6)
  assert.equal(paperPlaceBounds({ page: 3 }, pages), null)
})
