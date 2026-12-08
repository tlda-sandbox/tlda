import assert from 'node:assert/strict'
import test from 'node:test'
import { buildInlineKatexCss } from './katex-inline-css.mjs'

test('buildInlineKatexCss embeds every KaTeX woff2 font face as a data URI with zero external URLs', () => {
  const css = buildInlineKatexCss()
  assert.ok(css.length > 100_000, 'inlined stylesheet carries embedded fonts')
  const faces = css.match(/src:url\(data:font\/woff2;base64,[A-Za-z0-9+/=]+\) format\("woff2"\)/g) || []
  assert.ok(faces.length >= 20, `expected >= 20 embedded KaTeX font faces, got ${faces.length}`)
  assert.doesNotMatch(css, /url\(\s*['"]?(?!data:)/, 'no external font or stylesheet URLs remain')
  assert.equal(buildInlineKatexCss(), css, 'subsequent calls return the memoized stylesheet')
})
