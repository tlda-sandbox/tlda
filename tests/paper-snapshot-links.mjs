// Run against the output of stage-paper-snapshot, passing the expected
// targets in order. Use PDF.js to check the publisher's pdf-lib output.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DOMParser } from '@xmldom/xmldom'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { paperTargetLink } from '../shared/paper-target-link.mjs'

const [dir, ...order] = process.argv.slice(2)
assert.ok(dir && [1, 2].includes(order.length), 'usage: node tests/paper-snapshot-links.mjs <snapshot> <target> [<appendix>]')
const read = file => readFileSync(join(dir, file))
const { targets } = Object.values(JSON.parse(read('manifest.json')).documents)[0]
const { pages, contents = [], destinations = {} } = JSON.parse(read('document-manifest.json'))
assert.deepEqual(targets.map(t => t.texBase), order)
const owner = targets.flatMap(t => Array(t.pages).fill(t.texBase))
assert.deepEqual(pages.map(p => p.file), targets.flatMap(t =>
  Array.from({ length: t.pages }, (_, i) => `${t.texBase}-page-${i + 1}.svg`)))
let previous = 1
for (const { page } of contents) {
  assert.ok(page >= previous && page <= pages.length)
  previous = page
}

const views = new Map()
for (const [i, page] of pages.entries()) {
  for (const [id] of page.views ?? []) {
    const key = owner[i] + ':' + id
    assert.ok(!views.has(key), 'duplicate view ' + key)
    views.set(key, page.file)
  }
}
const task = getDocument({ data: new Uint8Array(read(order[0] + '.pdf')) })
const pdf = await task.promise
assert.equal(pdf.numPages, pages.length)
const across = [0, 0]
let local = 0
for (const [i, { file }] of pages.entries()) {
  const svg = new DOMParser().parseFromString(read(file).toString(), 'image/svg+xml')
  for (const a of Array.from(svg.getElementsByTagName('a'))) {
    const href = a.getAttribute('xlink:href') || a.getAttribute('href')
    const here = /^(?:[^/]+-page-\d+\.svg(?:\.tmp)?)?#(loc\d+)$/.exec(href)
    if (here) {
      // dvisvgm can spell the source page in the filename. The view ID
      // identifies the destination within this root, even across pages.
      const dest = views.get(owner[i] + ':' + here[1])
      assert.ok(dest, file + ' ' + href)
      const title = a.getAttribute('xlink:title')
      const named = title && await pdf.getDestination(order.length === 1 ? title : owner[i] + ':' + title)
      if (named) assert.equal(dest, pages[await pdf.getPageIndex(named[0])].file, file + ' ' + title)
      local++
      continue
    }
    if (order.length === 1 || !/^(?:file:)?(?:\.\/)?[^/]+?\.(?:dvi|pdf)#/.test(href)) continue
    const { target, anchor } = paperTargetLink(href)
    if (!order.includes(target) || target === owner[i]) continue
    assert.deepEqual(paperTargetLink(target + '.pdf#' + anchor), { target, anchor })
    const key = target + ':' + anchor
    const dest = await pdf.getDestination(key)
    assert.ok(dest && destinations[key], file + ' ' + href)
    const number = 1 + await pdf.getPageIndex(dest[0])
    assert.equal(owner[number - 1], target, key)
    assert.equal(destinations[key].page, number, key)
    if (dest[1].name === 'XYZ' && dest[3] != null) {
      const [, y, , top] = (await pdf.getPage(number)).view
      assert.ok(Math.abs(destinations[key].top - (top - dest[3]) / (top - y)) < 1e-6, key)
    }
    across[order.indexOf(owner[i])]++
  }
}
await task.destroy()
if (order.length === 2) assert.ok(across.every(n => n > 0), 'expected references in both directions')
console.log(JSON.stringify({ order, pages: pages.length, headings: contents.length, local, across }))
