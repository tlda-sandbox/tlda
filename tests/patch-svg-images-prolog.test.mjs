import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// matplotlib writes an <?xml?> line and a DOCTYPE before its <svg>. Inlined
// into a page, either one makes the whole page invalid XML.
const figure = `<?xml version="1.0" encoding="utf-8" standalone="no"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN"
  "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<!-- made by a plotting library -->
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50" version="1.1">
 <path id="line" d="M0 0L100 50"/>
</svg>
`
const page = `<?xml version='1.0' encoding='UTF-8'?>
<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 400 400'>
<g id='page1'>
<rect x='10' y='10' height='50' width='0.4'/>
<rect x='10' y='10' height='0.4' width='100'/>
<text class='f0' x='20' y='35'>figure.svg</text>
<rect x='10' y='60' height='0.4' width='100'/>
<rect x='110' y='10' height='50' width='0.4'/>
</g>
</svg>
`

test('a figure with an XML declaration and a DOCTYPE leaves the page valid', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-figure-prolog-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'figure.svg'), figure)
  writeFileSync(join(dir, 'main-page-1.svg'), page)
  execFileSync(process.execPath, [new URL('../scripts/patch-svg-images.mjs', import.meta.url).pathname, dir, dir])

  const patched = new (new JSDOM('').window.DOMParser)().parseFromString(readFileSync(join(dir, 'main-page-1.svg'), 'utf8'), 'image/svg+xml')
  assert.equal(patched.querySelector('parsererror'), null)
  assert.equal(patched.querySelectorAll('svg').length, 1, 'the figure is inside the page, not a second document')
  assert.ok(patched.querySelector('g[clip-path] > #line'), 'the drawing itself is there')
  assert.equal(patched.querySelector('text'), null, 'the placeholder is gone')
})
