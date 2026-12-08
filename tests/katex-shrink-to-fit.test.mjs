import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  DEFAULT_PRINT_MIN_SCALE,
  DEFAULT_SCREEN_MIN_SCALE,
  KATEX_SHRINK_TO_FIT_SCRIPT,
  fitKatexDisplayEquations,
} from '../shared/katex-shrink-to-fit.mjs'
import { renderMarkdownColumnHtml } from '../server/lib/build-markdown.mjs'

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

function makeFakeDisplay({ clientWidth, naturalWidth }) {
  let width = clientWidth
  const style = { fontSize: '' }
  const katex = {
    style,
    get scrollWidth() {
      const pct = style.fontSize.endsWith('%') ? parseFloat(style.fontSize) / 100 : 1
      return Math.round(naturalWidth * pct)
    },
    get offsetWidth() {
      return this.scrollWidth
    },
  }
  const dataset = {}
  const display = {
    dataset,
    get clientWidth() { return width },
    set clientWidth(next) { width = next },
    querySelector(selector) {
      if (selector === ':scope > .katex' || selector === '.katex') return katex
      return null
    },
  }
  return { display, katex }
}

function makeRoot(items) {
  return {
    querySelectorAll(selector) {
      assert.equal(selector, '.katex-display')
      return items.map(x => x.display)
    },
  }
}

test('fitKatexDisplayEquations leaves normal-width equations at 100% and shrinks overflowing ones', () => {
  const normal = makeFakeDisplay({ clientWidth: 600, naturalWidth: 420 })
  const wide = makeFakeDisplay({ clientWidth: 500, naturalWidth: 625 })
  const huge = makeFakeDisplay({ clientWidth: 500, naturalWidth: 1400 })
  const root = makeRoot([normal, wide, huge])

  const shrunk = fitKatexDisplayEquations(root)
  assert.equal(shrunk, 2)
  assert.equal(normal.katex.style.fontSize, '')
  assert.equal(normal.display.dataset.tldaFitWidth, '600')

  const expectedWide = `${(((500 - 2) / 625) * 100).toFixed(2)}%`
  assert.equal(wide.katex.style.fontSize, expectedWide)
  assert.equal(huge.katex.style.fontSize, `${(DEFAULT_SCREEN_MIN_SCALE * 100).toFixed(2)}%`)
})

test('fitKatexDisplayEquations respects print minScale, skips unchanged widths, and resets when widened', () => {
  const eq = makeFakeDisplay({ clientWidth: 672, naturalWidth: 1800 })
  const root = makeRoot([eq])

  // Print mode allows shrinking further down to DEFAULT_PRINT_MIN_SCALE (0.45).
  assert.equal(fitKatexDisplayEquations(root, { minScale: DEFAULT_PRINT_MIN_SCALE }), 1)
  assert.equal(eq.katex.style.fontSize, `${(DEFAULT_PRINT_MIN_SCALE * 100).toFixed(2)}%`)

  // Same width without force is a no-op (avoids redundant reflows on scroll).
  assert.equal(fitKatexDisplayEquations(root, { minScale: DEFAULT_SCREEN_MIN_SCALE }), 0)
  assert.equal(eq.katex.style.fontSize, `${(DEFAULT_PRINT_MIN_SCALE * 100).toFixed(2)}%`)

  // Force re-measures against the unscaled natural width and applies the new floor.
  assert.equal(fitKatexDisplayEquations(root, { minScale: DEFAULT_SCREEN_MIN_SCALE, force: true }), 1)
  assert.equal(eq.katex.style.fontSize, `${(DEFAULT_SCREEN_MIN_SCALE * 100).toFixed(2)}%`)

  // Widening the container past naturalWidth resets fontSize back to default.
  eq.display.clientWidth = 2000
  assert.equal(fitKatexDisplayEquations(root), 0)
  assert.equal(eq.katex.style.fontSize, '')
  assert.equal(eq.display.dataset.tldaFitWidth, '2000')
})

test('renderMarkdownColumnHtml emits shrink-to-fit script only when display math is present', () => {
  const withDisplay = renderMarkdownColumnHtml({
    source: '# Notes\n\n$$\\frac{a+b+c+d+e+f+g}{h+i+j+k+l+m+n} = 1$$\n',
    title: 'Notes',
  })
  assert.ok(withDisplay.includes('katex-display'))
  assert.ok(withDisplay.includes(KATEX_SHRINK_TO_FIT_SCRIPT))
  assert.match(KATEX_SHRINK_TO_FIT_SCRIPT, /<script data-tlda-transient>/)
  assert.match(KATEX_SHRINK_TO_FIT_SCRIPT, /beforeprint/)

  const plain = renderMarkdownColumnHtml({
    source: '# Plain Notes\n\nInline $x^2 + 1$ only.\n',
    title: 'Plain Notes',
  })
  assert.ok(!plain.includes('class="katex-display"'))
  assert.ok(!plain.includes('tldaFitWidth'))
})

test('standaloneHtmlExport strips cross-realm fit state and fits equations at print width before printing', () => {
  const src = readFileSync(join(REPO_ROOT, 'src/shapes/standaloneHtmlExport.ts'), 'utf8')
  assert.match(src, /\.katex \.frac-line[\s\S]*border-bottom-width:\s*max\(0\.04em,\s*1px\)\s*!important/)
  assert.match(src, /html\[data-tlda-print-measure\] body/)
  assert.match(src, /@media print[\s\S]*\.katex-display\s*\{\s*overflow:\s*visible;\s*\}/)
  assert.match(src, /frame\.style\.width\s*=\s*'7in'/)
  assert.match(src, /fitKatexDisplayEquations\(win\.document,\s*\{\s*minScale:\s*DEFAULT_PRINT_MIN_SCALE,\s*force:\s*true\s*\}\)/)
  assert.doesNotMatch(src, /katex instanceof HTMLElement/, 'cross-realm iframe elements must not rely on instanceof HTMLElement')
})
