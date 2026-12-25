import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { themedPageSvg } from './svgPageThemed.ts'

const page = '<?xml version="1.0"?>\n<svg viewBox="0 0 1 1"><text>x</text></svg>'
const theme = { ink: '#eee', paper: '#123' }

test('a page drawn as an image carries the theme the app gives it', () => {
  assert.equal(themedPageSvg(page, { ...theme, dark: false }),
    '<?xml version="1.0"?>\n<svg viewBox="0 0 1 1"><style>svg{fill:#eee}</style><text>x</text></svg>')
  // Every black or white value the app's stylesheet maps in the dark theme.
  const css = readFileSync(new URL('./svgPageInk.css', import.meta.url), 'utf8')
  const dark = themedPageSvg(page, { ...theme, dark: true })
  const mapped = css.match(/\[(fill|stroke)="[^"]+"\]/g)
  assert.equal(mapped.length, 8)
  for (const selector of mapped) assert.ok(dark.includes(selector), selector)
})
