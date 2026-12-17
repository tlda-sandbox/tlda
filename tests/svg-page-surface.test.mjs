import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { extractPdfArtifacts } from '../server/lib/build-pdf.mjs'
import { recordedSvgPageHtml, scaleSvgPage } from '../src/svgPageSurface.ts'

const pdf = process.env.CLASSROOM_SVG_PDF

test('recorded SVG normalization retains real course PDF glyphs and bounds in the inert reader document', {
  skip: !pdf ? 'Requires an existing real course PDF in CLASSROOM_SVG_PDF' : false,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'recorded-svg-surface-'))
  const host = new JSDOM('').window
  const previous = globalThis.DOMParser
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: host.DOMParser })
  try {
    const manifest = await extractPdfArtifacts({ pdfPath: pdf, outDir: root, target: 'course-pdf',
      project: { sourceFormat: 'pdf', renderer: 'identity', documentFormat: 'paged' } })
    assert.ok(manifest.pages.length > 0)
    for (const page of manifest.pages) {
      const svg = readFileSync(join(root, page.file), 'utf8')
      const before = new host.DOMParser().parseFromString(svg, 'image/svg+xml')
      const after = new host.DOMParser().parseFromString(recordedSvgPageHtml(svg, '#222'), 'text/html')
      assert.equal(after.querySelector('svg')?.getAttribute('viewBox'), before.documentElement.getAttribute('viewBox'))
      assert.equal(after.querySelector('svg')?.getAttribute('width'), '100%')
      assert.equal(after.querySelector('svg')?.getAttribute('height'), '100%')
      assert.equal(after.querySelectorAll('path').length, before.querySelectorAll('path').length)
      assert.equal(after.querySelectorAll('use').length, before.querySelectorAll('use').length)
      for (const id of [...before.querySelectorAll('[id]')].map(element => element.id)) assert.ok(after.getElementById(id))
    }
    assert.throws(() => recordedSvgPageHtml('<html><body>Wrong server shell</body></html>', '#222'), /did not return an SVG/)
  } finally {
    Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: previous })
    host.close(); rmSync(root, { recursive: true, force: true })
  }
})

const figurePage = process.env.TLDA_SVG_FIGURE_PAGE

test('inline Cairo figures resolve glyphs within their own figure', {
  skip: !figurePage && 'Requires a LaTeX page with overlapping Cairo glyph IDs in TLDA_SVG_FIGURE_PAGE',
}, () => {
  const host = new JSDOM(readFileSync(figurePage, 'utf8')).window
  try {
    const doc = host.document
    const uses = [...doc.querySelectorAll('g[clip-path*="figclip"] use')]
    const misplaced = () => uses.filter(use => {
      const href = use.getAttribute('href') || use.getAttribute('xlink:href')
      return !use.closest('g[clip-path*="figclip"]').contains(doc.getElementById(href.slice(1)))
    })
    assert.ok(misplaced().length > 0, 'The supplied page must reproduce the collision')
    scaleSvgPage(doc.querySelector('svg'))
    assert.equal(misplaced().length, 0)
  } finally {
    host.close()
  }
})
