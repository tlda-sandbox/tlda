import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// A clipping lies over the paper. When the paper showed through it, neither could be read.
test('a clipping has the page’s own solid colour, whatever opacity new shapes are given', () => {
  const css = readFileSync(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')
  assert.match(css, /^\.doc-clip-shape \{[^}]*background: var\(--tlda-canvas-background\);/m)
  assert.match(css, /^\[data-shape-type="doc-clip"\] \{\s*opacity: 1 !important;/m)
  const themes = readFileSync(new URL('../src/themes.css', import.meta.url), 'utf8')
  const colours = [...themes.matchAll(/--tlda-canvas-background:\s*([^;]+);/g)].map(([, colour]) => colour)
  assert.ok(colours.length > 1 && colours.every(colour => /^#[0-9a-f]{6}$/i.test(colour)), `not all solid: ${colours}`)
})
