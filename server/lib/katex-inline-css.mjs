import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)

let cachedCss = null

/**
 * Build KaTeX's stylesheet with every woff2 font face inlined as a base64 data URI,
 * so standalone exported HTML documents render math offline with zero CDN requests.
 */
export function buildInlineKatexCss() {
  if (cachedCss !== null) return cachedCss
  const cssPath = require.resolve('katex/dist/katex.min.css')
  const fontsDir = join(dirname(cssPath), 'fonts')
  const rawCss = readFileSync(cssPath, 'utf8')
  const inline = rawCss.replace(/src:([^;}]*)/g, (_all, list) => {
    const match = list.match(/url\(\s*['"]?(?:\.\/)?fonts\/([^'")]+\.woff2)['"]?\s*\)\s*format\(['"]woff2['"]\)/)
    const file = match?.[1]
    if (!file) {
      throw new Error(`KaTeX stylesheet has a font face without a woff2 source (${list.trim().slice(0, 60)}).`)
    }
    const bytes = readFileSync(join(fontsDir, file))
    const uri = `data:font/woff2;base64,${bytes.toString('base64')}`
    return `src:url(${uri}) format("woff2")`
  })
  if (/url\(\s*['"]?(?!data:)/.test(inline)) {
    throw new Error('Inline KaTeX stylesheet still references an external URL.')
  }
  cachedCss = inline
  return inline
}
