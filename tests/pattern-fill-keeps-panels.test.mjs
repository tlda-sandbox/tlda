import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// tldraw hid and showed the shapes layer above its pattern fills, for Safari.
// The only layer above them is that of the panels a small canvas sits in, so
// opening a paper with a document panel blanked every panel beside it.
// patches/tldraw+5.2.0.patch takes that out; this reads what is installed.
for (const file of ['dist-esm/lib/shapes/shared/defaultStyleDefs.mjs', 'dist-cjs/lib/shapes/shared/defaultStyleDefs.js']) {
  test(`a pattern fill never hides the layer around its canvas, in ${file}`, () => {
    const code = readFileSync(new URL(`../node_modules/tldraw/${file}`, import.meta.url), 'utf8')
    assert.match(code, /function PatternFillDefForCanvas\(/)
    assert.doesNotMatch(code, /style\.display/)
  })
}
